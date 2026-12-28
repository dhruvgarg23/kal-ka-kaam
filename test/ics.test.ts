import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EVENT_DURATION_MINUTES,
  NoDeadlineError,
  TASK_REMINDER_OFFSETS_MINUTES,
  buildTaskCalendar,
  escapeIcsText,
  foldIcsLine,
  formatIcsUtc,
  formatReminderTrigger,
} from '../src/execution/ics.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { Store } from '../src/store.ts';
import type { TaskRecord } from '../src/types.ts';
import { basePlan, fakeChat, fakeSpeech, fakeVision, waitFor } from './helpers.ts';

const config = loadConfig({
  NODE_ENV: 'test',
  SARVAM_API_KEY: 'test-key',
  SARVAM_CHAT_MODEL: 'sarvam-105b',
  SARVAM_REASONING_EFFORT: 'low',
  COOKIE_SECURE: 'false',
} as NodeJS.ProcessEnv);

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-123',
    workspaceId: 'ws-1',
    inputId: null,
    title: 'Pay BESCOM bill, before Friday; avoid penalty',
    category: 'bill_payment',
    language: 'en-IN',
    deadlineIso: '2026-12-27T18:00:00+05:30',
    deadlineSource: 'stated',
    deadlineConfidence: 0.9,
    amountRupees: 1240,
    vendor: 'BESCOM',
    whyItMatters: 'Late payment adds a fee.',
    status: 'ready',
    degraded: false,
    plan: null,
    triage: null,
    createdAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:00:00.000Z',
    completedAt: null,
    snoozedUntil: null,
    ...overrides,
  };
}

function cookieFrom(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const first = Array.isArray(raw) ? String(raw[0]) : String(raw ?? '');
  return first.split(';')[0] ?? '';
}

test('escapeIcsText escapes separators, backslashes and newlines', () => {
  assert.equal(escapeIcsText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
  assert.equal(escapeIcsText('line1\r\nline2'), 'line1\\nline2');
});

test('foldIcsLine folds long lines at 75 octets without splitting UTF-8', () => {
  const short = 'SUMMARY:short';
  assert.equal(foldIcsLine(short), short);

  const long = `DESCRIPTION:${'क'.repeat(40)}`;
  const folded = foldIcsLine(long);
  const lines = folded.split('\r\n');
  assert.ok(lines.length > 1);
  for (const line of lines) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `line too long: ${Buffer.byteLength(line, 'utf8')}`);
  }
  assert.ok(lines.slice(1).every((line) => line.startsWith(' ')));
  assert.equal(folded.replace(/\r\n /g, ''), long);
});

test('formatReminderTrigger maps offsets to RFC 5545 durations', () => {
  assert.equal(formatReminderTrigger(7 * 24 * 60), '-P7D');
  assert.equal(formatReminderTrigger(24 * 60), '-P1D');
  assert.equal(formatReminderTrigger(2 * 60), '-PT2H');
  assert.equal(formatReminderTrigger(0), '-PT0S');
  assert.equal(formatReminderTrigger(90), '-PT90M');
  assert.throws(() => formatReminderTrigger(-1));
});

