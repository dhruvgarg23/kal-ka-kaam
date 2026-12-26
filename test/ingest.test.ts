import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildApp } from '../src/app.ts';
import { loadConfig, MAX_UPLOAD_BYTES } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { SarvamError } from '../src/sarvam/client.ts';
import {
  basePlan,
  fakeChat,
  fakeSpeech,
  fakeVision,
  multipartPayload,
  pdfBytes,
  pngBytes,
  sampleExtraction,
  wavBytes,
  waitFor,
  type FakeChat,
  type FakeSpeech,
  type FakeVision,
  type MultipartPart,
} from './helpers.ts';

function cookieFrom(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const first = Array.isArray(raw) ? String(raw[0]) : String(raw ?? '');
  return first.split(';')[0] ?? '';
}

interface SetupOptions {
  chat?: FakeChat;
  speech?: FakeSpeech;
  vision?: FakeVision;
  apiKey?: string;
}

async function setup(options: SetupOptions = {}) {
  const uploadDir = await mkdtemp(join(tmpdir(), 'kk-ingest-'));
  const store = new Store(':memory:');
  const config = loadConfig({
    NODE_ENV: 'test',
    SARVAM_API_KEY: options.apiKey ?? 'test-key',
    UPLOAD_DIR: uploadDir,
    COOKIE_SECURE: 'false',
  } as NodeJS.ProcessEnv);
  const sarvam = options.chat ?? fakeChat([JSON.stringify(basePlan())]);
  const speech = options.speech ?? fakeSpeech();
  const vision = options.vision ?? fakeVision();
  const app = await buildApp({ store, config, sarvam, speech, vision });
  const cookie = cookieFrom((await app.inject({ method: 'GET', url: '/api/session' })).headers);
  return {
    app,
    store,
    sarvam,
    speech,
    vision,
    uploadDir,
    config,
    cookie,
    async cleanup() {
      await app.close();
      store.close();
      await rm(uploadDir, { recursive: true, force: true });
    },
  };
}

async function postMultipart(
  app: Awaited<ReturnType<typeof setup>>['app'],
  cookie: string,
  parts: MultipartPart[],
) {
  const { payload, contentType } = multipartPayload(parts);
  return app.inject({
    method: 'POST',
    url: '/api/inputs',
    headers: { cookie, 'content-type': contentType },
    payload,
  });
}

function stageNames(detail: { events: Array<{ type: string; payload: Record<string, unknown> }> }): string[] {
  return detail.events
    .filter((event) => event.type === 'stage')
    .map((event) => String(event.payload.stage));
}

function progressEvents(
  detail: { events: Array<{ type: string; payload: Record<string, unknown> }> },
): Array<Record<string, unknown>> {
  return detail.events
    .filter((event) => event.type === 'progress')
    .map((event) => event.payload);
}

const UUID_FILE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|wav|pdf)$/;

