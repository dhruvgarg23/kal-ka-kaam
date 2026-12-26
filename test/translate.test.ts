import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LANGUAGES, PUBLIC_DIR, loadConfig, type LanguageCode } from '../src/config.ts';
import { SarvamTranslateClient } from '../src/sarvam/translate.ts';
import { buildPlanMessages } from '../src/agent/prompts.ts';
import { Store } from '../src/store.ts';
import { buildApp } from '../src/app.ts';
import { basePlan, fakeChat, fakeSpeech, fakeVision, waitFor } from './helpers.ts';

test('SarvamTranslateClient sends mayura:v1 payload and returns translated text', async () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = new SarvamTranslateClient({
    apiKey: 'test-key',
    fetchImpl: (async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({
          translated_text: 'नमस्ते दुनिया',
          source_language_code: 'en-IN',
          request_id: 'req-123',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  const result = await client.translate({
    text: 'Hello world',
    targetLanguage: 'hi-IN',
  });

  assert.equal(result.translatedText, 'नमस्ते दुनिया');
  assert.equal(result.sourceLanguage, 'en-IN');
  assert.equal(result.requestId, 'req-123');
  assert.equal(seen[0]?.url, 'https://api.sarvam.ai/translate');
  assert.equal(seen[0]?.body.model, 'mayura:v1');
  assert.equal(seen[0]?.body.target_language_code, 'hi-IN');
});

test('SarvamTranslateClient handles empty input and fails fast on 402', async () => {
  let calls = 0;
  const client = new SarvamTranslateClient({
    apiKey: 'test-key',
    fetchImpl: (async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message: 'Out of credits' } }), { status: 402 });
    }) as typeof fetch,
  });

  const empty = await client.translate({ text: '   ', targetLanguage: 'ta-IN' });
  assert.equal(empty.translatedText, '');
  assert.equal(calls, 0);

  await assert.rejects(() => client.translate({ text: 'Pay bill', targetLanguage: 'ta-IN' }), /credits/i);
  assert.equal(calls, 1);
});

test('buildPlanMessages includes preferred output language only when supplied', () => {
  const withoutPref = buildPlanMessages('Pay bill', new Date('2026-12-26T10:00:00Z'));
  assert.ok(!withoutPref[1]?.content.includes('Preferred output language:'));

  const withPref = buildPlanMessages('Pay bill', new Date('2026-12-26T10:00:00Z'), 'Asia/Kolkata', 'ta-IN');
  assert.ok(withPref[1]?.content.includes('Preferred output language: ta-IN'));
});

test('POST /api/tasks/:id/translate returns translated view and caches repeats', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kk-tr-'));
  const dbPath = join(dir, 'test.db');
  const store = new Store(dbPath);
  const config = loadConfig({ DATABASE_PATH: dbPath, UPLOAD_DIR: join(dir, 'uploads'), NODE_ENV: 'test' });
  let translateCalls = 0;

  const sarvam = fakeChat([
    JSON.stringify(
      basePlan({
        title: 'Pay electricity bill',
        language: 'en-IN',
        drafts: [],
      }),
    ),
  ]);

  const translate = {
    configured: true,
    async translate(req: { text: string; targetLanguage: LanguageCode }) {
      translateCalls++;
      return { translatedText: `[${req.targetLanguage}] ${req.text}`, sourceLanguage: 'en-IN' };
    },
  };

  const app = await buildApp({
    store,
    config,
    sarvam,
    speech: fakeSpeech(),
    vision: fakeVision(),
    translate,
  });

  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Pay BESCOM bill', language: 'ta-IN' }),
    });
    assert.equal(created.statusCode, 202);
    const cookieHeader = created.headers['set-cookie'];
    const cookie = Array.isArray(cookieHeader) ? cookieHeader[0] : String(cookieHeader);
    const { taskId } = created.json() as { taskId: string };

    await waitFor(() => {
      const task = store.getTask(taskId);
      return task?.status === 'ready' ? task : null;
    });

    // Orchestrator auto-translates plan into requested language via Mayura
    const autoTranslated = store.getTask(taskId);
    assert.equal(autoTranslated?.language, 'ta-IN');
    assert.equal(autoTranslated?.title, '[ta-IN] Pay electricity bill');
    const callsAfterCreate = translateCalls;
    assert.ok(callsAfterCreate > 0);

    // Same language short-circuits (already ta-IN)
    const same = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/translate`,
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ targetLanguage: 'ta-IN' }),
    });
    assert.equal(same.statusCode, 200);
    assert.equal(same.json().translated, false);
    assert.equal(translateCalls, callsAfterCreate);

    // Translating to Hindi works and caches
    const hi1 = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/translate`,
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ targetLanguage: 'hi-IN' }),
    });
    assert.equal(hi1.statusCode, 200);
    const body1 = hi1.json();
    assert.equal(body1.translated, true);
    assert.equal(body1.task.language, 'hi-IN');
    const callsAfterFirst = translateCalls;
    assert.ok(callsAfterFirst > callsAfterCreate);

    const hi2 = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/translate`,
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ targetLanguage: 'hi-IN' }),
    });
    assert.equal(hi2.statusCode, 200);
    assert.equal(translateCalls, callsAfterFirst);

    // /i18n.js static asset is served
    const i18nRes = await app.inject({ method: 'GET', url: '/i18n.js' });
    assert.equal(i18nRes.statusCode, 200);
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('public/i18n.js covers all 11 supported languages with full key parity', async () => {
  const source = await readFile(join(PUBLIC_DIR, 'i18n.js'), 'utf8');
  const mod = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const enKeys = Object.keys(mod.TRANSLATIONS['en-IN']).sort();

  for (const code of LANGUAGES) {
    assert.ok(mod.TRANSLATIONS[code], `Missing translations for ${code}`);
    const keys = Object.keys(mod.TRANSLATIONS[code]).sort();
    assert.deepEqual(keys, enKeys, `Key mismatch in ${code}`);
    for (const key of enKeys) {
      assert.ok(String(mod.TRANSLATIONS[code][key]).trim().length > 0, `Empty translation ${code}.${key}`);
    }
  }
});
