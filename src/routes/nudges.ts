import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LANGUAGES } from '../config.ts';
import { firstIssueMessage, sendError } from '../http.ts';
import { assertHeavyJob } from '../limits.ts';
import { prepareNudge, publicNudge, synthesizePreparedNudge } from '../nudges/service.ts';
import { SarvamError } from '../sarvam/client.ts';
import type { RouteDeps } from './deps.ts';
import { noteSarvamFailure, rejectIfCreditsExhausted } from './guard.ts';
import { ensureWorkspace } from './workspace.ts';

const NudgeRequestSchema = z
  .object({
    language: z.enum(LANGUAGES).optional(),
    voice: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export function registerNudgeRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/api/tasks/:id/nudges', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const detail = deps.store.getTaskDetail(id, workspace.id);
    if (!detail) return sendError(reply, 404, 'Task not found.');

    const parsed = NudgeRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }

    let prep;
    try {
      prep = prepareNudge(deps, detail, {
        language: parsed.data.language,
        voice: parsed.data.voice,
      });
    } catch (err) {
      if (err instanceof SarvamError) return sendError(reply, err.status, err.message, err.hint);
      throw err;
    }

    // Same task + same script/language/voice/model: reuse without re-billing.
    if (prep.existing) {
      return reply.code(200).send({ ...publicNudge(prep.existing), cached: true });
    }

    // Same content generated for another task: copy cached audio, no API call.
    if (prep.cachedAudio) {
      try {
        const { nudge } = await synthesizePreparedNudge(deps, detail, prep);
        return reply.code(201).send({ ...publicNudge(nudge), cached: true });
      } catch (err) {
        noteSarvamFailure(err, deps);
        if (err instanceof SarvamError) return sendError(reply, err.status, err.message, err.hint);
        return sendError(reply, 502, 'Could not generate the voice nudge right now.', 'Try again in a moment.');
      }
    }

    const creditsBlocked = rejectIfCreditsExhausted(reply, deps);
    if (creditsBlocked) return creditsBlocked;
    assertHeavyJob(deps.rateLimiter, workspace.id);

    try {
      const { nudge } = await synthesizePreparedNudge(deps, detail, prep);
      return reply.code(201).send({ ...publicNudge(nudge), cached: false });
    } catch (err) {
      noteSarvamFailure(err, deps);
      if (err instanceof SarvamError) {
        return sendError(reply, err.status, err.message, err.hint);
      }
      return sendError(reply, 502, 'Could not generate the voice nudge right now.', 'Try again in a moment.');
    }
  });

  app.get('/api/nudges/:id/audio', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const found = deps.store.getNudgeAudio(id, workspace.id);
    if (!found) return sendError(reply, 404, 'Voice nudge not found.');
    const { nudge, audioBytes } = found;
    const extension = nudge.audioMime.includes('mpeg') ? 'mp3' : nudge.audioMime.includes('ogg') ? 'ogg' : 'wav';
    return reply
      .code(200)
      .header('content-type', nudge.audioMime || 'audio/wav')
      .header('content-length', String(audioBytes.byteLength))
      .header('cache-control', 'private, max-age=3600')
      .header('content-disposition', `inline; filename="smaran-nudge-${nudge.id}.${extension}"`)
      .send(Buffer.from(audioBytes));
  });
}
