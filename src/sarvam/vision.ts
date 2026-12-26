import { randomUUID } from 'node:crypto';
import { SarvamError } from './client.ts';
export { SarvamError };
import { DEFAULT_VISION_MODEL } from '../config.ts';
import type { ExtractionResult } from '../types.ts';
import {
  blobFromBytes,
  defaultSleep,
  httpErrorFromResponse,
  makeSignal,
  networkErrorFrom,
  parseJsonSafe,
  retryDelayMs,
} from './http.ts';

export interface ExtractOptions {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  language?: string;
  signal?: AbortSignal;
}

export interface VisionClient {
  readonly configured: boolean;
  extract(options: ExtractOptions): Promise<ExtractionResult>;
}

export interface SarvamVisionClientOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  pollIntervalMs?: number;
  jobTimeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Default extraction schema sent to Sarvam Vision Extract. */
export const DEFAULT_EXTRACTION_SCHEMA = {
  type: 'object',
  properties: {
    document_type: {
      type: 'string',
      description: 'Kind of document, for example electricity bill, insurance receipt, notice or form.',
    },
    vendor: {
      type: 'string',
      description: 'Organisation or person that issued the document.',
    },
    amount_rupees: {
      type: 'number',
      description: 'Amount to pay or renew, in Indian rupees, as a number. Null if not present.',
    },
    due_date: {
      type: 'string',
      description: 'Due date or deadline written on the document.',
    },
    reference_number: {
      type: 'string',
      description: 'Consumer number, policy number, invoice number or other reference.',
    },
    action_required: {
      type: 'string',
      description: 'What the reader is expected to do, in one short sentence.',
    },
    summary: {
      type: 'string',
      description: 'One short plain-language summary of the document.',
    },
  },
  required: [
    'document_type',
    'vendor',
    'amount_rupees',
    'due_date',
    'reference_number',
    'action_required',
    'summary',
  ],
} as const;

const DEFAULT_VISION_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 800;
const DEFAULT_JOB_TIMEOUT_MS = 55_000;
const DEFAULT_MAX_RETRIES = 2;

const TERMINAL_STATUSES = new Set(['completed', 'partially_completed', 'failed', 'rejected']);

function coerceFieldValue(value: unknown): string | number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json : String(value);
  } catch {
    return String(value);
  }
}

export function normalizeExtraction(
  rawResult: unknown,
  annotations: unknown,
  status: string,
): ExtractionResult {
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) {
    throw new SarvamError('Vision Extract returned no extracted fields.', {
      status: 502,
      hint: 'Try a clearer photo or PDF, or retry in a moment.',
    });
  }
  const fields: Record<string, string | number | null> = {};
  for (const [key, rawValue] of Object.entries(rawResult as Record<string, unknown>)) {
    const value = coerceFieldValue(rawValue);
    if (value !== undefined) fields[key] = value;
  }

  const confidence: Record<string, number> = {};
  if (annotations && typeof annotations === 'object' && !Array.isArray(annotations)) {
    const annotationRecord = annotations as Record<string, unknown>;
    for (const key of Object.keys(fields)) {
      const annotation = annotationRecord[key];
      if (!annotation || typeof annotation !== 'object' || Array.isArray(annotation)) continue;
      const rawConfidence = (annotation as Record<string, unknown>).confidence;
      if (typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)) {
        confidence[key] = Math.min(1, Math.max(0, rawConfidence));
      }
    }
  }

  return { fields, confidence, status };
}

/**
 * Server-side client for Sarvam Vision Extract (async job API):
 * submit -> poll status -> fetch results.
 */
