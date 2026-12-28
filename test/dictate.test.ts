import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SarvamError } from '../src/sarvam/client.ts';
import { SarvamDictateClient, mapDictateLanguage } from '../src/sarvam/dictate.ts';
import { runPlanJob } from '../src/agent/orchestrator.ts';
import { Store } from '../src/store.ts';
import { basePlan, fakeChat, fakeDictate, fakeSpeech, fakePrism, wavBytes, waitFor } from './helpers.ts';

const audio = new Uint8Array([0x52, 0x49, 0x46, 0x46]);

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('mapDictateLanguage maps Odia or-IN and rejects unknown codes', () => {
  assert.equal(mapDictateLanguage('or-IN'), 'od-IN');
  assert.equal(mapDictateLanguage('hi-IN'), 'hi-IN');
  assert.equal(mapDictateLanguage('en-IN'), 'en-IN');
  assert.equal(mapDictateLanguage('fr-FR'), null);
  assert.equal(mapDictateLanguage('  ta-IN '), 'ta-IN');
  assert.equal(mapDictateLanguage(''), null);
  assert.equal(mapDictateLanguage(null), null);
  assert.equal(mapDictateLanguage(42), null);
});

test('SarvamDictateClient sends multipart request without language_code by default and normalizes output', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new SarvamDictateClient({
    apiKey: 'secret-key',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse(
        {
          text: 'बिजली बिल आज भर दो।',
          transcript: 'बिजली बिल आज भर दो',
          language_code: 'or-IN',
          degraded: null,
          request_id: 'body-req',
        },
        200,
        { 'x-request-id': 'header-req' },
      );
    }) as typeof fetch,
  });

  const result = await client.dictate({
    bytes: audio,
    filename: 'voice.wav',
    mimeType: 'audio/wav',
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.sarvam.ai/v2/dictate');
  assert.equal(calls[0]!.init.method, 'POST');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers['api-subscription-key'], 'secret-key');
  assert.equal(headers.accept, 'application/json');

  const form = calls[0]!.init.body as FormData;
  const file = form.get('file') as File;
  assert.equal(file.name, 'voice.wav');
  assert.equal(file.type, 'audio/wav');
  assert.equal(file.size, audio.byteLength);
  assert.equal(form.get('mode'), 'codemix');
  assert.equal(form.get('language_code'), null);
  assert.equal(form.get('model'), null);

  assert.equal(result.text, 'बिजली बिल आज भर दो।');
  assert.equal(result.transcript, 'बिजली बिल आज भर दो');
  assert.equal(result.languageCode, 'od-IN');
  assert.equal(result.degraded, false);
  assert.equal(result.requestId, 'header-req');
});

test('SarvamDictateClient forwards explicit mode, language and model and marks degraded clips', async () => {
  const forms: FormData[] = [];
  let headers: Record<string, string> = {};
  const client = new SarvamDictateClient({
    apiKey: 'secret-key',
    model: 'dictate-custom',
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      forms.push(init?.body as FormData);
      headers = init?.headers as Record<string, string>;
      return jsonResponse({
        text: '',
        transcript: 'raw transcript only',
        language_code: 'hi-IN',
        degraded: { reason: 'noise' },
      });
    }) as typeof fetch,
  });

  const result = await client.dictate({
    bytes: audio,
    filename: 'note.wav',
    mimeType: 'audio/wav',
    mode: 'verbatim',
    languageCode: 'hi-IN',
  });

  assert.equal(forms.length, 1);
  const captured = forms[0]!;
  assert.equal(captured.get('mode'), 'verbatim');
  assert.equal(captured.get('language_code'), 'hi-IN');
  assert.equal(captured.get('model'), 'dictate-custom');
  assert.equal(headers['api-subscription-key'], 'secret-key');
  assert.equal(result.text, 'raw transcript only');
  assert.equal(result.transcript, 'raw transcript only');
  assert.equal(result.degraded, true);
  assert.equal(result.requestId, undefined);
});

test('SarvamDictateClient rejects empty speech and malformed responses', async () => {
  let calls = 0;
  const client = new SarvamDictateClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => {
      calls += 1;
      return jsonResponse({ text: '', transcript: '', language_code: 'hi-IN', degraded: null });
    }) as typeof fetch,
  });
  await assert.rejects(
    () => client.dictate({ bytes: audio, filename: 'v.wav', mimeType: 'audio/wav' }),
    (err: unknown) => err instanceof SarvamError && err.status === 422 && /quieter/i.test(err.hint ?? ''),
  );
  assert.equal(calls, 1);

  const malformed = new SarvamDictateClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => jsonResponse(['not', 'an', 'object'])) as typeof fetch,
  });
  await assert.rejects(
    () => malformed.dictate({ bytes: audio, filename: 'v.wav', mimeType: 'audio/wav' }),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );
});

