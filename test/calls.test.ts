import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { CreditsGuard } from '../src/limits.ts';
import { SarvamError } from '../src/sarvam/client.ts';
import { SarvamVoiceAgentsClient } from '../src/sarvam/voiceAgents.ts';
import { maskPhoneNumber, normalizePhoneNumber } from '../src/routes/calls.ts';
import { Store } from '../src/store.ts';
import {
  basePlan,
  fakeChat,
  fakeSpeech,
  fakeVision,
  fakeVoiceAgents,
  waitFor,
} from './helpers.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const clientOptions = {
  apiKey: 'va-key',
  baseUrl: 'https://apps.example',
  orgId: 'org-1',
  workspaceId: 'ws-1',
  appId: 'app-1',
  appVersion: 3,
  connectionId: 'conn-1',
  agentPhoneNumber: '+918040000000',
  maxRetries: 2,
  sleep: async () => {},
};

test('phone helpers normalize Indian formats and mask stored numbers', () => {
  assert.equal(normalizePhoneNumber('98765 43210'), '+919876543210');
  assert.equal(normalizePhoneNumber('098765-43210'), '+919876543210');
  assert.equal(normalizePhoneNumber('91 98765 43210'), '+919876543210');
  assert.equal(normalizePhoneNumber('+1 (415) 555-2671'), '+14155552671');
  assert.equal(normalizePhoneNumber('12345'), null);
  assert.equal(normalizePhoneNumber('abc'), null);
  assert.equal(maskPhoneNumber('+919876543210'), '+91••••••3210');
  assert.equal(maskPhoneNumber('+14155552671'), '+14••••••2671');
});

test('Voice Agents client is unconfigured until every workspace field is present', () => {
  assert.equal(new SarvamVoiceAgentsClient(clientOptions).configured, true);
  assert.equal(new SarvamVoiceAgentsClient({ ...clientOptions, apiKey: '' }).configured, false);
  assert.equal(new SarvamVoiceAgentsClient({ ...clientOptions, orgId: '' }).configured, false);
  assert.equal(new SarvamVoiceAgentsClient({ ...clientOptions, workspaceId: '' }).configured, false);
  assert.equal(new SarvamVoiceAgentsClient({ ...clientOptions, appId: '' }).configured, false);
  assert.equal(new SarvamVoiceAgentsClient({ ...clientOptions, appVersion: 0 }).configured, false);
  assert.equal(new SarvamVoiceAgentsClient({ ...clientOptions, connectionId: '' }).configured, false);
  assert.equal(
    new SarvamVoiceAgentsClient({ ...clientOptions, agentPhoneNumber: '' }).configured,
    false,
  );
});

test('Voice Agents client posts the instant outbound payload and returns attempt_id', async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const client = new SarvamVoiceAgentsClient({
    ...clientOptions,
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init: init ?? {} });
      return jsonResponse({ attempt_id: 'attempt-42' });
    },
  });
  const result = await client.placeCall({
    toPhoneNumber: '+919876543210',
    taskTitle: 'Pay BESCOM bill',
    language: 'hi-IN',
    openingMessage: 'Pay BESCOM bill. Open the bill.',
    variables: { task_title: 'Pay BESCOM bill', starter_step: 'Open the bill' },
    webhookUrl: 'https://app.example/api/webhooks/sarvam-voice?token=abc',
    metadata: { taskId: 'task-1' },
  });
  assert.deepEqual(result, { attemptId: 'attempt-42' });
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0]!.url,
    'https://apps.example/api/outbounds/v1/orgs/org-1/workspaces/ws-1/outbounds',
  );
  assert.equal(requests[0]!.init.method, 'POST');
  const headers = requests[0]!.init.headers as Record<string, string>;
  assert.equal(headers['X-API-Key'], 'va-key');
  assert.equal(headers['content-type'], 'application/json');
  const body = JSON.parse(String(requests[0]!.init.body)) as Record<string, any>;
  assert.deepEqual(body.user_config, { user_phone_number: '+919876543210' });
  assert.equal(body.app_config.app_id, 'app-1');
  assert.equal(body.app_config.app_version, 3);
  assert.deepEqual(body.app_config.connection_config, {
    connection_id: 'conn-1',
    agent_phone_number: '+918040000000',
  });
  assert.deepEqual(body.app_config.agent_variables, {
    task_title: 'Pay BESCOM bill',
    starter_step: 'Open the bill',
  });
  assert.deepEqual(body.app_config.app_overrides, {
    initial_bot_message: 'Pay BESCOM bill. Open the bill.',
    initial_language_name: 'Hindi',
  });
  assert.deepEqual(body.webhook_config, {
    url: 'https://app.example/api/webhooks/sarvam-voice?token=abc',
    metadata: { taskId: 'task-1' },
  });
});

