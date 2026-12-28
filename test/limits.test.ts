import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { CreditsGuard, RateLimiter } from '../src/limits.ts';
import { SarvamError } from '../src/sarvam/client.ts';
import type { TtsClient, TtsSynthesizeOptions, TtsResult } from '../src/sarvam/tts.ts';
import { Store } from '../src/store.ts';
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

test('RateLimiter enforces sliding windows independently per session and bucket', () => {
  let now = 1_000_000;
  const limiter = new RateLimiter({
    sessionLimit: 2,
    sessionWindowMs: 60_000,
    heavyLimit: 1,
    heavyWindowMs: 3_600_000,
    now: () => now,
  });

  assert.equal(limiter.consumeSession('ws-a').allowed, true);
  assert.equal(limiter.consumeSession('ws-a').allowed, true);
  const limited = limiter.consumeSession('ws-a');
  assert.equal(limited.allowed, false);
  assert.equal(limited.retryAfterSeconds, 60);
  assert.equal(limiter.consumeSession('ws-b').allowed, true);

  const heavy = limiter.consumeHeavy('ws-a');
  assert.equal(heavy.allowed, true);
  const heavyLimited = limiter.consumeHeavy('ws-a');
  assert.equal(heavyLimited.allowed, false);
  assert.equal(heavyLimited.retryAfterSeconds, 3600);

  now += 15_000;
  assert.equal(limiter.consumeSession('ws-a').retryAfterSeconds, 45);
  now += 45_000;
  assert.equal(limiter.consumeSession('ws-a').allowed, true);

  now += 3_600_000;
  assert.equal(limiter.consumeHeavy('ws-a').allowed, true);
});

test('CreditsGuard expires after its cooldown and reports retry seconds', () => {
  let now = 10_000;
  const guard = new CreditsGuard({ now: () => now, cooldownMs: 30_000 });
  assert.equal(guard.exhausted, false);
  assert.equal(guard.retryAfterSeconds(), 0);

  guard.markExhausted();
  assert.equal(guard.exhausted, true);
  assert.equal(guard.retryAfterSeconds(), 30);
  now += 12_500;
  assert.equal(guard.retryAfterSeconds(), 18);
  now += 17_500;
  assert.equal(guard.exhausted, false);
  assert.equal(guard.retryAfterSeconds(), 0);

  guard.markExhausted();
  guard.clear();
  assert.equal(guard.exhausted, false);
});

test('API requests are limited to 60/min/session with 429 envelope and Retry-After', async () => {
  let now = 1_000_000;
  const limiter = new RateLimiter({ now: () => now });
  const store = new Store(':memory:');
  const app = await buildApp({
    store,
    config,
    sarvam: fakeChat([JSON.stringify(basePlan())]),
    speech: fakeSpeech(),
    vision: fakeVision(),
    rateLimiter: limiter,
  });
  try {
    const session = await app.inject({ method: 'GET', url: '/api/session' });
    assert.equal(session.statusCode, 200);
    const cookie = cookieFrom(session.headers);

    for (let i = 0; i < 59; i++) {
      const res = await app.inject({ method: 'GET', url: '/api/tasks', headers: { cookie } });
      assert.equal(res.statusCode, 200, `request ${i + 2} should be allowed`);
    }

    const limited = await app.inject({ method: 'GET', url: '/api/tasks', headers: { cookie } });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers['retry-after'], '60');
    const body = limited.json().error;
    assert.equal(body.status, 429);
    assert.equal(body.code, 'rate_limited');
    assert.equal(body.retryAfter, '60');
    assert.match(body.message, /Too many requests/);
    assert.match(body.hint, /60 seconds/);

    now += 30_000;
    const later = await app.inject({ method: 'GET', url: '/api/tasks', headers: { cookie } });
    assert.equal(later.statusCode, 429);
    assert.equal(later.headers['retry-after'], '30');

    now += 30_000;
    const recovered = await app.inject({ method: 'GET', url: '/api/tasks', headers: { cookie } });
    assert.equal(recovered.statusCode, 200);
  } finally {
    await app.close();
    store.close();
  }
});

test('Heavy jobs are limited to 10/hour/session and 429 does not create an extra task', async () => {
  let now = 2_000_000;
  const limiter = new RateLimiter({ now: () => now });
  const store = new Store(':memory:');
  const app = await buildApp({
    store,
    config,
    sarvam: fakeChat([JSON.stringify(basePlan())]),
    speech: fakeSpeech(),
    vision: fakeVision(),
    rateLimiter: limiter,
  });
  try {
    const session = await app.inject({ method: 'GET', url: '/api/session' });
    const cookie = cookieFrom(session.headers);
    const workspaceId = session.json().workspace.id;
    const jobIds: string[] = [];

    for (let i = 0; i < 10; i++) {
      const created = await app.inject({
        method: 'POST',
        url: '/api/inputs',
        headers: { cookie },
        payload: { text: `Chore ${i}` },
      });
      assert.equal(created.statusCode, 202, `heavy job ${i + 1} should be allowed`);
      jobIds.push(created.json().jobId);
    }

    const limited = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie },
      payload: { text: 'Chore 11' },
    });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers['retry-after'], '3600');
    const body = limited.json().error;
    assert.equal(body.code, 'heavy_limit');
    assert.equal(body.retryAfter, '3600');
    assert.match(body.message, /Hourly limit/);
    assert.match(body.hint, /10 plan jobs/);
    assert.equal(store.listTasks(workspaceId).length, 10);

    // Another session has its own quota.
    const otherSession = await app.inject({ method: 'GET', url: '/api/session' });
    const otherCookie = cookieFrom(otherSession.headers);
    const otherCreated = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie: otherCookie },
      payload: { text: 'Another workspace chore' },
    });
    assert.equal(otherCreated.statusCode, 202);
    jobIds.push(otherCreated.json().jobId);

    await Promise.all(
      jobIds.map((jobId) =>
        waitFor(() => (store.getJob(jobId)?.status === 'done' ? true : false)),
      ),
    );
  } finally {
    await app.close();
    store.close();
  }
});

