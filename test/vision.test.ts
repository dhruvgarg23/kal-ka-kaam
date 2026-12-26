import test from 'node:test';
import assert from 'node:assert/strict';
import { SarvamError } from '../src/sarvam/client.ts';
import {
  DEFAULT_EXTRACTION_SCHEMA,
  SarvamVisionClient,
  normalizeExtraction,
} from '../src/sarvam/vision.ts';
import { pngBytes } from './helpers.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const submitBody = { job_id: 'job-1', status: 'pending', run_id: 'run-1' };

const resultsBody = {
  job_id: 'job-1',
  type: 'extract',
  status: 'completed',
  usage: { pages_total: 1 },
  result: {
    document_type: 'Electricity Bill / Tax Invoice',
    vendor: 'BESCOM',
    amount_rupees: 1240,
    due_date: '27 December 2026',
    reference_number: '4821 7390 118',
    action_required: 'Pay on or before 27 December 2026.',
    summary: null,
  },
  annotations: {
    document_type: { confidence: 0.9487, sources: [] },
    vendor: { confidence: 0.79 },
    amount_rupees: { confidence: 0.9912 },
    due_date: { confidence: 0.9829 },
    reference_number: { confidence: 0.9852 },
    action_required: { confidence: 0.7888 },
    summary: { confidence: 0 },
  },
};

const extractOptions = {
  bytes: pngBytes(),
  filename: 'bill.png',
  mimeType: 'image/png',
};

function routeFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  calls: Array<{ url: string; init: RequestInit }>,
): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  };
}

test('vision extract submits, polls pending -> completed, fetches results and normalizes fields', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let statusCalls = 0;
  const sleeps: number[] = [];
  const client = new SarvamVisionClient({
    apiKey: 'secret-key',
    pollIntervalMs: 700,
    fetchImpl: routeFetch((url, init) => {
      if (url.endsWith('/doc-ai/v1/job/extract') && init.method === 'POST') {
        return jsonResponse(submitBody, 201);
      }
      if (url.endsWith('/doc-ai/v1/job/job-1/status')) {
        statusCalls += 1;
        return jsonResponse({
          job_id: 'job-1',
          status: statusCalls === 1 ? 'pending' : 'completed',
          usage: {},
        });
      }
      if (url.endsWith('/doc-ai/v1/job/job-1/results')) {
        return jsonResponse(resultsBody);
      }
      throw new Error(`unexpected url ${url}`);
    }, calls),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(client.configured, true);

  const result = await client.extract(extractOptions);
  assert.deepEqual(result.fields, resultsBody.result);
  assert.equal(result.status, 'completed');
  assert.equal(result.confidence.amount_rupees, 0.9912);
  assert.equal(result.confidence.summary, 0);
  assert.equal(result.confidence.vendor, 0.79);

  assert.equal(calls.length, 4);
  const submit = calls[0]!;
  assert.equal(submit.url, 'https://api.sarvam.ai/doc-ai/v1/job/extract');
  const headers = submit.init.headers as Record<string, string>;
  assert.equal(headers['api-subscription-key'], 'secret-key');
  assert.match(headers['Idempotency-Key'] ?? '', /^[0-9a-f-]{36}$/);
  const form = submit.init.body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get('language'), 'en-IN');
  assert.equal(form.get('mode'), 'basic');
  assert.equal(form.get('model'), 'sarvam-vision-v1');
  assert.equal(form.get('output_format'), 'json');
  const sentSchema = JSON.parse(String(form.get('schema')));
  assert.deepEqual(sentSchema, JSON.parse(JSON.stringify(DEFAULT_EXTRACTION_SCHEMA)));
  assert.deepEqual(Object.keys(sentSchema.properties).sort(), [
    'action_required',
    'amount_rupees',
    'document_type',
    'due_date',
    'reference_number',
    'summary',
    'vendor',
  ]);
  assert.equal(sentSchema.required.length, 7);
  const file = form.get('file');
  assert.ok(file instanceof Blob);
  assert.equal((file as File).name, 'bill.png');
  assert.equal((file as File).type, 'image/png');
  assert.equal(file.size, pngBytes().length);

  const statusCall = calls[1]!;
  assert.equal(statusCall.url, 'https://api.sarvam.ai/doc-ai/v1/job/job-1/status');
  assert.equal(statusCall.init.method, 'GET');
  assert.equal((statusCall.init.headers as Record<string, string>)['api-subscription-key'], 'secret-key');
  assert.equal(calls[2]?.url, statusCall.url);
  assert.equal(calls[3]?.url, 'https://api.sarvam.ai/doc-ai/v1/job/job-1/results');
  assert.deepEqual(sleeps, [700]);
});