test('buildTaskCalendar emits a deterministic RFC 5545 event with four alarms', () => {
  const now = new Date('2026-12-26T10:00:00.000Z');
  const ics = buildTaskCalendar(task(), {
    now,
    steps: [{ title: 'Open the bill and note the consumer number', estimateMin: 2 }],
  });

  assert.ok(ics.endsWith('\r\n'));
  assert.ok(!/[^\r]\n/.test(ics), 'all line endings must be CRLF');
  assert.ok(ics.includes('BEGIN:VCALENDAR\r\n'));
  assert.ok(ics.includes('VERSION:2.0\r\n'));
  assert.ok(ics.includes('BEGIN:VEVENT\r\n'));
  assert.ok(ics.includes('UID:task-task-123@smaran\r\n'));
  assert.ok(ics.includes(`DTSTAMP:${formatIcsUtc(now)}\r\n`));
  // 18:00 IST == 12:30 UTC
  assert.ok(ics.includes('DTSTART:20261227T123000Z\r\n'));
  const end = new Date(Date.parse('2026-12-27T18:00:00+05:30') + EVENT_DURATION_MINUTES * 60_000);
  assert.ok(ics.includes(`DTEND:${formatIcsUtc(end)}\r\n`));
  assert.ok(ics.includes('SUMMARY:Pay BESCOM bill\\, before Friday\\; avoid penalty\r\n'));
  assert.ok(ics.includes('LOCATION:BESCOM\r\n'));
  const unfolded = ics.replace(/\r\n /g, '');
  assert.ok(unfolded.includes('Starter step: Open the bill and note the consumer number (2 min)'));
  assert.ok(unfolded.includes('Amount: ₹1\\,240'));
  assert.equal((ics.match(/BEGIN:VALARM/g) ?? []).length, TASK_REMINDER_OFFSETS_MINUTES.length);
  assert.ok(ics.includes('TRIGGER:-P7D\r\n'));
  assert.ok(ics.includes('TRIGGER:-P1D\r\n'));
  assert.ok(ics.includes('TRIGGER:-PT2H\r\n'));
  assert.ok(ics.includes('TRIGGER:-PT0S\r\n'));

  const again = buildTaskCalendar(task(), {
    now,
    steps: [{ title: 'Open the bill and note the consumer number', estimateMin: 2 }],
  });
  assert.equal(ics, again);
});

test('buildTaskCalendar throws NoDeadlineError without a usable deadline', () => {
  assert.throws(() => buildTaskCalendar(task({ deadlineIso: null }), { now: new Date() }), NoDeadlineError);
  assert.throws(() => buildTaskCalendar(task({ deadlineIso: 'not-a-date' }), { now: new Date() }), NoDeadlineError);
});

test('GET /api/tasks/:id/calendar.ics serves, caches and isolates the calendar', async () => {
  const store = new Store(':memory:');
  const sarvam = fakeChat([JSON.stringify(basePlan({ language: 'en-IN' }))]);
  const app = await buildApp({ store, config, sarvam, speech: fakeSpeech(), vision: fakeVision() });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/inputs',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Pay BESCOM bill' }),
    });
    assert.equal(created.statusCode, 202);
    const cookie = cookieFrom(created.headers);
    const { taskId } = created.json() as { taskId: string };
    await waitFor(() => (store.getTask(taskId)?.status === 'ready' ? true : false));

    const res = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/calendar.ics`,
      headers: { cookie },
    });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /^text\/calendar; charset=utf-8/);
    assert.match(String(res.headers['content-disposition']), /^attachment; filename="smaran-.*\.ics"$/);
    assert.match(String(res.headers['cache-control']), /private, max-age=60/);
    assert.ok(res.body.includes('BEGIN:VCALENDAR'));
    assert.ok(res.body.includes('TRIGGER:-PT0S'));
    const etag = String(res.headers.etag);
    assert.ok(etag.startsWith('"'));

    const cached = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/calendar.ics`,
      headers: { cookie, 'if-none-match': etag },
    });
    assert.equal(cached.statusCode, 304);
    assert.equal(cached.body, '');

    const stranger = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/calendar.ics`,
    });
    assert.equal(stranger.statusCode, 404);

    const missing = await app.inject({
      method: 'GET',
      url: '/api/tasks/nope/calendar.ics',
      headers: { cookie },
    });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
    store.close();
  }
});

test('GET /api/tasks/:id/calendar.ics returns 409 when the task has no deadline', async () => {
  const store = new Store(':memory:');
  const app = await buildApp({
    store,
    config,
    sarvam: fakeChat([JSON.stringify(basePlan())]),
    speech: fakeSpeech(),
    vision: fakeVision(),
  });
  try {
    const workspace = store.createWorkspace({});
    const created = store.createTask({ workspaceId: workspace.id, title: 'No deadline task' });
    store.updateTask(created.id, { status: 'ready' });
    const res = await app.inject({
      method: 'GET',
      url: `/api/tasks/${created.id}/calendar.ics`,
      headers: { cookie: `kk_sid=${workspace.id}` },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.status, 409);
    assert.match(res.json().error.message, /deadline/i);
  } finally {
    await app.close();
    store.close();
  }
});
