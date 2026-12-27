import type { TaskRecord } from '../types.ts';

/**
 * Default reminder offsets for a task deadline, in minutes before the deadline:
 * T-7 days, T-1 day, T-2 hours, T-0 (at the deadline).
 * Exported so reminder scheduling and the UI can reuse the same cadence.
 */
export const TASK_REMINDER_OFFSETS_MINUTES = [7 * 24 * 60, 24 * 60, 2 * 60, 0] as const;

/** Calendar event duration in minutes (DTSTART is the deadline, DTEND adds this). */
export const EVENT_DURATION_MINUTES = 15;

/** RFC 5545 maximum octets per physical content line (excluding CRLF). */
export const ICS_MAX_LINE_OCTETS = 75;

const PRODUCT_ID = '-//Kal Ka Kaam//Task Calendar//EN';

/** Thrown when a task cannot be exported because it has no usable deadline. */
export class NoDeadlineError extends Error {
  constructor(message = 'This task has no deadline yet.') {
    super(message);
    this.name = 'NoDeadlineError';
  }
}

export interface CalendarStepInput {
  title: string;
  estimateMin?: number;
  estimate_min?: number;
}

export interface BuildTaskCalendarOptions {
  /** Timestamp used for DTSTAMP. Defaults to the current time; pass a fixed value for deterministic output. */
  now?: Date | string;
  /** Override the default reminder offsets (minutes before deadline). */
  reminderOffsetsMinutes?: readonly number[];
  /** Optional step list (e.g. TaskDetail.steps); falls back to task.plan.steps. */
  steps?: readonly CalendarStepInput[];
}

/**
 * Escape a value for use as an iCalendar TEXT property, and strip control
 * characters that would break the format (newlines are normalized to `\n`).
 */
export function escapeIcsText(value: string): string {
  const normalized = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return normalized
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

/**
 * Fold a single logical iCalendar line at 75 octets using CRLF + a single
 * leading space on continuation lines. Iterates by code point so multi-byte
 * UTF-8 sequences are never split across lines.
 */
export function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= ICS_MAX_LINE_OCTETS) return line;
  const parts: string[] = [];
  let current = '';
  let currentOctets = 0;
  for (const ch of line) {
    const octets = Buffer.byteLength(ch, 'utf8');
    if (currentOctets + octets > ICS_MAX_LINE_OCTETS && current.length > 0) {
      parts.push(current);
      // Continuation lines begin with a single space, counted toward the 75-octet limit.
      current = ' ';
      currentOctets = 1;
    }
    current += ch;
    currentOctets += octets;
  }
  if (current.length > 0) parts.push(current);
  return parts.join('\r\n');
}

/** Format a Date as an iCalendar UTC timestamp (`YYYYMMDDTHHMMSSZ`). */
export function formatIcsUtc(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return (
    `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/** Map a positive/zero reminder offset in minutes to an RFC 5545 TRIGGER duration. */
export function formatReminderTrigger(minutesBefore: number): string {
  if (!Number.isFinite(minutesBefore) || minutesBefore < 0) {
    throw new RangeError('Reminder offset must be a non-negative number of minutes.');
  }
  const minutes = Math.round(minutesBefore);
  if (minutes === 0) return '-PT0S';
  if (minutes % (24 * 60) === 0) return `-P${minutes / (24 * 60)}D`;
  if (minutes % 60 === 0) return `-PT${minutes / 60}H`;
  return `-PT${minutes}M`;
}

function reminderLead(minutesBefore: number): string {
  const minutes = Math.round(minutesBefore);
  if (minutes === 0) return 'due now';
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    return `due in ${days} ${days === 1 ? 'day' : 'days'}`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `due in ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  return `due in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

function formatAmount(amountRupees: number): string {
  const rounded = Math.round(amountRupees * 100) / 100;
  return `₹${rounded.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function sanitizeUidToken(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'task';
}

function resolveNow(now: Date | string | undefined): Date {
  if (now === undefined) return new Date();
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) {
    throw new RangeError('Invalid calendar timestamp for DTSTAMP.');
  }
  return date;
}

function buildDescription(task: TaskRecord, options: BuildTaskCalendarOptions): string {
  const lines: string[] = [];
  const starter = options.steps?.[0] ?? task.plan?.steps?.[0];
  if (starter && starter.title.trim()) {
    const estimate = 'estimateMin' in starter ? starter.estimateMin : starter.estimate_min;
    const estimateNote =
      typeof estimate === 'number' && Number.isFinite(estimate) ? ` (${estimate} min)` : '';
    lines.push(`Starter step: ${starter.title.trim()}${estimateNote}`);
  }
  if (typeof task.amountRupees === 'number' && Number.isFinite(task.amountRupees) && task.amountRupees > 0) {
    lines.push(`Amount: ${formatAmount(task.amountRupees)}`);
  }
  const vendor = task.vendor?.trim();
  if (vendor) {
    lines.push(`Vendor: ${vendor}`);
  }
  const why = task.whyItMatters?.trim();
  if (why) {
    lines.push(`Why it matters: ${why}`);
  }
  if (lines.length === 0) {
    lines.push('Added from Kal Ka Kaam.');
  }
  return lines.join('\n');
}

/**
 * Build an RFC 5545 `.ics` calendar with one VEVENT (and four VALARM reminders)
 * for a task. Deterministic for identical task + options (pass `now`).
 *
 * @throws {NoDeadlineError} when the task has no parseable deadline.
 */
export function buildTaskCalendar(task: TaskRecord, options: BuildTaskCalendarOptions = {}): string {
  const rawDeadline = task.deadlineIso?.trim() ?? '';
  const start = rawDeadline ? new Date(rawDeadline) : new Date(Number.NaN);
  if (!rawDeadline || Number.isNaN(start.getTime())) {
    throw new NoDeadlineError();
  }
  const now = resolveNow(options.now);
  const end = new Date(start.getTime() + EVENT_DURATION_MINUTES * 60 * 1000);
  const offsets = options.reminderOffsetsMinutes ?? TASK_REMINDER_OFFSETS_MINUTES;

  const title = task.title.trim() || 'Untitled task';
  const description = buildDescription(task, options);
  const vendor = task.vendor?.trim() ?? '';
  const uid = `task-${sanitizeUidToken(task.id)}@kalkakaam`;

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${PRODUCT_ID}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${formatIcsUtc(now)}`,
    `DTSTART:${formatIcsUtc(start)}`,
    `DTEND:${formatIcsUtc(end)}`,
    `SUMMARY:${escapeIcsText(title)}`,
    `DESCRIPTION:${escapeIcsText(description)}`,
  ];
  if (vendor) {
    lines.push(`LOCATION:${escapeIcsText(vendor)}`);
  }
  for (const offset of offsets) {
    lines.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeIcsText(`Reminder: ${title} is ${reminderLead(offset)}.`)}`,
      `TRIGGER:${formatReminderTrigger(offset)}`,
      'END:VALARM',
    );
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');

  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}
