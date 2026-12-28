import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { firstIssueMessage, sendError } from '../http.ts';
import { assertHeavyJob } from '../limits.ts';
import { SarvamError } from '../sarvam/client.ts';
import type { CallStatus, CallTranscriptTurn } from '../types.ts';
import type { RouteDeps } from './deps.ts';
import { noteSarvamFailure, rejectIfCreditsExhausted } from './guard.ts';
import { ensureWorkspace } from './workspace.ts';

const CallRequestSchema = z
  .object({
    phoneNumber: z.string().trim().min(6).max(24),
  })
  .strict();

const CallWebhookSchema = z.object({
  attempt_id: z.string().min(1),
  status: z.enum(['connected', 'no_answer', 'busy', 'failed']),
  duration: z.number().nullable().optional(),
  failure_reason: z.string().nullable().optional(),
  interaction_transcript: z
    .array(
      z.object({
        role: z.string(),
        en_text: z.string(),
      }),
    )
    .nullable()
    .optional(),
});

/** Normalize common Indian and international formats to E.164. */
export function normalizePhoneNumber(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/[\s\-().]/g, '');
  if (/^\+\d{8,15}$/.test(cleaned)) return cleaned;
  if (/^\d{10}$/.test(cleaned) && /^[6-9]/.test(cleaned)) return `+91${cleaned}`;
  if (/^0\d{10}$/.test(cleaned)) return `+91${cleaned.slice(1)}`;
  if (/^91\d{10}$/.test(cleaned)) return `+${cleaned}`;
  if (/^\d{8,15}$/.test(cleaned)) return `+${cleaned}`;
  return null;
}

/** Keep only the country code and last four digits for stored/displayed history. */
export function maskPhoneNumber(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  if (digits.length <= 4) return e164;
  const last4 = digits.slice(-4);
  const cc = e164.startsWith('+') ? e164.slice(1, Math.min(3, e164.length - 4)) : '';
  return `${cc ? `+${cc}` : ''}••••••${last4}`;
}

function buildWebhookUrl(deps: RouteDeps): string | undefined {
  const base = deps.config.voiceAgentsWebhookUrl.trim();
  if (!base) return undefined;
  const secret = deps.config.voiceAgentsWebhookSecret.trim();
  if (!secret) return base;
  try {
    const url = new URL(base);
    url.searchParams.set('token', secret);
    return url.toString();
  } catch {
    return base;
  }
}

export function registerCallRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/api/tasks/:id/calls', async (request, reply) => {
    const workspace = ensureWorkspace(request, reply, deps);
    const { id } = request.params as { id: string };
    const detail = deps.store.getTaskDetail(id, workspace.id);
    if (!detail) return sendError(reply, 404, 'Task not found.');

    const parsed = CallRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }
    const phone = normalizePhoneNumber(parsed.data.phoneNumber);
    if (!phone) {
      return sendError(
        reply,
        400,
        'Enter a valid phone number with country code, e.g. +91 98765 43210.',
      );
    }

    const voiceAgents = deps.voiceAgents;
    if (!voiceAgents || !voiceAgents.configured) {
      return sendError(
        reply,
        503,
        'Voice calling is not configured.',
        'Add SARVAM_VOICE_AGENTS_ORG_ID, WORKSPACE_ID, APP_ID, CONNECTION_ID and PHONE_NUMBER to .env and restart the server.',
      );
    }

    const creditsBlocked = rejectIfCreditsExhausted(reply, deps);
    if (creditsBlocked) return creditsBlocked;
    assertHeavyJob(deps.rateLimiter, workspace.id);

    const task = detail.task;
    const starter = detail.steps[0]?.title?.trim() || '';
    const draft = detail.drafts[0]?.body?.trim() || '';
    const variables: Record<string, string | number | boolean | null> = {
      task_id: task.id,
      task_title: task.title,
      task_language: task.language,
      task_deadline: task.deadlineIso ?? '',
      task_amount: task.amountRupees ?? '',
      task_vendor: task.vendor ?? '',
      starter_step: starter,
      draft: draft.slice(0, 800),
    };

    try {
      const result = await voiceAgents.placeCall({
        toPhoneNumber: phone,
        taskTitle: task.title,
        language: task.language,
        openingMessage: starter ? `${task.title}. ${starter}` : task.title,
        variables,
        webhookUrl: buildWebhookUrl(deps),
        metadata: { taskId: task.id },
      });
      const call = deps.store.createCall({
        taskId: task.id,
        workspaceId: workspace.id,
        attemptId: result.attemptId,
        phoneMasked: maskPhoneNumber(phone),
      });
      return reply.code(201).send({
        call,
        calls: deps.store.listCallsForTask(task.id, workspace.id),
      });
    } catch (err) {
      noteSarvamFailure(err, deps);
      if (err instanceof SarvamError) return sendError(reply, err.status, err.message, err.hint);
      return sendError(reply, 502, 'Could not start the call right now.', 'Try again in a moment.');
    }
  });

  app.post('/api/webhooks/sarvam-voice', async (request, reply) => {
    const secret = deps.config.voiceAgentsWebhookSecret.trim();
    if (secret) {
      const query = request.query as { token?: string };
      const header = request.headers['x-smaram-webhook-secret'];
      const provided =
        typeof query.token === 'string'
          ? query.token
          : Array.isArray(header)
            ? header[0]
            : header;
      if (provided !== secret) {
        return sendError(reply, 401, 'Invalid webhook token.');
      }
    }

    const parsed = CallWebhookSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }

    const transcript: CallTranscriptTurn[] | null = Array.isArray(parsed.data.interaction_transcript)
      ? parsed.data.interaction_transcript
          .map((turn) => ({
            role: turn.role === 'user' ? ('user' as const) : ('agent' as const),
            text: turn.en_text.trim(),
          }))
          .filter((turn) => turn.text.length > 0)
      : null;

    const updated = deps.store.updateCallByAttempt(parsed.data.attempt_id, {
      status: parsed.data.status as CallStatus,
      durationSec: parsed.data.duration ?? null,
      failureReason: parsed.data.failure_reason ?? null,
      transcript: transcript && transcript.length > 0 ? transcript : null,
    });
    return { ok: true, updated: Boolean(updated) };
  });
}
