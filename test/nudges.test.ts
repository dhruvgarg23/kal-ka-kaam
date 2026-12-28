import test from 'node:test';
import assert from 'node:assert/strict';
import { LANGUAGES } from '../src/config.ts';
import { buildNudgeScript, NUDGE_SCRIPT_MAX_CHARS } from '../src/nudges/script.ts';
import { SarvamError } from '../src/sarvam/client.ts';
import type { TtsClient, TtsSynthesizeOptions, TtsResult } from '../src/sarvam/tts.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { Store } from '../src/store.ts';
import type { TaskDetail } from '../src/types.ts';
import { basePlan, fakeChat, fakeSpeech, fakeVision, waitFor } from './helpers.ts';

const config = loadConfig({
  NODE_ENV: 'test',
  SARVAM_API_KEY: 'test-key',
  SARVAM_CHAT_MODEL: 'sarvam-105b',
  SARVAM_REASONING_EFFORT: 'low',
  COOKIE_SECURE: 'false',
} as NodeJS.ProcessEnv);

function cookieFrom(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const first = Array.isArray(raw) ? String(raw[0]) : String(raw ?? '');
  return first.split(';')[0] ?? '';
}

interface FakeTts extends TtsClient {
  calls: TtsSynthesizeOptions[];
}

function fakeTts(behavior: { configured?: boolean; error?: Error } = {}): FakeTts {
  const calls: TtsSynthesizeOptions[] = [];
  return {
    configured: behavior.configured ?? true,
    modelKey: 'test-tts-model',
    calls,
    resolveSpeaker(languageCode: string, override?: string): string {
      return override?.trim() || `voice-${languageCode}`;
    },
    async synthesize(options: TtsSynthesizeOptions): Promise<TtsResult> {
      calls.push(options);
      if (behavior.error) throw behavior.error;
      return {
        audio: new TextEncoder().encode(`audio:${options.languageCode}:${options.text}`),
        mimeType: 'audio/wav',
        speaker: options.speaker ?? 'voice',
      };
    },
  };
}

function sampleDetail(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const task = {
    id: 'task-1',
    workspaceId: 'ws-1',
    inputId: null,
    title: 'Pay BESCOM bill',
    category: 'bill_payment',
    language: 'en-IN',
    deadlineIso: '2027-01-05T18:00:00+05:30',
    deadlineSource: 'stated',
    deadlineConfidence: 0.9,
    amountRupees: 1240,
    vendor: 'BESCOM',
    whyItMatters: 'Avoid penalty.',
    status: 'ready' as const,
    degraded: false,
    plan: null,
    triage: null,
    createdAt: '2026-12-27T10:00:00.000Z',
    updatedAt: '2026-12-27T10:00:00.000Z',
    completedAt: null,
    snoozedUntil: null,
  };
  return {
    task,
    steps: [
      {
        id: 'step-1',
        taskId: 'task-1',
        position: 0,
        title: 'Open the bill and note the consumer number',
        kind: 'do',
        estimateMin: 2,
        dueInHours: 1,
        status: 'todo',
      },
    ],
    drafts: [],
    events: [],
    reminders: [],
    nudges: [],
    dubs: [],
    calls: [],
    coworkMessages: [],
    input: null,
    ...overrides,
  };
}

test('buildNudgeScript produces a short factual script in all 11 languages', () => {
  const detail = sampleDetail();
  for (const language of LANGUAGES) {
    const { language: resolved, script } = buildNudgeScript(detail, language);
    assert.equal(resolved, language);
    assert.ok(script.length > 20, `${language} script too short`);
    assert.ok([...script].length <= NUDGE_SCRIPT_MAX_CHARS, `${language} script too long`);
    assert.ok(script.includes('Pay BESCOM bill'), `${language} missing title`);
    assert.ok(script.includes('Open the bill and note the consumer number'), `${language} missing starter`);
    assert.ok(script.includes('₹1,240'), `${language} missing amount`);
  }
});

test('buildNudgeScript handles missing deadline, unknown language and long text', () => {
  const noDeadline = sampleDetail({
    task: { ...sampleDetail().task, deadlineIso: null, amountRupees: null, language: 'xx-XX' },
    steps: [],
  });
  const fallback = buildNudgeScript(noDeadline, 'xx-XX');
  assert.equal(fallback.language, 'en-IN');
  assert.ok(fallback.script.includes('soon'));
  assert.ok(!fallback.script.includes('₹'));

  const long = sampleDetail({
    task: { ...sampleDetail().task, title: 'Very long title '.repeat(40) },
    steps: [{ ...sampleDetail().steps[0]!, title: 'Long starter '.repeat(40) }],
  });
  const longScript = buildNudgeScript(long, 'hi-IN');
  assert.ok([...longScript.script].length <= NUDGE_SCRIPT_MAX_CHARS);
});

