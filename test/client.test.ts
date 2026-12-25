import test from 'node:test';
import assert from 'node:assert/strict';
import { SarvamClient, SarvamError, extractJson } from '../src/sarvam/client.ts';

const baseOptions = {
  model: 'sarvam-105b',
  messages: [{ role: 'user' as const, content: 'hi' }],
  responseFormat: { type: 'json_schema' as const, name: 'task_plan', schema: { type: 'object' } },
};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const okBody = {
  id: 'chatcmpl-1',
  model: 'sarvam-105b',
  choices: [{ message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
  usage: { total_tokens: 12 },
};

test('successful chat returns content and sends the expected request', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return jsonResponse(okBody, 200, { 'x-request-id': 'req-123' });
  };
  const client = new SarvamClient({ apiKey: 'secret-key', fetchImpl, sleep: async () => {} });
  const result = await client.chat({ ...baseOptions, temperature: 0.2, maxTokens: 900, reasoningEffort: 'low' });

  assert.equal(result.content, '{"ok":true}');
  assert.equal(result.requestId, 'req-123');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.sarvam.ai/v2/chat/completions');
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers['api-subscription-key'], 'secret-key');
  const sent = JSON.parse(String(calls[0]?.init.body));
  assert.equal(sent.model, 'sarvam-105b');
  assert.equal(sent.max_tokens, 900);
  assert.equal(sent.reasoning_effort, 'low');
  assert.equal(sent.response_format.type, 'json_schema');
  assert.equal(sent.response_format.json_schema.strict, true);
});

test('402 out of credits fails fast without retrying and mentions credits', async () => {
  let count = 0;
  const client = new SarvamClient({
    apiKey: 'k',
    fetchImpl: async () => {
      count += 1;
      return jsonResponse({ error: { message: 'Insufficient credits' } }, 402);
    },
    sleep: async () => {},
  });
  await assert.rejects(client.chat(baseOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 402);
    assert.match(err.hint ?? '', /credits/i);
    return true;
  });
  assert.equal(count, 1);
});

test('403 bad key fails fast with a key hint', async () => {
  let count = 0;
  const client = new SarvamClient({
    apiKey: 'bad',
    fetchImpl: async () => {
      count += 1;
      return jsonResponse({ error: { message: 'Invalid API key', code: 'invalid_api_key_error' } }, 403);
    },
    sleep: async () => {},
  });
  await assert.rejects(client.chat(baseOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 403);
    assert.match(err.hint ?? '', /SARVAM_API_KEY/);
    return true;
  });
  assert.equal(count, 1);
});

test('429 retries honoring Retry-After, then succeeds', async () => {
  let count = 0;
  const sleeps: number[] = [];
  const client = new SarvamClient({
    apiKey: 'k',
    fetchImpl: async () => {
      count += 1;
      if (count === 1) return jsonResponse({ error: { message: 'Rate limited' } }, 429, { 'retry-after': '2' });
      return jsonResponse(okBody);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const result = await client.chat(baseOptions);
  assert.equal(result.content, '{"ok":true}');
  assert.equal(count, 2);
  assert.deepEqual(sleeps, [2000]);
});

test('5xx is retried up to maxRetries then throws', async () => {
  let count = 0;
  const sleeps: number[] = [];
  const client = new SarvamClient({
    apiKey: 'k',
    maxRetries: 2,
    fetchImpl: async () => {
      count += 1;
      return jsonResponse({ error: { message: 'Overloaded' } }, 503);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  await assert.rejects(client.chat(baseOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 503);
    return true;
  });
  assert.equal(count, 3);
  assert.equal(sleeps.length, 2);
});

test('empty content is rejected instead of returning garbage', async () => {
  const client = new SarvamClient({
    apiKey: 'k',
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }),
    sleep: async () => {},
  });
  await assert.rejects(client.chat(baseOptions), /empty response/i);
});

test('missing API key throws 401 without calling fetch', async () => {
  let count = 0;
  const client = new SarvamClient({
    apiKey: '',
    fetchImpl: async () => {
      count += 1;
      return jsonResponse(okBody);
    },
  });
  assert.equal(client.configured, false);
  await assert.rejects(client.chat(baseOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 401);
    return true;
  });
  assert.equal(count, 0);
});

test('extractJson tolerates fences and surrounding prose', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Here you go: {"a":{"b":2}} thanks'), { a: { b: 2 } });
  assert.throws(() => extractJson('not json at all'));
});
