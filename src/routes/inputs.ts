import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MAX_TEXT_CHARS } from '../config.ts';
import { firstIssueMessage, sendError } from '../http.ts';
import type { RouteDeps } from './deps.ts';
import { ensureWorkspace } from './workspace.ts';

const TextInputSchema = z
  .object({
    text: z.string().trim().min(1, 'Write at least a few words.').max(MAX_TEXT_CHARS),
  })
  .strict();

function placeholderTitle(rawText: string): string {
  const firstLine = rawText.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? 'New task';
  return firstLine.replace(/\s+/g, ' ').slice(0, 70);
}

export function registerInputRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/api/inputs', async (request, reply) => {
    const contentType = String(request.headers['content-type'] ?? '');
    if (!contentType.toLowerCase().includes('application/json')) {
      return sendError(
        reply,
        415,
        'Day 1 accepts JSON text input only.',
        'Send { "text": "..." } with content-type application/json. Voice notes, images and PDFs arrive on Day 2.',
      );
    }

    const parsed = TextInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }

    const workspace = ensureWorkspace(request, reply, deps);
    const rawText = parsed.data.text;

    const input = deps.store.createInput({
      workspaceId: workspace.id,
      kind: 'text',
      rawText,
      language: null,
    });
    const task = deps.store.createTask({
      workspaceId: workspace.id,
      inputId: input.id,
      title: placeholderTitle(rawText),
    });
    const job = deps.store.createJob({
      workspaceId: workspace.id,
      kind: 'plan',
      refId: task.id,
    });

    deps.schedulePlanJob({
      jobId: job.id,
      taskId: task.id,
      workspaceId: workspace.id,
      rawText,
    });

    return reply.code(202).send({ inputId: input.id, taskId: task.id, jobId: job.id });
  });

  app.get('/api/jobs/:id', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const job = deps.store.getJob(id);
    if (!job || job.workspaceId !== workspace.id) {
      return sendError(reply, 404, 'Job not found.');
    }
    return { job, events: deps.store.listEventsSince(job.id) };
  });

  // Server-Sent Events stream of stage transitions for a job.
  app.get('/api/jobs/:id/events', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const job = deps.store.getJob(id);
    if (!job || job.workspaceId !== workspace.id) {
      return sendError(reply, 404, 'Job not found.');
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const query = request.query as { after?: string } | undefined;
    let lastId = Number.parseInt(query?.after ?? '0', 10);
    if (!Number.isFinite(lastId) || lastId < 0) lastId = 0;
    let finished = false;

    const writeEvent = (event: { id: number } & Record<string, unknown>): void => {
      raw.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
      lastId = event.id;
    };

    const isDone = (): boolean => {
      const current = deps.store.getJob(job.id);
      return !current || current.status === 'done' || current.status === 'failed';
    };

    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearInterval(poller);
      clearInterval(heartbeat);
      raw.write('event: end\ndata: {}\n\n');
      raw.end();
    };

    const flush = (): void => {
      if (finished) return;
      for (const event of deps.store.listEventsSince(job.id, lastId)) {
        writeEvent({ ...event });
      }
      if (isDone()) finish();
    };

    const poller = setInterval(flush, 200);
    const heartbeat = setInterval(() => {
      if (!finished) raw.write(': ping\n\n');
    }, 15_000);

    request.raw.on('close', () => {
      finished = true;
      clearInterval(poller);
      clearInterval(heartbeat);
    });

    flush();
  });
}