test('Voice Agents client retries 503, fails fast on 402 and rejects missing attempt ids', async () => {
  let calls = 0;
  const retrying = new SarvamVoiceAgentsClient({
    ...clientOptions,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ detail: 'busy' }, 503);
      return jsonResponse({ attempt_id: 'attempt-2' });
    },
  });
  assert.deepEqual(
    await retrying.placeCall({ toPhoneNumber: '+919876543210', taskTitle: 'Pay bill', language: 'en-IN' }),
    { attemptId: 'attempt-2' },
  );
  assert.equal(calls, 2);

  let creditCalls = 0;
  const noCredits = new SarvamVoiceAgentsClient({
    ...clientOptions,
    fetchImpl: async () => {
      creditCalls += 1;
      return jsonResponse({ detail: 'Insufficient credits' }, 402);
    },
  });
  await assert.rejects(
    () => noCredits.placeCall({ toPhoneNumber: '+919876543210', taskTitle: 'Pay bill', language: 'en-IN' }),
    (err: unknown) => err instanceof SarvamError && err.status === 402,
  );
  assert.equal(creditCalls, 1);

  const missingId = new SarvamVoiceAgentsClient({
    ...clientOptions,
    fetchImpl: async () => jsonResponse({ ok: true }),
  });
  await assert.rejects(
    () => missingId.placeCall({ toPhoneNumber: '+919876543210', taskTitle: 'Pay bill', language: 'en-IN' }),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );

  const unauthorized = new SarvamVoiceAgentsClient({
    ...clientOptions,
    fetchImpl: async () => jsonResponse({ detail: 'Invalid API key' }, 401),
  });
  await assert.rejects(
    () => unauthorized.placeCall({ toPhoneNumber: '+919876543210', taskTitle: 'Pay bill', language: 'en-IN' }),
    (err: unknown) =>
      err instanceof SarvamError &&
      err.status === 401 &&
      Boolean(err.hint?.includes('SARVAM_VOICE_AGENTS_API_KEY')),
  );
});

const config = loadConfig({
  NODE_ENV: 'test',
  SARVAM_API_KEY: 'test-key',
  SARVAM_CHAT_MODEL: 'sarvam-105b',
  SARVAM_REASONING_EFFORT: 'low',
  COOKIE_SECURE: 'false',
  SARVAM_VOICE_AGENTS_WEBHOOK_URL: 'https://app.example/api/webhooks/sarvam-voice',
  SARVAM_VOICE_AGENTS_WEBHOOK_SECRET: 'hook-secret',
} as NodeJS.ProcessEnv);

function cookieFrom(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const first = Array.isArray(raw) ? String(raw[0]) : String(raw ?? '');
  return first.split(';')[0] ?? '';
}

async function setup(options: {
  voiceAgents?: ReturnType<typeof fakeVoiceAgents>;
  creditsGuard?: CreditsGuard;
} = {}) {
  const store = new Store(':memory:');
  const voiceAgents = options.voiceAgents ?? fakeVoiceAgents();
  const app = await buildApp({
    store,
    config,
    sarvam: fakeChat([JSON.stringify(basePlan({ language: 'en-IN' }))]),
    speech: fakeSpeech(),
    vision: fakeVision(),
    voiceAgents,
    creditsGuard: options.creditsGuard,
  });
  const session = await app.inject({ method: 'GET', url: '/api/session' });
  const cookie = cookieFrom(session.headers);
  const created = await app.inject({
    method: 'POST',
    url: '/api/inputs',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Pay BESCOM bill' }),
  });
  assert.equal(created.statusCode, 202);
  const { taskId } = created.json() as { taskId: string };
  await waitFor(() => (store.getTask(taskId)?.status === 'ready' ? true : false));
  return { store, voiceAgents, app, cookie, taskId };
}

