import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { LANGUAGES, MAX_TEXT_CHARS, MAX_UPLOAD_BYTES, type LanguageCode } from '../config.ts';
import { firstIssueMessage, sendError } from '../http.ts';
import { assertHeavyJob } from '../limits.ts';
import { sniffMedia } from '../media.ts';
import type { RouteDeps } from './deps.ts';
import { rejectIfCreditsExhausted } from './guard.ts';
import { ensureWorkspace } from './workspace.ts';

const TextInputSchema = z
  .object({
    text: z.string().trim().min(1, 'Write at least a few words.').max(MAX_TEXT_CHARS),
    language: z.enum(LANGUAGES).optional(),
  })
  .strict();

function parseLanguageCode(value: unknown): LanguageCode | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return (LANGUAGES as readonly string[]).includes(trimmed) ? (trimmed as LanguageCode) : undefined;
}

const UPLOAD_TOO_LARGE_HINT =
  'Send a smaller photo or PDF (under 10 MB), or a voice note of up to 30 seconds.';
const UNSUPPORTED_HINT =
  'Send a PNG/JPEG/TIFF image, a PDF, or an audio file (WAV, MP3, M4A, OGG/WebM, FLAC).';
const MISSING_FILE_MESSAGE = 'Send one file in the "file" field.';

function placeholderTitle(rawText: string): string {
  const firstLine = rawText.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? 'New task';
  return firstLine.replace(/\s+/g, ' ').slice(0, 70);
}

function sendMultipartError(reply: FastifyReply, err: unknown): FastifyReply {
  const code = (err as { code?: string }).code ?? '';
  const status = (err as { statusCode?: number }).statusCode ?? 0;
  if (code === 'FST_REQ_FILE_TOO_LARGE' || status === 413) {
    return sendError(reply, 413, 'File is larger than 10 MB.', UPLOAD_TOO_LARGE_HINT);
  }
  if (code === 'FST_FILES_LIMIT') {
    return sendError(reply, 400, MISSING_FILE_MESSAGE, 'Only one file can be uploaded per request.');
  }
  return sendError(
    reply,
    400,
    'Could not read the upload.',
    'Send one file in the "file" field using multipart/form-data.',
  );
}

async function handleMultipartInput(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: RouteDeps,
): Promise<FastifyReply> {
  let fileBuffer: Buffer | null = null;
  let wrongField = false;
  let preferredLanguage: LanguageCode | undefined;
  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file') {
          wrongField = true;
          await part.toBuffer();
          continue;
        }
        fileBuffer = await part.toBuffer();
      } else if (part.type === 'field' && part.fieldname === 'language') {
        preferredLanguage = parseLanguageCode(part.value);
      }
    }
  } catch (err) {
    return sendMultipartError(reply, err);
  }

  if (!fileBuffer || wrongField) {
    return sendError(reply, 400, MISSING_FILE_MESSAGE);
  }
  if (fileBuffer.length === 0) {
    return sendError(
      reply,
      400,
      'The file is empty.',
      'Choose a photo, PDF or voice note that has some content.',
    );
  }
  if (fileBuffer.length > MAX_UPLOAD_BYTES) {
    return sendError(reply, 413, 'File is larger than 10 MB.', UPLOAD_TOO_LARGE_HINT);
  }

  // Kind is determined only from the file bytes, never from client MIME or filename.
  const sniffed = sniffMedia(fileBuffer);
  if (!sniffed) {
    return sendError(reply, 415, 'Unsupported file type.', UNSUPPORTED_HINT);
  }

  const workspace = ensureWorkspace(request, reply, deps);
  const creditsBlocked = rejectIfCreditsExhausted(reply, deps);
  if (creditsBlocked) return creditsBlocked;
  assertHeavyJob(deps.rateLimiter, workspace.id);
  const uploadDir = deps.config.uploadDir;
  await mkdir(uploadDir, { recursive: true });
  const mediaKey = `${randomUUID()}.${sniffed.ext}`;
  await writeFile(join(uploadDir, mediaKey), fileBuffer);

  const input = deps.store.createInput({
    workspaceId: workspace.id,
    kind: sniffed.kind,
    rawText: null,
    language: null,
    mediaKey,
    mediaMime: sniffed.mime,
    mediaBytes: fileBuffer.length,
  });
  const task = deps.store.createTask({
    workspaceId: workspace.id,
    inputId: input.id,
    title: sniffed.kind === 'voice' ? 'Voice note' : 'Photo or PDF',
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
    inputId: input.id,
    ...(preferredLanguage ? { preferredLanguage } : {}),
  });

  return reply.code(202).send({ inputId: input.id, taskId: task.id, jobId: job.id });
}

export function registerInputRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/api/inputs', async (request, reply) => {
    const contentType = String(request.headers['content-type'] ?? '');
    const normalizedType = contentType.toLowerCase();
    if (normalizedType.includes('multipart/form-data')) {
      return handleMultipartInput(request, reply, deps);
    }
    if (!normalizedType.includes('application/json')) {
      return sendError(
        reply,
        415,
        'Unsupported content type.',
        'Send { "text": "..." } with content-type application/json, or upload one file with content-type multipart/form-data.',
      );
    }

    const parsed = TextInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, firstIssueMessage(parsed.error));
    }

    const workspace = ensureWorkspace(request, reply, deps);
    const creditsBlocked = rejectIfCreditsExhausted(reply, deps);
    if (creditsBlocked) return creditsBlocked;
    assertHeavyJob(deps.rateLimiter, workspace.id);
    const rawText = parsed.data.text;
    const preferredLanguage = parsed.data.language;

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
      inputId: input.id,
      rawText,
      ...(preferredLanguage ? { preferredLanguage } : {}),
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
