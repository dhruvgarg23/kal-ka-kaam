export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type ResponseFormat =
  | { type: 'json_schema'; name: string; schema: Record<string, unknown> }
  | { type: 'json_object' };

export type ReasoningEffort = 'low' | 'medium' | 'high' | null;

export interface ChatOptions {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  responseFormat?: ResponseFormat;
  signal?: AbortSignal;
}

export interface ChatResult {
  content: string;
  requestId?: string;
  model?: string;
  usage?: Record<string, unknown>;
}

export interface ChatClient {
  readonly configured: boolean;
  chat(options: ChatOptions): Promise<ChatResult>;
}

export interface SarvamErrorInit {
  status: number;
  hint?: string;
  requestId?: string;
  retryAfter?: string;
  retryable?: boolean;
}

export class SarvamError extends Error {
  status: number;
  hint?: string;
  requestId?: string;
  retryAfter?: string;
  retryable: boolean;

  constructor(message: string, init: SarvamErrorInit) {
    super(message);
    this.name = 'SarvamError';
    this.status = init.status;
    if (init.hint !== undefined) this.hint = init.hint;
    if (init.requestId !== undefined) this.requestId = init.requestId;
    if (init.retryAfter !== undefined) this.retryAfter = init.retryAfter;
    this.retryable = init.retryable ?? false;
  }
}

export interface SarvamClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_BACKOFF_MS = 8_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessageFromBody(data: unknown, raw: string): string {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    const err = record.error;
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (err && typeof err === 'object') {
      const nested = err as Record<string, unknown>;
      const msg = nested.message ?? nested.detail ?? nested.msg;
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    }
    const detail = record.detail ?? record.message;
    if (typeof detail === 'string' && detail.trim()) return detail.trim();
    if (Array.isArray(detail)) {
      const joined = detail
        .map((d) => (typeof d === 'string' ? d : typeof d === 'object' && d ? String((d as { msg?: unknown }).msg ?? '') : ''))
        .filter(Boolean)
        .join('; ');
      if (joined) return joined;
    }
  }
  const text = raw.trim();
  return text ? text.slice(0, 400) : '';
}

function hintFor(status: number): string | undefined {
  switch (status) {
    case 400:
      return 'Sarvam rejected the request. Check the model name and request body.';
    case 401:
    case 403:
      return 'The Sarvam API key is missing or invalid. Check SARVAM_API_KEY in .env.';
    case 402:
      return 'Sarvam credits are exhausted. Top up on Indus and try again.';
    case 429:
      return 'Sarvam rate limit reached. Wait a moment and retry.';
    case 503:
    case 504:
      return 'Sarvam is busy right now. Retrying shortly usually works.';
    default:
      return status >= 500 ? 'Sarvam had a server problem. Retry shortly.' : undefined;
  }
}

function retryDelayMs(attempt: number, retryAfter: string | undefined): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_BACKOFF_MS, Math.round(seconds * 1000));
    }
    const dateMs = Date.parse(retryAfter);
    if (!Number.isNaN(dateMs)) return Math.min(MAX_BACKOFF_MS, Math.max(0, dateMs - Date.now()));
  }
  return Math.min(MAX_BACKOFF_MS, 400 * 2 ** attempt);
}

function buildBody(options: ChatOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    reasoning_effort: options.reasoningEffort ?? null,
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  body.max_tokens = options.maxTokens ?? 2048;
  if (options.responseFormat?.type === 'json_schema') {
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: options.responseFormat.name,
        strict: true,
        schema: options.responseFormat.schema,
      },
    };
  } else if (options.responseFormat?.type === 'json_object') {
    body.response_format = { type: 'json_object' };
  }
  return body;
}

/**
 * Thin server-side client for the Sarvam chat (Token Factory) API.
 * Day 1 covers only chat planning; document, speech and translation adapters land later.
 */
export class SarvamClient implements ChatClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: SarvamClientOptions) {
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl ?? 'https://api.sarvam.ai').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.sleep = options.sleep ?? defaultSleep;
  }

  get configured(): boolean {
    return this.apiKey.length > 0;
  }

  async chat(options: ChatOptions): Promise<ChatResult> {
    if (!this.configured) {
      throw new SarvamError('No Sarvam API key configured.', {
        status: 401,
        hint: 'Add SARVAM_API_KEY to .env and restart the server.',
      });
    }

    let lastError: SarvamError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await this.requestOnce(options, attempt);
      } catch (err) {
        if (!(err instanceof SarvamError)) throw err;
        lastError = err;
        if (!err.retryable || attempt === this.maxRetries) throw err;
        const delay = retryDelayMs(attempt, err.retryAfter);
        await this.sleep(delay);
      }
    }
    throw lastError ?? new SarvamError('Sarvam request failed.', { status: 500 });
  }

  private async requestOnce(options: ChatOptions, attempt: number): Promise<ChatResult> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v2/chat/completions`, {
        method: 'POST',
        headers: {
          'api-subscription-key': this.apiKey,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(buildBody(options)),
        signal,
      });
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new SarvamError(
        isTimeout ? 'Sarvam did not respond in time.' : 'Could not reach Sarvam.',
        {
          status: isTimeout ? 504 : 502,
          hint: isTimeout
            ? 'The model took too long. Retrying or sending a shorter input usually helps.'
            : 'Check this machine’s internet connection and DNS, then retry.',
          retryable: true,
        },
      );
    }

    const raw = await response.text();
    let data: unknown = null;
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }

    if (!response.ok) {
      const requestId = response.headers.get('x-request-id') ?? undefined;
      const retryAfter = response.headers.get('retry-after') ?? undefined;
      const message =
        errorMessageFromBody(data, raw) || `Sarvam returned HTTP ${response.status}.`;
      const retryable = response.status === 429 || response.status >= 500;
      throw new SarvamError(message, {
        status: response.status,
        ...(hintFor(response.status) ? { hint: hintFor(response.status) as string } : {}),
        ...(requestId ? { requestId } : {}),
        ...(retryAfter ? { retryAfter } : {}),
        retryable: retryable && attempt < this.maxRetries,
      });
    }

    if (!data || typeof data !== 'object') {
      throw new SarvamError('Sarvam returned a non-JSON response.', {
        status: 502,
        hint: 'Retry the request. If it keeps happening, check the Sarvam status page.',
      });
    }

    const record = data as {
      id?: string;
      model?: string;
      usage?: Record<string, unknown>;
      choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>;
    };
    const choice = record.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new SarvamError('Sarvam returned an empty response.', {
        status: 502,
        hint: `The model stopped with finish_reason "${choice?.finish_reason ?? 'unknown'}". Retrying usually fixes this.`,
        retryable: false,
      });
    }

    const requestId = response.headers.get('x-request-id') ?? undefined;
    return {
      content,
      ...(requestId ?? record.id ? { requestId: requestId ?? record.id } : {}),
      ...(record.model ? { model: record.model } : {}),
      ...(record.usage ? { usage: record.usage } : {}),
    };
  }
}

/** Pull the first JSON object out of a model reply, tolerating code fences and stray prose. */
export function extractJson(text: string): unknown {
  let trimmed = text.trim();
  if (trimmed.startsWith('```')) {
    trimmed = trimmed.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '').trim();
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  const candidate = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  return JSON.parse(candidate);
}
