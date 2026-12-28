import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { CreditsGuard, RateLimiter } from '../src/limits.ts';
import { SarvamError } from '../src/sarvam/client.ts';
import {
  SarvamDubbingClient,
  fromDubbingLanguage,
  toDubbingLanguage,
} from '../src/sarvam/dubbing.ts';
import type { TtsClient, TtsSynthesizeOptions, TtsResult } from '../src/sarvam/tts.ts';
import { Store } from '../src/store.ts';
import {
  basePlan,
  fakeChat,
  fakeDubbing,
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

test('Dubbing language helpers map Odia between od-IN and or-IN', () => {
  assert.equal(toDubbingLanguage('od-IN'), 'or-IN');
  assert.equal(toDubbingLanguage('hi-IN'), 'hi-IN');
  assert.equal(fromDubbingLanguage('or-IN'), 'od-IN');
  assert.equal(fromDubbingLanguage('ta-IN'), 'ta-IN');
});

test('SarvamDubbingClient createJob sends the documented payload and maps Odia', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new SarvamDubbingClient({
    apiKey: 'secret-key',
    baseUrl: 'https://api.sarvam.ai',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse({
        status: 'success',
        data: {
          job_id: 'job-abc',
          upload_url: 'https://storage.example/blob?sig=1',
          processing_started: false,
        },
      });
    }) as typeof fetch,
  });

  const created = await client.createJob({
    sourceLanguage: 'od-IN',
    targetLanguage: 'hi-IN',
    filename: 'smaran-nudge.wav',
  });

  assert.deepEqual(created, {
    jobId: 'job-abc',
    uploadUrl: 'https://storage.example/blob?sig=1',
    processingStarted: false,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.sarvam.ai/dubbing/jobs');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers['api-subscription-key'], 'secret-key');
  assert.equal(headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    src_lang: 'or-IN',
    target_langs: ['hi-IN'],
    export_options: ['audio'],
    voice_cloning: true,
    num_speakers: 1,
    editor_flow: false,
    job_name: 'smaran-nudge.wav',
  });

  const alreadySuffixed = new SarvamDubbingClient({
    apiKey: 'secret-key',
    baseUrl: 'https://api.sarvam.ai/dubbing/',
    fetchImpl: (async (url: string | URL | Request) => {
      assert.equal(String(url), 'https://api.sarvam.ai/dubbing/jobs');
      return jsonResponse({ data: { job_id: 'j2', upload_url: 'https://u' } });
    }) as typeof fetch,
  });
  const second = await alreadySuffixed.createJob({ sourceLanguage: 'hi-IN', targetLanguage: 'od-IN' });
  assert.equal(second.jobId, 'j2');
});

test('SarvamDubbingClient validates languages and missing create fields before upload', async () => {
  let calls = 0;
  const client = new SarvamDubbingClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => {
      calls += 1;
      return jsonResponse({ data: {} });
    }) as typeof fetch,
  });
  await assert.rejects(
    () => client.createJob({ sourceLanguage: 'fr-FR', targetLanguage: 'hi-IN' }),
    (err: unknown) => err instanceof SarvamError && err.status === 400,
  );
  await assert.rejects(
    () => client.createJob({ sourceLanguage: 'hi-IN', targetLanguage: 'xx-XX' }),
    (err: unknown) => err instanceof SarvamError && err.status === 400,
  );
  await assert.rejects(
    () => client.createJob({ sourceLanguage: 'hi-IN', targetLanguage: 'hi-IN' }),
    (err: unknown) => err instanceof SarvamError && err.status === 400 && /differ/i.test(err.message),
  );
  assert.equal(calls, 0);

  await assert.rejects(
    () => client.createJob({ sourceLanguage: 'hi-IN', targetLanguage: 'en-IN' }),
    (err: unknown) => err instanceof SarvamError && err.status === 502 && /job id/i.test(err.message),
  );
  assert.equal(calls, 1);

  const noUpload = new SarvamDubbingClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => jsonResponse({ data: { job_id: 'job-only' } })) as typeof fetch,
  });
  await assert.rejects(
    () => noUpload.createJob({ sourceLanguage: 'hi-IN', targetLanguage: 'en-IN' }),
    (err: unknown) => err instanceof SarvamError && err.status === 502 && /upload URL/i.test(err.message),
  );
});