test('SarvamDictateClient retries 429/5xx, fails fast on 402/422, and needs a key', async () => {
  let calls = 0;
  const delays: number[] = [];
  const client = new SarvamDictateClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ detail: 'rate limited' }, 429, { 'retry-after': '2' });
      }
      return jsonResponse({ text: 'Done.', transcript: 'Done', language_code: 'en-IN', degraded: null });
    }) as typeof fetch,
    sleep: async (ms) => {
      delays.push(ms);
    },
  });
  const result = await client.dictate({ bytes: audio, filename: 'v.wav', mimeType: 'audio/wav' });
  assert.equal(result.text, 'Done.');
  assert.equal(calls, 2);
  assert.equal(delays[0], 2000);

  let failCalls = 0;
  const insufficient = new SarvamDictateClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => {
      failCalls += 1;
      return jsonResponse({ detail: 'Insufficient credits' }, 402);
    }) as typeof fetch,
    sleep: async () => {},
  });
  await assert.rejects(
    () => insufficient.dictate({ bytes: audio, filename: 'v.wav', mimeType: 'audio/wav' }),
    (err: unknown) => err instanceof SarvamError && err.status === 402 && /credits/i.test(err.message),
  );
  assert.equal(failCalls, 1);

  const badRequest = new SarvamDictateClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => jsonResponse({ detail: 'Clip too long' }, 422)) as typeof fetch,
    sleep: async () => {},
  });
  await assert.rejects(
    () => badRequest.dictate({ bytes: audio, filename: 'v.wav', mimeType: 'audio/wav' }),
    (err: unknown) => err instanceof SarvamError && err.status === 422 && /30 seconds/i.test(err.hint ?? ''),
  );

  let noKeyCalls = 0;
  const noKey = new SarvamDictateClient({
    apiKey: '  ',
    fetchImpl: (async () => {
      noKeyCalls += 1;
      return jsonResponse({});
    }) as typeof fetch,
  });
  assert.equal(noKey.configured, false);
  await assert.rejects(
    () => noKey.dictate({ bytes: audio, filename: 'v.wav', mimeType: 'audio/wav' }),
    (err: unknown) => err instanceof SarvamError && err.status === 401 && /SARVAM_API_KEY/.test(err.hint ?? ''),
  );
  assert.equal(noKeyCalls, 0);
});

async function seedVoiceJob(store: Store, uploadDir: string) {
  const workspace = store.createWorkspace();
  const bytes = wavBytes();
  const mediaKey = `voice-${workspace.id}.wav`;
  await writeFile(join(uploadDir, mediaKey), bytes);
  const input = store.createInput({
    workspaceId: workspace.id,
    kind: 'voice',
    mediaKey,
    mediaMime: 'audio/wav',
    mediaBytes: bytes.byteLength,
  });
  const task = store.createTask({ workspaceId: workspace.id, inputId: input.id, title: 'placeholder' });
  const job = store.createJob({ workspaceId: workspace.id, kind: 'plan', refId: task.id });
  return {
    workspace,
    input,
    task,
    taskId: task.id,
    workspaceId: workspace.id,
    args: { jobId: job.id, taskId: task.id, workspaceId: workspace.id, inputId: input.id },
    jobId: job.id,
  };
}

const depsBase = {
  model: 'sarvam-105b',
  reasoningEffort: 'low' as const,
  temperature: 0.2,
  now: () => new Date('2026-12-25T15:00:00Z'),
};

test('orchestrator uses Dictate as the primary voice transcript path and emits a transcription event', async () => {
  const uploadDir = await mkdtemp(join(tmpdir(), 'kk-dictate-'));
  const store = new Store(':memory:');
  try {
    const { args, taskId, workspaceId, jobId } = await seedVoiceJob(store, uploadDir);
    const dictate = fakeDictate();
    const speech = fakeSpeech();
    const prism = fakePrism();
    const sarvam = fakeChat([JSON.stringify(basePlan({ language: 'en-IN' }))]);

    await runPlanJob({ store, sarvam, speech, dictate, prism, uploadDir, ...depsBase }, args);

    assert.equal(dictate.calls.length, 1);
    assert.equal(dictate.calls[0]!.filename.endsWith('.wav'), true);
    assert.equal(dictate.calls[0]!.mimeType, 'audio/wav');
    assert.ok((dictate.calls[0]!.bytes.byteLength ?? 0) > 0);
    assert.equal(speech.calls.length, 0);
    assert.equal(store.getJob(jobId)?.status, 'done');

    const detail = store.getTaskDetail(taskId, workspaceId);
    assert.ok(detail);
    assert.equal(detail.task.status, 'ready');
    assert.equal(detail.task.degraded, false);
    assert.equal(detail.input?.transcript, 'LIC premium agle hafte tak renew karna hai.');
    assert.equal(detail.input?.ingestError, null);
    const transcribeEvent = detail.events.find((event) => event.type === 'transcription');
    assert.deepEqual(transcribeEvent?.payload, { provider: 'dictate', language: 'hi-IN' });
    assert.ok(detail.events.some((event) => event.type === 'triage'));
    assert.equal(detail.task.triage?.priority, 'today');
    assert.equal(prism.calls.length, 1);
    assert.equal(prism.calls[0]!.title, 'Pay electricity bill');
  } finally {
    store.close();
    await rm(uploadDir, { recursive: true, force: true });
  }
});

