import type { FastifyInstance, FastifyReply } from 'fastify';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { DEFAULT_TIMEZONE, LANGUAGES, MAX_TEXT_CHARS, PUBLIC_DIR } from '../config.ts';
import { sendError } from '../http.ts';
import type { RouteDeps } from './deps.ts';
import { ensureWorkspace } from './workspace.ts';

export interface SampleInput {
  id: string;
  label: string;
  note: string;
  kind: 'text' | 'image' | 'voice' | 'pdf';
  text?: string;
  assetUrl?: string;
  filename?: string;
  mimeType?: string;
}

export const SAMPLES: SampleInput[] = [
  {
    id: 'electricity-bill',
    label: 'Electricity bill',
    note: 'Bill photo → payment plan, due date and receipt reminder',
    kind: 'image',
    assetUrl: '/samples/bill.png',
    filename: 'bescom-bill.png',
    mimeType: 'image/png',
  },
  {
    id: 'lic-renewal',
    label: 'LIC renewal',
    note: 'Voice note in Hinglish → document checklist',
    kind: 'voice',
    assetUrl: '/samples/lic-renewal.wav',
    filename: 'lic-renewal.wav',
    mimeType: 'audio/wav',
  },
  {
    id: 'landlord-tap',
    label: 'Landlord message',
    note: 'Hinglish text → polite message draft',
    kind: 'text',
    text: 'Landlord ko polite message karna hai ki bathroom ka tap do din se leak ho raha hai. Please kal tak theek karwa dijiye.',
  },
];

const SAMPLE_FILENAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

const SAMPLE_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
};

async function serveSample(reply: FastifyReply, rawName: string): Promise<FastifyReply> {
  if (!SAMPLE_FILENAME_RE.test(rawName)) {
    return sendError(reply, 404, 'Sample not found.');
  }
  const ext = extname(rawName).toLowerCase();
  const contentType = SAMPLE_CONTENT_TYPES[ext];
  if (!contentType) {
    return sendError(reply, 404, 'Sample not found.');
  }
  try {
    const body = await readFile(join(PUBLIC_DIR, 'samples', rawName));
    return reply
      .code(200)
      .header('content-type', contentType)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'public, max-age=3600')
      .send(body);
  } catch {
    return sendError(reply, 404, 'Sample not found.');
  }
}

export function registerMetaRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/health', async () => ({
    ok: true,
    hasSarvamKey: deps.sarvam.configured,
    chatModel: deps.config.chatModel,
    db: deps.store.ping(),
    time: new Date().toISOString(),
  }));

  app.get('/api/config', async () => ({
    chatModel: deps.config.chatModel,
    languages: LANGUAGES,
    maxTextChars: MAX_TEXT_CHARS,
    hasSarvamKey: deps.sarvam.configured,
    timezone: DEFAULT_TIMEZONE,
    products: {
      dictate: Boolean(deps.dictate?.configured),
      prism: Boolean(deps.prism?.configured),
      dubbing: Boolean(deps.dubbing?.configured && deps.tts?.configured),
      cowork: Boolean(deps.cowork?.configured),
      calls: Boolean(deps.voiceAgents?.configured),
    },
    creditsExhausted: deps.creditsGuard.exhausted,
    limits: {
      requestsPerMinute: deps.rateLimiter.sessionLimit,
      heavyJobsPerHour: deps.rateLimiter.heavyLimit,
    },
  }));

  app.get('/api/samples', async (request, reply) => {
    ensureWorkspace(request, reply, deps);
    return { samples: SAMPLES };
  });

  app.get('/samples/:file', async (request, reply) => {
    const params = request.params as { file?: string };
    return serveSample(reply, params.file ?? '');
  });
}