test('SarvamDubbingClient uploads raw bytes to signed storage without the API key', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new SarvamDubbingClient({
    apiKey: 'secret-key',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(null, { status: 201 });
    }) as typeof fetch,
  });
  const bytes = new Uint8Array([1, 2, 3, 4]);
  await client.uploadMedia('https://storage.example/blob?sig=1', bytes, 'audio/wav');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://storage.example/blob?sig=1');
  assert.equal(calls[0]!.init.method, 'PUT');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers['Content-Type'], 'audio/wav');
  assert.equal(headers['x-ms-blob-type'], 'BlockBlob');
  assert.equal(headers['api-subscription-key'], undefined);
  assert.equal(headers.Authorization, undefined);
  assert.deepEqual(Array.from(calls[0]!.init.body as Uint8Array), [1, 2, 3, 4]);

  const failing = new SarvamDubbingClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => jsonResponse({ message: 'expired' }, 403)) as typeof fetch,
  });
  await assert.rejects(
    () => failing.uploadMedia('https://storage.example/blob', bytes, 'audio/wav'),
    (err: unknown) => err instanceof SarvamError && err.status === 403,
  );
});

test('SarvamDubbingClient start, live status, export list and download normalize responses', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let next: () => Response = () => jsonResponse({});
  const client = new SarvamDubbingClient({
    apiKey: 'secret-key',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return next();
    }) as typeof fetch,
  });

  next = () => jsonResponse({ status: 'success', data: { status: 'queued' } });
  await client.startJob('job-1');
  assert.equal(calls[0]!.url, 'https://api.sarvam.ai/dubbing/jobs/job-1/start');
  assert.equal(calls[0]!.init.method, 'POST');
  assert.equal(String(calls[0]!.init.body), '{}');

  next = () => jsonResponse({ status: 'error', message: 'cannot start' });
  await assert.rejects(
    () => client.startJob('job-1'),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );

  next = () =>
    jsonResponse({
      status: 'success',
      data: {
        job_id: 'job-1',
        status: 'processing',
        progress: 140,
        current_step_label: 'Dubbing audio',
        error_message: null,
      },
    });
  const live = await client.getLiveStatus('job-1');
  assert.deepEqual(live, {
    jobId: 'job-1',
    status: 'processing',
    progress: 100,
    currentStepLabel: 'Dubbing audio',
    errorMessage: null,
  });
  assert.equal(calls.at(-1)!.url, 'https://api.sarvam.ai/dubbing/jobs/job-1/live-status');

  next = () => jsonResponse({ status: 'success', data: { status: 'queued', progress: '-5' } });
  const clamped = await client.getLiveStatus('job-2');
  assert.equal(clamped.progress, 0);
  assert.equal(clamped.jobId, 'job-2');
  assert.equal(clamped.currentStepLabel, null);

  next = () => jsonResponse({ status: 'success', data: {} });
  await assert.rejects(
    () => client.getLiveStatus('job-3'),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );

  next = () =>
    jsonResponse({
      status: 'success',
      data: {
        exports: [
          {
            id: 'exp-1',
            export_type: 'audio',
            target_language: 'or-IN',
            status: 'completed',
            is_stale: false,
            download_url: 'https://cdn.example/od.wav',
          },
          { id: 'bad', export_type: 'audio', status: 'completed' },
        ],
      },
    });
  const exportsList = await client.getExportStatus('job-1');
  assert.equal(calls.at(-1)!.url, 'https://api.sarvam.ai/dubbing/jobs/job-1/export-status?limit=20');
  assert.deepEqual(exportsList, [
    {
      id: 'exp-1',
      targetLanguage: 'od-IN',
      exportType: 'audio',
      status: 'completed',
      isStale: false,
      downloadUrl: 'https://cdn.example/od.wav',
    },
  ]);

  next = () => jsonResponse({ status: 'success', data: { exports: null } });
  assert.deepEqual(await client.getExportStatus('job-1', 5), []);
  assert.equal(calls.at(-1)!.url, 'https://api.sarvam.ai/dubbing/jobs/job-1/export-status?limit=5');

  next = () => jsonResponse({ status: 'success', data: { exports: 'nope' } });
  await assert.rejects(
    () => client.getExportStatus('job-1'),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );

  next = () =>
    new Response(new Uint8Array([9, 8, 7]), {
      status: 200,
      headers: { 'content-type': 'binary/octet-stream' },
    });
  const downloaded = await client.downloadExport('https://cdn.example/od.wav');
  assert.deepEqual(Array.from(downloaded.bytes), [9, 8, 7]);
  assert.equal(downloaded.mimeType, 'audio/wav');

  next = () => new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  assert.equal((await client.downloadExport('https://cdn.example/od.mp3')).mimeType, 'audio/mpeg');

  next = () => new Response(new Uint8Array(), { status: 200, headers: { 'content-type': 'audio/wav' } });
  await assert.rejects(
    () => client.downloadExport('https://cdn.example/empty.wav'),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );
});

