import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { CreditsGuard } from '../src/limits.ts';
import { SarvamError } from '../src/sarvam/client.ts';
import {
  COWORK_AGENT_INSTRUCTIONS,
  COWORK_AGENT_NAME,
  SarvamCoworkClient,
} from '../src/sarvam/cowork.ts';
import { Store } from '../src/store.ts';
import { basePlan, fakeChat, fakeCowork, fakeSpeech, fakeVision, waitFor } from './helpers.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function scriptedFetch(
  handler: (url: string, init: RequestInit, callIndex: number) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit, calls.length - 1);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test('SarvamCoworkClient ensures one deployed agent with Cowork headers', async () => {
  const { calls, fetchImpl } = scriptedFetch((url) => {
    if (url.endsWith('/v2/agents')) return jsonResponse({ id: 'agent-123', name: COWORK_AGENT_NAME }, 201);
    if (url.endsWith('/v2/agents/agent-123/versions')) return jsonResponse({ id: 'ver-1' }, 201);
    if (url.endsWith('/v2/agents/agent-123/deploy')) return jsonResponse({ ok: true });
    return jsonResponse({ detail: 'unexpected' }, 404);
  });
  const client = new SarvamCoworkClient({
    apiKey: 'secret-key',
    baseUrl: 'https://cowork.example/',
    fetchImpl,
  });

  const [first, second] = await Promise.all([client.ensureAgent(), client.ensureAgent()]);
  assert.equal(first, 'agent-123');
  assert.equal(second, 'agent-123');
  assert.equal(await client.ensureAgent(), 'agent-123');
  assert.equal(calls.length, 3);

  assert.equal(calls[0]!.url, 'https://cowork.example/v2/agents');
  assert.equal(calls[0]!.init.method, 'POST');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer secret-key');
  assert.equal(headers['X-Panja-Origin'], 'managed_agents');
  assert.equal(headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    name: COWORK_AGENT_NAME,
    instructions: COWORK_AGENT_INSTRUCTIONS,
  });

  assert.equal(calls[1]!.url, 'https://cowork.example/v2/agents/agent-123/versions');
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), {
    note: 'Initial Smaran follow-through coach',
  });
  assert.equal(calls[2]!.url, 'https://cowork.example/v2/agents/agent-123/deploy');
  assert.equal(calls[2]!.init.method, 'POST');
  assert.equal(String(calls[2]!.init.body), '{}');
});

test('SarvamCoworkClient retries agent creation after a failure and validates ids', async () => {
  let failFirst = true;
  const { calls, fetchImpl } = scriptedFetch((url) => {
    if (url.endsWith('/v2/agents')) {
      if (failFirst) {
        failFirst = false;
        return jsonResponse({ detail: 'unauthorized' }, 401);
      }
      return jsonResponse({ id: 'agent-retry' }, 201);
    }
    if (url.endsWith('/versions')) return jsonResponse({ id: 'v' }, 201);
    if (url.endsWith('/deploy')) return jsonResponse({ ok: true });
    return jsonResponse({}, 404);
  });
  const client = new SarvamCoworkClient({ apiKey: 'secret-key', fetchImpl });
  await assert.rejects(
    () => client.ensureAgent(),
    (err: unknown) => err instanceof SarvamError && err.status === 401,
  );
  assert.equal(calls.length, 1);
  assert.equal(await client.ensureAgent(), 'agent-retry');
  assert.equal(calls.length, 4);

  const missingId = new SarvamCoworkClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => jsonResponse({ name: 'no id' }, 201)) as typeof fetch,
  });
  await assert.rejects(
    () => missingId.ensureAgent(),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );

  const noKey = new SarvamCoworkClient({ apiKey: '' });
  assert.equal(noKey.configured, false);
  await assert.rejects(
    () => noKey.ensureAgent(),
    (err: unknown) => err instanceof SarvamError && err.status === 401,
  );
});