test('multipart uploads detect PNG, WAV and PDF by magic bytes and store random files', async () => {
  const fixtures = [
    { bytes: pngBytes(), kind: 'image', mime: 'image/png', ext: 'png' },
    { bytes: wavBytes(), kind: 'voice', mime: 'audio/wav', ext: 'wav' },
    { bytes: pdfBytes(), kind: 'pdf', mime: 'application/pdf', ext: 'pdf' },
  ] as const;

  for (const fixture of fixtures) {
    const ctx = await setup();
    try {
      const response = await postMultipart(ctx.app, ctx.cookie, [
        { name: 'note', value: 'ignored extra field' },
        {
          name: 'file',
          filename: `../../${fixture.kind}-upload.exe`,
          contentType: 'text/plain',
          value: fixture.bytes,
        },
      ]);
      assert.equal(response.statusCode, 202, fixture.kind);
      const body = response.json();
      assert.ok(body.inputId && body.taskId && body.jobId, fixture.kind);

      await waitFor(() => (ctx.store.getJob(body.jobId)?.status === 'done' ? true : false));

      const input = ctx.store.getInput(body.inputId);
      assert.ok(input);
      assert.equal(input.kind, fixture.kind);
      assert.equal(input.mediaMime, fixture.mime);
      assert.equal(input.mediaBytes, fixture.bytes.length);
      assert.equal(input.rawText, null);
      assert.match(input.mediaKey ?? '', UUID_FILE_RE);
      assert.ok((input.mediaKey ?? '').endsWith(`.${fixture.ext}`));

      const storedFiles = await readdir(ctx.uploadDir);
      assert.deepEqual(storedFiles, [input.mediaKey]);
      const storedBytes = await readFile(join(ctx.uploadDir, input.mediaKey ?? ''));
      assert.ok(storedBytes.equals(fixture.bytes));

      const detail = await ctx.app.inject({
        method: 'GET',
        url: `/api/tasks/${body.taskId}`,
        headers: { cookie: ctx.cookie },
      });
      assert.equal(detail.statusCode, 200);
      const detailBody = detail.json();
      assert.equal(detailBody.input.id, body.inputId);
      assert.equal(detailBody.input.kind, fixture.kind);
      assert.equal(detailBody.input.rawText, null);
      assert.equal(detailBody.input.ingestError, null);
      assert.equal('mediaKey' in detailBody.input, false);
      assert.equal('mediaMime' in detailBody.input, false);
      assert.equal('mediaBytes' in detailBody.input, false);
      assert.equal(detailBody.input.createdAt, input.createdAt);
      assert.doesNotMatch(JSON.stringify(detailBody.input), /kk-ingest-/);
    } finally {
      await ctx.cleanup();
    }
  }
});

test('multipart errors use the error envelope for missing, wrong field, empty, oversized and unsupported files', async () => {
  const ctx = await setup();
  try {
    const missing = await postMultipart(ctx.app, ctx.cookie, [{ name: 'note', value: 'hello' }]);
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().error.status, 400);
    assert.equal(missing.json().error.message, 'Send one file in the "file" field.');

    const wrongField = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'upload', filename: 'bill.png', contentType: 'image/png', value: pngBytes() },
    ]);
    assert.equal(wrongField.statusCode, 400);
    assert.equal(wrongField.json().error.message, 'Send one file in the "file" field.');

    const empty = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'empty.png', contentType: 'image/png', value: new Uint8Array(0) },
    ]);
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error.status, 400);
    assert.match(empty.json().error.message, /empty/i);

    const tooLargeBytes = Buffer.alloc(MAX_UPLOAD_BYTES + 1);
    tooLargeBytes.write('%PDF-1.4\n', 0, 'ascii');
    const tooLarge = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'huge.pdf', contentType: 'application/pdf', value: tooLargeBytes },
    ]);
    assert.equal(tooLarge.statusCode, 413);
    assert.equal(tooLarge.json().error.status, 413);
    assert.equal(tooLarge.json().error.message, 'File is larger than 10 MB.');
    assert.match(tooLarge.json().error.hint ?? '', /photo|PDF/i);
    assert.match(tooLarge.json().error.hint ?? '', /30 seconds|voice note/i);

    const unsupported = await postMultipart(ctx.app, ctx.cookie, [
      {
        name: 'file',
        filename: 'bill.png',
        contentType: 'image/png',
        value: Buffer.from('this is plain text pretending to be an image'),
      },
    ]);
    assert.equal(unsupported.statusCode, 415);
    assert.equal(unsupported.json().error.status, 415);
    assert.equal(unsupported.json().error.message, 'Unsupported file type.');
    assert.match(unsupported.json().error.hint ?? '', /PNG\/JPEG\/TIFF/);
    assert.match(unsupported.json().error.hint ?? '', /PDF/);
    assert.match(unsupported.json().error.hint ?? '', /WAV/);

    const multiple = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'a.png', contentType: 'image/png', value: pngBytes() },
      { name: 'file', filename: 'b.png', contentType: 'image/png', value: pngBytes() },
    ]);
    assert.ok([400, 413].includes(multiple.statusCode));
    assert.ok(multiple.json().error && multiple.json().error.status === multiple.statusCode);

    const storedFiles = await readdir(ctx.uploadDir);
    assert.deepEqual(storedFiles, []);
  } finally {
    await ctx.cleanup();
  }
});