export class SarvamVisionClient implements VisionClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly jobTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: SarvamVisionClientOptions) {
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl ?? 'https://api.sarvam.ai').replace(/\/+$/, '');
    this.model = options.model?.trim() || DEFAULT_VISION_MODEL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_VISION_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.sleep = options.sleep ?? defaultSleep;
  }

  get configured(): boolean {
    return this.apiKey.length > 0;
  }

  async extract(options: ExtractOptions): Promise<ExtractionResult> {
    if (!this.configured) {
      throw new SarvamError('No Sarvam API key configured.', {
        status: 401,
        hint: 'Add SARVAM_API_KEY to .env and restart the server.',
      });
    }

    const idempotencyKey = randomUUID();
    const jobId = await this.submit(options, idempotencyKey);
    const terminalStatus = await this.waitForTerminal(jobId, options.signal);
    if (terminalStatus === 'failed' || terminalStatus === 'rejected') {
      throw new SarvamError(`Vision Extract job ${terminalStatus}.`, {
        status: 502,
        hint: 'Try a clearer photo or PDF, or retry in a moment.',
      });
    }

    const data = await this.requestJson(
      `${this.baseUrl}/doc-ai/v1/job/${encodeURIComponent(jobId)}/results`,
      { method: 'GET' },
      options.signal,
    );
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new SarvamError('Vision Extract returned a non-JSON response.', { status: 502 });
    }
    const record = data as Record<string, unknown>;
    const status = typeof record.status === 'string' && record.status ? record.status : terminalStatus;
    return normalizeExtraction(record.result, record.annotations, status);
  }

  private buildSubmitForm(options: ExtractOptions): FormData {
    const form = new FormData();
    form.append('file', blobFromBytes(options.bytes, options.mimeType), options.filename);
    form.append('schema', JSON.stringify(DEFAULT_EXTRACTION_SCHEMA));
    form.append('language', options.language ?? 'en-IN');
    form.append('mode', 'basic');
    form.append('model', this.model);
    form.append('output_format', 'json');
    return form;
  }

  private async submit(options: ExtractOptions, idempotencyKey: string): Promise<string> {
    let lastError: SarvamError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}/doc-ai/v1/job/extract`, {
          method: 'POST',
          headers: {
            'api-subscription-key': this.apiKey,
            'Idempotency-Key': idempotencyKey,
            accept: 'application/json',
          },
          body: this.buildSubmitForm(options),
          signal: makeSignal(this.timeoutMs, options.signal),
        });
      } catch (err) {
        const error = networkErrorFrom(err, options.signal);
        lastError = error;
        if (!error.retryable || attempt === this.maxRetries) throw error;
        await this.sleep(retryDelayMs(attempt, error.retryAfter));
        continue;
      }

      const { data, raw } = await parseJsonSafe(response);
      if (!response.ok) {
        const error = httpErrorFromResponse(response, data, raw, this.maxRetries, attempt);
        lastError = error;
        if (!error.retryable || attempt === this.maxRetries) throw error;
        await this.sleep(retryDelayMs(attempt, error.retryAfter));
        continue;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new SarvamError('Vision Extract returned a non-JSON response.', {
          status: 502,
          hint: 'Retry the request. If it keeps happening, check the Sarvam status page.',
        });
      }
      const jobId = (data as Record<string, unknown>).job_id;
      if (typeof jobId !== 'string' || !jobId.trim()) {
        throw new SarvamError('Vision Extract did not return a job id.', {
          status: 502,
          hint: 'Retry the request. If it keeps happening, check the Sarvam status page.',
        });
      }
      return jobId;
    }
    throw lastError ?? new SarvamError('Vision Extract submission failed.', { status: 500 });
  }

  private async waitForTerminal(jobId: string, signal?: AbortSignal): Promise<string> {
    let waitedMs = 0;
    for (;;) {
      if (signal?.aborted) {
        throw new SarvamError('Vision Extract was cancelled.', { status: 504, retryable: false });
      }
      const data = await this.requestJson(
        `${this.baseUrl}/doc-ai/v1/job/${encodeURIComponent(jobId)}/status`,
        { method: 'GET' },
        signal,
      );
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new SarvamError('Vision Extract returned an unexpected status response.', {
          status: 502,
        });
      }
      const status = (data as Record<string, unknown>).status;
      if (typeof status !== 'string' || !status) {
        throw new SarvamError('Vision Extract returned an unexpected status response.', {
          status: 502,
        });
      }
      if (TERMINAL_STATUSES.has(status)) return status;
      if (waitedMs + this.pollIntervalMs > this.jobTimeoutMs) {
        throw new SarvamError('Document extraction timed out.', {
          status: 504,
          hint: 'Try a smaller or clearer photo/PDF, or retry in a moment.',
        });
      }
      await this.sleep(this.pollIntervalMs);
      waitedMs += this.pollIntervalMs;
      if (signal?.aborted) {
        throw new SarvamError('Vision Extract was cancelled.', { status: 504, retryable: false });
      }
    }
  }

  private async requestJson(
    url: string,
    init: { method: 'GET' },
    outerSignal?: AbortSignal,
  ): Promise<unknown> {
    let lastError: SarvamError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: init.method,
          headers: {
            'api-subscription-key': this.apiKey,
            accept: 'application/json',
          },
          signal: makeSignal(this.timeoutMs, outerSignal),
        });
      } catch (err) {
        const error = networkErrorFrom(err, outerSignal);
        lastError = error;
        if (!error.retryable || attempt === this.maxRetries) throw error;
        await this.sleep(retryDelayMs(attempt, error.retryAfter));
        continue;
      }

      const { data, raw } = await parseJsonSafe(response);
      if (!response.ok) {
        const error = httpErrorFromResponse(response, data, raw, this.maxRetries, attempt);
        lastError = error;
        if (!error.retryable || attempt === this.maxRetries) throw error;
        await this.sleep(retryDelayMs(attempt, error.retryAfter));
        continue;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new SarvamError('Vision Extract returned a non-JSON response.', {
          status: 502,
          hint: 'Retry the request. If it keeps happening, check the Sarvam status page.',
        });
      }
      return data;
    }
    throw lastError ?? new SarvamError('Vision Extract request failed.', { status: 500 });
  }
}
