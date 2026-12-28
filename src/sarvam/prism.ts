import { DEFAULT_PRISM_MODEL } from '../config.ts';
import type { TaskTriage, TriagePriority } from '../types.ts';
import { SarvamError } from './client.ts';
import {
  defaultSleep,
  httpErrorFromResponse,
  makeSignal,
  networkErrorFrom,
  parseJsonSafe,
  retryDelayMs,
} from './http.ts';

export interface PrismTriageInput {
  title: string;
  whyItMatters?: string;
  category?: string;
  deadlineIso?: string | null;
  amountRupees?: number | null;
  vendor?: string | null;
  steps?: string[];
}

export interface PrismDecisionRequest {
  model?: string;
  state: string;
  questions: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface PrismClient {
  readonly configured: boolean;
  triage(input: PrismTriageInput): Promise<TaskTriage>;
}

export interface SarvamPrismClientOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

const PRIORITIES: readonly TriagePriority[] = ['now', 'today', 'this_week', 'later'];
const RISK_CRITERIA = ['very unlikely', 'unlikely', 'possible', 'likely', 'very likely'];

const DEFAULT_BASE_URL = 'https://api.sarvam.ai';
const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_RETRIES = 2;

function clamp01(value: unknown): number {
  const num = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(1, num));
}

function isPriority(value: unknown): value is TriagePriority {
  return typeof value === 'string' && (PRIORITIES as readonly string[]).includes(value);
}

function buildState(input: PrismTriageInput): string {
  const lines = [`Task: ${input.title}`];
  if (input.category) lines.push(`Category: ${input.category}`);
  if (input.vendor) lines.push(`Vendor: ${input.vendor}`);
  if (typeof input.amountRupees === 'number' && input.amountRupees > 0) {
    lines.push(`Amount: Rs ${Math.round(input.amountRupees * 100) / 100}`);
  }
  lines.push(`Deadline: ${input.deadlineIso || 'not stated'}`);
  if (input.whyItMatters) lines.push(`Why it matters: ${input.whyItMatters}`);
  const steps = (input.steps ?? []).filter((s) => s.trim()).slice(0, 6);
  if (steps.length > 0) {
    lines.push(`Next steps: ${steps.map((s, i) => `${i + 1}) ${s}`).join(' ')}`);
  }
  return lines.join('\n');
}

/**
 * Server-side client for Sarvam Prism through the Decisions API
 * (`POST /v2/systemone`). Returns calibrated typed answers only — no text
 * generation or parsing.
 */
export class SarvamPrismClient implements PrismClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #model: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: SarvamPrismClientOptions) {
    this.#apiKey = options.apiKey.trim();
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#model = options.model?.trim() || DEFAULT_PRISM_MODEL;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  get configured(): boolean {
    return this.#apiKey.length > 0;
  }

  async decide(request: PrismDecisionRequest): Promise<Record<string, unknown>> {
    if (!this.configured) {
      throw new SarvamError('No Sarvam API key configured.', {
        status: 401,
        hint: 'Add SARVAM_API_KEY to .env and restart the server.',
        retryable: false,
      });
    }
    const body = JSON.stringify({
      model: request.model?.trim() || this.#model,
      state: request.state,
      questions: request.questions,
    });

    let lastError: SarvamError | undefined;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      let response: Response;
      try {
        response = await this.#fetch(`${this.#baseUrl}/v2/systemone`, {
          method: 'POST',
          headers: {
            'api-subscription-key': this.#apiKey,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body,
          signal: makeSignal(this.#timeoutMs, request.signal),
        });
      } catch (err) {
        const netErr = networkErrorFrom(err, request.signal);
        lastError = netErr;
        if (!request.signal?.aborted && attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, undefined));
          continue;
        }
        throw netErr;
      }

      const { data, raw } = await parseJsonSafe(response);
      if (!response.ok) {
        const httpErr = httpErrorFromResponse(response, data, raw, this.#maxRetries, attempt);
        lastError = httpErr;
        if (httpErr.retryable && attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, httpErr.retryAfter));
          continue;
        }
        throw httpErr;
      }

      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new SarvamError('Sarvam Prism returned an unexpected response.', {
          status: 502,
          retryable: false,
        });
      }
      const record = data as Record<string, unknown>;
      const answers = record.answers;
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
        throw new SarvamError('Sarvam Prism returned no answers.', {
          status: 502,
          retryable: false,
        });
      }
      return {
        model: typeof record.model === 'string' ? record.model : this.#model,
        answers: answers as Record<string, unknown>,
      };
    }
    throw lastError ?? new SarvamError('Sarvam Prism failed.', { status: 502, retryable: false });
  }

  async triage(input: PrismTriageInput): Promise<TaskTriage> {
    const result = await this.decide({
      state: buildState(input),
      questions: {
        priority: {
          type: 'choice',
          instructions: 'When should the user handle this task?',
          criteria: {
            now: 'Must be done immediately, with a deadline within a few hours or already urgent.',
            today: 'Should be done today or has a deadline within 24 hours.',
            this_week: 'Can be done within the next few days without much penalty.',
            later: 'No near deadline; can wait comfortably for a week or more.',
          },
        },
        quick_win: {
          type: 'noul',
          instructions:
            'Can this task be finished in one short sitting of about 15 minutes or less?',
        },
        put_off_risk: {
          type: 'score',
          instructions:
            'How likely is the user to keep putting this task off, given its friction and deadline pressure?',
          criteria: RISK_CRITERIA,
        },
      },
    });

    const answers = result.answers as Record<string, Record<string, unknown>>;
    const priorityAnswer = answers.priority;
    const quickAnswer = answers.quick_win;
    const riskAnswer = answers.put_off_risk;
    if (!priorityAnswer || !quickAnswer || !riskAnswer) {
      throw new SarvamError('Sarvam Prism returned incomplete answers.', {
        status: 502,
        retryable: false,
      });
    }

    const priority = isPriority(priorityAnswer.choice) ? priorityAnswer.choice : 'today';
    const riskCriteria = RISK_CRITERIA;
    const rawScore = typeof riskAnswer.score === 'number' && Number.isFinite(riskAnswer.score)
      ? riskAnswer.score
      : 0;
    const maxScore = Math.max(1, riskCriteria.length - 1);
    const putoffScore = Math.max(0, Math.min(maxScore, rawScore));
    const legend = riskAnswer.legend;
    const rounded = Math.round(putoffScore);
    const labelFromLegend =
      legend && typeof legend === 'object' && !Array.isArray(legend)
        ? (legend as Record<string, unknown>)[String(rounded)]
        : undefined;
    const putoffLabel =
      typeof labelFromLegend === 'string' ? labelFromLegend : riskCriteria[rounded] ?? '';

    return {
      priority,
      priorityConfidence: clamp01(priorityAnswer.confidence),
      quickWin: clamp01(quickAnswer.noul) >= 0.5,
      quickWinProbability: clamp01(quickAnswer.noul),
      putoffRisk: putoffScore / maxScore,
      putoffScore,
      putoffLabel,
      model: typeof result.model === 'string' ? result.model : this.#model,
    };
  }
}