test('SarvamDubbingClient retries transient failures, fails fast on 402 and requires a key', async () => {
  let calls = 0;
  const retrying = new SarvamDubbingClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ detail: 'rate limited' }, 429, { 'retry-after': '1' });
      return jsonResponse({ data: { job_id: 'job-1', upload_url: 'https://u' } });
    }) as typeof fetch,
    sleep: async () => {},
  });
  assert.equal((await retrying.createJob({ sourceLanguage: 'hi-IN', targetLanguage: 'en-IN' })).jobId, 'job-1');
  assert.equal(calls, 2);

  let creditCalls = 0;
  const noCredits = new SarvamDubbingClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => {
      creditCalls += 1;
      return jsonResponse({ detail: 'Insufficient credits' }, 402);
    }) as typeof fetch,
    sleep: async () => {},
  });
  await assert.rejects(
    () => noCredits.createJob({ sourceLanguage: 'hi-IN', targetLanguage: 'en-IN' }),
    (err: unknown) => err instanceof SarvamError && err.status === 402,
  );
  assert.equal(creditCalls, 1);

  const noKey = new SarvamDubbingClient({ apiKey: '' });
  assert.equal(noKey.configured, false);
  await assert.rejects(
    () => noKey.createJob({ sourceLanguage: 'hi-IN', targetLanguage: 'en-IN' }),
    (err: unknown) => err instanceof SarvamError && err.status === 401,
  );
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
        audio: new TextEncoder().encode(`audio:${options.languageCode}`),
        mimeType: 'audio/wav',
        speaker: options.speaker ?? 'voice',
      };
    },
  };
}

