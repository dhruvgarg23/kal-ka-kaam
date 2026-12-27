import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildTaskCalendar, NoDeadlineError } from '../execution/ics.ts';
import { sendError } from '../http.ts';
import type { TaskRecord } from '../types.ts';
import type { RouteDeps } from './deps.ts';
import { ensureWorkspace } from './workspace.ts';

const CALENDAR_CACHE_CONTROL = 'private, max-age=60';
const MAX_FILENAME_SLUG_CHARS = 48;

/** Build an ASCII, filename-safe attachment name from the task title (or task id). */
export function calendarFilename(task: Pick<TaskRecord, 'id' | 'title'>): string {
  const titleSlug = task.title
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_FILENAME_SLUG_CHARS)
    .replace(/-+$/g, '');
  const idSlug =
    task.id
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase()
      .slice(0, MAX_FILENAME_SLUG_CHARS)
      .replace(/-+$/g, '') || 'task';
  return `kal-ka-kaam-${titleSlug || idSlug}.ics`;
}

function computeEtag(body: string): string {
  return `"${createHash('sha1').update(body, 'utf8').digest('hex')}"`;
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  return raw.split(',').some((candidate) => {
    const value = candidate.trim();
    if (value === '*') return true;
    const normalized = value.startsWith('W/') ? value.slice(2) : value;
    return normalized === etag;
  });
}

export function registerCalendarRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/tasks/:id/calendar.ics', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const params = request.params as { id?: string };
    const id = typeof params.id === 'string' ? params.id : '';
    if (!id.trim()) return sendError(reply, 404, 'Task not found.');

    const detail = deps.store.getTaskDetail(id, workspace.id);
    if (!detail) return sendError(reply, 404, 'Task not found.');

    let body: string;
    try {
      // A stable per-task timestamp keeps DTSTAMP (and the ETag) unchanged
      // across repeated downloads until the task itself is updated.
      body = buildTaskCalendar(detail.task, {
        now: detail.task.updatedAt || detail.task.createdAt,
        steps: detail.steps,
      });
    } catch (err) {
      if (err instanceof NoDeadlineError) {
        return sendError(reply, 409, 'This task has no deadline yet.', 'Add or confirm a due date first.');
      }
      throw err;
    }

    const etag = computeEtag(body);
    if (etagMatches(request.headers['if-none-match'], etag)) {
      return reply
        .code(304)
        .header('etag', etag)
        .header('cache-control', CALENDAR_CACHE_CONTROL)
        .send();
    }

    const filename = calendarFilename(detail.task);
    return reply
      .code(200)
      .header('content-type', 'text/calendar; charset=utf-8')
      .header('content-disposition', `attachment; filename="${filename}"`)
      .header('cache-control', CALENDAR_CACHE_CONTROL)
      .header('etag', etag)
      .header('x-content-type-options', 'nosniff')
      .send(body);
  });
}
