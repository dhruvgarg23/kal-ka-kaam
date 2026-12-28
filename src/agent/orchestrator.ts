import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PLAN_JSON_SCHEMA,
  PlanSchema,
  normalizePlan,
  type Plan,
} from './schema.ts';
import { buildPlanMessages, buildRepairMessages, buildDocumentPlanText, buildVoicePlanText } from './prompts.ts';
import {
  buildFallbackPlan,
  buildIngestFailurePlan,
  buildMediaFallbackPlan,
  detectLanguage,
  type MediaFallbackHints,
} from './fallback.ts';
import { SarvamError, extractJson, type ChatClient, type ChatMessage } from '../sarvam/client.ts';
import type { SpeechClient } from '../sarvam/speech.ts';
import type { DictateClient } from '../sarvam/dictate.ts';
import type { PrismClient } from '../sarvam/prism.ts';
import type { VisionClient } from '../sarvam/vision.ts';
import type { TranslateClient } from '../sarvam/translate.ts';
import { scheduleRemindersForTask } from '../reminders/schedule.ts';
import type { Store } from '../store.ts';
import type { InputKind } from '../types.ts';
import {
  DEFAULT_TIMEZONE,
  LANGUAGES,
  ROOT,
  type LanguageCode,
  type ReasoningEffort,
} from '../config.ts';

export interface OrchestratorDeps {
  store: Store;
  sarvam: ChatClient;
  speech?: SpeechClient;
  dictate?: DictateClient;
  prism?: PrismClient;
  vision?: VisionClient;
  translate?: TranslateClient;
  uploadDir?: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  timezone?: string;
  maxTokens?: number;
  now?: () => Date;
  onCreditsExhausted?: () => void;
}

export interface PlanJobArgs {
  jobId: string;
  taskId: string;
  workspaceId: string;
  inputId?: string;
  rawText?: string;
  preferredLanguage?: LanguageCode;
}

function describeZodIssues(issues: Array<{ path: PropertyKey[]; message: string }>): string[] {
  return issues.map((issue) => {
    const path = issue.path.map(String).join('.') || 'root';
    return `${path}: ${issue.message}`;
  });
}

function isLanguageCode(value: string | null | undefined): value is LanguageCode {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);
}

const MAX_TOKENS = 2048;
const MAX_ATTEMPTS = 2;

/**
 * Orchestrator:
 *   captured → understood → planned → ready | needs_clarification
 *
 * Text inputs go straight to 105B planning (Day-1 path). Voice notes are
 * transcribed with Saaras v4 and documents are read with Vision Extract first;
 * both persist their result on the input and feed the extracted text to the
 * planner. Any failure degrades to a deterministic plan so the job still ends.
 * Stage transitions are emitted as events for SSE.
 */
