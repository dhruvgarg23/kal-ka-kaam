import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { firstIssueMessage, sendError } from '../http.ts';
import { SarvamError } from '../sarvam/client.ts';
import type { RouteDeps } from './deps.ts';
import { noteSarvamFailure, rejectIfCreditsExhausted } from './guard.ts';
import { ensureWorkspace } from './workspace.ts';

const COWORK_AGENT_STATE_KEY = 'cowork_agent_id';

const CoworkRequestSchema = z
  .object({
    message: z.string().trim().min(1).max(1000),
  })
  .strict();

export function registerCoworkRoutes(app: FastifyInstance, deps: RouteDeps): void {
  let agentPromise: Promise<string> | null = null;

  async function resolveAgentId(): Promise<string> {
    if (deps.config.coworkAgentId) return deps.config.coworkAgentId;
    const saved = deps.store.getAppState(COWORK_AGENT_STATE_KEY);
    if (saved) return saved;
    if (!agentPromise) {
      agentPromise = deps
        .cowork!.ensureAgent()
        .then((agentId) => {
          deps.store.setAppState(COWORK_AGENT_STATE_KEY, agentId);
          return agentId;
        })
        .catch((err) => {
          agentPromise = null;
          throw err;
        });
    }
    return agentPromise;
  }

  app.get('/api/tasks/:id/cowork', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const task = deps.store.getTaskDetail(id, workspace.id);
    if (!task) return sendError(reply, 404, 'Task not found.');
    return {
      messages: deps.store.listCoworkMessages(task.task.id, workspace.id),
      session: deps.store.findCoworkSession(task.task.id, workspace.id),
    };
  });

  app.post('/api/tasks/:id/cowork', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const detail = deps.store.getTaskDetail(id, workspace.id);
    if (!detail) return sendError(reply, 404, 'Task not found.');

    const parsed = CoworkRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }

    const cowork = deps.cowork;
    if (!cowork || !cowork.configured) {
      return sendError(
        reply,
        503,
        'Cowork is not configured.',
        'Add SARVAM_API_KEY to .env and restart the server.',
      );
    }

    const creditsBlocked = rejectIfCreditsExhausted(reply, deps);
    if (creditsBlocked) return creditsBlocked;

    const message = parsed.data.message;
    try {
      const agentId = await resolveAgentId();
      let session = deps.store.findCoworkSession(detail.task.id, workspace.id);
      if (!session) {
        const conversationId = await cowork.createConversation(agentId);
        session = deps.store.createCoworkSession({
          taskId: detail.task.id,
          workspaceId: workspace.id,
          conversationId,
          agentId,
        });
      }
      const responseId = await cowork.sendMessage(session.conversationId, session.agentId, message);
      const replyText = await cowork.waitForReply(session.conversationId, responseId);
      deps.store.addCoworkExchange({
        sessionId: session.id,
        taskId: detail.task.id,
        workspaceId: workspace.id,
        userContent: message,
        assistantContent: replyText,
      });
      return reply.code(201).send({
        messages: deps.store.listCoworkMessages(detail.task.id, workspace.id),
      });
    } catch (err) {
      noteSarvamFailure(err, deps);
      if (err instanceof SarvamError) return sendError(reply, err.status, err.message, err.hint);
      return sendError(reply, 502, 'Could not reach Cowork right now.', 'Try again in a moment.');
    }
  });
}
