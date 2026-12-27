import { DEFAULT_TIMEZONE } from '../config.ts';
import type { Store } from '../store.ts';
import type { TaskRecord } from '../types.ts';

export interface ReminderOffset {
  key: string;
  minutesBefore: number;
}

/** Reminder offsets before the task deadline, largest lead time first. */
export const REMINDER_OFFSETS: readonly ReminderOffset[] = [
  { key: '7d', minutesBefore: 7 * 24 * 60 },
  { key: '1d', minutesBefore: 24 * 60 },
  { key: '2h', minutesBefore: 2 * 60 },
  { key: '0m', minutesBefore: 0 },
];

export interface ComputedReminder {
  offsetKey: string;
  dueAt: string;
}

const QUIET_START_HOUR = 22;
const QUIET_END_HOUR = 7;

interface ZoneParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function partsInZone(ms: number, timezone: string): ZoneParts {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: DEFAULT_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  }
  const values: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
  return {
    year: Number(values.year ?? '1970'),
    month: Number(values.month ?? '1'),
    day: Number(values.day ?? '1'),
    hour: Number(values.hour ?? '0'),
    minute: Number(values.minute ?? '0'),
  };
}

/**
 * Offset of the zone from UTC at the given instant, in minutes.
 * Uses Intl for the wall-clock parts and truncates to the minute so the
 * arithmetic is deterministic for fixed-offset zones like Asia/Kolkata
 * (+05:30, no DST).
 */
function zoneOffsetMinutes(ms: number, timezone: string): number {
  const minuteMs = Math.floor(ms / 60_000) * 60_000;
  const parts = partsInZone(minuteMs, timezone);
  const wallAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
  return Math.round((wallAsUtc - minuteMs) / 60_000);
}

function toWallUtc(year: number, month: number, day: number, hour: number): number {
  return Date.UTC(year, month - 1, day, hour, 0, 0, 0);
}

/**
 * Quiet hours are 22:00–07:00 local time (Asia/Kolkata).
 * - 22:00–23:59 local shifts to 07:00 the next local day.
 * - 00:00–06:59 local shifts to 07:00 the same local day.
 */
function applyQuietHours(dueMs: number, timezone: string): number {
  const local = partsInZone(dueMs, timezone);
  let targetWall: number;
  if (local.hour >= QUIET_START_HOUR) {
    targetWall = toWallUtc(local.year, local.month, local.day + 1, QUIET_END_HOUR);
  } else if (local.hour < QUIET_END_HOUR) {
    targetWall = toWallUtc(local.year, local.month, local.day, QUIET_END_HOUR);
  } else {
    return dueMs;
  }
  const offsetMs = zoneOffsetMinutes(dueMs, timezone) * 60_000;
  return targetWall - offsetMs;
}

/**
 * Compute future reminder times for a deadline, respecting quiet hours.
 * Offsets that are already in the past (before or after quiet-hour shifting)
 * are dropped; results are sorted by due time ascending.
 */
export function computeReminderTimes(
  deadlineIso: string | null | undefined,
  now: Date = new Date(),
  timezone: string = DEFAULT_TIMEZONE,
): ComputedReminder[] {
  if (!deadlineIso) return [];
  const deadlineMs = Date.parse(deadlineIso);
  const nowMs = now.getTime();
  if (!Number.isFinite(deadlineMs) || !Number.isFinite(nowMs)) return [];

  const results: Array<{ offsetKey: string; dueMs: number; index: number }> = [];
  REMINDER_OFFSETS.forEach((offset, index) => {
    const rawDueMs = deadlineMs - offset.minutesBefore * 60_000;
    if (!Number.isFinite(rawDueMs) || rawDueMs <= nowMs) return;
    const shiftedMs = applyQuietHours(rawDueMs, timezone);
    if (shiftedMs <= nowMs) return;
    results.push({ offsetKey: offset.key, dueMs: shiftedMs, index });
  });

  results.sort((a, b) => a.dueMs - b.dueMs || a.index - b.index);
  return results.map((item) => ({
    offsetKey: item.offsetKey,
    dueAt: new Date(item.dueMs).toISOString(),
  }));
}

/**
 * Schedule deadline reminders for a task that has just become ready.
 * Idempotent: existing (task, offsetKey, channel) rows are skipped, so
 * calling this repeatedly never duplicates reminders. Returns rows inserted.
 */
export function scheduleRemindersForTask(
  store: Store,
  task: TaskRecord,
  now: Date = new Date(),
): number {
  if (task.status !== 'ready') return 0;
  if (!task.deadlineIso) return 0;

  const existing = new Map(
    store
      .listTaskReminders(task.id, task.workspaceId)
      .filter((reminder) => reminder.channel === 'in_app')
      .map((reminder) => [reminder.offsetKey, reminder.status] as const),
  );
  const times = computeReminderTimes(task.deadlineIso, now);
  let inserted = 0;
  for (const time of times) {
    const status = existing.get(time.offsetKey);
    if (status === 'scheduled' || status === 'sent') continue;
    if (status === 'cancelled') {
      store.upsertActiveReminder({
        taskId: task.id,
        workspaceId: task.workspaceId,
        offsetKey: time.offsetKey,
        channel: 'in_app',
        dueAt: time.dueAt,
      });
      inserted += 1;
      continue;
    }
    store.createReminder({
      taskId: task.id,
      workspaceId: task.workspaceId,
      offsetKey: time.offsetKey,
      channel: 'in_app',
      dueAt: time.dueAt,
    });
    inserted += 1;
  }
  return inserted;
}