test('SarvamCoworkClient creates conversations, sends messages and extracts assistant text', async () => {
  const { calls, fetchImpl } = scriptedFetch((url, init) => {
    if (url.endsWith('/v1/conversations')) return jsonResponse({ id: 'conv-9' }, 201);
    if (url.endsWith('/v1/responses')) return jsonResponse({ responseId: 'resp-9', status: 'in_progress' }, 202);
    if (url.endsWith('/responses/resp-9/status')) {
      const statusCall = calls.filter((call) => call.url.endsWith('/status')).length;
      return jsonResponse({ status: statusCall === 1 ? 'queued' : 'completed' });
    }
    if (url.endsWith('/responses/resp-9')) {
      return jsonResponse({
        output: [
          { role: 'user', parts: [{ type: 'text', text: 'user message ignored' }] },
          {
            role: 'assistant',
            parts: [
              { type: 'reasoning', text: 'internal thoughts' },
              { type: 'text', text: 'First, open the bill.' },
              { type: 'text', text: 'Then tap Pay.' },
            ],
          },
        ],
      });
    }
    return jsonResponse({ detail: 'unexpected' }, 404);
  });
  const sleeps: number[] = [];
  const client = new SarvamCoworkClient({
    apiKey: 'secret-key',
    baseUrl: 'https://cowork.example',
    fetchImpl,
    pollIntervalMs: 25,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  const conversationId = await client.createConversation('agent-123');
  assert.equal(conversationId, 'conv-9');
  assert.equal(calls[0]!.url, 'https://cowork.example/v1/conversations');
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { agentId: 'agent-123' });

  const responseId = await client.sendMessage(conversationId, 'agent-123', 'What do I do first?');
  assert.equal(responseId, 'resp-9');
  assert.equal(calls[1]!.url, 'https://cowork.example/v1/responses');
  const body = JSON.parse(String(calls[1]!.init.body)) as {
    id: string;
    agentId: string;
    stream: boolean;
    message: { id: string; role: string; parts: Array<{ type: string; text: string }> };
  };
  assert.equal(body.id, 'conv-9');
  assert.equal(body.agentId, 'agent-123');
  assert.equal(body.stream, false);
  assert.equal(body.message.role, 'user');
  assert.equal(body.message.parts[0]!.type, 'text');
  assert.equal(body.message.parts[0]!.text, 'What do I do first?');
  assert.ok(body.message.id.length > 0);

  const reply = await client.waitForReply(conversationId, responseId);
  assert.equal(reply, 'First, open the bill.\n\nThen tap Pay.');
  assert.deepEqual(sleeps, [25]);
  assert.equal(calls[2]!.url, 'https://cowork.example/v1/conversations/conv-9/responses/resp-9/status');
  assert.equal(calls.at(-1)!.url, 'https://cowork.example/v1/conversations/conv-9/responses/resp-9');
});

test('SarvamCoworkClient falls back to body id, surfaces failures, timeouts and empty replies', async () => {
  const fallbackId = new SarvamCoworkClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => jsonResponse({ id: 'response-from-id' })) as typeof fetch,
  });
  assert.equal(await fallbackId.sendMessage('conv', 'agent', 'hi'), 'response-from-id');

  const missingConv = new SarvamCoworkClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => jsonResponse({}, 201)) as typeof fetch,
  });
  await assert.rejects(
    () => missingConv.createConversation('agent'),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );

  const missingResp = new SarvamCoworkClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => jsonResponse({ status: 'in_progress' }, 202)) as typeof fetch,
  });
  await assert.rejects(
    () => missingResp.sendMessage('conv', 'agent', 'hi'),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );

  const failedStatus = new SarvamCoworkClient({
    apiKey: 'secret-key',
    fetchImpl: (async () =>
      jsonResponse({ status: 'failed', error: { message: 'Model overloaded' } })) as typeof fetch,
  });
  await assert.rejects(
    () => failedStatus.waitForReply('conv', 'resp'),
    (err: unknown) =>
      err instanceof SarvamError && err.status === 502 && /Model overloaded/.test(err.message),
  );

  const timedOut = new SarvamCoworkClient({
    apiKey: 'secret-key',
    maxWaitMs: 0,
    fetchImpl: (async () => jsonResponse({ status: 'in_progress' })) as typeof fetch,
  });
  await assert.rejects(
    () => timedOut.waitForReply('conv', 'resp'),
    (err: unknown) => err instanceof SarvamError && err.status === 504,
  );

  const emptyReply = new SarvamCoworkClient({
    apiKey: 'secret-key',
    fetchImpl: (async (url: string | URL | Request) => {
      if (String(url).endsWith('/status')) return jsonResponse({ status: 'completed' });
      return jsonResponse({ output: [{ role: 'assistant', parts: [{ type: 'reasoning', text: 'only thoughts' }] }] });
    }) as typeof fetch,
  });
  await assert.rejects(
    () => emptyReply.waitForReply('conv', 'resp'),
    (err: unknown) => err instanceof SarvamError && err.status === 502 && /empty reply/i.test(err.message),
  );

  let creditCalls = 0;
  const noCredits = new SarvamCoworkClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => {
      creditCalls += 1;
      return jsonResponse({ detail: 'Insufficient credits' }, 402);
    }) as typeof fetch,
    sleep: async () => {},
  });
  await assert.rejects(
    () => noCredits.createConversation('agent'),
    (err: unknown) => err instanceof SarvamError && err.status === 402,
  );
  assert.equal(creditCalls, 1);
});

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

