import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';
import { SarvamError } from '../src/sarvam/client.ts';
import { SarvamTtsClient, TTS_MAX_CHARS } from '../src/sarvam/tts.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('SarvamTtsClient sends the documented payload and decodes base64 audio', async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const audio = Buffer.from('RIFFfake-wav-bytes');
  const client = new SarvamTtsClient({
    apiKey: 'test-key',
    model: 'test-tts-model',
    speaker: 'default-voice',
    voices: { 'hi-IN': 'hindi-voice' },
    fetchImpl: (async (url, init) => {
      seen.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)),
      });
      return jsonResponse({ audios: [audio.toString('base64')], request_id: 'req-tts-1' });
    }) as typeof fetch,
  });

  assert.equal(client.configured, true);
  assert.equal(client.modelKey, 'test-tts-model');
  assert.equal(client.resolveSpeaker('hi-IN'), 'hindi-voice');
  assert.equal(client.resolveSpeaker('ta-IN'), 'default-voice');
  assert.equal(client.resolveSpeaker('ta-IN', 'override-voice'), 'override-voice');

  const result = await client.synthesize({ text: 'Namaste, bill due hai.', languageCode: 'hi-IN' });
  assert.equal(result.mimeType, 'audio/wav');
  assert.equal(result.speaker, 'hindi-voice');
  assert.equal(result.requestId, 'req-tts-1');
  assert.deepEqual(Buffer.from(result.audio), audio);

  assert.equal(seen[0]?.url, 'https://api.sarvam.ai/text-to-speech');
  assert.equal(seen[0]?.headers['api-subscription-key'], 'test-key');
  assert.equal(seen[0]?.body.model, 'test-tts-model');
  assert.equal(seen[0]?.body.speaker, 'hindi-voice');
  assert.equal(seen[0]?.body.language_code, 'hi-IN');
  assert.equal(seen[0]?.body.text, 'Namaste, bill due hai.');
  assert.equal(seen[0]?.body.output_audio_codec, 'wav');
  assert.equal(seen[0]?.body.speech_sample_rate, 22050);
  assert.equal(seen[0]?.body.pace, 1);
  assert.equal(seen[0]?.body.pitch, 0);
  assert.equal(seen[0]?.body.loudness, 1);
});

test('SarvamTtsClient is not configured without model or speaker and never calls fetch', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return jsonResponse({ audios: [] });
  }) as typeof fetch;

  const noModel = new SarvamTtsClient({ apiKey: 'test-key', model: '', speaker: 'voice', fetchImpl });
  assert.equal(noModel.configured, false);
  await assert.rejects(
    () => noModel.synthesize({ text: 'Hello', languageCode: 'en-IN' }),
    (err: unknown) => {
      assert.ok(err instanceof SarvamError);
      assert.equal(err.status, 503);
      assert.match(err.hint ?? '', /SARVAM_TTS_MODEL/);
      assert.match(err.hint ?? '', /SARVAM_TTS_SPEAKER/);
      return true;
    },
  );

  const noSpeaker = new SarvamTtsClient({ apiKey: 'test-key', model: 'test-tts-model', fetchImpl });
  assert.equal(noSpeaker.configured, false);
  await assert.rejects(() => noSpeaker.synthesize({ text: 'Hello', languageCode: 'en-IN' }), /not configured/i);

  const noKey = new SarvamTtsClient({ apiKey: '', model: 'test-tts-model', speaker: 'voice', fetchImpl });
  assert.equal(noKey.configured, false);

  assert.equal(calls, 0);
});

test('SarvamTtsClient validates script length, language and empty audio', async () => {
  const client = new SarvamTtsClient({
    apiKey: 'test-key',
    model: 'test-tts-model',
    speaker: 'voice',
    fetchImpl: (async () => jsonResponse({ audios: [''] })) as typeof fetch,
  });

  await assert.rejects(() => client.synthesize({ text: '   ', languageCode: 'en-IN' }), /empty/i);
  await assert.rejects(
    () => client.synthesize({ text: 'a'.repeat(TTS_MAX_CHARS + 1), languageCode: 'en-IN' }),
    /too long/i,
  );
  await assert.rejects(() => client.synthesize({ text: 'Hello', languageCode: 'fr-FR' }), /Unsupported language/i);
  await assert.rejects(
    () => client.synthesize({ text: 'Hello', languageCode: 'en-IN' }),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );
});

test('SarvamTtsClient fails fast on 402 and retries 429/5xx', async () => {
  let calls = 0;
  const failFast = new SarvamTtsClient({
    apiKey: 'test-key',
    model: 'test-tts-model',
    speaker: 'voice',
    fetchImpl: (async () => {
      calls++;
      return jsonResponse({ error: { message: 'Out of credits' } }, 402);
    }) as typeof fetch,
  });
  await assert.rejects(() => failFast.synthesize({ text: 'Hello', languageCode: 'en-IN' }), /credits/i);
  assert.equal(calls, 1);

  let attempts = 0;
  const sleeps: number[] = [];
  const retrying = new SarvamTtsClient({
    apiKey: 'test-key',
    model: 'test-tts-model',
    speaker: 'voice',
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: (async () => {
      attempts++;
      if (attempts === 1) return jsonResponse({ error: { message: 'Rate limited' } }, 429, { 'retry-after': '1' });
      if (attempts === 2) return jsonResponse({ error: { message: 'Busy' } }, 503);
      return jsonResponse({ audios: [Buffer.from('ok-audio').toString('base64')] });
    }) as typeof fetch,
  });
  const result = await retrying.synthesize({ text: 'Hello', languageCode: 'en-IN' });
  assert.equal(attempts, 3);
  assert.equal(sleeps.length, 2);
  assert.equal(Buffer.from(result.audio).toString(), 'ok-audio');
});

test('SarvamTtsClient maps 422 to a configuration hint without leaking secrets', async () => {
  const client = new SarvamTtsClient({
    apiKey: 'test-key',
    model: 'test-tts-model',
    speaker: 'voice',
    fetchImpl: (async () => jsonResponse({ error: { message: 'Model not enabled' } }, 422)) as typeof fetch,
  });
  await assert.rejects(
    () => client.synthesize({ text: 'Hello', languageCode: 'en-IN' }),
    (err: unknown) => {
      assert.ok(err instanceof SarvamError);
      assert.equal(err.status, 422);
      assert.match(err.hint ?? '', /SARVAM_TTS_MODEL/);
      assert.ok(!(err.hint ?? '').includes('test-key'));
      return true;
    },
  );
});

test('loadConfig reads TTS env vars and ignores malformed voice maps', () => {
  const cfg = loadConfig({
    SARVAM_TTS_MODEL: 'test-tts-model',
    SARVAM_TTS_SPEAKER: 'voice-a',
    SARVAM_TTS_VOICES: '{"hi-IN":"voice-b","ta-IN":"  "}',
  } as NodeJS.ProcessEnv);
  assert.equal(cfg.ttsModel, 'test-tts-model');
  assert.equal(cfg.ttsSpeaker, 'voice-a');
  assert.deepEqual(cfg.ttsVoices, { 'hi-IN': 'voice-b' });

  const bad = loadConfig({ SARVAM_TTS_VOICES: 'not-json' } as NodeJS.ProcessEnv);
  assert.deepEqual(bad.ttsVoices, {});
  assert.equal(bad.ttsModel, '');
  assert.equal(bad.ttsSpeaker, '');
});
