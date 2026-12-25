import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PUBLIC_DIR } from './config.ts';
import type { AppDeps, RouteDeps } from './routes/deps.ts';
import { registerSessionRoutes } from './routes/session.ts';
import { registerInputRoutes } from './routes/inputs.ts';
import { registerTaskRoutes } from './routes/tasks.ts';
import { registerMetaRoutes } from './routes/meta.ts';
import { runPlanJob, type PlanJobArgs } from './agent/orchestrator.ts';
import { sendError } from './http.ts';

export interface BuildAppOptions {
  logger?: boolean;
}

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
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

  const routeDeps: RouteDeps = {
    ...deps,
    schedulePlanJob(args: PlanJobArgs) {
      setImmediate(() => {
        void runPlanJob(
          {
            store: deps.store,
            sarvam: deps.sarvam,
            model: deps.config.chatModel,
            reasoningEffort: deps.config.reasoningEffort,
            temperature: deps.config.temperature,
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