test('a Sarvam 402 trips the credits guard, exposes config state and stops new heavy jobs', async () => {
  let now = 3_000_000;
  const guard = new CreditsGuard({ now: () => now, cooldownMs: 60_000 });
  const limiter = new RateLimiter({ now: () => now });
  const store = new Store(':memory:');
  const chat = fakeChat([
    new SarvamError('Insufficient credits', { status: 402 }),
    JSON.stringify(basePlan()),
  ]);
  const app = await buildApp({
    store,
    config,
    sarvam: chat,
    speech: fakeSpeech(),
    vision: fakeVision(),
    rateLimiter: limiter,
    creditsGuard: guard,
  });
  try {
    const session = await app.inject({ method: 'GET', url: '/api/session' });
    const cookie = cookieFrom(session.headers);

    const cfgBefore = await app.inject({ method: 'GET', url: '/api/config' });
    assert.equal(cfgBefore.json().creditsExhausted, false);
    assert.deepEqual(cfgBefore.json().limits, { requestsPerMinute: 60, heavyJobsPerHour: 10 });

    const first = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie },
      payload: { text: 'Pay BESCOM bill' },
    });
    assert.equal(first.statusCode, 202);
    const { jobId } = first.json();
    await waitFor(() => (store.getJob(jobId)?.status === 'done' ? true : false));
    assert.equal(chat.calls.length, 1);

    const cfgAfter = await app.inject({ method: 'GET', url: '/api/config' });
    assert.equal(cfgAfter.json().creditsExhausted, true);

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie },
      payload: { text: 'Another chore' },
    });
    assert.equal(blocked.statusCode, 402);
    assert.equal(blocked.headers['retry-after'], '60');
    const err = blocked.json().error;
    assert.equal(err.status, 402);
    assert.equal(err.code, 'credits_exhausted');
    assert.equal(err.retryAfter, '60');
    assert.match(err.message, /credits are exhausted/i);
    assert.equal(chat.calls.length, 1, 'blocked request must not call Sarvam again');

    now += 60_000;
    assert.equal((await app.inject({ method: 'GET', url: '/api/config' })).json().creditsExhausted, false);
    const retried = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie },
      payload: { text: 'Retry after top-up' },
    });
    assert.equal(retried.statusCode, 202);
    await waitFor(() => (store.getJob(retried.json().jobId)?.status === 'done' ? true : false));
  } finally {
    await app.close();
    store.close();
  }
});

test('a TTS 402 trips the credits guard and blocks the next uncached nudge without calling TTS again', async () => {
  const guard = new CreditsGuard();
  const store = new Store(':memory:');
  const workspace = store.createWorkspace({});
  const task = store.createTask({ workspaceId: workspace.id, title: 'Pay electricity bill' });
  store.updateTask(task.id, {
    status: 'ready',
    deadlineIso: '2027-01-05T18:00:00+05:30',
  });

  let ttsCalls = 0;
  const tts: TtsClient = {
    configured: true,
    modelKey: 'test-model',
    resolveSpeaker: (language) => `voice-${language}`,
    async synthesize(options: TtsSynthesizeOptions): Promise<TtsResult> {
      ttsCalls += 1;
      throw new SarvamError(`Out of credits (${options.languageCode})`, { status: 402 });
    },
  };

  const app = await buildApp({
    store,
    config,
    sarvam: fakeChat([JSON.stringify(basePlan())]),
    speech: fakeSpeech(),
    vision: fakeVision(),
    tts,
    creditsGuard: guard,
  });
  try {
    const cookie = `kk_sid=${workspace.id}`;
    const first = await app.inject({
      method: 'POST',
      url: `/api/tasks/${task.id}/nudges`,
      headers: { cookie },
      payload: { language: 'en-IN' },
    });
    assert.equal(first.statusCode, 402);
    assert.equal(ttsCalls, 1);
    assert.equal(guard.exhausted, true);

    const second = await app.inject({
      method: 'POST',
      url: `/api/tasks/${task.id}/nudges`,
      headers: { cookie },
      payload: { language: 'hi-IN' },
    });
    assert.equal(second.statusCode, 402);
    assert.equal(second.json().error.code, 'credits_exhausted');
    assert.equal(ttsCalls, 1);
  } finally {
    await app.close();
    store.close();
  }
});
