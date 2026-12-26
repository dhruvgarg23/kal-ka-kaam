import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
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

async function setup(responses: Array<string | Error> = [JSON.stringify(basePlan())]) {
  const store = new Store(':memory:');
  const sarvam = fakeChat(responses);
  const speech = fakeSpeech();
  const vision = fakeVision();
  const app = await buildApp({ store, config, sarvam, speech, vision });
  return { store, sarvam, app };
}

test('health, config and samples endpoints respond', async () => {
  const { app, store } = await setup();
  try {
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.statusCode, 200);
    const healthBody = health.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.hasSarvamKey, true);
    assert.equal(healthBody.chatModel, 'sarvam-105b');
    assert.equal(healthBody.db, true);

    const cfg = await app.inject({ method: 'GET', url: '/api/config' });
    assert.equal(cfg.statusCode, 200);
    assert.equal(cfg.json().languages.length, 11);
    assert.equal(cfg.json().maxTextChars, 4000);

    const samples = await app.inject({ method: 'GET', url: '/api/samples' });
    assert.equal(samples.statusCode, 200);
    assert.equal(samples.json().samples.length, 3);
  } finally {
    await app.close();
    store.close();
  }
});

test('session creates an anonymous workspace once and PATCH stores optional contact fields', async () => {
  const { app, store } = await setup();
  try {
    const first = await app.inject({ method: 'GET', url: '/api/session' });
    assert.equal(first.statusCode, 200);
    const cookie = cookieFrom(first.headers);
    assert.match(cookie, /^kk_sid=/);
    const workspace = first.json().workspace;
    assert.equal(workspace.email, null);
    assert.equal(workspace.phone, null);
    assert.equal(workspace.timezone, 'Asia/Kolkata');

    const second = await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } });
    assert.equal(second.json().workspace.id, workspace.id);
    assert.equal(second.headers['set-cookie'], undefined);

    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/session',
      headers: { cookie },
      payload: { email: 'dhruv@example.com', phone: '+91 98765 43210', defaultLanguage: 'hi-IN' },
    });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json().workspace.email, 'dhruv@example.com');
    assert.equal(patched.json().workspace.defaultLanguage, 'hi-IN');

    const bad = await app.inject({
      method: 'PATCH',
      url: '/api/session',
      headers: { cookie },
      payload: { email: 'not-an-email' },
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.status, 400);
  } finally {
    await app.close();
    store.close();
  }
});

test('text input -> async plan job -> task ready -> mark done/undo', async () => {
  const { app, store } = await setup();
  try {
    const session = await app.inject({ method: 'GET', url: '/api/session' });
    const cookie = cookieFrom(session.headers);

    const created = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie },
      payload: { text: 'Mera BESCOM bill due 27 Dec, ₹1,240' },
    });
    assert.equal(created.statusCode, 202);
    const { inputId, taskId, jobId } = created.json();
    assert.ok(inputId && taskId && jobId);

    await waitFor(() => (store.getJob(jobId)?.status === 'done' ? true : false));

    const detail = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie } });
    assert.equal(detail.statusCode, 200);
    const body = detail.json();
    assert.equal(body.task.status, 'ready');
    assert.equal(body.task.title, 'Pay electricity bill');
    assert.equal(body.steps.length, 2);
    assert.equal(body.drafts.length, 1);
    const stages = body.events.filter((e: { type: string }) => e.type === 'stage').map((e: { payload: { stage: string } }) => e.payload.stage);
    assert.deepEqual(stages, ['captured', 'understood', 'planned', 'ready']);

    const job = await app.inject({ method: 'GET', url: `/api/jobs/${jobId}`, headers: { cookie } });
    assert.equal(job.statusCode, 200);
    assert.equal(job.json().job.status, 'done');

    const done = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskId}`,
      headers: { cookie },
      payload: { status: 'done' },
    });
    assert.equal(done.statusCode, 200);
    assert.equal(done.json().task.status, 'done');
    assert.ok(done.json().task.completedAt);

    const undo = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskId}`,
      headers: { cookie },
      payload: { status: 'ready' },
    });
    assert.equal(undo.statusCode, 200);
    assert.equal(undo.json().task.status, 'ready');
    assert.equal(undo.json().task.completedAt, null);
  } finally {
    await app.close();
    store.close();
  }
});

test('workspaces are isolated: another browser cannot read someone else\'s task', async () => {
  const { app, store } = await setup();
  try {
    const owner = cookieFrom((await app.inject({ method: 'GET', url: '/api/session' })).headers);
    const created = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie: owner },
      payload: { text: 'Landlord ko message karna hai' },
    });
    const { taskId, jobId } = created.json();
    await waitFor(() => (store.getJob(jobId)?.status === 'done' ? true : false));

    const stranger = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}` });
    assert.equal(stranger.statusCode, 404);
    const strangerJob = await app.inject({ method: 'GET', url: `/api/jobs/${jobId}` });
    assert.equal(strangerJob.statusCode, 404);
    const strangerPatch = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskId}`,
      payload: { status: 'done' },
    });
    assert.equal(strangerPatch.statusCode, 404);
  } finally {
    await app.close();
    store.close();
  }
});

test('validation errors use the error envelope', async () => {
  const { app, store } = await setup();
  try {
    const cookie = cookieFrom((await app.inject({ method: 'GET', url: '/api/session' })).headers);

    const empty = await app.inject({ method: 'POST', url: '/api/inputs', headers: { cookie }, payload: { text: '   ' } });
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error.status, 400);

    const wrongType = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie, 'content-type': 'text/plain' },
      payload: 'hello',
    });
    assert.equal(wrongType.statusCode, 415);
    assert.match(wrongType.json().error.hint, /application\/json/);

    const malformed = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie, 'content-type': 'application/json' },
      payload: '{"text": ',
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.json().error.status, 400);

    const missing = await app.inject({ method: 'GET', url: '/api/tasks/does-not-exist', headers: { cookie } });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.status, 404);

    const unknown = await app.inject({ method: 'GET', url: '/api/nope' });
    assert.equal(unknown.statusCode, 404);
  } finally {
    await app.close();
    store.close();
  }
});

test('degraded mode returns a ready fallback task when Sarvam fails', async () => {
  const { app, store } = await setup([new Error('network down')]);
  try {
    const cookie = cookieFrom((await app.inject({ method: 'GET', url: '/api/session' })).headers);
    // fakeChat rethrows a plain Error, which the client would wrap; orchestrator maps it to degraded.
    const created = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie },
      payload: { text: 'Kuch zaroori kaam' },
    });
    const { taskId, jobId } = created.json();
    await waitFor(() => (store.getJob(jobId)?.status === 'done' ? true : false));
    const detail = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie } });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().task.degraded, true);
    assert.equal(detail.json().task.status, 'ready');
    assert.equal(detail.json().steps.length, 3);
  } finally {
    await app.close();
    store.close();
  }
});

test('static page is served at /', async () => {
  const { app, store } = await setup();
  try {
    const page = await app.inject({ method: 'GET', url: '/' });
    assert.equal(page.statusCode, 200);
    assert.match(page.headers['content-type'] ?? '', /text\/html/);
    assert.match(page.body, /Kal Ka Kaam/);
    const js = await app.inject({ method: 'GET', url: '/app.js' });
    assert.equal(js.statusCode, 200);
    const css = await app.inject({ method: 'GET', url: '/styles.css' });
    assert.equal(css.statusCode, 200);
  } finally {
    await app.close();
    store.close();
  }
});
