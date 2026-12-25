import type { FastifyInstance } from 'fastify';
import { DEFAULT_TIMEZONE, LANGUAGES, MAX_TEXT_CHARS } from '../config.ts';
import type { RouteDeps } from './deps.ts';
import { ensureWorkspace } from './workspace.ts';

export interface SampleInput {
  id: string;
  label: string;
  note: string;
  text: string;
}

/**
 * Day-1 text versions of the three demo inputs.
 * Day 2 swaps the first two for a bill image and a voice note.
 */
export const SAMPLES: SampleInput[] = [
  {
    id: 'electricity-bill',
    label: 'Electricity bill',
    note: 'Hinglish text today, bill photo in the full version',
    text: 'Mera BESCOM electricity bill aa gaya hai. Amount ₹1,240 hai aur due date 27 December 2026 hai. Mujhe ye bill pay karna hai aur receipt save karna hai.',
  },
  {
    id: 'lic-renewal',
    label: 'LIC renewal',
    note: 'Hinglish text today, voice note in the full version',
    text: 'Mujhe LIC premium agle hafte tak renew karna hai. Policy number 123456789. Kaunse documents chahiye aur kya steps hain?',
  },
  {
    id: 'landlord-tap',
    label: 'Landlord message',
    note: 'Hinglish — good for checking the polite draft',
    text: 'Landlord ko polite message karna hai ki bathroom ka tap do din se leak ho raha hai. Please kal tak theek karwa dijiye.',
  },
];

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
  }));

  app.get('/api/samples', async (request, reply) => {
    ensureWorkspace(request, reply, deps);
    return { samples: SAMPLES };
  });
}
