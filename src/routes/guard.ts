import type { FastifyReply } from 'fastify';
import { sendError } from '../http.ts';
import { CREDITS_EXHAUSTED_HINT, CREDITS_EXHAUSTED_MESSAGE } from '../limits.ts';
import { SarvamError } from '../sarvam/client.ts';
import type { RouteDeps } from './deps.ts';

/** Return a 402 response when the credit breaker is active; otherwise null. */
export function rejectIfCreditsExhausted(reply: FastifyReply, deps: RouteDeps): FastifyReply | null {
  if (!deps.creditsGuard.exhausted) return null;
  const retryAfter = deps.creditsGuard.retryAfterSeconds();
  reply.header('retry-after', String(retryAfter));
  return sendError(reply, 402, CREDITS_EXHAUSTED_MESSAGE, CREDITS_EXHAUSTED_HINT, {
    retryAfter: String(retryAfter),
    code: 'credits_exhausted',
  });
}

/** Mark the workspace's credit circuit breaker when Sarvam reports 402. */
export function noteSarvamFailure(err: unknown, deps: Pick<RouteDeps, 'creditsGuard'>): void {
  if (err instanceof SarvamError && err.status === 402) {
    deps.creditsGuard.markExhausted();
  }
}
