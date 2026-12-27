import type { Store } from '../store.ts';
import type { ReminderEvent, ReminderRecord } from '../types.ts';

export type { ReminderEvent };

export interface ReminderSchedulerOptions {
  store: Store;
  publish?: (event: ReminderEvent) => void;
  now?: () => Date;
  intervalMs?: number;
  batchSize?: number;
}

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_BATCH_SIZE = 50;

function reminderKind(reminder: ReminderRecord): 'deadline' | 'snooze' {
  return reminder.offsetKey.startsWith('snooze:') ? 'snooze' : 'deadline';
}

/**
 * Polls due reminders, atomically claims each one, emits a ReminderEvent and
 * persists it as a task event. Snooze reminders resurface the task by moving
 * it from `snoozed` back to `ready`.
 */
export class ReminderScheduler {
  private readonly store: Store;
  private readonly publish: (event: ReminderEvent) => void;
  private readonly now: () => Date;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ReminderSchedulerOptions) {
    this.store = options.store;
    this.publish = options.publish ?? (() => {});
    this.now = options.now ?? (() => new Date());
    this.intervalMs =
      typeof options.intervalMs === 'number' && options.intervalMs > 0
        ? options.intervalMs
        : DEFAULT_INTERVAL_MS;
    this.batchSize =
      typeof options.batchSize === 'number' && options.batchSize > 0
        ? Math.floor(options.batchSize)
        : DEFAULT_BATCH_SIZE;
  }

  get running(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer) return;
    try {
      this.tick();
    } catch {
      // Initial tick failure should not prevent the interval from starting.
    }
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch {
        // Keep the scheduler alive across transient persistence errors.
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  tick(now: Date = this.now()): ReminderEvent[] {
    const nowIso = now.toISOString();
    const due = this.store.listDueReminders(nowIso, this.batchSize);
    const published: ReminderEvent[] = [];

    for (const reminder of due) {
      if (!this.store.claimReminder(reminder.id, nowIso)) continue;
      const task = this.store.getTask(reminder.taskId);
      if (!task) continue;

      const kind = reminderKind(reminder);

      if (kind === 'snooze' && task.status === 'snoozed') {
        this.store.updateTask(task.id, { status: 'ready', snoozedUntil: null });
      }

      const event: ReminderEvent = {
        type: 'reminder',
        kind,
        reminderId: reminder.id,
        taskId: task.id,
        workspaceId: task.workspaceId,
        title: task.title,
        deadlineIso: task.deadlineIso,
        offsetKey: reminder.offsetKey,
        dueAt: reminder.dueAt,
      };

      this.store.addEvent({
        taskId: task.id,
        workspaceId: task.workspaceId,
        type: 'reminder',
        payload: { ...event },
      });

      if (kind === 'snooze' && task.status === 'snoozed') {
        this.store.addEvent({
          taskId: task.id,
          workspaceId: task.workspaceId,
          type: 'status',
          payload: { status: 'ready', reason: 'snooze' },
        });
      }

      try {
        this.publish(event);
      } catch {
        // Persisted event is the source of truth; a publish failure must not break the tick.
      }
      published.push(event);
    }

    return published;
  }
}
