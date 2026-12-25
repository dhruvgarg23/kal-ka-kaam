import type { FastifyReply } from 'fastify';

export function sendError(
  reply: FastifyReply,
  status: number,
  message: string,
  hint?: string,
  extra?: Record<string, unknown>,
): FastifyReply {
  return reply.code(status).send({
    error: {
      status,
      message,
      ...(hint ? { hint } : {}),
      ...(extra ?? {}),
    },
  });
}

export function firstIssueMessage(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  const first = error.issues[0];
  if (!first) return 'Invalid request.';
  const path = first.path.map(String).join('.');
  return path ? `${path}: ${first.message}` : first.message;
}
