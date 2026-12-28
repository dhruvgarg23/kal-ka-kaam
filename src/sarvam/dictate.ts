import { LANGUAGES } from '../config.ts';
import { SarvamError } from './client.ts';
import {
  blobFromBytes,
  defaultSleep,
  httpErrorFromResponse,
  makeSignal,
  networkErrorFrom,
  parseJsonSafe,
  retryDelayMs,
} from './http.ts';

export type DictateMode = 'codemix' | 'transcribe' | 'translit' | 'verbatim';

export interface DictateOptions {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  mode?: DictateMode;
  /** Omit for automatic language detection. */
  languageCode?: string;
  signal?: AbortSignal;
}

export interface DictateResult {
  /** Finished text: punctuation, fillers removed, digits normalised. */
  text: string;
  /** Raw speech-recognition transcript. */
  transcript: string;
  languageCode: string | null;
  degraded: boolean;
  requestId?: string;
}

export interface DictateClient {
  readonly configured: boolean;
  dictate(options: DictateOptions): Promise<DictateResult>;
}

export interface SarvamDictateClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** Optional Dictate model override; omitted unless explicitly configured. */
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_BASE_URL = 'https://api.sarvam.ai';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;

/** Map provider language codes (notably Odia `or-IN`) into Smaran's codes. */
export function mapDictateLanguage(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  const mapped = trimmed === 'or-IN' ? 'od-IN' : trimmed;
  return (LANGUAGES as readonly string[]).includes(mapped) ? mapped : null;
}

/**
 * Server-side client for Sarvam Dictate (`POST /v2/dictate`), used as the
 * primary voice-note transcription path with Saaras v4 as fallback.
 */
export class SarvamDictateClient implements DictateClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #model: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: SarvamDictateClientOptions) {
    this.#apiKey = options.apiKey.trim();
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#model = options.model?.trim() ?? '';
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  get configured(): boolean {
    return this.#apiKey.length > 0;
  }

  async dictate(options: DictateOptions): Promise<DictateResult> {
    if (!this.configured) {
      throw new SarvamError('No Sarvam API key configured.', {
        status: 401,
        hint: 'Add SARVAM_API_KEY to .env and restart the server.',
        retryable: false,
      });
    }

    let lastError: SarvamError | undefined;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      try {
        return await this.#requestOnce(options, attempt);
      } catch (err) {
        if (!(err instanceof SarvamError)) throw err;
        lastError = err;
        if (!err.retryable || attempt === this.#maxRetries) throw err;
        await this.#sleep(retryDelayMs(attempt, err.retryAfter));
      }
    }
    throw lastError ?? new SarvamError('Sarvam Dictate failed.', { status: 502, retryable: false });
  }

  #buildForm(options: DictateOptions): FormData {
    const form = new FormData();
    form.append('file', blobFromBytes(options.bytes, options.mimeType), options.filename);
    form.append('mode', options.mode ?? 'codemix');
    if (options.languageCode?.trim()) form.append('language_code', options.languageCode.trim());
    if (this.#model) form.append('model', this.#model);
    return form;
  }

  async #requestOnce(options: DictateOptions, attempt: number): Promise<DictateResult> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/v2/dictate`, {
        method: 'POST',
        headers: {
          'api-subscription-key': this.#apiKey,
          accept: 'application/json',
        },
        body: this.#buildForm(options),
        signal: makeSignal(this.#timeoutMs, options.signal),
      });
    } catch (err) {
      throw networkErrorFrom(err, options.signal);
    }

    const { data, raw } = await parseJsonSafe(response);
    if (!response.ok) {
      const httpErr = httpErrorFromResponse(response, data, raw, this.#maxRetries, attempt);
      if (response.status === 422 && !httpErr.hint) {
        httpErr.hint = 'Check the audio clip (up to 30 seconds) and try recording again.';
      }
      throw httpErr;
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new SarvamError('Sarvam Dictate returned an unexpected response.', {
        status: 502,
        retryable: false,
      });
    }

    const record = data as Record<string, unknown>;
    const rawTranscript = typeof record.transcript === 'string' ? record.transcript.trim() : '';
    const finishedText = typeof record.text === 'string' ? record.text.trim() : '';
    const text = finishedText || rawTranscript;
    const transcript = rawTranscript || finishedText;
    if (!text || !transcript) {
      throw new SarvamError('No speech was found in the voice note.', {
        status: 422,
        hint: 'Try recording again in a quieter place.',
        retryable: false,
      });
    }

    const headerId = response.headers.get('x-request-id');
    const bodyId = typeof record.request_id === 'string' ? record.request_id : undefined;
    const requestId = headerId ?? bodyId;
    return {
      text,
      transcript,
      languageCode: mapDictateLanguage(record.language_code),
      degraded: record.degraded !== null && record.degraded !== undefined,
      ...(requestId ? { requestId } : {}),
    };
  }
}