test('partially_completed is terminal and still fetches results', async () => {
  const client = new SarvamVisionClient({
    apiKey: 'k',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/extract')) return jsonResponse(submitBody, 201);
      if (url.endsWith('/status')) return jsonResponse({ job_id: 'job-1', status: 'partially_completed' });
      return jsonResponse({ ...resultsBody, status: 'partially_completed' });
    },
    sleep: async () => {},
  });
  const result = await client.extract(extractOptions);
  assert.equal(result.status, 'partially_completed');
  assert.equal(result.fields.amount_rupees, 1240);
});

test('failed and rejected jobs throw a safe SarvamError without fetching results', async () => {
  for (const status of ['failed', 'rejected']) {
    let resultsFetched = false;
    const client = new SarvamVisionClient({
      apiKey: 'k',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/extract')) return jsonResponse(submitBody, 201);
        if (url.endsWith('/status')) return jsonResponse({ job_id: 'job-1', status });
        resultsFetched = true;
        return jsonResponse(resultsBody);
      },
      sleep: async () => {},
    });
    await assert.rejects(client.extract(extractOptions), (err: unknown) => {
      assert.ok(err instanceof SarvamError);
      assert.equal(err.status, 502);
      assert.match(err.message, new RegExp(status));
      assert.doesNotMatch(err.message, /secret|^k$/);
      return true;
    });
    assert.equal(resultsFetched, false);
  }
});

test('polling times out with 504 when the job never completes', async () => {
  let statusCalls = 0;
  let submitCalls = 0;
  const sleeps: number[] = [];
  const client = new SarvamVisionClient({
    apiKey: 'k',
    pollIntervalMs: 800,
    jobTimeoutMs: 2500,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/extract')) {
        submitCalls += 1;
        return jsonResponse(submitBody, 201);
      }
      statusCalls += 1;
      return jsonResponse({ job_id: 'job-1', status: 'processing' });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  await assert.rejects(client.extract(extractOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 504);
    assert.match(err.message, /timed out/i);
    return true;
  });
  assert.equal(submitCalls, 1);
  assert.ok(statusCalls >= 2);
  assert.ok(sleeps.every((ms) => ms === 800));
});

test('submit retries 503 with the same Idempotency-Key, but 402 fails fast', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let submits = 0;
  const client = new SarvamVisionClient({
    apiKey: 'k',
    fetchImpl: routeFetch((url, init) => {
      if (url.endsWith('/extract') && init.method === 'POST') {
        submits += 1;
        if (submits === 1) return jsonResponse({ error: { message: 'Overloaded' } }, 503);
        return jsonResponse(submitBody, 201);
      }
      if (url.endsWith('/status')) return jsonResponse({ job_id: 'job-1', status: 'completed' });
      return jsonResponse(resultsBody);
    }, calls),
    sleep: async () => {},
  });
  await client.extract(extractOptions);
  const submitCalls = calls.filter((c) => c.url.endsWith('/extract'));
  assert.equal(submitCalls.length, 2);
  const key1 = (submitCalls[0]?.init.headers as Record<string, string>)['Idempotency-Key'];
  const key2 = (submitCalls[1]?.init.headers as Record<string, string>)['Idempotency-Key'];
  assert.equal(key1, key2);

  let creditsCalls = 0;
  const credits = new SarvamVisionClient({
    apiKey: 'k',
    fetchImpl: async () => {
      creditsCalls += 1;
      return jsonResponse({ error: { message: 'Insufficient credits' } }, 402);
    },
    sleep: async () => {},
  });
  await assert.rejects(credits.extract(extractOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 402);
    assert.match(err.hint ?? '', /credits/i);
    return true;
  });
  assert.equal(creditsCalls, 1);
});

