import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createReminderHub } from '../src/reminders/hub.ts';
import { computeReminderTimes, REMINDER_OFFSETS, scheduleRemindersForTask } from '../src/reminders/schedule.ts';
import { ReminderScheduler } from '../src/reminders/scheduler.ts';
import { Store } from '../src/store.ts';
import type { ReminderEvent } from '../src/types.ts';
import { basePlan, fakeChat, fakeSpeech, fakeVision, waitFor } from './helpers.ts';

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

test('computeReminderTimes drops past offsets and respects quiet hours', () => {
  assert.deepEqual(
    REMINDER_OFFSETS.map((o) => o.key),
    ['7d', '1d', '2h', '0m'],
  );

  const now = new Date('2026-12-27T12:00:00+05:30');
  const times = computeReminderTimes('2026-12-28T18:00:00+05:30', now);
  assert.deepEqual(
    times.map((t) => t.offsetKey),
    ['1d', '2h', '0m'],
  );
  assert.equal(times[0]?.dueAt, new Date('2026-12-27T18:00:00+05:30').toISOString());
  assert.equal(times[1]?.dueAt, new Date('2026-12-28T16:00:00+05:30').toISOString());
  assert.equal(times[2]?.dueAt, new Date('2026-12-28T18:00:00+05:30').toISOString());

  // 23:00 IST deadline → T-2h stays at 21:00, T-0 shifts to 07:00 next morning.
  const late = computeReminderTimes('2026-12-28T23:00:00+05:30', new Date('2026-12-28T10:00:00+05:30'));
  assert.deepEqual(late.map((t) => t.offsetKey), ['2h', '0m']);
  assert.equal(late[0]?.dueAt, new Date('2026-12-28T21:00:00+05:30').toISOString());
  assert.equal(late[1]?.dueAt, new Date('2026-12-29T07:00:00+05:30').toISOString());

  // 02:00 IST deadline → T-2h (00:00) and T-0 (02:00) both shift to 07:00 same day.
  const early = computeReminderTimes('2026-12-29T02:00:00+05:30', new Date('2026-12-28T10:00:00+05:30'));
  assert.deepEqual(early.map((t) => t.offsetKey), ['2h', '0m']);
  assert.equal(early[0]?.dueAt, new Date('2026-12-29T07:00:00+05:30').toISOString());
  assert.equal(early[1]?.dueAt, new Date('2026-12-29T07:00:00+05:30').toISOString());

  assert.deepEqual(computeReminderTimes(null, now), []);
  assert.deepEqual(computeReminderTimes('not-a-date', now), []);
});

test('scheduleRemindersForTask is idempotent and reactivates cancelled reminders', () => {
  const store = new Store(':memory:');
  try {
    const workspace = store.createWorkspace({});
    const created = store.createTask({ workspaceId: workspace.id, title: 'Pay bill' });
    store.updateTask(created.id, {
      status: 'ready',
      deadlineIso: '2026-12-28T18:00:00+05:30',
    });
    const task = store.getTask(created.id)!;
    const now = new Date('2026-12-27T12:00:00+05:30');

    assert.equal(scheduleRemindersForTask(store, task, now), 3);
    assert.equal(scheduleRemindersForTask(store, task, now), 0);
    assert.equal(store.listTaskReminders(task.id).length, 3);

    assert.equal(store.cancelTaskReminders(task.id), 3);
    assert.equal(scheduleRemindersForTask(store, task, now), 3);
    const reminders = store.listTaskReminders(task.id);
    assert.equal(reminders.filter((r) => r.status === 'scheduled').length, 3);

    const done = store.updateTask(task.id, { status: 'done' })!;
    assert.equal(scheduleRemindersForTask(store, done, now), 0);
  } finally {
    store.close();
  }
});

