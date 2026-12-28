import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LANGUAGES, type LanguageCode } from '../config.ts';
import { firstIssueMessage, sendError } from '../http.ts';
import { SarvamError } from '../sarvam/client.ts';
import { scheduleRemindersForTask } from '../reminders/schedule.ts';
import type { TaskDetail } from '../types.ts';
import type { RouteDeps } from './deps.ts';
import { noteSarvamFailure, rejectIfCreditsExhausted } from './guard.ts';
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

const TaskTranslateSchema = z
  .object({
    targetLanguage: z.enum(LANGUAGES),
  })
  .strict();

const MAX_TRANSLATE_CACHE = 100;

async function translateSafe(
  deps: RouteDeps,
  text: string | null | undefined,
  targetLanguage: LanguageCode,
): Promise<string> {
  if (!text || !text.trim() || !deps.translate) return text ?? '';
  const res = await deps.translate.translate({
    text,
    targetLanguage,
    sourceLanguage: 'auto',
    mode: 'modern-colloquial',
  });
  return res.translatedText || text;
}

export function registerTaskRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const translateCache = new Map<string, TaskDetail>();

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

  app.post('/api/tasks/:id/translate', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const detail = deps.store.getTaskDetail(id, workspace.id);
    if (!detail) return sendError(reply, 404, 'Task not found.');

    const parsed = TaskTranslateSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }

    const { targetLanguage } = parsed.data;
    if (detail.task.language === targetLanguage) {
      return { ...detail, targetLanguage, translated: false };
    }

    if (!deps.translate || !deps.translate.configured) {
      return sendError(
        reply,
        402,
        'Translation is not available right now.',
        'Add SARVAM_API_KEY to .env to translate tasks.',
      );
    }

    const cacheKey = `${detail.task.id}:${detail.task.updatedAt}:${targetLanguage}`;
    const cached = translateCache.get(cacheKey);
    if (cached) {
      return { ...cached, targetLanguage, translated: true };
    }

    const creditsBlocked = rejectIfCreditsExhausted(reply, deps);
    if (creditsBlocked) return creditsBlocked;

    try {
      const task = detail.task;
      const plan = task.plan;
      const questions = Array.isArray(plan?.clarifying_questions) ? plan.clarifying_questions : [];

      const [title, whyItMatters, steps, drafts, translatedQuestions] = await Promise.all([
        translateSafe(deps, task.title, targetLanguage),
        task.whyItMatters ? translateSafe(deps, task.whyItMatters, targetLanguage) : Promise.resolve(task.whyItMatters),
        Promise.all(
          detail.steps.map(async (step) => ({
            ...step,
            title: await translateSafe(deps, step.title, targetLanguage),
          })),
        ),
        Promise.all(
          detail.drafts.map(async (draft) => ({
            ...draft,
            subject: draft.subject ? await translateSafe(deps, draft.subject, targetLanguage) : draft.subject,
            body: await translateSafe(deps, draft.body, targetLanguage),
          })),
        ),
        Promise.all(
          questions.map(async (q) => ({
            ...q,
            question: await translateSafe(deps, q.question, targetLanguage),
            options: Array.isArray(q.options)
              ? await Promise.all(q.options.map((opt) => translateSafe(deps, opt, targetLanguage)))
              : [],
          })),
        ),
      ]);

      const translatedDetail: TaskDetail = {
        ...detail,
        task: {
          ...task,
          title,
          whyItMatters: whyItMatters ?? null,
          language: targetLanguage,
          plan: plan
            ? {
                ...plan,
                title,
                why_it_matters: whyItMatters ?? '',
                language: targetLanguage,
                ...(questions.length > 0 ? { clarifying_questions: translatedQuestions } : {}),
              }
            : null,
        },
        steps,
        drafts,
      };

      if (translateCache.size >= MAX_TRANSLATE_CACHE) {
        const oldestKey = translateCache.keys().next().value;
        if (oldestKey) translateCache.delete(oldestKey);
      }
      translateCache.set(cacheKey, translatedDetail);

      return { ...translatedDetail, targetLanguage, translated: true };
    } catch (err) {
      noteSarvamFailure(err, deps);
      if (err instanceof SarvamError) {
        return sendError(reply, err.status, err.message, err.hint);
      }
      return sendError(reply, 502, 'Could not translate this task right now.', 'Try again in a moment.');
    }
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

    if (status === 'done' && !['ready', 'needs_clarification', 'snoozed', 'done'].includes(task.status)) {
      return sendError(reply, 409, 'This task is still being planned.', 'Try again when the plan is ready.');
    }
    if (status === 'ready' && !['ready', 'needs_clarification', 'snoozed', 'done'].includes(task.status)) {
      return sendError(reply, 409, 'This task is still being planned.', 'Try again when the plan is ready.');
    }

    const patch: {
      status?: 'done' | 'ready';
      title?: string;
      completedAt?: string | null;
      snoozedUntil?: string | null;
    } = {};
    if (title !== undefined) patch.title = title;
    if (status !== undefined) {
      patch.status = status;
      patch.completedAt = status === 'done' ? now : null;
      patch.snoozedUntil = null;
    }

    const updated = deps.store.updateTask(task.id, patch) ?? task;
    if (status === 'done') {
      deps.store.cancelTaskReminders(task.id);
    } else if (status === 'ready') {
      // Clear any pending snooze/deadline reminders, then reschedule future ones.
      deps.store.cancelTaskReminders(task.id);
      try {
        scheduleRemindersForTask(deps.store, updated);
      } catch {
        // Rescheduling reminders must never fail the status update.
      }
    }
    if (status !== undefined) {
      deps.store.addEvent({
        taskId: task.id,
        workspaceId: workspace.id,
        type: 'status',
        payload: { status },
      });
    }

    return (
      deps.store.getTaskDetail(task.id, workspace.id) ?? {
        task: updated,
        steps: detail.steps,
        drafts: detail.drafts,
        events: deps.store.listTaskEvents(task.id),
        reminders: deps.store.listTaskReminders(task.id, workspace.id),
        nudges: deps.store.listNudgesForTask(task.id, workspace.id),
        dubs: deps.store.listDubsForTask(task.id, workspace.id),
        coworkMessages: deps.store.listCoworkMessages(task.id, workspace.id),
        input: detail.input,
      }
    );
  });
}
