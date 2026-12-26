import { SarvamError } from './client.ts';

export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const MAX_BACKOFF_MS = 8_000;

export function errorMessageFromBody(data: unknown, raw: string): string {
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
        .map((d) =>
          typeof d === 'string'
            ? d
            : typeof d === 'object' && d
              ? String((d as { msg?: unknown }).msg ?? '')
              : '',
        )
        .filter(Boolean)
        .join('; ');
      if (joined) return joined;
    }
  }
  const text = raw.trim();
  return text ? text.slice(0, 400) : '';
}

export function hintForStatus(status: number): string | undefined {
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

export function retryDelayMs(attempt: number, retryAfter: string | undefined): number {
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

export async function parseJsonSafe(response: Response): Promise<{ data: unknown; raw: string }> {
  const raw = await response.text();
  try {
    return { data: JSON.parse(raw) as unknown, raw };
  } catch {
    return { data: null, raw };
  }
}

export function httpErrorFromResponse(
  response: Response,
  data: unknown,
  raw: string,
  maxRetries: number,
  attempt: number,
): SarvamError {
  const requestId = response.headers.get('x-request-id') ?? undefined;
  const retryAfter = response.headers.get('retry-after') ?? undefined;
  const message =
    errorMessageFromBody(data, raw) || `Sarvam returned HTTP ${response.status}.`;
  const retryable = response.status === 429 || response.status >= 500;
  const hint = hintForStatus(response.status);
  return new SarvamError(message, {
    status: response.status,
    ...(hint ? { hint } : {}),
    ...(requestId ? { requestId } : {}),
    ...(retryAfter ? { retryAfter } : {}),
    retryable: retryable && attempt < maxRetries,
  });
}

export function networkErrorFrom(err: unknown, outerSignal?: AbortSignal): SarvamError {
  if (outerSignal?.aborted) {
    return new SarvamError('Sarvam request was cancelled.', {
      status: 504,
      retryable: false,
    });
  }
  const isTimeout =
    err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
  return new SarvamError(isTimeout ? 'Sarvam did not respond in time.' : 'Could not reach Sarvam.', {
    status: isTimeout ? 504 : 502,
    hint: isTimeout
      ? 'The model took too long. Retrying or sending a shorter input usually helps.'
      : 'Check this machine’s internet connection and DNS, then retry.',
    retryable: true,
  });
}

export function makeSignal(timeoutMs: number, outer?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return outer ? AbortSignal.any([outer, timeoutSignal]) : timeoutSignal;
}

/** Copy bytes into a standalone ArrayBuffer-backed Blob for multipart bodies. */
export function blobFromBytes(bytes: Uint8Array, mimeType: string): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type: mimeType });
}
