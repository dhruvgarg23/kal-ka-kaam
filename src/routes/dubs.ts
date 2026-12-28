import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LANGUAGES } from '../config.ts';
import { firstIssueMessage, sendError } from '../http.ts';
import { assertHeavyJob } from '../limits.ts';
import { prepareNudge, synthesizePreparedNudge } from '../nudges/service.ts';
import { SarvamError } from '../sarvam/client.ts';
import type { DubRecord } from '../types.ts';
import type { RouteDeps } from './deps.ts';
import { noteSarvamFailure, rejectIfCreditsExhausted } from './guard.ts';
import { ensureWorkspace } from './workspace.ts';

const DubRequestSchema = z
  .object({
    targetLanguage: z.enum(LANGUAGES),
    sourceLanguage: z.enum(LANGUAGES).optional(),
  })
  .strict();

const FAILED_LIVE_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled', 'deleted']);
const COMPLETED_LIVE_STATUSES = new Set(['completed', 'partial_failure', 'success']);

export function publicDub(dub: DubRecord): Record<string, unknown> {
  return {
    dubId: dub.id,
    taskId: dub.taskId,
    nudgeId: dub.nudgeId,
    sourceLanguage: dub.sourceLanguage,
    targetLanguage: dub.targetLanguage,
    status: dub.status,
    stepLabel: dub.stepLabel,
    progress: dub.progress,
    error: dub.error,
    audioUrl:
      dub.status === 'completed' ? `/api/dubs/${encodeURIComponent(dub.id)}/audio` : null,
    createdAt: dub.createdAt,
    updatedAt: dub.updatedAt,
    completedAt: dub.completedAt,
  };
}

function extensionForMime(mime: string): string {
  if (mime.includes('mpeg')) return 'mp3';
  if (mime.includes('ogg')) return 'ogg';
  return 'wav';
}

/**
 * Refresh a processing dub against the Content Studio Dubbing API: poll live
 * status, then pick up the finished audio export once it appears and download
 * it into the local store. Returns the freshest local record.
 */
async function refreshDub(deps: RouteDeps, dub: DubRecord): Promise<DubRecord> {
  const dubbing = deps.dubbing;
  if (dub.status !== 'processing' || !dub.jobId || !dubbing?.configured) return dub;

  try {
    const live = await dubbing.getLiveStatus(dub.jobId);
    if (FAILED_LIVE_STATUSES.has(live.status)) {
      return (
        deps.store.failDub(dub.id, live.errorMessage || 'Voice dubbing failed.') ??
        { ...dub, status: 'failed', error: live.errorMessage || 'Voice dubbing failed.' }
      );
    }

    let current =
      deps.store.updateDubProgress(dub.id, {
        progress: live.progress,
        stepLabel: live.currentStepLabel,
      }) ?? dub;

    if (!COMPLETED_LIVE_STATUSES.has(live.status)) {
      return current;
    }

    const exports = await dubbing.getExportStatus(dub.jobId, 20);
    const entry = exports.find(
      (item) =>
        item.exportType === 'audio' &&
        !item.isStale &&
        (item.targetLanguage === dub.targetLanguage || item.targetLanguage === ''),
    );
    if (!entry) {
      // Audio export can lag a few seconds behind the completed live status.
      return current;
    }
    if (FAILED_LIVE_STATUSES.has(entry.status)) {
      return deps.store.failDub(dub.id, 'The dubbed audio export failed.') ?? current;
    }
    if (entry.status !== 'completed' || !entry.downloadUrl) {
      return current;
    }

    const { bytes, mimeType } = await dubbing.downloadExport(entry.downloadUrl);
    current = deps.store.completeDub(dub.id, { audioMime: mimeType, audioBytes: bytes }) ?? current;
    return current;
  } catch (err) {
    noteSarvamFailure(err, deps);
    if (err instanceof SarvamError && (err.status === 404 || err.status === 410)) {
      return deps.store.failDub(dub.id, err.message) ?? dub;
    }
    // Transient upstream/network trouble: keep the job processing so the next
    // poll can retry without losing the job.
    return deps.store.getDub(dub.id) ?? dub;
  }
}