test('ReminderScheduler claims due reminders once, publishes events and resurfaces snoozed tasks', () => {
  const store = new Store(':memory:');
  try {
    const workspace = store.createWorkspace({});
    const created = store.createTask({ workspaceId: workspace.id, title: 'Pay bill' });
    store.updateTask(created.id, {
      status: 'ready',
      deadlineIso: '2026-12-28T18:00:00+05:30',
    });
    const task = store.getTask(created.id)!;
    scheduleRemindersForTask(store, task, new Date('2026-12-27T12:00:00+05:30'));

    const published: ReminderEvent[] = [];
    const scheduler = new ReminderScheduler({
      store,
      publish: (event) => published.push(event),
      now: () => new Date('2026-12-27T18:00:00+05:30'),
    });

    const first = scheduler.tick();
    assert.equal(first.length, 1);
    assert.equal(first[0]?.kind, 'deadline');
    assert.equal(first[0]?.offsetKey, '1d');
    assert.equal(first[0]?.taskId, task.id);
    assert.equal(published.length, 1);
    assert.equal(scheduler.tick().length, 0);
    assert.equal(published.length, 1);
    const events = store.listTaskEvents(task.id).filter((e) => e.type === 'reminder');
    assert.equal(events.length, 1);

    // Snooze reminder: due now, moves task back to ready.
    const snoozeUntil = '2026-12-27T13:00:00.000Z';
    store.updateTask(task.id, { status: 'snoozed', snoozedUntil: snoozeUntil });
    store.cancelTaskReminders(task.id);
    store.upsertActiveReminder({
      taskId: task.id,
      workspaceId: workspace.id,
      offsetKey: `snooze:${snoozeUntil}`,
      channel: 'in_app',
      dueAt: snoozeUntil,
    });
    const snoozeScheduler = new ReminderScheduler({
      store,
      publish: (event) => published.push(event),
      now: () => new Date(snoozeUntil),
    });
    const snoozedEvents = snoozeScheduler.tick();
    assert.equal(snoozedEvents.length, 1);
    assert.equal(snoozedEvents[0]?.kind, 'snooze');
    const after = store.getTask(task.id)!;
    assert.equal(after.status, 'ready');
    assert.equal(after.snoozedUntil, null);
  } finally {
    store.close();
  }
});

test('ReminderHub subscribes, publishes and unsubscribes per workspace', () => {
  const hub = createReminderHub();
  const seen: ReminderEvent[] = [];
  const event: ReminderEvent = {
    type: 'reminder',
    kind: 'deadline',
    reminderId: 'r1',
    taskId: 't1',
    workspaceId: 'ws-1',
    title: 'Pay bill',
    deadlineIso: null,
    offsetKey: '0m',
    dueAt: '2026-12-27T12:30:00.000Z',
  };
  const unsubscribe = hub.subscribe('ws-1', (e) => seen.push(e));
  assert.equal(hub.subscriberCount('ws-1'), 1);
  hub.publish('ws-2', event);
  hub.publish('ws-1', event);
  assert.equal(seen.length, 1);
  unsubscribe();
  unsubscribe();
  assert.equal(hub.subscriberCount('ws-1'), 0);
  hub.publish('ws-1', event);
  assert.equal(seen.length, 1);
});

