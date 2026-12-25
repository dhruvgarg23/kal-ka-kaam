import {
  PLAN_JSON_SCHEMA,
  PlanSchema,
  normalizePlan,
  type Plan,
} from './schema.ts';
import { buildPlanMessages, buildRepairMessages } from './prompts.ts';
import { buildFallbackPlan } from './fallback.ts';
import { SarvamError, extractJson, type ChatClient, type ChatMessage } from '../sarvam/client.ts';
import type { Store } from '../store.ts';
import { DEFAULT_TIMEZONE, type ReasoningEffort } from '../config.ts';

export interface OrchestratorDeps {
  store: Store;
  sarvam: ChatClient;
  model: string;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  timezone?: string;
  maxTokens?: number;
  now?: () => Date;
}

export interface PlanJobArgs {
  jobId: string;
  taskId: string;
  workspaceId: string;
  rawText: string;
}

function describeZodIssues(issues: Array<{ path: PropertyKey[]; message: string }>): string[] {
  return issues.map((issue) => {
    const path = issue.path.map(String).join('.') || 'root';
    return `${path}: ${issue.message}`;
  });
}

const MAX_TOKENS = 2048;
const MAX_ATTEMPTS = 2;

/**
 * Day-1 orchestrator (text-only path):
 *   captured → understood → planned → ready | needs_clarification
 * On any model/API failure it degrades to a deterministic plan so the task
 * card still renders. Stage transitions are emitted as events for SSE.
 */
export async function runPlanJob(deps: OrchestratorDeps, args: PlanJobArgs): Promise<void> {
  const { store } = deps;
  const now = deps.now?.() ?? new Date();
  const timezone = deps.timezone ?? DEFAULT_TIMEZONE;

  try {
    store.updateJob(args.jobId, { status: 'running', error: null });
    store.addEvent({
      jobId: args.jobId,
      taskId: args.taskId,
      workspaceId: args.workspaceId,
      type: 'stage',
      payload: { stage: 'captured' },
    });

    const conversation = buildPlanMessages(args.rawText, now, timezone);
    let plan: Plan | null = null;
    let degradedReason: string | null = null;

    if (!deps.sarvam.configured) {
      degradedReason = 'no_api_key';
    } else {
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
      plan = buildFallbackPlan(args.rawText, now);
    }

    const normalized = normalizePlan(plan, now);
    const finalPlan = normalized.plan;
    const degraded = degradedReason !== null;

    store.replacePlan(args.taskId, {
      plan: finalPlan,
      status: normalized.status,
      degraded,
    });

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