async function setup(options: {
  tts?: FakeTts;
  dubbing?: ReturnType<typeof fakeDubbing>;
  creditsGuard?: CreditsGuard;
  rateLimiter?: RateLimiter;
} = {}) {
  const store = new Store(':memory:');
  const tts = options.tts ?? fakeTts();
  const dubbing = options.dubbing ?? fakeDubbing();
  const app = await buildApp({
    store,
    config,
    sarvam: fakeChat([JSON.stringify(basePlan({ language: 'en-IN' }))]),
    speech: fakeSpeech(),
    vision: fakeVision(),
    tts,
    dubbing,
    creditsGuard: options.creditsGuard,
    rateLimiter: options.rateLimiter,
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
  return { store, tts, dubbing, app, cookie, taskId };
}

test('POST /api/tasks/:id/dubs creates a job, polls live status + export, and serves cached dubbed audio', async () => {
  const { store, tts, dubbing, app, cookie, taskId } = await setup();
  try {
    const created = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    assert.equal(created.statusCode, 201);
    const body = created.json();
    assert.equal(body.taskId, taskId);
    assert.equal(body.sourceLanguage, 'en-IN');
    assert.equal(body.targetLanguage, 'hi-IN');
    assert.equal(body.status, 'processing');
    assert.equal(body.cached, false);
    assert.equal(body.audioUrl, null);
    assert.equal(tts.calls.length, 1);
    assert.equal(tts.calls[0]!.languageCode, 'en-IN');
    assert.equal(dubbing.creates.length, 1);
    assert.equal(dubbing.creates[0]!.sourceLanguage, 'en-IN');
    assert.equal(dubbing.creates[0]!.targetLanguage, 'hi-IN');
    assert.equal(dubbing.uploads.length, 1);
    assert.equal(dubbing.uploads[0]!.uploadUrl, 'https://storage.example/upload-1');
    assert.equal(dubbing.uploads[0]!.mimeType, 'audio/wav');
    assert.equal(Buffer.from(dubbing.uploads[0]!.bytes).toString(), 'audio:en-IN');
    assert.deepEqual(dubbing.starts, ['job-1']);
    const dubId = body.dubId as string;

    // A second request while processing reuses the in-flight job and polls it.
    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    assert.equal(duplicate.statusCode, 200);
    assert.equal(duplicate.json().cached, true);
    assert.equal(duplicate.json().dubId, dubId);
    assert.equal(dubbing.creates.length, 1);
    assert.equal(dubbing.liveCalls.length, 1);

    // Live status completes, but the export entry can lag a few seconds.
    dubbing.live = { ...dubbing.live, status: 'completed', progress: 100 };
    dubbing.exportEntries = [];
    const lagging = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}`, headers: { cookie } });
    assert.equal(lagging.statusCode, 200);
    assert.equal(lagging.json().status, 'processing');
    assert.equal(lagging.json().progress, 100);
    assert.equal(dubbing.downloads.length, 0);

    // An export for another language is ignored; the matching audio export completes the dub.
    dubbing.exportEntries = [
      {
        id: 'exp-other',
        targetLanguage: 'ta-IN',
        exportType: 'audio',
        status: 'completed',
        isStale: false,
        downloadUrl: 'https://cdn.example/ta.wav',
      },
    ];
    const stillWaiting = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}`, headers: { cookie } });
    assert.equal(stillWaiting.json().status, 'processing');
    assert.equal(dubbing.downloads.length, 0);

    dubbing.exportEntries.push({
      id: 'exp-hi',
      targetLanguage: 'hi-IN',
      exportType: 'audio',
      status: 'completed',
      isStale: false,
      downloadUrl: 'https://cdn.example/hi.wav',
    });
    const done = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}`, headers: { cookie } });
    assert.equal(done.statusCode, 200);
    assert.equal(done.json().status, 'completed');
    assert.equal(done.json().progress, 100);
    assert.equal(done.json().audioUrl, `/api/dubs/${dubId}/audio`);
    assert.deepEqual(dubbing.downloads, ['https://cdn.example/hi.wav']);
    assert.equal(dubbing.exportCalls.at(-1)!.limit, 20);

    const audio = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}/audio`, headers: { cookie } });
    assert.equal(audio.statusCode, 200);
    assert.equal(audio.headers['content-type'], 'audio/wav');
    assert.equal(audio.headers['cache-control'], 'private, max-age=3600');
    assert.equal(audio.headers['content-disposition'], 'inline; filename="smaran-dub-hi-IN.wav"');
    assert.equal(audio.rawPayload.toString(), 'dubbed-audio');

    // Completed dubs are cached per nudge + target: no new TTS or dubbing job.
    const cached = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    assert.equal(cached.statusCode, 200);
    assert.equal(cached.json().cached, true);
    assert.equal(cached.json().status, 'completed');
    assert.equal(cached.json().audioUrl, `/api/dubs/${dubId}/audio`);
    assert.equal(tts.calls.length, 1);
    assert.equal(dubbing.creates.length, 1);

    const detail = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie } });
    assert.equal(detail.json().dubs.length, 1);
    assert.equal(detail.json().dubs[0].id, dubId);
    assert.equal(detail.json().dubs[0].status, 'completed');

    const strangerSession = await app.inject({ method: 'GET', url: '/api/session' });
    const stranger = cookieFrom(strangerSession.headers);
    const hiddenAudio = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}/audio`, headers: { cookie: stranger } });
    assert.equal(hiddenAudio.statusCode, 404);
    const hiddenDub = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}`, headers: { cookie: stranger } });
    assert.equal(hiddenDub.statusCode, 404);
  } finally {
    await app.close();
    store.close();
  }
});