test('POST /api/tasks/:id/nudges generates, caches and serves audio', async () => {
  const store = new Store(':memory:');
  const tts = fakeTts();
  const sarvam = fakeChat([JSON.stringify(basePlan({ language: 'en-IN', deadline_iso: '2027-01-05T18:00:00+05:30' }))]);
  const app = await buildApp({ store, config, sarvam, speech: fakeSpeech(), vision: fakeVision(), tts });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Pay BESCOM bill' }),
    });
    assert.equal(created.statusCode, 202);
    const cookie = cookieFrom(created.headers);
    const { taskId } = created.json() as { taskId: string };
    await waitFor(() => (store.getTask(taskId)?.status === 'ready' ? true : false));

    const first = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/nudges`,
      headers: { cookie },
      payload: { language: 'hi-IN' },
    });
    assert.equal(first.statusCode, 201);
    const firstBody = first.json();
    assert.equal(firstBody.cached, false);
    assert.equal(firstBody.language, 'hi-IN');
    assert.equal(firstBody.speaker, 'voice-hi-IN');
    assert.equal(firstBody.audioUrl, `/api/nudges/${firstBody.nudgeId}/audio`);
    assert.ok(firstBody.script.includes('Pay electricity bill'));
    assert.equal(tts.calls.length, 1);
    assert.equal(tts.calls[0]?.languageCode, 'hi-IN');
    assert.equal(tts.calls[0]?.speaker, 'voice-hi-IN');

    const second = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/nudges`,
      headers: { cookie },
      payload: { language: 'hi-IN' },
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().cached, true);
    assert.equal(second.json().nudgeId, firstBody.nudgeId);
    assert.equal(tts.calls.length, 1);

    const audio = await app.inject({
      method: 'GET',
      url: firstBody.audioUrl,
      headers: { cookie },
    });
    assert.equal(audio.statusCode, 200);
    assert.equal(audio.headers['content-type'], 'audio/wav');
    assert.match(String(audio.headers['cache-control']), /private, max-age=3600/);
    assert.match(String(audio.headers['content-disposition']), /^inline; filename="smaran-nudge-.*\.wav"$/);
    assert.equal(audio.rawPayload.toString(), `audio:hi-IN:${firstBody.script}`);

    const stranger = await app.inject({ method: 'GET', url: firstBody.audioUrl });
    assert.equal(stranger.statusCode, 404);

    const unknownTask = await app.inject({
      method: 'POST',
      url: '/api/tasks/nope/nudges',
      headers: { cookie },
      payload: {},
    });
    assert.equal(unknownTask.statusCode, 404);

    const badLanguage = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/nudges`,
      headers: { cookie },
      payload: { language: 'fr-FR' },
    });
    assert.equal(badLanguage.statusCode, 400);

    // A second task with identical content reuses cached audio without calling TTS again.
    const created2 = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Pay BESCOM bill' }),
    });
    const taskId2 = created2.json().taskId as string;
    await waitFor(() => (store.getTask(taskId2)?.status === 'ready' ? true : false));
    const third = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId2}/nudges`,
      headers: { cookie },
      payload: { language: 'hi-IN' },
    });
    assert.equal(third.statusCode, 201);
    assert.equal(third.json().cached, true);
    assert.notEqual(third.json().nudgeId, firstBody.nudgeId);
    assert.equal(tts.calls.length, 1);
  } finally {
    await app.close();
    store.close();
  }
});

test('POST /api/tasks/:id/nudges returns 503 when TTS is not configured and maps upstream errors', async () => {
  const store = new Store(':memory:');
  const sarvam = fakeChat([JSON.stringify(basePlan({ language: 'en-IN', deadline_iso: '2027-01-05T18:00:00+05:30' }))]);
  const app = await buildApp({
    store,
    config,
    sarvam,
    speech: fakeSpeech(),
    vision: fakeVision(),
    tts: fakeTts({ configured: false }),
  });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Pay BESCOM bill' }),
    });
    const cookie = cookieFrom(created.headers);
    const { taskId } = created.json() as { taskId: string };
    await waitFor(() => (store.getTask(taskId)?.status === 'ready' ? true : false));

    const unconfigured = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/nudges`,
      headers: { cookie },
      payload: {},
    });
    assert.equal(unconfigured.statusCode, 503);
    assert.match(unconfigured.json().error.hint, /SARVAM_TTS_MODEL/);
  } finally {
    await app.close();
    store.close();
  }

  const store2 = new Store(':memory:');
  const failing = fakeTts({ error: new SarvamError('Sarvam credits are exhausted.', { status: 402 }) });
  const sarvam2 = fakeChat([JSON.stringify(basePlan({ language: 'en-IN', deadline_iso: '2027-01-05T18:00:00+05:30' }))]);
  const app2 = await buildApp({
    store: store2,
    config,
    sarvam: sarvam2,
    speech: fakeSpeech(),
    vision: fakeVision(),
    tts: failing,
  });
  try {
    const created = await app2.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Pay BESCOM bill' }),
    });
    const cookie = cookieFrom(created.headers);
    const { taskId } = created.json() as { taskId: string };
    await waitFor(() => (store2.getTask(taskId)?.status === 'ready' ? true : false));
    const res = await app2.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/nudges`,
      headers: { cookie },
      payload: {},
    });
    assert.equal(res.statusCode, 402);
    assert.equal(res.json().error.status, 402);
  } finally {
    await app2.close();
    store2.close();
  }
});
