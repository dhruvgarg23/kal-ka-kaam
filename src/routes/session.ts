import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LANGUAGES } from '../config.ts';
import { firstIssueMessage, sendError } from '../http.ts';
import type { RouteDeps } from './deps.ts';
import { ensureWorkspace, publicWorkspace } from './workspace.ts';

const SessionPatchSchema = z
  .object({
    defaultLanguage: z.union([z.enum(LANGUAGES), z.literal('auto')]).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    email: z.union([z.string().trim().email(), z.literal(''), z.null()]).optional(),
    phone: z
      .union([z.string().trim().regex(/^\+?[0-9][0-9 \-]{5,19}$/), z.literal(''), z.null()])
      .optional(),
  })
  .strict();

export function registerSessionRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/session', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    return {
      workspace: publicWorkspace(workspace),
      hasSarvamKey: deps.sarvam.configured,
      chatModel: deps.config.chatModel,
    };
  });

  app.patch('/api/session', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const parsed = SessionPatchSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }
    const body = parsed.data;
    const patch: {
      defaultLanguage?: string;
      timezone?: string;
      email?: string | null;
      phone?: string | null;
    } = {};
    if (body.defaultLanguage !== undefined) patch.defaultLanguage = body.defaultLanguage;
    if (body.timezone !== undefined) patch.timezone = body.timezone;
    if (body.email !== undefined) patch.email = body.email === '' ? null : body.email;
    if (body.phone !== undefined) patch.phone = body.phone === '' ? null : body.phone;

    const updated = deps.store.updateWorkspace(workspace.id, patch) ?? workspace;
    return { workspace: publicWorkspace(updated) };
  });
}
