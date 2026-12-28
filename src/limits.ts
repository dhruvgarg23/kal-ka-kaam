export const SESSION_RATE_LIMIT = 60;
export const SESSION_WINDOW_MS = 60_000;
export const HEAVY_RATE_LIMIT = 10;
export const HEAVY_WINDOW_MS = 60 * 60_000;
export const CREDITS_COOLDOWN_MS = 5 * 60_000;

export const CREDITS_EXHAUSTED_MESSAGE = 'Sarvam credits are exhausted.';
export const CREDITS_EXHAUSTED_HINT = 'Top up your Sarvam credits on Indus, then try again.';

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimiterOptions {
  sessionLimit?: number;
  sessionWindowMs?: number;
  heavyLimit?: number;
  heavyWindowMs?: number;
  now?: () => number;
}

export type RateLimitCode = 'rate_limited' | 'heavy_limit';

export class RateLimitError extends Error {
  readonly statusCode = 429;
  readonly code: RateLimitCode;
  readonly retryAfterSeconds: number;
  readonly hint: string;

  constructor(code: RateLimitCode, retryAfterSeconds: number, heavyLimit = HEAVY_RATE_LIMIT) {
    const message =
      code === 'heavy_limit'
        ? 'Hourly limit reached for heavy jobs.'
        : 'Too many requests. Slow down and try again shortly.';
    const hint =
      code === 'heavy_limit'
        ? `You can run up to ${heavyLimit} plan jobs, new voice nudges, dubs or calls per hour. Try again in ${retryAfterSeconds} seconds.`
        : `Try again in ${retryAfterSeconds} seconds.`;
    super(message);
    this.name = 'RateLimitError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.hint = hint;
  }
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * In-memory sliding-window limiter keyed by anonymous session/workspace id.
 * Two independent buckets are tracked per session:
 *   - general API requests (60/min by default)
 *   - heavy jobs (10/hour by default)
 */
export class RateLimiter {
  readonly #sessionLimit: number;
  readonly #sessionWindowMs: number;
  readonly #heavyLimit: number;
  readonly #heavyWindowMs: number;
  readonly #now: () => number;
  readonly #sessionBuckets = new Map<string, number[]>();
  readonly #heavyBuckets = new Map<string, number[]>();

  constructor(options: RateLimiterOptions = {}) {
    this.#sessionLimit = positiveInteger(options.sessionLimit, SESSION_RATE_LIMIT);
    this.#sessionWindowMs = positiveInteger(options.sessionWindowMs, SESSION_WINDOW_MS);
    this.#heavyLimit = positiveInteger(options.heavyLimit, HEAVY_RATE_LIMIT);
    this.#heavyWindowMs = positiveInteger(options.heavyWindowMs, HEAVY_WINDOW_MS);
    this.#now = options.now ?? (() => Date.now());
  }

  get sessionLimit(): number {
    return this.#sessionLimit;
  }

  get heavyLimit(): number {
    return this.#heavyLimit;
  }

  consumeSession(sessionId: string): RateLimitDecision {
    return this.#consume(
      this.#sessionBuckets,
      sessionId,
      this.#sessionLimit,
      this.#sessionWindowMs,
    );
  }

  consumeHeavy(sessionId: string): RateLimitDecision {
    return this.#consume(this.#heavyBuckets, sessionId, this.#heavyLimit, this.#heavyWindowMs);
  }

  reset(): void {
    this.#sessionBuckets.clear();
    this.#heavyBuckets.clear();
  }

  #consume(
    buckets: Map<string, number[]>,
    sessionId: string,
    limit: number,
    windowMs: number,
  ): RateLimitDecision {
    const now = this.#now();
    const cutoff = now - windowMs;
    const key = sessionId || 'anonymous';
    const timestamps = buckets.get(key) ?? [];

    // Drop timestamps that fell out of the sliding window.
    let freshIndex = 0;
    while (freshIndex < timestamps.length && (timestamps[freshIndex] ?? 0) <= cutoff) {
      freshIndex += 1;
    }
    const active = freshIndex > 0 ? timestamps.slice(freshIndex) : timestamps;

    if (active.length >= limit) {
      const oldest = active[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      buckets.set(key, active);
      this.#maybePrune(buckets, cutoff);
      return { allowed: false, limit, remaining: 0, retryAfterSeconds };
    }

    active.push(now);
    buckets.set(key, active);
    this.#maybePrune(buckets, cutoff);
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - active.length),
      retryAfterSeconds: 0,
    };
  }

  #maybePrune(buckets: Map<string, number[]>, cutoff: number): void {
    if (buckets.size <= 1024) return;
    for (const [key, times] of buckets) {
      const last = times[times.length - 1];
      if (last === undefined || last <= cutoff) buckets.delete(key);
    }
  }
}

export function assertSessionRequest(limiter: RateLimiter, sessionId: string): void {
  const decision = limiter.consumeSession(sessionId);
  if (!decision.allowed) {
    throw new RateLimitError('rate_limited', decision.retryAfterSeconds);
  }
}

export function assertHeavyJob(limiter: RateLimiter, sessionId: string): void {
  const decision = limiter.consumeHeavy(sessionId);
  if (!decision.allowed) {
    throw new RateLimitError('heavy_limit', decision.retryAfterSeconds, decision.limit);
  }
}

export interface CreditsGuardOptions {
  now?: () => number;
  cooldownMs?: number;
}

/**
 * Short-lived circuit breaker for upstream 402 (credits exhausted). When a
 * Sarvam call reports 402, new heavy work fails fast with a clear 402 instead
 * of repeatedly calling the API until credits are topped up.
 */
export class CreditsGuard {
  readonly #now: () => number;
  readonly #cooldownMs: number;
  #exhaustedUntil: number | null = null;

  constructor(options: CreditsGuardOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#cooldownMs = positiveInteger(options.cooldownMs, CREDITS_COOLDOWN_MS);
  }

  get exhausted(): boolean {
    if (this.#exhaustedUntil === null) return false;
    if (this.#now() >= this.#exhaustedUntil) {
      this.#exhaustedUntil = null;
      return false;
    }
    return true;
  }

  retryAfterSeconds(): number {
    if (!this.exhausted || this.#exhaustedUntil === null) return 0;
    return Math.max(1, Math.ceil((this.#exhaustedUntil - this.#now()) / 1000));
  }

  markExhausted(): void {
    this.#exhaustedUntil = this.#now() + this.#cooldownMs;
  }

  clear(): void {
    this.#exhaustedUntil = null;
  }
}
