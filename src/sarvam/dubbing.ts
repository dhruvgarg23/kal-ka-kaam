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

export interface DubbingCreateInput {
  sourceLanguage: string;
  targetLanguage: string;
  filename?: string;
}

export interface DubbingCreatedJob {
  jobId: string;
  uploadUrl: string;
  processingStarted: boolean;
}

export interface DubbingLiveStatus {
  jobId: string;
  status: string;
  progress: number;
  currentStepLabel: string | null;
  errorMessage: string | null;
}

export interface DubbingExportEntry {
  id: string;
  targetLanguage: string;
  exportType: string;
  status: string;
  isStale: boolean;
  downloadUrl: string | null;
}

export interface DubbingClient {
  readonly configured: boolean;
  createJob(input: DubbingCreateInput): Promise<DubbingCreatedJob>;
  uploadMedia(uploadUrl: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  startJob(jobId: string): Promise<void>;
  getLiveStatus(jobId: string): Promise<DubbingLiveStatus>;
  getExportStatus(jobId: string, limit?: number): Promise<DubbingExportEntry[]>;
  downloadExport(url: string): Promise<{ bytes: Uint8Array; mimeType: string }>;
}

export interface SarvamDubbingClientOptions {
  apiKey: string;
  /** Base URL for `api.sarvam.ai`; `/dubbing` is appended unless the URL already ends with it. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_BASE_URL = 'https://api.sarvam.ai';
const DEFAULT_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;

/** Smaran uses `od-IN`; Sarvam's Content Studio Dubbing API uses `or-IN` for Odia. */
export function toDubbingLanguage(code: string): string {
  return code === 'od-IN' ? 'or-IN' : code;
}

export function fromDubbingLanguage(code: string): string {
  return code === 'or-IN' ? 'od-IN' : code;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Server-side client for the Sarvam Content Studio Dubbing API (the API behind
 * the Dubbing workspace in Content Studio): create → upload → start → poll →
 * download exported audio.
 */
export class SarvamDubbingClient implements DubbingClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: SarvamDubbingClientOptions) {
    this.#apiKey = options.apiKey.trim();
    const base = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#baseUrl = base.endsWith('/dubbing') ? base : `${base}/dubbing`;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  get configured(): boolean {
    return this.#apiKey.length > 0;
  }

