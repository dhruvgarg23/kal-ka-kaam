import { createHash } from 'node:crypto';
import { resolveNudgeLanguage, buildNudgeScript } from './script.ts';
import type { Store, CachedNudgeAudio } from '../store.ts';
import type { TtsClient } from '../sarvam/tts.ts';
import { SarvamError } from '../sarvam/client.ts';
import type { NudgeRecord, TaskDetail } from '../types.ts';

export function nudgeCacheKey(parts: {
  script: string;
  language: string;
  speaker: string;
  model: string;
}): string {
  return createHash('sha256')
    .update(`${parts.script}\u0000${parts.language}\u0000${parts.speaker}\u0000${parts.model}`, 'utf8')
    .digest('hex');
}

export function publicNudge(nudge: NudgeRecord): Record<string, unknown> {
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

export interface NudgeServiceDeps {
  store: Store;
  tts?: TtsClient;
}

export interface PrepareNudgeOptions {
  language?: string;
  voice?: string;
}

export interface NudgePreparation {
  language: string;
  script: string;
  speaker: string;
  cacheKey: string;
  /** Already generated for this task with the same cache key (no billing). */
  existing: NudgeRecord | null;
  /** Same content generated for another task (copy audio, no billing). */
  cachedAudio: CachedNudgeAudio | null;
}

/** Resolve script/voice and check caches without spending credits. */
export function prepareNudge(
  deps: NudgeServiceDeps,
  detail: TaskDetail,
  options: PrepareNudgeOptions = {},
): NudgePreparation {
  const tts = deps.tts;
  if (!tts || !tts.configured) {
    throw new SarvamError('Voice nudges are not configured.', {
      status: 503,
      hint: 'Set SARVAM_TTS_MODEL and SARVAM_TTS_SPEAKER to enable voice nudges.',
      retryable: false,
    });
  }
  const language = resolveNudgeLanguage(options.language ?? detail.task.language);
  const { script } = buildNudgeScript(detail, language);
  const modelKey = tts.modelKey ?? '';
  const requestedVoice = options.voice?.trim() || undefined;
  const speaker = tts.resolveSpeaker(language, requestedVoice);
  if (!speaker) {
    throw new SarvamError('No voice is configured for this language.', {
      status: 503,
      hint: 'Set SARVAM_TTS_SPEAKER or SARVAM_TTS_VOICES to enable voice nudges.',
      retryable: false,
    });
  }
  const cacheKey = nudgeCacheKey({ script, language, speaker, model: modelKey });
  const existing = deps.store.findNudgeByTaskAndCacheKey(detail.task.id, cacheKey);
  const cachedAudio = existing ? null : deps.store.findCachedNudgeAudio(cacheKey);
  return { language, script, speaker, cacheKey, existing, cachedAudio };
}

/** Generate (or reuse) the nudge after the caller has cleared credit/rate guards. */
export async function synthesizePreparedNudge(
  deps: NudgeServiceDeps,
  detail: TaskDetail,
  prep: NudgePreparation,
): Promise<{ nudge: NudgeRecord; cached: boolean }> {
  if (prep.existing) return { nudge: prep.existing, cached: true };
  const taskId = detail.task.id;
  const workspaceId = detail.task.workspaceId;
  if (prep.cachedAudio) {
    const nudge = deps.store.createNudge({
      taskId,
      workspaceId,
      language: prep.language,
      speaker: prep.speaker,
      script: prep.script,
      cacheKey: prep.cacheKey,
      audioMime: prep.cachedAudio.audioMime,
      audioBytes: prep.cachedAudio.audioBytes,
    });
    return { nudge, cached: true };
  }
  const tts = deps.tts;
  if (!tts || !tts.configured) {
    throw new SarvamError('Voice nudges are not configured.', {
      status: 503,
      hint: 'Set SARVAM_TTS_MODEL and SARVAM_TTS_SPEAKER to enable voice nudges.',
      retryable: false,
    });
  }
  const result = await tts.synthesize({
    text: prep.script,
    languageCode: prep.language,
    speaker: prep.speaker,
  });
  const nudge = deps.store.createNudge({
    taskId,
    workspaceId,
    language: prep.language,
    speaker: result.speaker,
    script: prep.script,
    cacheKey: prep.cacheKey,
    audioMime: result.mimeType,
    audioBytes: result.audio,
  });
  return { nudge, cached: false };
}
