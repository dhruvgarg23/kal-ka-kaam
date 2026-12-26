import { SarvamError } from './client.ts';
export { SarvamError };
import { DEFAULT_STT_MODEL } from '../config.ts';
import {
  blobFromBytes,
  defaultSleep,
  httpErrorFromResponse,
  makeSignal,
  networkErrorFrom,
  parseJsonSafe,
  retryDelayMs,
} from './http.ts';

export interface SpeechResult {
  transcript: string;
  languageCode: string | null;
  languageProbability: number | null;
  requestId?: string;
}

export interface TranscribeOptions {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  languageCode?: string;
  signal?: AbortSignal;
}

export interface SpeechClient {
  readonly configured: boolean;
  transcribe(options: TranscribeOptions): Promise<SpeechResult>;
}

export interface SarvamSpeechClientOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_SPEECH_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;

/**
 * Server-side client for Sarvam Saaras v4 speech-to-text.
 * One request handles up to 30 seconds of audio; longer audio is not chunked.
 */
export class SarvamSpeechClient implements SpeechClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: SarvamSpeechClientOptions) {
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl ?? 'https://api.sarvam.ai').replace(/\/+$/, '');
    this.model = options.model?.trim() || DEFAULT_STT_MODEL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SPEECH_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.sleep = options.sleep ?? defaultSleep;
  }

  get configured(): boolean {
    return this.apiKey.length > 0;
  }

  async transcribe(options: TranscribeOptions): Promise<SpeechResult> {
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
        await this.sleep(retryDelayMs(attempt, err.retryAfter));
      }
    }
    throw lastError ?? new SarvamError('Sarvam speech-to-text failed.', { status: 500 });
  }

  private buildForm(options: TranscribeOptions): FormData {
    const form = new FormData();
    form.append('file', blobFromBytes(options.bytes, options.mimeType), options.filename);
    form.append('model', this.model);
    form.append('mode', 'transcribe');
    form.append('language_code', options.languageCode ?? 'unknown');
    return form;
  }

  private async requestOnce(options: TranscribeOptions, attempt: number): Promise<SpeechResult> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/speech-to-text`, {
        method: 'POST',
        headers: {
          'api-subscription-key': this.apiKey,
          accept: 'application/json',
        },
        body: this.buildForm(options),
        signal: makeSignal(this.timeoutMs, options.signal),
      });
    } catch (err) {
      throw networkErrorFrom(err, options.signal);
    }

    const { data, raw } = await parseJsonSafe(response);
    if (!response.ok) {
      throw httpErrorFromResponse(response, data, raw, this.maxRetries, attempt);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new SarvamError('Sarvam speech-to-text returned a non-JSON response.', {
        status: 502,
        hint: 'Retry the request. If it keeps happening, check the Sarvam status page.',
      });
    }

    const record = data as Record<string, unknown>;
    const transcript = typeof record.transcript === 'string' ? record.transcript.trim() : '';
    if (!transcript) {
      throw new SarvamError('Sarvam speech-to-text returned an empty transcript.', {
        status: 502,
        hint: 'Try a clearer or louder voice note.',
        retryable: false,
      });
    }

    const languageCode = typeof record.language_code === 'string' ? record.language_code : null;
    const languageProbability =
      typeof record.language_probability === 'number' && Number.isFinite(record.language_probability)
        ? record.language_probability
        : null;
    const requestId =
      response.headers.get('x-request-id') ??
      (typeof record.request_id === 'string' ? record.request_id : undefined);

    return {
      transcript,
      languageCode,
      languageProbability,
      ...(requestId ? { requestId } : {}),
    };
  }
}