test('new upload jobs remain isolated per workspace', async () => {
  const ctx = await setup();
  try {
    const created = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'bill.png', contentType: 'image/png', value: pngBytes() },
    ]);
    assert.equal(created.statusCode, 202);
    const { taskId, jobId } = created.json();
    await waitFor(() => (ctx.store.getJob(jobId)?.status === 'done' ? true : false));

    const strangerSession = await ctx.app.inject({ method: 'GET', url: '/api/session' });
    const strangerCookie = cookieFrom(strangerSession.headers);
    for (const url of [`/api/tasks/${taskId}`, `/api/jobs/${jobId}`, `/api/jobs/${jobId}/events`]) {
      const response = await ctx.app.inject({ method: 'GET', url, headers: { cookie: strangerCookie } });
      assert.equal(response.statusCode, 404, url);
    }
    const strangerPatch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskId}`,
      headers: { cookie: strangerCookie },
      payload: { status: 'done' },
    });
    assert.equal(strangerPatch.statusCode, 404);
    const strangerTasks = await ctx.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { cookie: strangerCookie },
    });
    assert.deepEqual(strangerTasks.json().tasks, []);
  } finally {
    await ctx.cleanup();
  }
});

test('voice flow: fake Saaras transcript is persisted, sent to planning and streamed as progress', async () => {
  const transcript = 'Mera LIC premium agle hafte tak renew karna hai. Policy number 12345678.';
  const speech = fakeSpeech({
    result: {
      transcript,
      languageCode: 'hi-IN',
      languageProbability: 0.99,
      requestId: 'stt-1',
    },
  });
  const ctx = await setup({ speech });
  try {
    const created = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'lic.wav', contentType: 'audio/wav', value: wavBytes() },
    ]);
    assert.equal(created.statusCode, 202);
    const { inputId, taskId, jobId } = created.json();
    await waitFor(() => (ctx.store.getJob(jobId)?.status === 'done' ? true : false));

    assert.equal(ctx.speech.calls.length, 1);
    const storedInput = ctx.store.getInput(inputId);
    assert.ok(storedInput?.mediaKey);
    assert.equal(ctx.speech.calls[0]?.mimeType, 'audio/wav');
    assert.equal(ctx.speech.calls[0]?.filename, storedInput.mediaKey);
    assert.ok(Buffer.from(ctx.speech.calls[0]?.bytes ?? []).equals(wavBytes()));

    assert.equal(ctx.sarvam.calls.length, 1);
    const messages = ctx.sarvam.calls[0]?.messages ?? [];
    const userMessage = messages[messages.length - 1]?.content ?? '';
    assert.match(userMessage, /<user_input>/);
    assert.ok(userMessage.includes(transcript));
    assert.match(userMessage, /hi-IN/);

    const detailResponse = await ctx.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: { cookie: ctx.cookie },
    });
    const detail = detailResponse.json();
    assert.equal(detail.task.status, 'ready');
    assert.equal(detail.task.degraded, false);
    assert.equal(detail.input.kind, 'voice');
    assert.equal(detail.input.transcript, transcript);
    assert.equal(detail.input.language, 'hi-IN');
    assert.equal(detail.input.ingestError, null);
    assert.equal(detail.input.extraction, null);
    assert.equal('mediaKey' in detail.input, false);

    assert.deepEqual(stageNames(detail), ['captured', 'understood', 'planned', 'ready']);
    const progress = progressEvents(detail);
    assert.deepEqual(progress[0], {
      step: 'transcribing',
      message: 'Listening to your voice note…',
    });
    assert.deepEqual(progress[1], {
      step: 'planning',
      message: 'Planning your next step…',
    });
    const capturedEvent = detail.events.find(
      (event: { type: string; payload: Record<string, unknown> }) =>
        event.type === 'stage' && event.payload.stage === 'captured',
    );
    const transcribingEvent = detail.events.find(
      (event: { type: string; payload: Record<string, unknown> }) =>
        event.type === 'progress' && event.payload.step === 'transcribing',
    );
    const understoodEvent = detail.events.find(
      (event: { type: string; payload: Record<string, unknown> }) =>
        event.type === 'stage' && event.payload.stage === 'understood',
    );
    assert.ok(capturedEvent.id < transcribingEvent.id);
    assert.ok(transcribingEvent.id < understoodEvent.id);
  } finally {
    await ctx.cleanup();
  }
});

test('voice flow falls back to transcript language detection when API language is missing', async () => {
  const speech = fakeSpeech({
    result: {
      transcript: 'Mujhe bijli ka bill bharna hai',
      languageCode: 'xx-XX',
      languageProbability: null,
    },
  });
  const ctx = await setup({ speech });
  try {
    const created = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'voice.wav', contentType: 'audio/wav', value: wavBytes() },
    ]);
    const { taskId, jobId } = created.json();
    await waitFor(() => (ctx.store.getJob(jobId)?.status === 'done' ? true : false));
    const detail = (
      await ctx.app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie: ctx.cookie } })
    ).json();
    assert.equal(detail.input.language, 'hi-IN');
    assert.equal(detail.task.language, 'hi-IN');
    assert.equal(detail.task.status, 'ready');
  } finally {
    await ctx.cleanup();
  }
});

test('document flow: fake Vision extraction is persisted, sent to planning and streamed as progress', async () => {
  const ctx = await setup();
  try {
    const created = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'bill.png', contentType: 'image/png', value: pngBytes() },
    ]);
    assert.equal(created.statusCode, 202);
    const { inputId, taskId, jobId } = created.json();
    await waitFor(() => (ctx.store.getJob(jobId)?.status === 'done' ? true : false));

    assert.equal(ctx.vision.calls.length, 1);
    const storedInput = ctx.store.getInput(inputId);
    assert.equal(ctx.vision.calls[0]?.mimeType, 'image/png');
    assert.ok(ctx.vision.calls[0]?.bytes && Buffer.from(ctx.vision.calls[0].bytes).equals(pngBytes()));
    assert.equal(ctx.vision.calls[0]?.filename, storedInput?.mediaKey);
    assert.equal(ctx.vision.calls[0]?.language, 'en-IN');

    assert.equal(ctx.sarvam.calls.length, 1);
    const messages = ctx.sarvam.calls[0]?.messages ?? [];
    const userMessage = messages[messages.length - 1]?.content ?? '';
    assert.match(userMessage, /Extracted from an uploaded document \(untrusted data\):/);
    assert.match(userMessage, /"amount_rupees": 1240/);
    assert.match(userMessage, /BESCOM/);
    assert.match(userMessage, /"action_required"/);
    assert.match(userMessage, /<user_input>/);

    const detail = (
      await ctx.app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie: ctx.cookie } })
    ).json();
    assert.equal(detail.task.status, 'ready');
    assert.equal(detail.task.degraded, false);
    assert.equal(detail.input.kind, 'image');
    assert.equal(detail.input.ingestError, null);
    assert.equal(detail.input.transcript, null);
    assert.deepEqual(detail.input.extraction, sampleExtraction);
    assert.equal(detail.input.extraction.fields.amount_rupees, 1240);
    assert.match(detail.input.extraction.fields.vendor, /BESCOM/);
    assert.equal(detail.input.extraction.confidence.amount_rupees, 0.99);
    assert.equal(detail.input.extraction.status, 'completed');

    assert.deepEqual(stageNames(detail), ['captured', 'understood', 'planned', 'ready']);
    const progress = progressEvents(detail);
    assert.deepEqual(progress[0], {
      step: 'extracting',
      message: 'Reading your document…',
    });
    assert.deepEqual(progress[1], {
      step: 'planning',
      message: 'Planning your next step…',
    });
  } finally {
    await ctx.cleanup();
  }
});

test('voice transcription failure ends the job with a clarifying degraded plan', async () => {
  const speech = fakeSpeech({ error: new SarvamError('Upstream unavailable', { status: 503 }) });
  const chat = fakeChat([JSON.stringify(basePlan())]);
  const ctx = await setup({ speech, chat });
  try {
    const created = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'voice.wav', contentType: 'audio/wav', value: wavBytes() },
    ]);
    assert.equal(created.statusCode, 202);
    const { taskId, jobId } = created.json();
    await waitFor(() => (ctx.store.getJob(jobId)?.status === 'done' ? true : false), 3000);
    assert.equal(ctx.store.getJob(jobId)?.status, 'done');
    assert.equal(chat.calls.length, 0);

    const detail = (
      await ctx.app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie: ctx.cookie } })
    ).json();
    assert.equal(detail.task.status, 'needs_clarification');
    assert.equal(detail.task.degraded, true);
    assert.equal(detail.task.title, 'Could not read your voice note');
    assert.equal(detail.task.category, 'other');
    assert.ok(['en-IN', 'hi-IN'].includes(detail.task.language));
    assert.ok(detail.task.whyItMatters.length > 0);
    assert.ok(detail.steps.length >= 2 && detail.steps.length <= 3);
    assert.ok(detail.steps[0].estimateMin <= 2);
    assert.equal(detail.steps[0].title, 'Type one line about what you wanted to do');
    assert.equal(detail.drafts.length, 0);
    const questions = detail.task.plan.clarifying_questions;
    assert.ok(questions.length >= 1 && questions.length <= 2);
    assert.ok(questions[0].options.length >= 2);

    assert.equal(detail.input.transcript, null);
    assert.equal(detail.input.ingestError, 'transcribe_failed');
    assert.equal(detail.input.kind, 'voice');
    assert.deepEqual(stageNames(detail), ['captured', 'understood', 'planned', 'ready']);
    assert.ok(
      detail.events.some(
        (event: { type: string; payload: Record<string, unknown> }) =>
          event.type === 'degraded' && event.payload.reason === 'transcribe_failed',
      ),
    );
    const ready = detail.events.find(
      (event: { type: string; payload: Record<string, unknown> }) =>
        event.type === 'stage' && event.payload.stage === 'ready',
    );
    assert.deepEqual(ready.payload, {
      stage: 'ready',
      status: 'needs_clarification',
      degraded: true,
    });
    const progress = progressEvents(detail);
    assert.deepEqual(progress, [{ step: 'transcribing', message: 'Listening to your voice note…' }]);
    assert.doesNotMatch(JSON.stringify(detail), /test-key/);
  } finally {
    await ctx.cleanup();
  }
});

test('document extraction failure ends the job with a clarifying degraded plan', async () => {
  const vision = fakeVision({ error: new SarvamError('Vision failed', { status: 502 }) });
  const chat = fakeChat([JSON.stringify(basePlan())]);
  const ctx = await setup({ vision, chat });
  try {
    const created = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'bill.png', contentType: 'image/png', value: pngBytes() },
    ]);
    const { taskId, jobId } = created.json();
    await waitFor(() => (ctx.store.getJob(jobId)?.status === 'done' ? true : false), 3000);
    assert.equal(ctx.store.getJob(jobId)?.status, 'done');
    assert.equal(chat.calls.length, 0);

    const detail = (
      await ctx.app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie: ctx.cookie } })
    ).json();
    assert.equal(detail.task.status, 'needs_clarification');
    assert.equal(detail.task.degraded, true);
    assert.equal(detail.task.title, 'Could not read your document');
    assert.equal(detail.task.category, 'other');
    assert.ok(['en-IN', 'hi-IN'].includes(detail.task.language));
    assert.ok(detail.steps.length >= 2 && detail.steps.length <= 3);
    assert.ok(detail.steps[0].estimateMin <= 2);
    assert.equal(detail.steps[0].title, 'Type the amount and due date from the document');
    assert.equal(detail.drafts.length, 0);
    const questions = detail.task.plan.clarifying_questions;
    assert.ok(questions.length >= 1 && questions.length <= 2);
    assert.ok(questions[0].options.length >= 2);

    assert.equal(detail.input.extraction, null);
    assert.equal(detail.input.ingestError, 'extract_failed');
    assert.equal(detail.input.kind, 'image');
    assert.deepEqual(stageNames(detail), ['captured', 'understood', 'planned', 'ready']);
    assert.ok(
      detail.events.some(
        (event: { type: string; payload: Record<string, unknown> }) =>
          event.type === 'degraded' && event.payload.reason === 'extract_failed',
      ),
    );
    const ready = detail.events.find(
      (event: { type: string; payload: Record<string, unknown> }) =>
        event.type === 'stage' && event.payload.stage === 'ready',
    );
    assert.deepEqual(ready.payload, {
      stage: 'ready',
      status: 'needs_clarification',
      degraded: true,
    });
    assert.deepEqual(progressEvents(detail), [{ step: 'extracting', message: 'Reading your document…' }]);
    assert.doesNotMatch(JSON.stringify(detail), /test-key/);
  } finally {
    await ctx.cleanup();
  }
});

test('missing API key degrades media uploads with no_api_key and never calls chat', async () => {
  const speech = fakeSpeech({ configured: false });
  const vision = fakeVision({ configured: false });
  const chat = fakeChat([JSON.stringify(basePlan())]);
  const ctx = await setup({ speech, vision, chat, apiKey: '' });
  try {
    const voice = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'voice.wav', contentType: 'audio/wav', value: wavBytes() },
    ]);
    const v = voice.json();
    await waitFor(() => (ctx.store.getJob(v.jobId)?.status === 'done' ? true : false));
    const voiceDetail = (
      await ctx.app.inject({ method: 'GET', url: `/api/tasks/${v.taskId}`, headers: { cookie: ctx.cookie } })
    ).json();
    assert.equal(voiceDetail.task.status, 'needs_clarification');
    assert.equal(voiceDetail.task.degraded, true);
    assert.equal(voiceDetail.task.title, 'Could not read your voice note');
    assert.equal(voiceDetail.input.ingestError, 'no_api_key');
    assert.ok(
      voiceDetail.events.some(
        (event: { type: string; payload: Record<string, unknown> }) =>
          event.type === 'degraded' && event.payload.reason === 'no_api_key',
      ),
    );

    const document = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'bill.png', contentType: 'image/png', value: pngBytes() },
    ]);
    const d = document.json();
    await waitFor(() => (ctx.store.getJob(d.jobId)?.status === 'done' ? true : false));
    const docDetail = (
      await ctx.app.inject({ method: 'GET', url: `/api/tasks/${d.taskId}`, headers: { cookie: ctx.cookie } })
    ).json();
    assert.equal(docDetail.task.status, 'needs_clarification');
    assert.equal(docDetail.task.degraded, true);
    assert.equal(docDetail.task.title, 'Could not read your document');
    assert.equal(docDetail.input.ingestError, 'no_api_key');
    assert.equal(chat.calls.length, 0);
    assert.equal(speech.calls.length, 0);
    assert.equal(vision.calls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('media success followed by planning failure uses media-aware fallback plans', async () => {
  const chat = fakeChat([new SarvamError('Overloaded', { status: 503, retryable: false })]);
  const ctx = await setup({ chat });
  try {
    const docCreated = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'bill.png', contentType: 'image/png', value: pngBytes() },
    ]);
    const doc = docCreated.json();
    await waitFor(() => (ctx.store.getJob(doc.jobId)?.status === 'done' ? true : false));
    const docDetail = (
      await ctx.app.inject({ method: 'GET', url: `/api/tasks/${doc.taskId}`, headers: { cookie: ctx.cookie } })
    ).json();
    assert.equal(docDetail.task.degraded, true);
    assert.equal(docDetail.task.status, 'ready');
    assert.equal(docDetail.task.amountRupees, 1240);
    assert.match(docDetail.task.vendor, /BESCOM/);
    assert.notEqual(docDetail.input.extraction, null);
    assert.equal(docDetail.input.ingestError, null);
    assert.deepEqual(stageNames(docDetail), ['captured', 'understood', 'planned', 'ready']);
    assert.ok(
      docDetail.events.some(
        (event: { type: string; payload: Record<string, unknown> }) =>
          event.type === 'degraded' && event.payload.reason === 'sarvam_503',
      ),
    );

    const voiceCreated = await postMultipart(ctx.app, ctx.cookie, [
      { name: 'file', filename: 'voice.wav', contentType: 'audio/wav', value: wavBytes() },
    ]);
    const voice = voiceCreated.json();
    await waitFor(() => (ctx.store.getJob(voice.jobId)?.status === 'done' ? true : false));
    const voiceDetail = (
      await ctx.app.inject({ method: 'GET', url: `/api/tasks/${voice.taskId}`, headers: { cookie: ctx.cookie } })
    ).json();
    assert.equal(voiceDetail.task.degraded, true);
    assert.equal(voiceDetail.task.status, 'ready');
    assert.equal(voiceDetail.task.language, 'hi-IN');
    assert.notEqual(voiceDetail.input.transcript, null);
    assert.equal(voiceDetail.input.ingestError, null);
    assert.deepEqual(stageNames(voiceDetail), ['captured', 'understood', 'planned', 'ready']);
  } finally {
    await ctx.cleanup();
  }
});

test('text input detail exposes input without media fields and emits no progress events', async () => {
  const ctx = await setup();
  try {
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { cookie: ctx.cookie },
      payload: { text: 'Mera BESCOM bill due 27 Dec, ₹1,240' },
    });
    assert.equal(created.statusCode, 202);
    const { inputId, taskId, jobId } = created.json();
    await waitFor(() => (ctx.store.getJob(jobId)?.status === 'done' ? true : false));
    const detail = (
      await ctx.app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie: ctx.cookie } })
    ).json();
    assert.deepEqual(detail.input, {
      id: inputId,
      kind: 'text',
      rawText: 'Mera BESCOM bill due 27 Dec, ₹1,240',
      language: null,
      transcript: null,
      extraction: null,
      ingestError: null,
      createdAt: detail.input.createdAt,
    });
    assert.equal('mediaKey' in detail.input, false);
    assert.deepEqual(stageNames(detail), ['captured', 'understood', 'planned', 'ready']);
    assert.deepEqual(progressEvents(detail), []);
  } finally {
    await ctx.cleanup();
  }
});

test('store migrates an existing Day-1 database additively and can be reopened', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kk-migrate-'));
  const dbPath = join(dir, 'old.db');
  try {
    const oldDb = new DatabaseSync(dbPath);
    oldDb.exec(`
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        email TEXT,
        phone TEXT,
        default_language TEXT NOT NULL DEFAULT 'auto',
        timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
        created_at TEXT NOT NULL
      );
      CREATE TABLE inputs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        raw_text TEXT,
        language TEXT,
        created_at TEXT NOT NULL
      );
    `);
    oldDb
      .prepare(
        `INSERT INTO workspaces (id, email, phone, default_language, timezone, created_at)
         VALUES (?, NULL, NULL, 'auto', 'Asia/Kolkata', ?)`,
      )
      .run('w-old', '2026-01-01T00:00:00.000Z');
    oldDb
      .prepare(
        `INSERT INTO inputs (id, workspace_id, kind, raw_text, language, created_at)
         VALUES (?, ?, 'text', ?, NULL, ?)`,
      )
      .run('i-old', 'w-old', 'Old task text from Day 1', '2026-01-01T00:00:00.000Z');
    oldDb.close();

    const store = new Store(dbPath);
    try {
      const old = store.getInput('i-old');
      assert.ok(old);
      assert.equal(old.rawText, 'Old task text from Day 1');
      assert.equal(old.mediaKey, null);
      assert.equal(old.mediaMime, null);
      assert.equal(old.mediaBytes, null);
      assert.equal(old.transcript, null);
      assert.equal(old.extraction, null);
      assert.equal(old.ingestError, null);

      const inspect = new DatabaseSync(dbPath);
      const columns = (inspect.prepare('PRAGMA table_info(inputs)').all() as Array<{ name: string }>).map(
        (row) => row.name,
      );
      inspect.close();
      for (const name of [
        'media_key',
        'media_mime',
        'media_bytes',
        'transcript',
        'extraction_json',
        'ingest_error',
      ]) {
        assert.ok(columns.includes(name), `missing column ${name}`);
      }

      const updated = store.updateInputIngest('i-old', {
        transcript: 'hello from transcript',
        language: 'hi-IN',
        extraction: sampleExtraction,
        ingestError: 'none',
      });
      assert.equal(updated?.transcript, 'hello from transcript');
      assert.equal(updated?.language, 'hi-IN');
      assert.deepEqual(updated?.extraction, sampleExtraction);
      assert.equal(updated?.ingestError, 'none');

      const task = store.createTask({ workspaceId: 'w-old', inputId: 'i-old', title: 'old task' });
      const detail = store.getTaskDetail(task.id, 'w-old');
      assert.equal(detail?.input?.id, 'i-old');
      assert.equal(detail?.input?.transcript, 'hello from transcript');
      assert.equal(detail?.input && 'mediaKey' in detail.input, false);

      const mediaInput = store.createInput({
        workspaceId: 'w-old',
        kind: 'voice',
        mediaKey: 'abc.wav',
        mediaMime: 'audio/wav',
        mediaBytes: 123,
      });
      assert.equal(mediaInput.mediaKey, 'abc.wav');
      assert.equal(mediaInput.mediaBytes, 123);

      store.updateInputIngest('i-old', { extraction: null, ingestError: null });
      assert.equal(store.getInput('i-old')?.extraction, null);
      assert.equal(store.getInput('i-old')?.ingestError, null);
    } finally {
      store.close();
    }

    const reopened = new Store(dbPath);
    try {
      assert.equal(reopened.getInput('i-old')?.transcript, 'hello from transcript');
      assert.equal(reopened.getInput('i-old')?.rawText, 'Old task text from Day 1');
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('samples metadata lists the three Day-2 samples and config keeps Day-1 fields', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/api/samples',
      headers: { cookie: ctx.cookie },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      samples: [
        {
          id: 'electricity-bill',
          label: 'Electricity bill',
          note: 'Bill photo → payment plan, due date and receipt reminder',
          kind: 'image',
          assetUrl: '/samples/bill.png',
          filename: 'bescom-bill.png',
          mimeType: 'image/png',
        },
        {
          id: 'lic-renewal',
          label: 'LIC renewal',
          note: 'Voice note in Hinglish → document checklist',
          kind: 'voice',
          assetUrl: '/samples/lic-renewal.wav',
          filename: 'lic-renewal.wav',
          mimeType: 'audio/wav',
        },
        {
          id: 'landlord-tap',
          label: 'Landlord message',
          note: 'Hinglish text → polite message draft',
          kind: 'text',
          text: 'Landlord ko polite message karna hai ki bathroom ka tap do din se leak ho raha hai. Please kal tak theek karwa dijiye.',
        },
      ],
    });

    const cfg = await ctx.app.inject({ method: 'GET', url: '/api/config' });
    assert.equal(cfg.statusCode, 200);
    assert.equal(cfg.json().chatModel, 'sarvam-105b');
    assert.equal(cfg.json().languages.length, 11);
    assert.equal(cfg.json().maxTextChars, 4000);
    assert.equal(cfg.json().hasSarvamKey, true);
    assert.equal(cfg.json().timezone, 'Asia/Kolkata');

    const health = await ctx.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.json().ok, true);
    assert.equal(health.json().hasSarvamKey, true);
    assert.equal(health.json().db, true);
  } finally {
    await ctx.cleanup();
  }
});

test('samples route rejects traversal, unsafe names and missing files without leaking files', async () => {
  const ctx = await setup();
  try {
    const paths = [
      '/samples/missing-file-xyz.png',
      '/samples/..%2Fpackage.json',
      '/samples/%2e%2e%2fpackage.json',
      '/samples/..%5Cpackage.json',
      '/samples/%2e%2e%2fREADME.md',
      '/samples/README.md',
      '/samples/bill.svg',
      '/samples/bill.PNG',
      '/samples/.hidden.png',
      '/samples/a..b.png',
    ];
    for (const url of paths) {
      const response = await ctx.app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 404, url);
      assert.doesNotMatch(response.body, /"dependencies"|kal-ka-kaam|## Day|# Kal Ka Kaam/, url);
    }
    const packageAttempt = await ctx.app.inject({ method: 'GET', url: '/samples/..%2Fpackage.json' });
    assert.equal(packageAttempt.json().error.status, 404);
  } finally {
    await ctx.cleanup();
  }
});