test('bad key hint mentions SARVAM_API_KEY and missing key never calls fetch', async () => {
  let count = 0;
  const bad = new SarvamVisionClient({
    apiKey: 'bad',
    fetchImpl: async () => {
      count += 1;
      return jsonResponse({ error: { message: 'Invalid API key' } }, 403);
    },
    sleep: async () => {},
  });
  await assert.rejects(bad.extract(extractOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 403);
    assert.match(err.hint ?? '', /SARVAM_API_KEY/);
    return true;
  });
  assert.equal(count, 1);

  let missingCalls = 0;
  const missing = new SarvamVisionClient({
    apiKey: '',
    fetchImpl: async () => {
      missingCalls += 1;
      return jsonResponse(submitBody, 201);
    },
  });
  assert.equal(missing.configured, false);
  await assert.rejects(missing.extract(extractOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 401);
    return true;
  });
  assert.equal(missingCalls, 0);
});

test('caller abort cancels promptly', async () => {
  let count = 0;
  const controller = new AbortController();
  controller.abort();
  const client = new SarvamVisionClient({
    apiKey: 'k',
    fetchImpl: async () => {
      count += 1;
      throw new DOMException('Aborted', 'AbortError');
    },
    sleep: async () => {},
  });
  await assert.rejects(client.extract({ ...extractOptions, signal: controller.signal }), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.match(err.message, /cancelled/i);
    assert.equal(err.retryable, false);
    return true;
  });
  assert.equal(count, 1);
});

test('status polling retries transient 5xx responses', async () => {
  let statusCalls = 0;
  const client = new SarvamVisionClient({
    apiKey: 'k',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/extract')) return jsonResponse(submitBody, 201);
      if (url.endsWith('/status')) {
        statusCalls += 1;
        if (statusCalls === 1) return jsonResponse({ error: { message: 'busy' } }, 503);
        return jsonResponse({ job_id: 'job-1', status: 'completed' });
      }
      return jsonResponse(resultsBody);
    },
    sleep: async () => {},
  });
  const result = await client.extract(extractOptions);
  assert.equal(result.fields.vendor, 'BESCOM');
  assert.equal(statusCalls, 2);
});

test('normalizeExtraction coerces non-primitive values, skips undefined and clamps confidence', () => {
  const normalized = normalizeExtraction(
    {
      vendor: 'BESCOM',
      amount_rupees: 1240,
      summary: null,
      nested: { a: 1 },
      list: [1, 'x'],
      flag: true,
      skipped: undefined,
    },
    {
      vendor: { confidence: 1.4 },
      amount_rupees: { confidence: -0.2 },
      nested: { confidence: 0.5 },
      summary: { confidence: 0 },
      skipped: { confidence: 0.9 },
      unknown: { confidence: 0.4 },
    },
    'completed',
  );
  assert.deepEqual(normalized, {
    fields: {
      vendor: 'BESCOM',
      amount_rupees: 1240,
      summary: null,
      nested: '{"a":1}',
      list: '[1,"x"]',
      flag: 'true',
    },
    confidence: {
      vendor: 1,
      amount_rupees: 0,
      nested: 0.5,
      summary: 0,
    },
    status: 'completed',
  });
  assert.throws(
    () => normalizeExtraction(null, {}, 'completed'),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );
});