  async #request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (!this.configured) {
      throw new SarvamError('No Sarvam API key configured.', {
        status: 401,
        hint: 'Add SARVAM_API_KEY to .env and restart the server.',
        retryable: false,
      });
    }
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    let lastError: SarvamError | undefined;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      let response: Response;
      try {
        response = await this.#fetch(`${this.#baseUrl}${path}`, {
          method,
          headers: {
            'api-subscription-key': this.#apiKey,
            accept: 'application/json',
            ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(payload !== undefined ? { body: payload } : {}),
          signal: makeSignal(this.#timeoutMs, signal),
        });
      } catch (err) {
        const netErr = networkErrorFrom(err, signal);
        lastError = netErr;
        if (!signal?.aborted && attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, undefined));
          continue;
        }
        throw netErr;
      }

      const { data, raw } = await parseJsonSafe(response);
      if (!response.ok) {
        const httpErr = httpErrorFromResponse(response, data, raw, this.#maxRetries, attempt);
        if (response.status === 400 && !httpErr.hint) {
          httpErr.hint = 'Check the source/target languages and audio file.';
        }
        lastError = httpErr;
        if (httpErr.retryable && attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, httpErr.retryAfter));
          continue;
        }
        throw httpErr;
      }

      const record = asRecord(data);
      if (!record) {
        throw new SarvamError('Sarvam Dubbing returned an unexpected response.', {
          status: 502,
          retryable: false,
        });
      }
      return record;
    }
    throw lastError ?? new SarvamError('Sarvam Dubbing failed.', { status: 502, retryable: false });
  }

  async createJob(input: DubbingCreateInput): Promise<DubbingCreatedJob> {
    const source = toDubbingLanguage(input.sourceLanguage);
    const target = toDubbingLanguage(input.targetLanguage);
    if (!(LANGUAGES as readonly string[]).includes(input.sourceLanguage)) {
      throw new SarvamError('Unsupported source language for dubbing.', { status: 400, retryable: false });
    }
    if (!(LANGUAGES as readonly string[]).includes(input.targetLanguage)) {
      throw new SarvamError('Unsupported target language for dubbing.', { status: 400, retryable: false });
    }
    if (source === target) {
      throw new SarvamError('Source and target languages must differ.', { status: 400, retryable: false });
    }

    const body: Record<string, unknown> = {
      src_lang: source,
      target_langs: [target],
      export_options: ['audio'],
      voice_cloning: true,
      num_speakers: 1,
      editor_flow: false,
    };
    if (input.filename?.trim()) body.job_name = input.filename.trim().slice(0, 120);

    const record = await this.#request('POST', '/jobs', body);
    const data = asRecord(record.data);
    const jobId = typeof data?.job_id === 'string' ? data.job_id : '';
    const uploadUrl = typeof data?.upload_url === 'string' ? data.upload_url : '';
    if (!jobId) {
      throw new SarvamError('Sarvam Dubbing did not return a job id.', {
        status: 502,
        retryable: false,
      });
    }
    if (!uploadUrl) {
      throw new SarvamError('Sarvam Dubbing did not return an upload URL.', {
        status: 502,
        retryable: false,
      });
    }
    return {
      jobId,
      uploadUrl,
      processingStarted: data?.processing_started === true,
    };
  }

  async uploadMedia(uploadUrl: string, bytes: Uint8Array, mimeType: string): Promise<void> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    let response: Response;
    try {
      // Upload goes straight to signed storage — never send the Sarvam API key here.
      response = await this.#fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': mimeType || 'application/octet-stream',
          'x-ms-blob-type': 'BlockBlob',
        },
        body: copy,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
    } catch (err) {
      throw networkErrorFrom(err);
    }
    if (!response.ok) {
      const { data, raw } = await parseJsonSafe(response);
      throw httpErrorFromResponse(response, data, raw, 0, 0);
    }
  }

  async startJob(jobId: string): Promise<void> {
    const record = await this.#request('POST', `/jobs/${encodeURIComponent(jobId)}/start`, {});
    if (record.status === 'error') {
      throw new SarvamError('Sarvam Dubbing could not start the job.', {
        status: 502,
        retryable: false,
      });
    }
  }

  async getLiveStatus(jobId: string): Promise<DubbingLiveStatus> {
    const record = await this.#request('GET', `/jobs/${encodeURIComponent(jobId)}/live-status`);
    const data = asRecord(record.data) ?? record;
    const status = typeof data.status === 'string' ? data.status : '';
    if (!status) {
      throw new SarvamError('Sarvam Dubbing returned no job status.', {
        status: 502,
        retryable: false,
      });
    }
    const rawProgress = typeof data.progress === 'number' ? data.progress : Number(data.progress);
    const progress = Number.isFinite(rawProgress) ? Math.max(0, Math.min(100, rawProgress)) : 0;
    const step =
      typeof data.current_step_label === 'string' && data.current_step_label.trim()
        ? data.current_step_label.trim()
        : null;
    const error =
      typeof data.error_message === 'string' && data.error_message.trim()
        ? data.error_message.trim()
        : null;
    return {
      jobId: typeof data.job_id === 'string' ? data.job_id : jobId,
      status,
      progress,
      currentStepLabel: step,
      errorMessage: error,
    };
  }

  async getExportStatus(jobId: string, limit = 20): Promise<DubbingExportEntry[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const record = await this.#request(
      'GET',
      `/jobs/${encodeURIComponent(jobId)}/export-status?limit=${safeLimit}`,
    );
    const data = asRecord(record.data);
    const entries = data?.exports;
    if (entries === undefined || entries === null) return [];
    if (!Array.isArray(entries)) {
      throw new SarvamError('Sarvam Dubbing returned an unexpected export list.', {
        status: 502,
        retryable: false,
      });
    }
    const out: DubbingExportEntry[] = [];
    for (const item of entries) {
      const entry = asRecord(item);
      if (!entry) continue;
      const target = typeof entry.target_language === 'string' ? entry.target_language : '';
      const exportType = typeof entry.export_type === 'string' ? entry.export_type : '';
      const status = typeof entry.status === 'string' ? entry.status : '';
      if (!target || !exportType || !status) continue;
      out.push({
        id: typeof entry.id === 'string' ? entry.id : '',
        targetLanguage: fromDubbingLanguage(target),
        exportType,
        status,
        isStale: entry.is_stale === true,
        downloadUrl: typeof entry.download_url === 'string' ? entry.download_url : null,
      });
    }
    return out;
  }

  async downloadExport(url: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
    } catch (err) {
      throw networkErrorFrom(err);
    }
    if (!response.ok) {
      const { data, raw } = await parseJsonSafe(response);
      throw httpErrorFromResponse(response, data, raw, 0, 0);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new SarvamError('Sarvam Dubbing returned an empty audio export.', {
        status: 502,
        retryable: false,
      });
    }
    const headerType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const mimeType = headerType.startsWith('audio/') ? headerType : 'audio/wav';
    return { bytes, mimeType };
  }
}
