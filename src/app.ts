import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_UPLOAD_BYTES, PUBLIC_DIR } from './config.ts';
import type { AppDeps, RouteDeps } from './routes/deps.ts';
import { registerSessionRoutes } from './routes/session.ts';
import { registerInputRoutes } from './routes/inputs.ts';
import { registerTaskRoutes } from './routes/tasks.ts';
import { registerCalendarRoutes } from './routes/calendar.ts';
import { registerNudgeRoutes } from './routes/nudges.ts';
import { registerDubRoutes } from './routes/dubs.ts';
import { registerCoworkRoutes } from './routes/cowork.ts';
import { registerCallRoutes } from './routes/calls.ts';
import { registerReminderRoutes } from './routes/reminders.ts';
import { registerMetaRoutes } from './routes/meta.ts';
import { createReminderHub } from './reminders/hub.ts';
import { runPlanJob, type PlanJobArgs } from './agent/orchestrator.ts';
import { CreditsGuard, RateLimiter, RateLimitError } from './limits.ts';
import { sendError } from './http.ts';

export interface BuildAppOptions {
  logger?: boolean;
}

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/i18n.js': { file: 'i18n.js', type: 'text/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
};

export async function buildApp(
  deps: AppDeps,
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: true,
    bodyLimit: 256 * 1024,
  });

  await app.register(cookie);
  await app.register(multipart, {
    limits: {
      files: 1,
      fileSize: MAX_UPLOAD_BYTES,
    },
  });

  const reminderHub = deps.reminderHub ?? createReminderHub();
  const rateLimiter = deps.rateLimiter ?? new RateLimiter();
  const creditsGuard = deps.creditsGuard ?? new CreditsGuard();
  const routeDeps: RouteDeps = {
    ...deps,
    reminderHub,
    rateLimiter,
    creditsGuard,
    schedulePlanJob(args: PlanJobArgs) {
      setImmediate(() => {
        void runPlanJob(
          {
            store: deps.store,
            sarvam: deps.sarvam,
            speech: deps.speech,
            dictate: deps.dictate,
            prism: deps.prism,
            vision: deps.vision,
            translate: deps.translate,
            uploadDir: deps.config.uploadDir,
            model: deps.config.chatModel,
            reasoningEffort: deps.config.reasoningEffort,
            temperature: deps.config.temperature,
            onCreditsExhausted: () => creditsGuard.markExhausted(),
          },
          args,
        );
      });
    },
  };

  registerMetaRoutes(app, routeDeps);
  registerSessionRoutes(app, routeDeps);
  registerInputRoutes(app, routeDeps);
  registerTaskRoutes(app, routeDeps);
  registerCalendarRoutes(app, routeDeps);
  registerNudgeRoutes(app, routeDeps);
  registerDubRoutes(app, routeDeps);
  registerCoworkRoutes(app, routeDeps);
  registerCallRoutes(app, routeDeps);
  registerReminderRoutes(app, routeDeps);

  for (const [pathname, spec] of Object.entries(STATIC_FILES)) {
    app.get(pathname, async (_request, reply) => {
      try {
        const body = await readFile(join(PUBLIC_DIR, spec.file));
        reply.header('cache-control', 'no-cache').type(spec.type).send(body);
      } catch {
        sendError(reply, 404, 'Page not found.');
      }
    });
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return sendError(reply, 404, 'Not found.');
    }
    reply.code(404).type('text/plain; charset=utf-8').send('Not found');
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (reply.sent) return;
    if (error instanceof RateLimitError) {
      reply.header('retry-after', String(error.retryAfterSeconds));
      return sendError(reply, 429, error.message, error.hint, {
        retryAfter: String(error.retryAfterSeconds),
        code: error.code,
      });
    }
    const code = (error as { code?: string }).code ?? '';
    const isMultipart = String(request.headers['content-type'] ?? '')
      .toLowerCase()
      .includes('multipart/form-data');
    if (isMultipart && (code === 'FST_REQ_FILE_TOO_LARGE' || error.statusCode === 413)) {
      return sendError(
        reply,
        413,
        'File is larger than 10 MB.',
        'Send a smaller photo or PDF (under 10 MB), or a voice note of up to 30 seconds.',
      );
    }
    if (isMultipart && code === 'FST_FILES_LIMIT') {
      return sendError(
        reply,
        400,
        'Send one file in the "file" field.',
        'Only one file can be uploaded per request.',
      );
    }
    const statusCode =
      typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode <= 499
        ? error.statusCode
        : 500;
    if (statusCode >= 500) {
      request.log.error({ err: error }, 'Unhandled request error');
      return sendError(reply, 500, 'The server hit an unexpected error.', 'Try again in a moment.');
    }
    const message = statusCode === 400 ? 'Request body could not be parsed.' : error.message;
    return sendError(reply, statusCode, message);
  });

  return app;
}