test('snooze, confirm_done and PATCH keep reminders consistent over HTTP', async () => {
  const store = new Store(':memory:');
  const futureDeadline = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const sarvam = fakeChat([
    JSON.stringify(basePlan({ language: 'en-IN', deadline_iso: futureDeadline })),
  ]);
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

    const detail = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}`, headers: { cookie } });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().reminders.length, 4);
    assert.equal(detail.json().reminders.filter((r: { status: string }) => r.status === 'scheduled').length, 4);

    const badSnooze = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/actions/snooze`,
      headers: { cookie },
      payload: { minutes: 1 },
    });
    assert.equal(badSnooze.statusCode, 400);

    const both = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/actions/snooze`,
      headers: { cookie },
      payload: { minutes: 60, until: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(both.statusCode, 400);

    const past = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/actions/snooze`,
      headers: { cookie },
      payload: { until: new Date(Date.now() - 60_000).toISOString() },
    });
    assert.equal(past.statusCode, 400);

    const snooze = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/actions/snooze`,
      headers: { cookie },
      payload: { minutes: 60 },
    });
    assert.equal(snooze.statusCode, 200);
    const snoozed = snooze.json();
    assert.equal(snoozed.task.status, 'snoozed');
    assert.ok(snoozed.task.snoozedUntil);
    const scheduled = snoozed.reminders.filter((r: { status: string }) => r.status === 'scheduled');
    assert.equal(scheduled.length, 1);
    assert.ok(scheduled[0].offsetKey.startsWith('snooze:'));
    assert.equal(scheduled[0].dueAt, snoozed.task.snoozedUntil);

    const done = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/actions/confirm_done`,
      headers: { cookie },
      payload: {},
    });
    assert.equal(done.statusCode, 200);
    assert.equal(done.json().task.status, 'done');
    assert.equal(done.json().reminders.filter((r: { status: string }) => r.status === 'scheduled').length, 0);

    const undo = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskId}`,
      headers: { cookie },
      payload: { status: 'ready' },
    });
    assert.equal(undo.statusCode, 200);
    assert.equal(undo.json().task.status, 'ready');
    assert.equal(undo.json().reminders.filter((r: { status: string }) => r.status === 'scheduled').length, 4);

    const patchDone = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskId}`,
      headers: { cookie },
      payload: { status: 'done' },
    });
    assert.equal(patchDone.statusCode, 200);
    assert.equal(patchDone.json().task.status, 'done');
    assert.equal(patchDone.json().reminders.filter((r: { status: string }) => r.status === 'scheduled').length, 0);

    const unknownAction = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/actions/explode`,
      headers: { cookie },
      payload: {},
    });
    assert.equal(unknownAction.statusCode, 404);

    const stranger = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/actions/snooze`,
      payload: { minutes: 60 },
    });
    assert.equal(stranger.statusCode, 404);

    // A task that is still being planned cannot be snoozed.
    const workspace = store.createWorkspace({});
    const planning = store.createTask({ workspaceId: workspace.id, title: 'Still planning' });
    const conflict = await app.inject({
      method: 'POST',
      url: `/api/tasks/${planning.id}/actions/snooze`,
      headers: { cookie: `kk_sid=${workspace.id}` },
      payload: { minutes: 60 },
    });
    assert.equal(conflict.statusCode, 409);
  } finally {
    await app.close();
    store.close();
  }
});

test('GET /api/reminders/stream streams reminder events for the workspace', async () => {
  const store = new Store(':memory:');
  const hub = createReminderHub();
  const app = await buildApp({
    store,
    config,
    sarvam: fakeChat([JSON.stringify(basePlan())]),
    speech: fakeSpeech(),
    vision: fakeVision(),
    reminderHub: hub,
  });
  try {
    const session = await app.inject({ method: 'GET', url: '/api/session' });
    const cookie = cookieFrom(session.headers);
    const workspaceId = session.json().workspace.id as string;
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    assert.ok(port > 0);

    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/reminders/stream`, {
      headers: { cookie },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(String(response.headers.get('content-type')), /^text\/event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 3000;
      while (!buffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}`);
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    };
    await readUntil(': connected');

    const event: ReminderEvent = {
      type: 'reminder',
      kind: 'deadline',
      reminderId: 'rem-1',
      taskId: 'task-1',
      workspaceId,
      title: 'Pay bill',
      deadlineIso: null,
      offsetKey: '0m',
      dueAt: new Date().toISOString(),
    };
    hub.publish(workspaceId, event);
    await readUntil('event: reminder');
    assert.ok(buffer.includes(JSON.stringify(event)));

    controller.abort();
    await reader.cancel().catch(() => {});
  } finally {
    await app.close();
    store.close();
  }
});