test('orchestrator falls back to Saaras v4 when Dictate fails or returns empty speech', async () => {
  const uploadDir = await mkdtemp(join(tmpdir(), 'kk-dictate-fallback-'));
  const store = new Store(':memory:');
  try {
    const { args, taskId, workspaceId } = await seedVoiceJob(store, uploadDir);
    const dictate = fakeDictate({ error: new SarvamError('Dictate down', { status: 503, retryable: false }) });
    const speech = fakeSpeech({
      result: {
        transcript: 'Mujhe LIC premium agle hafte tak renew karna hai',
        languageCode: 'hi-IN',
        languageProbability: 0.99,
        requestId: 'req-stt-1',
      },
    });
    const sarvam = fakeChat([JSON.stringify(basePlan({ language: 'en-IN' }))]);

    await runPlanJob({ store, sarvam, speech, dictate, uploadDir, ...depsBase }, args);

    assert.equal(dictate.calls.length, 1);
    assert.equal(speech.calls.length, 1);
    const detail = store.getTaskDetail(taskId, workspaceId);
    assert.equal(detail?.task.status, 'ready');
    assert.equal(detail?.task.degraded, false);
    assert.equal(detail?.input?.transcript, 'Mujhe LIC premium agle hafte tak renew karna hai');
    assert.equal(
      detail?.events.some((event) => event.type === 'transcription'),
      false,
    );
    assert.equal(detail?.task.triage, null);
  } finally {
    store.close();
    await rm(uploadDir, { recursive: true, force: true });
  }
});

test('orchestrator voice flow still degrades when both Dictate and Saaras fail', async () => {
  const uploadDir = await mkdtemp(join(tmpdir(), 'kk-dictate-both-fail-'));
  const store = new Store(':memory:');
  try {
    const { args, taskId, workspaceId } = await seedVoiceJob(store, uploadDir);
    const dictate = fakeDictate({ error: new SarvamError('Dictate down', { status: 503, retryable: false }) });
    const speech = fakeSpeech({ error: new SarvamError('Saaras down', { status: 503, retryable: false }) });
    const sarvam = fakeChat([]);

    await runPlanJob({ store, sarvam, speech, dictate, uploadDir, ...depsBase }, args);

    const detail = store.getTaskDetail(taskId, workspaceId);
    assert.ok(detail);
    assert.equal(detail.task.status, 'needs_clarification');
    assert.equal(detail.task.degraded, true);
    assert.equal(detail.input?.ingestError, 'transcribe_failed');
    assert.ok(detail.events.some((event) => event.type === 'degraded' && event.payload.reason === 'transcribe_failed'));
    assert.equal(sarvam.calls.length, 0);
  } finally {
    store.close();
    await rm(uploadDir, { recursive: true, force: true });
  }
});

test('voice upload through the API records Dictate provider for the crew slip', async () => {
  const uploadDir = await mkdtemp(join(tmpdir(), 'kk-dictate-api-'));
  const store = new Store(':memory:');
  const { buildApp } = await import('../src/app.ts');
  const { loadConfig } = await import('../src/config.ts');
  const { multipartPayload } = await import('./helpers.ts');
  const config = loadConfig({
    NODE_ENV: 'test',
    SARVAM_API_KEY: 'test-key',
    UPLOAD_DIR: uploadDir,
    COOKIE_SECURE: 'false',
  } as NodeJS.ProcessEnv);
  const dictating = fakeDictate({
    result: {
      text: 'LIC premium agle hafte tak renew karna hai.',
      transcript: 'LIC premium agle hafte tak renew karna hai',
      languageCode: 'hi-IN',
      degraded: false,
    },
  });
  const app = await buildApp({
    store,
    config,
    sarvam: fakeChat([JSON.stringify(basePlan({ language: 'hi-IN' }))]),
    speech: fakeSpeech(),
    vision: { configured: true, extract: async () => { throw new Error('unused'); } },
    dictate: dictating,
  });
  try {
    const session = await app.inject({ method: 'GET', url: '/api/session' });
    const cookie = String(session.headers['set-cookie']).split(';')[0] ?? '';
    const { payload, contentType } = multipartPayload([
      { name: 'file', filename: 'voice.wav', contentType: 'audio/wav', value: wavBytes() },
    ]);
    const created = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie, 'content-type': contentType },
      payload,
    });
    assert.equal(created.statusCode, 202);
    const { taskId } = created.json() as { taskId: string };
    await waitFor(() => (store.getTask(taskId)?.status === 'ready' ? true : false));
    const detail = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: { cookie },
    });
    const body = detail.json();
    assert.equal(dictating.calls.length, 1);
    assert.ok(
      body.events.some(
        (event: { type: string; payload: Record<string, unknown> }) =>
          event.type === 'transcription' && event.payload.provider === 'dictate',
      ),
    );
    assert.equal(body.task.triage, null);
    assert.equal(body.dubs.length, 0);
    assert.equal(body.coworkMessages.length, 0);
  } finally {
    await app.close();
    store.close();
    await rm(uploadDir, { recursive: true, force: true });
  }
});