async function setup(options: {
  cowork?: ReturnType<typeof fakeCowork>;
  config?: typeof config;
  creditsGuard?: CreditsGuard;
} = {}) {
  const store = new Store(':memory:');
  const cowork = options.cowork ?? fakeCowork();
  const app = await buildApp({
    store,
    config: options.config ?? config,
    sarvam: fakeChat([JSON.stringify(basePlan({ language: 'en-IN' }))]),
    speech: fakeSpeech(),
    vision: fakeVision(),
    cowork,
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
  return { store, cowork, app, cookie, taskId };
}

test('POST /api/tasks/:id/cowork creates one agent + conversation per task and stores the exchange', async () => {
  const { store, cowork, app, cookie, taskId } = await setup();
  try {
    const initial = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/cowork`, headers: { cookie } });
    assert.equal(initial.statusCode, 200);
    assert.deepEqual(initial.json(), { messages: [], session: null });

    const first = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/cowork`,
      headers: { cookie },
      payload: { message: '  What is the first step?  ' },
    });
    assert.equal(first.statusCode, 201);
    const firstBody = first.json();
    assert.equal(firstBody.messages.length, 2);
    assert.equal(firstBody.messages[0].role, 'user');
    assert.equal(firstBody.messages[0].content, 'What is the first step?');
    assert.equal(firstBody.messages[1].role, 'assistant');
    assert.equal(firstBody.messages[1].content, cowork.reply);
    assert.equal(cowork.ensureCalls, 1);
    assert.equal(store.getAppState('cowork_agent_id'), 'agent-1');
    assert.deepEqual(cowork.conversations, ['agent-1']);
    assert.deepEqual(cowork.sent, [
      { conversationId: 'conv-1', agentId: 'agent-1', text: 'What is the first step?' },
    ]);
    assert.deepEqual(cowork.waits, [{ conversationId: 'conv-1', responseId: 'resp-1' }]);

    const second = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/cowork`,
      headers: { cookie },
      payload: { message: 'Help me write the message.' },
    });
    assert.equal(second.statusCode, 201);
    assert.equal(second.json().messages.length, 4);
    assert.equal(cowork.ensureCalls, 1);
    assert.equal(cowork.conversations.length, 1);
    assert.equal(cowork.sent.length, 2);
    assert.equal(cowork.sent[1]!.conversationId, 'conv-1');

    const listed = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/cowork`, headers: { cookie } });
    const listedBody = listed.json();
    assert.equal(listedBody.messages.length, 4);
    assert.equal(listedBody.session.conversationId, 'conv-1');
    assert.equal(listedBody.session.agentId, 'agent-1');

    const detail = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie } });
    assert.equal(detail.json().coworkMessages.length, 4);

    // Tasks are isolated: another workspace cannot read or write the chat.
    const stranger = cookieFrom((await app.inject({ method: 'GET', url: '/api/session' })).headers);
    const hiddenGet = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/cowork`,
      headers: { cookie: stranger },
    });
    assert.equal(hiddenGet.statusCode, 404);
    const hiddenPost = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/cowork`,
      headers: { cookie: stranger },
      payload: { message: 'hi' },
    });
    assert.equal(hiddenPost.statusCode, 404);
  } finally {
    await app.close();
    store.close();
  }
});

test('cowork route reuses configured or stored agent ids without creating a new agent', async () => {
  const fixedConfig = loadConfig({
    NODE_ENV: 'test',
    SARVAM_API_KEY: 'test-key',
    SARVAM_COWORK_AGENT_ID: 'agent-fixed',
    COOKIE_SECURE: 'false',
  } as NodeJS.ProcessEnv);
  const fromConfig = await setup({ config: fixedConfig });
  try {
    const res = await fromConfig.app.inject({
      method: 'POST',
      url: `/api/tasks/${fromConfig.taskId}/cowork`,
      headers: { cookie: fromConfig.cookie },
      payload: { message: 'hi' },
    });
    assert.equal(res.statusCode, 201);
    assert.equal(fromConfig.cowork.ensureCalls, 0);
    assert.deepEqual(fromConfig.cowork.conversations, ['agent-fixed']);
    assert.equal(fromConfig.cowork.sent[0]!.agentId, 'agent-fixed');
    assert.equal(fromConfig.store.getAppState('cowork_agent_id'), null);
  } finally {
    await fromConfig.app.close();
    fromConfig.store.close();
  }

  const fromState = await setup();
  try {
    fromState.store.setAppState('cowork_agent_id', 'agent-saved');
    const res = await fromState.app.inject({
      method: 'POST',
      url: `/api/tasks/${fromState.taskId}/cowork`,
      headers: { cookie: fromState.cookie },
      payload: { message: 'hi' },
    });
    assert.equal(res.statusCode, 201);
    assert.equal(fromState.cowork.ensureCalls, 0);
    assert.deepEqual(fromState.cowork.conversations, ['agent-saved']);
  } finally {
    await fromState.app.close();
    fromState.store.close();
  }

  const fromStateBoth = await setup({ config: fixedConfig });
  try {
    fromStateBoth.store.setAppState('cowork_agent_id', 'agent-saved');
    await fromStateBoth.app.inject({
      method: 'POST',
      url: `/api/tasks/${fromStateBoth.taskId}/cowork`,
      headers: { cookie: fromStateBoth.cookie },
      payload: { message: 'hi' },
    });
    assert.deepEqual(fromStateBoth.cowork.conversations, ['agent-fixed']);
  } finally {
    await fromStateBoth.app.close();
    fromStateBoth.store.close();
  }
});

