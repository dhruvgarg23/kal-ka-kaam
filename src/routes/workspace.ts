import '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { COOKIE_NAME, DEFAULT_TIMEZONE } from '../config.ts';
import { assertSessionRequest } from '../limits.ts';
import type { RouteDeps } from './deps.ts';
import type { Workspace } from '../types.ts';

const THIRTY_DAYS_SECONDS = 60 * 60 * 24 * 30;

export function setSessionCookie(reply: FastifyReply, workspaceId: string, deps: RouteDeps): void {
  reply.setCookie(COOKIE_NAME, workspaceId, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: deps.config.cookieSecure,
    maxAge: THIRTY_DAYS_SECONDS,
  });
}

/**
 * Resolve the workspace from the `kk_sid` cookie. Creates an anonymous
 * workspace on first visit and sets the cookie. All task data is scoped by it.
 */
export function ensureWorkspace(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: RouteDeps,
): Workspace {
  const sid = request.cookies?.[COOKIE_NAME];
  const existing = sid ? deps.store.getWorkspace(sid) : undefined;
  const workspace =
    existing ??
    (() => {
      const created = deps.store.createWorkspace({
        defaultLanguage: 'auto',
        timezone: DEFAULT_TIMEZONE,
      });
      setSessionCookie(reply, created.id, deps);
      return created;
    })();
  assertSessionRequest(deps.rateLimiter, workspace.id);
  return workspace;
}

export function publicWorkspace(workspace: Workspace): Workspace {
  return workspace;
}
