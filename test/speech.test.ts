import test from 'node:test';
import assert from 'node:assert/strict';
import { SarvamError } from '../src/sarvam/client.ts';
import { SarvamSpeechClient } from '../src/sarvam/speech.ts';
import { wavBytes } from './helpers.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const okBody = {
  request_id: 'stt-req-1',
  transcript: 'Mera LIC premium renew karna hai',
  language_code: 'hi-IN',
  language_probability: 0.99,
};

const transcribeOptions = {
  bytes: wavBytes(),
  filename: 'voice.wav',
  mimeType: 'audio/wav',
};

test('successful speech-to-text sends the expected multipart request and normalizes output', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return jsonResponse(okBody, 200, { 'x-request-id': 'hdr-req' });
  };
  const client = new SarvamSpeechClient({ apiKey: 'secret-key', fetchImpl, sleep: async () => {} });
  assert.equal(client.configured, true);
  const result = await client.transcribe(transcribeOptions);

  assert.deepEqual(result, {
    transcript: 'Mera LIC premium renew karna hai',
    languageCode: 'hi-IN',
    languageProbability: 0.99,
    requestId: 'hdr-req',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.sarvam.ai/speech-to-text');
  assert.equal(calls[0]?.init.method, 'POST');
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers['api-subscription-key'], 'secret-key');
  assert.equal(headers['content-type'], undefined);

  const form = calls[0]?.init.body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get('model'), 'saaras:v4');
  assert.equal(form.get('mode'), 'transcribe');
  assert.equal(form.get('language_code'), 'unknown');
  const file = form.get('file');
  assert.ok(file instanceof Blob);
  assert.equal((file as File).name, 'voice.wav');
  assert.equal((file as File).type, 'audio/wav');
  assert.equal(file.size, wavBytes().length);
});

test('speech client falls back to body request_id and custom model', async () => {
  const calls: Array<RequestInit> = [];
  const client = new SarvamSpeechClient({
    apiKey: 'k',
    model: 'custom-stt',
    fetchImpl: async (_input, init) => {
      calls.push(init ?? {});
      return jsonResponse(okBody);
    },
    sleep: async () => {},
  });
  const result = await client.transcribe(transcribeOptions);
  assert.equal(result.requestId, 'stt-req-1');
  const form = calls[0]?.body as FormData;
  assert.equal(form.get('model'), 'custom-stt');
});

test('402 out of credits fails fast without retrying and mentions credits', async () => {
  let count = 0;
  const client = new SarvamSpeechClient({
    apiKey: 'k',
    fetchImpl: async () => {
      count += 1;
      return jsonResponse({ error: { message: 'Insufficient credits' } }, 402);
    },
    sleep: async () => {},
  });
  await assert.rejects(client.transcribe(transcribeOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 402);
    assert.match(err.hint ?? '', /credits/i);
    return true;
  });
  assert.equal(count, 1);
});

test('401 and 403 fail fast with a SARVAM_API_KEY hint', async () => {
  for (const status of [401, 403]) {
    let count = 0;
    const client = new SarvamSpeechClient({
      apiKey: 'bad',
      fetchImpl: async () => {
        count += 1;
        return jsonResponse({ error: { message: 'Invalid API key' } }, status);
      },
      sleep: async () => {},
    });
    await assert.rejects(client.transcribe(transcribeOptions), (err: unknown) => {
      assert.ok(err instanceof SarvamError);
      assert.equal(err.status, status);
      assert.match(err.hint ?? '', /SARVAM_API_KEY/);
      return true;
    });
    assert.equal(count, 1);
  }
});

test('429 retries honoring Retry-After, then succeeds', async () => {
  let count = 0;
  const sleeps: number[] = [];
  const client = new SarvamSpeechClient({
    apiKey: 'k',
    fetchImpl: async () => {
      count += 1;
      if (count === 1) {
        return jsonResponse({ error: { message: 'Rate limited' } }, 429, { 'retry-after': '2' });
      }
      return jsonResponse(okBody);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const result = await client.transcribe(transcribeOptions);
  assert.equal(result.transcript, okBody.transcript);
  assert.equal(count, 2);
  assert.deepEqual(sleeps, [2000]);
});

test('5xx is retried up to maxRetries then throws', async () => {
  let count = 0;
  const sleeps: number[] = [];
  const client = new SarvamSpeechClient({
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
  await assert.rejects(client.transcribe(transcribeOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 503);
    return true;
  });
  assert.equal(count, 3);
  assert.equal(sleeps.length, 2);
});

test('network and timeout errors become SarvamError with safe hints', async () => {
  const network = new SarvamSpeechClient({
    apiKey: 'k',
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
    sleep: async () => {},
  });
  await assert.rejects(network.transcribe(transcribeOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 502);
    assert.equal(err.retryable, true);
    assert.doesNotMatch(err.message, /secret|api-subscription-key/i);
    return true;
  });

  let count = 0;
  const timeout = new SarvamSpeechClient({
    apiKey: 'k',
    fetchImpl: async () => {
      count += 1;
      throw new DOMException('The operation timed out.', 'TimeoutError');
    },
    sleep: async () => {},
  });
  await assert.rejects(timeout.transcribe(transcribeOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 504);
    assert.match(err.message, /did not respond in time/i);
    return true;
  });
  assert.equal(count, 3);
});

test('caller abort stops without retrying', async () => {
  let count = 0;
  const controller = new AbortController();
  controller.abort();
  const client = new SarvamSpeechClient({
    apiKey: 'k',
    fetchImpl: async () => {
      count += 1;
      throw new DOMException('Aborted', 'AbortError');
    },
    sleep: async () => {},
  });
  await assert.rejects(client.transcribe({ ...transcribeOptions, signal: controller.signal }), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.retryable, false);
    return true;
  });
  assert.equal(count, 1);
});

test('empty transcript and non-JSON responses are rejected', async () => {
  const empty = new SarvamSpeechClient({
    apiKey: 'k',
    fetchImpl: async () => jsonResponse({ transcript: '   ', language_code: 'hi-IN' }),
    sleep: async () => {},
  });
  await assert.rejects(empty.transcribe(transcribeOptions), /empty transcript/i);

  const nonJson = new SarvamSpeechClient({
    apiKey: 'k',
    fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 200 }),
    sleep: async () => {},
  });
  await assert.rejects(nonJson.transcribe(transcribeOptions), /non-JSON/i);
});

test('missing API key throws 401 without calling fetch', async () => {
  let count = 0;
  const client = new SarvamSpeechClient({
    apiKey: '',
    fetchImpl: async () => {
      count += 1;
      return jsonResponse(okBody);
    },
  });
  assert.equal(client.configured, false);
  await assert.rejects(client.transcribe(transcribeOptions), (err: unknown) => {
    assert.ok(err instanceof SarvamError);
    assert.equal(err.status, 401);
    assert.match(err.hint ?? '', /SARVAM_API_KEY/);
    return true;
  });
  assert.equal(count, 0);
});
