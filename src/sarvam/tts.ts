import { LANGUAGES } from '../config.ts';
import { SarvamError } from './client.ts';
import {
  defaultSleep,
  httpErrorFromResponse,
  makeSignal,
  networkErrorFrom,
  parseJsonSafe,
  retryDelayMs,
} from './http.ts';

export const TTS_MAX_CHARS = 500;
export const TTS_SAMPLE_RATE = 22050;
export const TTS_OUTPUT_CODEC = 'wav';
export const TTS_MIME_TYPE = 'audio/wav';

export interface TtsSynthesizeOptions {
  text: string;
  languageCode: string;
  speaker?: string;
  signal?: AbortSignal;
}

export interface TtsResult {
  audio: Uint8Array;
  mimeType: string;
  speaker: string;
  requestId?: string;
}

export interface TtsClient {
  readonly configured: boolean;
  /** Stable model identifier used in cache keys; never exposed to clients. */
  readonly modelKey?: string;
  /** Resolve the speaker/voice that would be used for a language (empty string if none). */
  resolveSpeaker(languageCode: string, override?: string): string;
  synthesize(options: TtsSynthesizeOptions): Promise<TtsResult>;
}

export interface SarvamTtsClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** TTS model enabled for this Sarvam account. Comes from env; never hardcoded. */
  model?: string;
  /** Default speaker/voice. */
  speaker?: string;
  /** Optional per-language speaker overrides, e.g. { 'hi-IN': 'voice-id' }. */
  voices?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_BASE_URL = 'https://api.sarvam.ai';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;

function cleanVoices(voices: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!voices) return out;
  for (const [language, speaker] of Object.entries(voices)) {
    if (typeof speaker === 'string' && speaker.trim()) out[language] = speaker.trim();
  }
  return out;
}

/**
 * Server-side client for Sarvam's latest TTS model.
 * The model and voice are configured through env (SARVAM_TTS_MODEL,
 * SARVAM_TTS_SPEAKER / SARVAM_TTS_VOICES) and are never hardcoded here.
 */
export class SarvamTtsClient implements TtsClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #model: string;
  readonly #speaker: string;
  readonly #voices: Record<string, string>;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: SarvamTtsClientOptions) {
    this.#apiKey = options.apiKey.trim();
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#model = options.model?.trim() ?? '';
    this.#speaker = options.speaker?.trim() ?? '';
    this.#voices = cleanVoices(options.voices);
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  get configured(): boolean {
    return (
      this.#apiKey.length > 0 &&
      this.#model.length > 0 &&
      (this.#speaker.length > 0 || Object.keys(this.#voices).length > 0)
    );
  }

  get modelKey(): string {
    return this.#model;
  }

  resolveSpeaker(languageCode: string, override?: string): string {
    const explicit = override?.trim();
    if (explicit) return explicit;
    const byLanguage = this.#voices[languageCode]?.trim();
    if (byLanguage) return byLanguage;
    return this.#speaker;
  }

  async synthesize(options: TtsSynthesizeOptions): Promise<TtsResult> {
    if (!this.configured) {
      throw new SarvamError('Voice nudges are not configured.', {
        status: 503,
        hint: 'Set SARVAM_TTS_MODEL and SARVAM_TTS_SPEAKER to the TTS model and voice enabled for your Sarvam account.',
        retryable: false,
      });
    }

    const text = options.text.trim();
    if (!text) {
      throw new SarvamError('Nudge script is empty.', { status: 400, retryable: false });
    }
    if ([...text].length > TTS_MAX_CHARS) {
      throw new SarvamError('Nudge script is too long.', {
        status: 400,
        hint: `Keep the nudge script under ${TTS_MAX_CHARS} characters.`,
        retryable: false,
      });
    }
    if (!(LANGUAGES as readonly string[]).includes(options.languageCode)) {
      throw new SarvamError('Unsupported language for voice nudges.', {
        status: 400,
        retryable: false,
      });
    }

    const speaker = this.resolveSpeaker(options.languageCode, options.speaker);
    if (!speaker) {
      throw new SarvamError('No voice configured for this language.', {
        status: 503,
        hint: 'Set SARVAM_TTS_SPEAKER or SARVAM_TTS_VOICES to enable voice nudges.',
        retryable: false,
      });
    }

    const body = JSON.stringify({
      text,
      language_code: options.languageCode,
      model: this.#model,
      speaker,
      pace: 1,
      pitch: 0,
      loudness: 1,
      speech_sample_rate: TTS_SAMPLE_RATE,
      output_audio_codec: TTS_OUTPUT_CODEC,
    });

    let lastError: SarvamError | null = null;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      let response: Response;
      try {
        response = await this.#fetch(`${this.#baseUrl}/text-to-speech`, {
          method: 'POST',
          headers: {
            'api-subscription-key': this.#apiKey,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body,
          signal: makeSignal(this.#timeoutMs, options.signal),
        });
      } catch (err) {
        const netError = networkErrorFrom(err, options.signal);
        lastError = netError;
        if (!options.signal?.aborted && attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, undefined));
          continue;
        }
        throw netError;
      }

      const { data, raw } = await parseJsonSafe(response);
      if (!response.ok) {
        const httpErr = httpErrorFromResponse(response, data, raw, this.#maxRetries, attempt);
        if (response.status === 422 && !httpErr.hint) {
          httpErr.hint =
            'The TTS model or voice was rejected. Check SARVAM_TTS_MODEL and SARVAM_TTS_SPEAKER.';
        }
        lastError = httpErr;
        if (httpErr.retryable) {
          await this.#sleep(retryDelayMs(attempt, httpErr.retryAfter));
          continue;
        }
        throw httpErr;
      }

      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new SarvamError('Sarvam TTS returned an unexpected response.', {
          status: 502,
          retryable: false,
        });
      }
      const record = data as Record<string, unknown>;
      const audios = record.audios;
      const first = Array.isArray(audios) && typeof audios[0] === 'string' ? audios[0] : '';
      if (!first) {
        throw new SarvamError('Sarvam TTS returned no audio.', {
          status: 502,
          hint: 'Try generating the nudge again in a moment.',
          retryable: false,
        });
      }
      const audio = new Uint8Array(Buffer.from(first, 'base64'));
      if (audio.byteLength === 0) {
        throw new SarvamError('Sarvam TTS returned empty audio.', {
          status: 502,
          hint: 'Try generating the nudge again in a moment.',
          retryable: false,
        });
      }
      const headerId = response.headers.get('x-request-id');
      const bodyId = typeof record.request_id === 'string' ? record.request_id : undefined;
      const requestId = headerId ?? bodyId;
      return {
        audio,
        mimeType: TTS_MIME_TYPE,
        speaker,
        ...(requestId ? { requestId } : {}),
      };
    }

    throw lastError ?? new SarvamError('Voice nudge generation failed.', { status: 502 });
  }
}