export function registerDubRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/api/tasks/:id/dubs', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const detail = deps.store.getTaskDetail(id, workspace.id);
    if (!detail) return sendError(reply, 404, 'Task not found.');

    const parsed = DubRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }

    const dubbing = deps.dubbing;
    if (!dubbing || !dubbing.configured) {
      return sendError(
        reply,
        503,
        'Voice dubbing is not configured.',
        'Add SARVAM_API_KEY to .env and restart the server.',
      );
    }

    const latestNudge = detail.nudges[detail.nudges.length - 1];
    const sourceLanguage = parsed.data.sourceLanguage ?? latestNudge?.language ?? detail.task.language;
    const targetLanguage = parsed.data.targetLanguage;
    if (sourceLanguage === targetLanguage) {
      return sendError(
        reply,
        400,
        'Choose a language different from the voice nudge.',
        'Pick another language to dub the nudge into.',
      );
    }

    let prep;
    try {
      prep = prepareNudge(deps, detail, { language: sourceLanguage });
    } catch (err) {
      if (err instanceof SarvamError) return sendError(reply, err.status, err.message, err.hint);
      throw err;
    }

    if (prep.existing) {
      const existing = deps.store.findDubByNudgeAndTarget(prep.existing.id, targetLanguage);
      if (existing && existing.status !== 'failed') {
        const refreshed = existing.status === 'processing' ? await refreshDub(deps, existing) : existing;
        return reply.code(200).send({ ...publicDub(refreshed), cached: true });
      }
      if (existing) deps.store.deleteDub(existing.id);
    }

    const creditsBlocked = rejectIfCreditsExhausted(reply, deps);
    if (creditsBlocked) return creditsBlocked;
    assertHeavyJob(deps.rateLimiter, workspace.id);

    try {
      // Reuse the existing nudge audio, or synthesize the source nudge first.
      const { nudge } = await synthesizePreparedNudge(deps, detail, prep);

      const existing = deps.store.findDubByNudgeAndTarget(nudge.id, targetLanguage);
      if (existing && existing.status !== 'failed') {
        return reply.code(200).send({ ...publicDub(existing), cached: true });
      }
      if (existing) deps.store.deleteDub(existing.id);

      const sourceAudio = deps.store.getNudgeAudio(nudge.id, workspace.id);
      if (!sourceAudio || sourceAudio.audioBytes.byteLength === 0) {
        return sendError(reply, 500, 'The voice nudge audio could not be read.', 'Generate the nudge again.');
      }

      const created = await dubbing.createJob({
        sourceLanguage: nudge.language,
        targetLanguage,
        filename: `smaran-${nudge.language}-to-${targetLanguage}.wav`,
      });
      await dubbing.uploadMedia(
        created.uploadUrl,
        sourceAudio.audioBytes,
        sourceAudio.nudge.audioMime || 'audio/wav',
      );
      await dubbing.startJob(created.jobId);

      const dub = deps.store.createDub({
        taskId: detail.task.id,
        workspaceId: workspace.id,
        nudgeId: nudge.id,
        sourceLanguage: nudge.language,
        targetLanguage,
        jobId: created.jobId,
        status: 'processing',
        progress: 0,
      });
      return reply.code(201).send({ ...publicDub(dub), cached: false });
    } catch (err) {
      noteSarvamFailure(err, deps);
      if (err instanceof SarvamError) return sendError(reply, err.status, err.message, err.hint);
      return sendError(reply, 502, 'Could not start voice dubbing right now.', 'Try again in a moment.');
    }
  });

  app.get('/api/dubs/:id', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const dub = deps.store.getDub(id, workspace.id);
    if (!dub) return sendError(reply, 404, 'Dubbed audio not found.');
    const fresh = dub.status === 'processing' ? await refreshDub(deps, dub) : dub;
    return publicDub(fresh);
  });

  app.get('/api/dubs/:id/audio', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const found = deps.store.getDubAudio(id, workspace.id);
    if (!found || found.dub.status !== 'completed' || found.audioBytes.byteLength === 0) {
      return sendError(reply, 404, 'Dubbed audio not found.');
    }
    const extension = extensionForMime(found.audioMime);
    return reply
      .code(200)
      .header('content-type', found.audioMime || 'audio/wav')
      .header('content-length', String(found.audioBytes.byteLength))
      .header('cache-control', 'private, max-age=3600')
      .header(
        'content-disposition',
        `inline; filename="smaran-dub-${found.dub.targetLanguage}.${extension}"`,
      )
      .send(Buffer.from(found.audioBytes));
  });
}