test('dub route validates input, handles missing nudge reuse, and maps configuration + credits errors', async () => {
  const { store, tts, dubbing, app, cookie, taskId } = await setup();
  try {
    const bad = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'fr-FR' },
    });
    assert.equal(bad.statusCode, 400);

    const same = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'en-IN' },
    });
    assert.equal(same.statusCode, 400);
    assert.match(same.json().error.hint, /another language/i);
    assert.equal(tts.calls.length, 0);

    const missing = await app.inject({
      method: 'POST',
      url: '/api/tasks/nope/dubs',
      headers: { cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    assert.equal(missing.statusCode, 404);

    // Creating an existing nudge first means dubbing reuses its audio without another TTS call.
    const nudge = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/nudges`,
      headers: { cookie },
      payload: { language: 'en-IN' },
    });
    assert.equal(nudge.statusCode, 201);
    assert.equal(tts.calls.length, 1);

    const dub = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'ta-IN' },
    });
    assert.equal(dub.statusCode, 201);
    assert.equal(tts.calls.length, 1);
    assert.equal(dub.json().nudgeId, nudge.json().nudgeId);
    assert.equal(dubbing.creates.length, 1);

    // Live failure marks the dub failed and frees the slot for a retry.
    const dubId = dub.json().dubId as string;
    dubbing.live = {
      jobId: 'job-1',
      status: 'failed',
      progress: 20,
      currentStepLabel: null,
      errorMessage: 'Audio could not be processed.',
    };
    const failed = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}`, headers: { cookie } });
    assert.equal(failed.json().status, 'failed');
    assert.equal(failed.json().error, 'Audio could not be processed.');
    const failedAudio = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}/audio`, headers: { cookie } });
    assert.equal(failedAudio.statusCode, 404);

    dubbing.live = { ...dubbing.live, status: 'processing', errorMessage: null };
    const retried = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'ta-IN' },
    });
    assert.equal(retried.statusCode, 201);
    assert.notEqual(retried.json().dubId, dubId);
    assert.equal(dubbing.creates.length, 2);
    assert.equal(tts.calls.length, 1);
    assert.equal(store.getDub(dubId), null);
  } finally {
    await app.close();
    store.close();
  }
});

test('dub polling keeps transient failures processing, fails on 404, and handles failed exports', async () => {
  const { store, dubbing, app, cookie, taskId } = await setup();
  try {
    const created = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    const dubId = created.json().dubId as string;

    dubbing.errors.live = new SarvamError('Upstream down', { status: 503 });
    const transient = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}`, headers: { cookie } });
    assert.equal(transient.statusCode, 200);
    assert.equal(transient.json().status, 'processing');

    dubbing.errors.live = undefined;
    dubbing.live = { ...dubbing.live, status: 'completed', progress: 100 };
    dubbing.exportEntries = [
      {
        id: 'exp-1',
        targetLanguage: 'hi-IN',
        exportType: 'audio',
        status: 'failed',
        isStale: false,
        downloadUrl: null,
      },
    ];
    const exportFailed = await app.inject({ method: 'GET', url: `/api/dubs/${dubId}`, headers: { cookie } });
    assert.equal(exportFailed.json().status, 'failed');
    assert.match(exportFailed.json().error, /export failed/i);

    const second = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    const dubId2 = second.json().dubId as string;
    dubbing.errors.live = new SarvamError('Job not found', { status: 404 });
    const gone = await app.inject({ method: 'GET', url: `/api/dubs/${dubId2}`, headers: { cookie } });
    assert.equal(gone.json().status, 'failed');
    assert.match(gone.json().error, /not found/i);

    dubbing.errors.live = undefined;
    const mismatched = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'bn-IN' },
    });
    assert.equal(mismatched.statusCode, 201);
    const dubId3 = mismatched.json().dubId as string;
    dubbing.live = { ...dubbing.live, status: 'completed', progress: 100 };
    dubbing.exportEntries = [
      {
        id: 'exp-stale',
        targetLanguage: 'bn-IN',
        exportType: 'audio',
        status: 'completed',
        isStale: true,
        downloadUrl: 'https://cdn.example/stale.wav',
      },
    ];
    const staleIgnored = await app.inject({ method: 'GET', url: `/api/dubs/${dubId3}`, headers: { cookie } });
    assert.equal(staleIgnored.json().status, 'processing');
    assert.equal(dubbing.downloads.length, 0);
  } finally {
    await app.close();
    store.close();
  }
});

