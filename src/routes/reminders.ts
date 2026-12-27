import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { firstIssueMessage, sendError } from '../http.ts';
import type { RouteDeps } from './deps.ts';
import { ensureWorkspace } from './workspace.ts';

const ConfirmDoneSchema = z.object({}).strict();

const SnoozeSchema = z
  .object({
    minutes: z.number().int().min(5).max(10_080).optional(),
    until: z.string().datetime({ offset: true }).optional(),
  })
  .strict()
  .refine((value) => !(value.minutes !== undefined && value.until !== undefined), {
    message: 'Provide either minutes or until, not both.',
  });

const MAX_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SNOOZE_MINUTES = 60;

export function registerReminderRoutes(app: FastifyInstance, deps: RouteDeps): void {
  // Server-Sent Events stream of reminder notifications for this workspace.
  app.get('/api/reminders/stream', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    raw.write(': connected\n\n');

    let closed = false;
    const unsubscribe = deps.reminderHub.subscribe(workspace.id, (event) => {
      if (closed) return;
      try {
        raw.write(`event: reminder\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        // Client went away; cleanup happens on close.
      }
    });

    const heartbeat = setInterval(() => {
      if (!closed) raw.write(': ping\n\n');
    }, 20_000);
    heartbeat.unref?.();

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };

    request.raw.on('close', cleanup);
    reply.raw.on('error', cleanup);
  });

  app.post('/api/tasks/:id/actions/:action', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id, action } = request.params as { id: string; action: string };
    const detail = deps.store.getTaskDetail(id, workspace.id);
    if (!detail) return sendError(reply, 404, 'Task not found.');

    const task = detail.task;
    const now = new Date();

    if (action === 'confirm_done') {
      const parsed = ConfirmDoneSchema.safeParse(request.body ?? {});
      if (!parsed.success) return sendError(reply, 400, firstIssueMessage(parsed.error));
      if (!['ready', 'needs_clarification', 'snoozed', 'done'].includes(task.status)) {
        return sendError(reply, 409, 'This task is still being planned.', 'Try again when the plan is ready.');
      }
      if (task.status !== 'done') {
        deps.store.updateTask(task.id, {
          status: 'done',
          completedAt: now.toISOString(),
          snoozedUntil: null,
        });
        deps.store.cancelTaskReminders(task.id);
        deps.store.addEvent({
          taskId: task.id,
          workspaceId: workspace.id,
          type: 'status',
          payload: { status: 'done' },
        });
      }
      return deps.store.getTaskDetail(task.id, workspace.id) ?? detail;
    }

    if (action === 'snooze') {
      const parsed = SnoozeSchema.safeParse(request.body ?? {});
      if (!parsed.success) return sendError(reply, 400, firstIssueMessage(parsed.error));
      if (!['ready', 'needs_clarification', 'snoozed'].includes(task.status)) {
        return sendError(reply, 409, 'This task is still being planned.', 'Try again when the plan is ready.');
      }

      let until: Date;
      if (parsed.data.until !== undefined) {
        until = new Date(parsed.data.until);
        if (Number.isNaN(until.getTime())) {
          return sendError(reply, 400, 'Provide a valid snooze time.');
        }
      } else {
        const minutes = parsed.data.minutes ?? DEFAULT_SNOOZE_MINUTES;
        until = new Date(now.getTime() + minutes * 60_000);
      }
      const delta = until.getTime() - now.getTime();
      if (delta <= 0) {
        return sendError(reply, 400, 'Snooze time must be in the future.', 'Pick a time later than now.');
      }
      if (delta > MAX_SNOOZE_MS) {
        return sendError(reply, 400, 'Snooze time is too far away.', 'Snooze for at most 7 days.');
      }

      const untilIso = until.toISOString();
      deps.store.updateTask(task.id, { status: 'snoozed', snoozedUntil: untilIso });
      deps.store.cancelTaskReminders(task.id);
      deps.store.upsertActiveReminder({
        taskId: task.id,
        workspaceId: workspace.id,
        offsetKey: `snooze:${untilIso}`,
        channel: 'in_app',
        dueAt: untilIso,
      });
      deps.store.addEvent({
        taskId: task.id,
        workspaceId: workspace.id,
        type: 'snooze',
        payload: { until: untilIso },
      });
      return deps.store.getTaskDetail(task.id, workspace.id) ?? detail;
    }

    return sendError(reply, 404, 'Unknown action.', 'Use confirm_done or snooze.');
  });
}
