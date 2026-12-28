import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LANGUAGES } from '../config.ts';
import { firstIssueMessage, sendError } from '../http.ts';
import { assertHeavyJob } from '../limits.ts';
import { buildNudgeScript, resolveNudgeLanguage } from '../nudges/script.ts';
import { SarvamError } from '../sarvam/client.ts';
import type { NudgeRecord } from '../types.ts';
import type { RouteDeps } from './deps.ts';
import { noteSarvamFailure, rejectIfCreditsExhausted } from './guard.ts';
import { ensureWorkspace } from './workspace.ts';

const NudgeRequestSchema = z
  .object({
    language: z.enum(LANGUAGES).optional(),
    voice: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

function nudgeCacheKey(parts: {
  script: string;
  language: string;
  speaker: string;
  model: string;
}): string {
  return createHash('sha256')
    .update(`${parts.script}\u0000${parts.language}\u0000${parts.speaker}\u0000${parts.model}`, 'utf8')
    .digest('hex');
}

function publicNudge(nudge: NudgeRecord): Record<string, unknown> {
  return {
    nudgeId: nudge.id,
    taskId: nudge.taskId,
    language: nudge.language,
    speaker: nudge.speaker,
    script: nudge.script,
    audioUrl: `/api/nudges/${encodeURIComponent(nudge.id)}/audio`,
    createdAt: nudge.createdAt,
  };
}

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

    const tts = deps.tts;
    if (!tts || !tts.configured) {
      return sendError(
        reply,
        503,
        'Voice nudges are not configured.',
        'Set SARVAM_TTS_MODEL and SARVAM_TTS_SPEAKER to enable voice nudges.',
      );
    }

    const language = parsed.data.language ?? resolveNudgeLanguage(detail.task.language);
    const { script } = buildNudgeScript(detail, language);
    const modelKey = tts.modelKey ?? '';
    const requestedVoice = parsed.data.voice?.trim() || undefined;
    const speaker = tts.resolveSpeaker(language, requestedVoice);
    if (!speaker) {
      return sendError(
        reply,
        503,
        'No voice is configured for this language.',
        'Set SARVAM_TTS_SPEAKER or SARVAM_TTS_VOICES to enable voice nudges.',
      );
    }
    const cacheKey = nudgeCacheKey({ script, language, speaker, model: modelKey });

    // Same task + same script/language/voice/model: reuse without re-billing.
    const existing = deps.store.findNudgeByTaskAndCacheKey(detail.task.id, cacheKey);
    if (existing) {
      return reply.code(200).send({ ...publicNudge(existing), cached: true });
    }

    // Same content generated for another task: copy cached audio, no API call.
    const cachedAudio = deps.store.findCachedNudgeAudio(cacheKey);
    if (cachedAudio) {
      const nudge = deps.store.createNudge({
        taskId: detail.task.id,
        workspaceId: workspace.id,
        language,
        speaker,
        script,
        cacheKey,
        audioMime: cachedAudio.audioMime,
        audioBytes: cachedAudio.audioBytes,
      });
      return reply.code(201).send({ ...publicNudge(nudge), cached: true });
    }

    const creditsBlocked = rejectIfCreditsExhausted(reply, deps);
    if (creditsBlocked) return creditsBlocked;
    assertHeavyJob(deps.rateLimiter, workspace.id);

    try {
      const result = await tts.synthesize({
        text: script,
        languageCode: language,
        speaker,
      });
      const nudge = deps.store.createNudge({
        taskId: detail.task.id,
        workspaceId: workspace.id,
        language,
        speaker: result.speaker,
        script,
        cacheKey,
        audioMime: result.mimeType,
        audioBytes: result.audio,
      });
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
      .header('content-disposition', `inline; filename="kal-ka-kaam-nudge-${nudge.id}.${extension}"`)
      .send(Buffer.from(audioBytes));
  });
}