export async function runPlanJob(deps: OrchestratorDeps, args: PlanJobArgs): Promise<void> {
  const { store } = deps;
  const now = deps.now?.() ?? new Date();
  const timezone = deps.timezone ?? DEFAULT_TIMEZONE;
  const noteSarvamError = (err: unknown): void => {
    if (err instanceof SarvamError && err.status === 402) deps.onCreditsExhausted?.();
  };

  try {
    store.updateJob(args.jobId, { status: 'running', error: null });
    store.addEvent({
      jobId: args.jobId,
      taskId: args.taskId,
      workspaceId: args.workspaceId,
      type: 'stage',
      payload: { stage: 'captured' },
    });

    const emitProgress = (step: string, message: string): void => {
      store.addEvent({
        jobId: args.jobId,
        taskId: args.taskId,
        workspaceId: args.workspaceId,
        type: 'progress',
        payload: { step, message },
      });
    };

    const input = args.inputId ? store.getInput(args.inputId) : null;
    const mediaKind: Extract<InputKind, 'voice' | 'image' | 'pdf'> | null =
      input && input.kind !== 'text' ? input.kind : null;

    let contentText = args.rawText ?? input?.rawText ?? '';
    let plan: Plan | null = null;
    let degradedReason: string | null = null;
    let ingestFailure: 'voice' | 'document' | null = null;
    let fallbackHints: MediaFallbackHints = {};

    if (mediaKind === 'voice' || mediaKind === 'image' || mediaKind === 'pdf') {
      const inputId = input?.id ?? args.inputId;
      const isVoice = mediaKind === 'voice';
      emitProgress(
        isVoice ? 'transcribing' : 'extracting',
        isVoice ? 'Listening to your voice note…' : 'Reading your document…',
      );

      const readMediaBytes = async (): Promise<Uint8Array> => {
        if (!input?.mediaKey) throw new Error('Stored media is missing.');
        const uploadDir = deps.uploadDir ?? join(ROOT, 'uploads');
        return readFile(join(uploadDir, input.mediaKey));
      };

      if (isVoice) {
        const hasDictate = Boolean(deps.dictate?.configured);
        const hasSpeech = Boolean(deps.speech?.configured);
        if (!hasDictate && !hasSpeech) {
          degradedReason = 'no_api_key';
          ingestFailure = 'voice';
          if (inputId) store.updateInputIngest(inputId, { ingestError: 'no_api_key' });
        } else {
          let transcript: string | null = null;
          let detectedLanguage: string | null = null;
          let provider: 'dictate' | 'saaras' | null = null;
          let bytes: Uint8Array;
          try {
            bytes = await readMediaBytes();
          } catch {
            bytes = new Uint8Array(0);
          }
          if (bytes.byteLength > 0 && deps.dictate?.configured) {
            try {
              const result = await deps.dictate.dictate({
                bytes,
                filename: input?.mediaKey ?? 'voice.bin',
                mimeType: input?.mediaMime ?? 'application/octet-stream',
              });
              const finished = (result.text || result.transcript || '').trim();
              if (finished) {
                transcript = finished;
                detectedLanguage = result.languageCode;
                provider = 'dictate';
              }
            } catch (err) {
              noteSarvamError(err);
            }
          }
          if (!transcript && bytes.byteLength > 0 && deps.speech?.configured) {
            try {
              const result = await deps.speech.transcribe({
                bytes,
                filename: input?.mediaKey ?? 'voice.bin',
                mimeType: input?.mediaMime ?? 'application/octet-stream',
              });
              const raw = (result.transcript || '').trim();
              if (raw) {
                transcript = raw;
                detectedLanguage = result.languageCode;
                provider = 'saaras';
              }
            } catch (err) {
              noteSarvamError(err);
            }
          }
          if (transcript && provider) {
            const language: LanguageCode = isLanguageCode(detectedLanguage)
              ? detectedLanguage
              : detectLanguage(transcript);
            if (inputId) {
              store.updateInputIngest(inputId, {
                transcript,
                language,
                ingestError: null,
              });
            }
            if (provider === 'dictate') {
              store.addEvent({
                jobId: args.jobId,
                taskId: args.taskId,
                workspaceId: args.workspaceId,
                type: 'transcription',
                payload: { provider: 'dictate', language },
              });
            }
            contentText = buildVoicePlanText(transcript, language);
            fallbackHints = { language: args.preferredLanguage ?? language };
          } else {
            degradedReason = 'transcribe_failed';
            ingestFailure = 'voice';
            if (inputId) store.updateInputIngest(inputId, { ingestError: 'transcribe_failed' });
          }
        }
      } else {
        if (!deps.vision || !deps.vision.configured) {
          degradedReason = 'no_api_key';
          ingestFailure = 'document';
          if (inputId) store.updateInputIngest(inputId, { ingestError: 'no_api_key' });
        } else {
          try {
            const bytes = await readMediaBytes();
            const extraction = await deps.vision.extract({
              bytes,
              filename: input?.mediaKey ?? 'document.bin',
              mimeType: input?.mediaMime ?? 'application/octet-stream',
              language: 'en-IN',
            });
            if (inputId) {
              store.updateInputIngest(inputId, { extraction, ingestError: null });
            }
            contentText = buildDocumentPlanText(extraction);
            fallbackHints = { language: args.preferredLanguage ?? 'en-IN', extraction };
          } catch (err) {
            noteSarvamError(err);
            degradedReason = 'extract_failed';
            ingestFailure = 'document';
            if (inputId) store.updateInputIngest(inputId, { ingestError: 'extract_failed' });
          }
        }
      }
    }

    if (ingestFailure) {
      plan = buildIngestFailurePlan(ingestFailure, args.preferredLanguage ?? 'en-IN');
    } else if (!deps.sarvam.configured) {
      degradedReason = 'no_api_key';
    } else {
      if (mediaKind) emitProgress('planning', 'Planning your next step…');
      // Plan in the input language for fast, reliable JSON; translate to preferredLanguage via Mayura if needed.
      const conversation = buildPlanMessages(contentText, now, timezone);
      let messages: ChatMessage[] = conversation;

      for (let attempt = 0; attempt < MAX_ATTEMPTS && !plan; attempt++) {
        let content: string;
        try {
          const result = await deps.sarvam.chat({
            model: deps.model,
            messages,
            temperature: deps.temperature ?? 0.2,
            maxTokens: deps.maxTokens ?? MAX_TOKENS,
            reasoningEffort: deps.reasoningEffort ?? 'low',
            responseFormat: { type: 'json_schema', name: 'task_plan', schema: PLAN_JSON_SCHEMA },
          });
          content = result.content;
        } catch (err) {
          noteSarvamError(err);
          degradedReason =
            err instanceof SarvamError ? `sarvam_${err.status}` : 'sarvam_unreachable';
          break;
        }

        const errors: string[] = [];
        try {
          const parsedJson = extractJson(content);
          const parsed = PlanSchema.safeParse(parsedJson);
          if (parsed.success) {
            plan = parsed.data;
          } else {
            errors.push(...describeZodIssues(parsed.error.issues));
          }
        } catch (err) {
          errors.push(`invalid JSON: ${err instanceof Error ? err.message : 'parse error'}`);
        }

        if (!plan && attempt < MAX_ATTEMPTS - 1) {
          messages = buildRepairMessages(conversation, content, errors);
        } else if (!plan) {
          degradedReason = 'invalid_model_output';
        }
      }
    }

    if (!plan) {
      plan = mediaKind
        ? buildMediaFallbackPlan(contentText, fallbackHints, now)
        : buildFallbackPlan(contentText, now);
    }

    const normalized = normalizePlan(plan, now);
    let finalPlan = normalized.plan;
    const degraded = degradedReason !== null;

    if (
      args.preferredLanguage &&
      args.preferredLanguage !== finalPlan.language &&
      deps.translate &&
      deps.translate.configured
    ) {
      const targetLanguage = args.preferredLanguage;
      emitProgress('translating', 'Translating your plan…');
      const tx = async (value: string): Promise<string> => {
        if (!value || !value.trim()) return value;
        const res = await deps.translate!.translate({
          text: value,
          targetLanguage,
          sourceLanguage: 'auto',
          mode: 'modern-colloquial',
        });
        return res.translatedText || value;
      };
      try {
        const [title, why_it_matters, steps, drafts, clarifying_questions] = await Promise.all([
          tx(finalPlan.title),
          tx(finalPlan.why_it_matters),
          Promise.all(finalPlan.steps.map(async (s) => ({ ...s, title: await tx(s.title) }))),
          Promise.all(
            finalPlan.drafts.map(async (d) => ({
              ...d,
              subject: d.subject ? await tx(d.subject) : '',
              body: await tx(d.body),
              language: targetLanguage,
            })),
          ),
          Promise.all(
            finalPlan.clarifying_questions.map(async (q) => ({
              ...q,
              question: await tx(q.question),
              options: await Promise.all(q.options.map((opt) => tx(opt))),
            })),
          ),
        ]);
        finalPlan = {
          ...finalPlan,
          title,
          why_it_matters,
          language: targetLanguage,
          steps,
          drafts,
          clarifying_questions,
        };
      } catch (err) {
        noteSarvamError(err);
        // Keep the original plan if translation fails.
      }
    }

    const plannedTask = store.replacePlan(args.taskId, {
      plan: finalPlan,
      status: normalized.status,
      degraded,
    });
    if (plannedTask) {
      try {
        scheduleRemindersForTask(store, plannedTask);
      } catch {
        // Reminder scheduling must never fail planning.
      }
    }

    if (deps.prism?.configured) {
      try {
        const triage = await deps.prism.triage({
          title: finalPlan.title,
          whyItMatters: finalPlan.why_it_matters,
          category: finalPlan.category,
          deadlineIso: finalPlan.deadline_iso || null,
          amountRupees: finalPlan.amount_rupees > 0 ? finalPlan.amount_rupees : null,
          vendor: finalPlan.vendor || null,
          steps: finalPlan.steps.map((step) => step.title),
        });
        store.setTaskTriage(args.taskId, triage);
        store.addEvent({
          jobId: args.jobId,
          taskId: args.taskId,
          workspaceId: args.workspaceId,
          type: 'triage',
          payload: {
            priority: triage.priority,
            quickWin: triage.quickWin,
            putoffRisk: triage.putoffRisk,
          },
        });
      } catch (err) {
        noteSarvamError(err);
        // Prism triage is an enhancement; planning still finishes without it.
      }
    }

    store.addEvent({
      jobId: args.jobId,
      taskId: args.taskId,
      workspaceId: args.workspaceId,
      type: 'stage',
      payload: {
        stage: 'understood',
        title: finalPlan.title,
        category: finalPlan.category,
        language: finalPlan.language,
        deadline_iso: finalPlan.deadline_iso || null,
        amount_rupees: finalPlan.amount_rupees || null,
      },
    });

    store.addEvent({
      jobId: args.jobId,
      taskId: args.taskId,
      workspaceId: args.workspaceId,
      type: 'stage',
      payload: {
        stage: 'planned',
        steps: finalPlan.steps.length,
        drafts: finalPlan.drafts.length,
        issues: normalized.issues,
      },
    });

    if (degradedReason) {
      store.addEvent({
        jobId: args.jobId,
        taskId: args.taskId,
        workspaceId: args.workspaceId,
        type: 'degraded',
        payload: { reason: degradedReason },
      });
    }

    store.updateJob(args.jobId, { status: 'done' });
    store.addEvent({
      jobId: args.jobId,
      taskId: args.taskId,
      workspaceId: args.workspaceId,
      type: 'stage',
      payload: { stage: 'ready', status: normalized.status, degraded },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected orchestrator error';
    try {
      store.updateTask(args.taskId, { status: 'failed' });
      store.updateJob(args.jobId, { status: 'failed', error: message });
      store.addEvent({
        jobId: args.jobId,
        taskId: args.taskId,
        workspaceId: args.workspaceId,
        type: 'stage',
        payload: { stage: 'failed', error: message },
      });
    } catch {
      // Nothing more we can do if persistence itself failed.
    }
  }
}