test('cowork route validates messages, maps config/credit/upstream errors and retries agent creation', async () => {
  const { store, cowork, app, cookie, taskId } = await setup();
  try {
    for (const payload of [{ message: '' }, { message: '   ' }, { message: 'x'.repeat(1001) }, { message: 'hi', extra: true }]) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/tasks/${taskId}/cowork`,
        headers: { cookie },
        payload,
      });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }
    const missing = await app.inject({
      method: 'POST',
      url: '/api/tasks/nope/cowork',
      headers: { cookie },
      payload: { message: 'hi' },
    });
    assert.equal(missing.statusCode, 404);
    const missingGet = await app.inject({ method: 'GET', url: '/api/tasks/nope/cowork', headers: { cookie } });
    assert.equal(missingGet.statusCode, 404);
    assert.equal(cowork.sent.length, 0);

    // Agent creation failures do not stick and are retried on the next request.
    cowork.errors.ensure = new SarvamError('Bad key', { status: 401, hint: 'Check SARVAM_API_KEY.' });
    const failedEnsure = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/cowork`,
      headers: { cookie },
      payload: { message: 'hi' },
    });
    assert.equal(failedEnsure.statusCode, 401);
    assert.match(failedEnsure.json().error.hint, /SARVAM_API_KEY/);
    assert.equal(cowork.ensureCalls, 1);
    assert.equal(store.getAppState('cowork_agent_id'), null);
    assert.equal(store.listCoworkMessages(taskId).length, 0);

    cowork.errors.ensure = undefined;
    const recovered = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/cowork`,
      headers: { cookie },
      payload: { message: 'hi' },
    });
    assert.equal(recovered.statusCode, 201);
    assert.equal(cowork.ensureCalls, 2);

    // A network/unknown error becomes a safe 502 without storing a half exchange.
    cowork.errors.waitForReply = new Error('socket hang up');
    const broken = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/cowork`,
      headers: { cookie },
      payload: { message: 'second' },
    });
    assert.equal(broken.statusCode, 502);
    assert.equal(broken.json().error.message, 'Could not reach Cowork right now.');
    assert.equal(store.listCoworkMessages(taskId).length, 2);
    cowork.errors.waitForReply = undefined;

    // A 402 marks the credit breaker, so the next call fails before contacting Cowork.
    cowork.errors.sendMessage = new SarvamError('Insufficient credits', { status: 402 });
    const noCredits = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/cowork`,
      headers: { cookie },
      payload: { message: 'third' },
    });
    assert.equal(noCredits.statusCode, 402);
    cowork.errors.sendMessage = undefined;
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/cowork`,
      headers: { cookie },
      payload: { message: 'fourth' },
    });
    assert.equal(blocked.statusCode, 402);
    assert.equal(blocked.json().error.code, 'credits_exhausted');
  } finally {
    await app.close();
    store.close();
  }

  const unconfigured = await setup({ cowork: fakeCowork({ configured: false }) });
  try {
    const res = await unconfigured.app.inject({
      method: 'POST',
      url: `/api/tasks/${unconfigured.taskId}/cowork`,
      headers: { cookie: unconfigured.cookie },
      payload: { message: 'hi' },
    });
    assert.equal(res.statusCode, 503);
    assert.match(res.json().error.hint, /SARVAM_API_KEY/);
  } finally {
    await unconfigured.app.close();
    unconfigured.store.close();
  }

  const guard = new CreditsGuard();
  const blockedUpFront = await setup({ creditsGuard: guard });
  guard.markExhausted();
  try {
    const res = await blockedUpFront.app.inject({
      method: 'POST',
      url: `/api/tasks/${blockedUpFront.taskId}/cowork`,
      headers: { cookie: blockedUpFront.cookie },
      payload: { message: 'hi' },
    });
    assert.equal(res.statusCode, 402);
    assert.equal(blockedUpFront.cowork.ensureCalls, 0);
  } finally {
    await blockedUpFront.app.close();
    blockedUpFront.store.close();
  }
});