test('POST /api/tasks/:id/calls places an outbound call and stores masked history', async () => {
  const { store, voiceAgents, app, cookie, taskId } = await setup();
  try {
    const res = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/calls`,
      headers: { cookie },
      payload: { phoneNumber: '98765 43210' },
    });
    assert.equal(res.statusCode, 201);
    const body = res.json();
    assert.equal(body.call.attemptId, 'attempt-1');
    assert.equal(body.call.phoneMasked, '+91••••••3210');
    assert.equal(body.call.status, 'initiated');
    assert.equal(body.calls.length, 1);
    assert.equal(voiceAgents.calls.length, 1);
    const placed = voiceAgents.calls[0]!;
    assert.equal(placed.toPhoneNumber, '+919876543210');
    assert.equal(placed.language, 'en-IN');
    assert.equal(placed.openingMessage, 'Pay electricity bill. Open the bill and find the consumer number');
    assert.equal(placed.variables?.task_title, 'Pay electricity bill');
    assert.equal(placed.variables?.starter_step, 'Open the bill and find the consumer number');
    assert.equal(placed.variables?.draft, 'Namaste, main bill aaj pay kar dunga.');
    assert.equal(
      placed.webhookUrl,
      'https://app.example/api/webhooks/sarvam-voice?token=hook-secret',
    );
    assert.deepEqual(placed.metadata, { taskId });

    const detail = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie } });
    assert.equal(detail.json().calls.length, 1);
    assert.equal(detail.json().calls[0].phoneMasked, '+91••••••3210');
  } finally {
    await app.close();
    store.close();
  }
});

test('call route validates phone numbers, configuration, ownership and credits', async () => {
  const { store, voiceAgents, app, cookie, taskId } = await setup();
  try {
    const invalid = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/calls`,
      headers: { cookie },
      payload: { phoneNumber: '123' },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(voiceAgents.calls.length, 0);

    const stranger = cookieFrom((await app.inject({ method: 'GET', url: '/api/session' })).headers);
    const hidden = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/calls`,
      headers: { cookie: stranger },
      payload: { phoneNumber: '+919876543210' },
    });
    assert.equal(hidden.statusCode, 404);
    assert.equal(voiceAgents.calls.length, 0);
  } finally {
    await app.close();
    store.close();
  }

  const unconfigured = await setup({ voiceAgents: fakeVoiceAgents({ configured: false }) });
  try {
    const res = await unconfigured.app.inject({
      method: 'POST',
      url: `/api/tasks/${unconfigured.taskId}/calls`,
      headers: { cookie: unconfigured.cookie },
      payload: { phoneNumber: '+919876543210' },
    });
    assert.equal(res.statusCode, 503);
    assert.equal(unconfigured.voiceAgents.calls.length, 0);
  } finally {
    await unconfigured.app.close();
    unconfigured.store.close();
  }

  const guard = new CreditsGuard();
  const blocked = await setup({ creditsGuard: guard });
  try {
    guard.markExhausted();
    const res = await blocked.app.inject({
      method: 'POST',
      url: `/api/tasks/${blocked.taskId}/calls`,
      headers: { cookie: blocked.cookie },
      payload: { phoneNumber: '+919876543210' },
    });
    assert.equal(res.statusCode, 402);
    assert.equal(blocked.voiceAgents.calls.length, 0);
  } finally {
    await blocked.app.close();
    blocked.store.close();
  }
});

test('call route maps upstream Sarvam failures and marks credits exhausted on 402', async () => {
  const guard = new CreditsGuard();
  const failing = await setup({
    voiceAgents: fakeVoiceAgents({
      error: new SarvamError('Insufficient credits', { status: 402, hint: 'Top up on Indus.' }),
    }),
    creditsGuard: guard,
  });
  try {
    const res = await failing.app.inject({
      method: 'POST',
      url: `/api/tasks/${failing.taskId}/calls`,
      headers: { cookie: failing.cookie },
      payload: { phoneNumber: '+919876543210' },
    });
    assert.equal(res.statusCode, 402);
    assert.equal(guard.exhausted, true);
    assert.equal(failing.store.listCallsForTask(failing.taskId).length, 0);
  } finally {
    await failing.app.close();
    failing.store.close();
  }
});

test('voice webhook verifies its token and updates call outcome and transcript', async () => {
  const { store, app, cookie, taskId } = await setup();
  try {
    const created = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/calls`,
      headers: { cookie },
      payload: { phoneNumber: '+919876543210' },
    });
    assert.equal(created.statusCode, 201);

    const payload = {
      attempt_id: 'attempt-1',
      status: 'connected',
      duration: 16.83,
      failure_reason: null,
      interaction_transcript: [
        { role: 'agent', en_text: 'Hello, this is Smaran about your bill.' },
        { role: 'user', en_text: 'Yes, tell me.' },
      ],
    };

    const badToken = await app.inject({
      method: 'POST',
      url: '/api/webhooks/sarvam-voice?token=wrong',
      payload,
    });
    assert.equal(badToken.statusCode, 401);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/webhooks/sarvam-voice?token=hook-secret',
      payload,
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { ok: true, updated: true });

    const detail = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie } });
    const call = detail.json().calls[0];
    assert.equal(call.status, 'connected');
    assert.equal(call.durationSec, 16.83);
    assert.deepEqual(call.transcript, [
      { role: 'agent', text: 'Hello, this is Smaran about your bill.' },
      { role: 'user', text: 'Yes, tell me.' },
    ]);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/webhooks/sarvam-voice?token=hook-secret',
      payload: { ...payload, attempt_id: 'missing-attempt' },
    });
    assert.equal(unknown.statusCode, 200);
    assert.deepEqual(unknown.json(), { ok: true, updated: false });

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/webhooks/sarvam-voice?token=hook-secret',
      payload: { attempt_id: 'attempt-1', status: 'weird' },
    });
    assert.equal(invalid.statusCode, 400);
  } finally {
    await app.close();
    store.close();
  }
});
