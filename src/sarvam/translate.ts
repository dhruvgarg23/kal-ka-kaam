import { DEFAULT_TRANSLATE_MODEL, type LanguageCode } from '../config.ts';
import { SarvamError } from './client.ts';
import {
  defaultSleep,
  httpErrorFromResponse,
  makeSignal,
  networkErrorFrom,
  parseJsonSafe,
  retryDelayMs,
} from './http.ts';

export interface TranslateRequest {
  text: string;
  targetLanguage: LanguageCode;
  sourceLanguage?: LanguageCode | 'auto';
  mode?: 'formal' | 'modern-colloquial' | 'classic-colloquial' | 'code-mixed';
  signal?: AbortSignal;
}

export interface TranslateResult {
  translatedText: string;
  sourceLanguage: string | null;
  requestId?: string;
}

export interface TranslateClient {
  readonly configured: boolean;
  translate(request: TranslateRequest): Promise<TranslateResult>;
}

export interface SarvamTranslateOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_BASE_URL = 'https://api.sarvam.ai';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_INPUT_CHARS = 950;

function splitTextForTranslate(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_INPUT_CHARS) return [trimmed];
  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > MAX_INPUT_CHARS) {
    let splitAt = remaining.lastIndexOf('\n', MAX_INPUT_CHARS);
    if (splitAt < MAX_INPUT_CHARS / 2) splitAt = remaining.lastIndexOf('. ', MAX_INPUT_CHARS);
    if (splitAt < MAX_INPUT_CHARS / 2) splitAt = remaining.lastIndexOf(' ', MAX_INPUT_CHARS);
    if (splitAt < 1) splitAt = MAX_INPUT_CHARS;
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export class SarvamTranslateClient implements TranslateClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #model: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: SarvamTranslateOptions) {
    this.#apiKey = options.apiKey.trim();
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#model = options.model?.trim() || DEFAULT_TRANSLATE_MODEL;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  get configured(): boolean {
    return this.#apiKey.length > 0;
  }

  async translate(request: TranslateRequest): Promise<TranslateResult> {
    if (!request.text || !request.text.trim()) {
      return { translatedText: '', sourceLanguage: null };
    }
    if (!this.configured) {
      throw new SarvamError('SARVAM_API_KEY is not configured.', {
        status: 401,
        hint: 'Add SARVAM_API_KEY to .env and restart the server.',
        retryable: false,
      });
    }

    const chunks = splitTextForTranslate(request.text);
    const translatedParts: string[] = [];
    let sourceLanguage: string | null = null;
    let requestId: string | undefined;

    for (const chunk of chunks) {
      const part = await this.#translateChunk({ ...request, text: chunk });
      translatedParts.push(part.translatedText);
      if (!sourceLanguage && part.sourceLanguage) sourceLanguage = part.sourceLanguage;
      if (!requestId && part.requestId) requestId = part.requestId;
    }

    return {
      translatedText: translatedParts.join('\n').trim(),
      sourceLanguage,
      ...(requestId ? { requestId } : {}),
    };
  }

  async #translateChunk(request: TranslateRequest): Promise<TranslateResult> {
    const body = JSON.stringify({
      input: request.text,
      source_language_code: request.sourceLanguage ?? 'auto',
      target_language_code: request.targetLanguage,
      model: this.#model,
      mode: request.mode ?? 'modern-colloquial',
    });

    let lastError: SarvamError | null = null;

    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      let response: Response;
      try {
        response = await this.#fetch(`${this.#baseUrl}/translate`, {
          method: 'POST',
          headers: {
            'api-subscription-key': this.#apiKey,
            'content-type': 'application/json',
          },
          body,
          signal: makeSignal(this.#timeoutMs, request.signal),
        });
      } catch (err) {
        const netError = networkErrorFrom(err, request.signal);
        lastError = netError;
        if (!request.signal?.aborted && attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, undefined));
          continue;
        }
        throw netError;
      }

      const { data, raw } = await parseJsonSafe(response);
      if (!response.ok) {
        const httpErr = httpErrorFromResponse(response, data, raw, this.#maxRetries, attempt);
        lastError = httpErr;
        if (httpErr.retryable) {
          await this.#sleep(retryDelayMs(attempt, httpErr.retryAfter));
          continue;
        }
        throw httpErr;
      }

      if (!data || typeof data !== 'object') {
        throw new SarvamError('Sarvam Translate returned an unexpected response.', {
          status: 502,
          retryable: false,
        });
      }
      const record = data as Record<string, unknown>;
      const translatedText = typeof record.translated_text === 'string' ? record.translated_text : '';
      if (!translatedText.trim()) {
        throw new SarvamError('Sarvam Translate returned empty text.', {
          status: 502,
          retryable: false,
        });
      }
      const headerId = response.headers.get('x-request-id');
      const bodyId = typeof record.request_id === 'string' ? record.request_id : undefined;
      const requestId = headerId ?? bodyId;
      return {
        translatedText,
        sourceLanguage: typeof record.source_language_code === 'string' ? record.source_language_code : null,
        ...(requestId ? { requestId } : {}),
      };
    }

    throw lastError ?? new SarvamError('Translation failed.', { status: 502, retryable: false });
  }
}
