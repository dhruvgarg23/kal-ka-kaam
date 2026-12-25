import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { firstIssueMessage, sendError } from '../http.ts';
import type { RouteDeps } from './deps.ts';
import { ensureWorkspace } from './workspace.ts';

const TaskPatchSchema = z
  .object({
    status: z.enum(['done', 'ready']).optional(),
    title: z.string().trim().min(1).max(120).optional(),
  })
  .strict()
  .refine((value) => value.status !== undefined || value.title !== undefined, {
    message: 'Provide status or title.',
  });

export function registerTaskRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/tasks', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    return { tasks: deps.store.listTasks(workspace.id) };
  });

  app.get('/api/tasks/:id', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const detail = deps.store.getTaskDetail(id, workspace.id);
    if (!detail) return sendError(reply, 404, 'Task not found.');
    return detail;
  });

  app.patch('/api/tasks/:id', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const detail = deps.store.getTaskDetail(id, workspace.id);
    if (!detail) return sendError(reply, 404, 'Task not found.');

    const parsed = TaskPatchSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }

    const { status, title } = parsed.data;
    const task = detail.task;
    const now = new Date().toISOString();

    if (status === 'done' && !['ready', 'needs_clarification', 'done'].includes(task.status)) {
      return sendError(reply, 409, 'This task is still being planned.', 'Try again when the plan is ready.');
    }
    if (status === 'ready' && !['ready', 'needs_clarification', 'done'].includes(task.status)) {
      return sendError(reply, 409, 'This task is still being planned.', 'Try again when the plan is ready.');
    }

    const patch: { status?: 'done' | 'ready'; title?: string; completedAt?: string | null } = {};
    if (title !== undefined) patch.title = title;
    if (status !== undefined) {
      patch.status = status;
      patch.completedAt = status === 'done' ? now : null;
    }

    const updated = deps.store.updateTask(task.id, patch) ?? task;
    if (status !== undefined) {
      deps.store.addEvent({
        taskId: task.id,
        workspaceId: workspace.id,
        type: 'status',
        payload: { status },
      });
    }

    return {
      task: updated,
      steps: detail.steps,
      drafts: detail.drafts,
      events: deps.store.listTaskEvents(task.id),
    };
  });
}