test('dub route returns 503 when unconfigured and 402 after credits are exhausted', async () => {
  const noKey = await setup({
    dubbing: fakeDubbing({ configured: false }),
  });
  try {
    const res = await noKey.app.inject({
      method: 'POST',
      url: `/api/tasks/${noKey.taskId}/dubs`,
      headers: { cookie: noKey.cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    assert.equal(res.statusCode, 503);
    assert.match(res.json().error.hint, /SARVAM_API_KEY/);
  } finally {
    await noKey.app.close();
    noKey.store.close();
  }

  const noTts = await setup({ tts: fakeTts({ configured: false }) });
  try {
    const res = await noTts.app.inject({
      method: 'POST',
      url: `/api/tasks/${noTts.taskId}/dubs`,
      headers: { cookie: noTts.cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    assert.equal(res.statusCode, 503);
    assert.match(res.json().error.hint, /SARVAM_TTS_MODEL/);
  } finally {
    await noTts.app.close();
    noTts.store.close();
  }

  const guard = new CreditsGuard();
  const blocked = await setup({ creditsGuard: guard });
  guard.markExhausted();
  try {
    const res = await blocked.app.inject({
      method: 'POST',
      url: `/api/tasks/${blocked.taskId}/dubs`,
      headers: { cookie: blocked.cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    assert.equal(res.statusCode, 402);
    assert.equal(res.json().error.status, 402);
    assert.equal(blocked.tts.calls.length, 0);
    assert.equal(blocked.dubbing.creates.length, 0);
  } finally {
    await blocked.app.close();
    blocked.store.close();
  }
});

test('dub creation shares the heavy-job rate limit bucket', async () => {
  const rateLimiter = new RateLimiter({ heavyLimit: 2, heavyWindowMs: 3_600_000 });
  const { store, app, cookie, taskId } = await setup({ rateLimiter });
  try {
    const first = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'hi-IN' },
    });
    assert.equal(first.statusCode, 201);
    const second = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/dubs`,
      headers: { cookie },
      payload: { targetLanguage: 'ta-IN' },
    });
    assert.equal(second.statusCode, 429);
    assert.equal(second.json().error.code, 'heavy_limit');
  } finally {
    await app.close();
    store.close();
  }
});

test('/api/config exposes product availability flags', async () => {
  const store = new Store(':memory:');
  const app = await buildApp({
    store,
    config,
    sarvam: fakeChat([]),
    speech: fakeSpeech(),
    vision: fakeVision(),
    tts: fakeTts(),
    dubbing: fakeDubbing(),
    dictate: { configured: true, dictate: async () => { throw new Error('unused'); } },
    prism: { configured: true, triage: async () => { throw new Error('unused'); } },
    cowork: {
      configured: true,
      ensureAgent: async () => 'a',
      createConversation: async () => 'c',
      sendMessage: async () => 'r',
      waitForReply: async () => 'ok',
    },
    voiceAgents: fakeVoiceAgents(),
  });
  try {
    const res = await app.inject({ method: 'GET', url: '/api/config' });
    assert.deepEqual(res.json().products, {
      dictate: true,
      prism: true,
      dubbing: true,
      cowork: true,
      calls: true,
    });
  } finally {
    await app.close();
  }

  const store2 = new Store(':memory:');
  const app2 = await buildApp({
    store: store2,
    config,
    sarvam: fakeChat([]),
    speech: fakeSpeech(),
    vision: fakeVision(),
    tts: fakeTts({ configured: false }),
    dubbing: fakeDubbing(),
  });
  try {
    const res = await app2.inject({ method: 'GET', url: '/api/config' });
    assert.deepEqual(res.json().products, {
      dictate: false,
      prism: false,
      dubbing: false,
      cowork: false,
      calls: false,
    });
  } finally {
    await app2.close();
    store2.close();
  }
});
