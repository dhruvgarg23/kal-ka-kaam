import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC_DIR = join(ROOT, 'public');

export const LANGUAGES = [
  'hi-IN',
  'bn-IN',
  'ta-IN',
  'te-IN',
  'gu-IN',
  'kn-IN',
  'ml-IN',
  'mr-IN',
  'pa-IN',
  'od-IN',
  'en-IN',
] as const;

export type LanguageCode = (typeof LANGUAGES)[number];

export const DEFAULT_TIMEZONE = 'Asia/Kolkata';
export const COOKIE_NAME = 'kk_sid';
export const MAX_TEXT_CHARS = 4000;
export const DEFAULT_CHAT_MODEL = 'sarvam-105b';
export const DEFAULT_STT_MODEL = 'saaras:v4';
export const DEFAULT_VISION_MODEL = 'sarvam-vision-v1';
export const DEFAULT_TRANSLATE_MODEL = 'mayura:v1';
export const DEFAULT_PRISM_MODEL = 'sarvam-prism';
export const DEFAULT_COWORK_BASE_URL = 'https://chat.sarvamclaw.sarvam.ai';
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export function loadDotEnv(path = join(ROOT, '.env')): void {
  if (!existsSync(path)) return;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2] ?? '';
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    const name = match[1] ?? '';
    if (name && !(name in process.env)) process.env[name] = value;
  }
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | null;

export interface AppConfig {
  port: number;
  host: string;
  sarvamApiKey: string;
  sarvamBaseUrl: string;
  chatModel: string;
  sttModel: string;
  visionModel: string;
  translateModel: string;
  ttsModel: string;
  ttsSpeaker: string;
  ttsVoices: Record<string, string>;
  dictateModel: string;
  prismModel: string;
  dubbingBaseUrl: string;
  coworkBaseUrl: string;
  coworkAgentId: string;
  reasoningEffort: ReasoningEffort;
  temperature: number;
  dbPath: string;
  uploadDir: string;
  nodeEnv: string;
  cookieSecure: boolean;
}

function parseReasoning(value: string | undefined): ReasoningEffort {
  if (!value) return 'low';
  const v = value.trim().toLowerCase();
  if (v === 'off' || v === 'none' || v === 'null' || v === 'false') return null;
  if (v === 'low' || v === 'medium' || v === 'high') return v;
  return 'low';
}

function parseVoiceMap(value: string | undefined): Record<string, string> {
  if (!value || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [language, speaker] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof speaker === 'string' && speaker.trim()) out[language] = speaker.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV ?? 'development';
  const port = Number.parseInt(env.PORT ?? '3000', 10);
  const temperature = Number.parseFloat(env.SARVAM_TEMPERATURE ?? '0.2');
  const sarvamBaseUrl = (env.SARVAM_BASE_URL ?? 'https://api.sarvam.ai').replace(/\/+$/, '');
  const dubbingBaseUrl = (env.SARVAM_DUBBING_BASE_URL?.trim() || `${sarvamBaseUrl}/dubbing`).replace(
    /\/+$/,
    '',
  );
  const coworkBaseUrl = (env.SARVAM_COWORK_BASE_URL?.trim() || DEFAULT_COWORK_BASE_URL).replace(
    /\/+$/,
    '',
  );
  return {
    port: Number.isFinite(port) ? port : 3000,
    host: env.HOST ?? '127.0.0.1',
    sarvamApiKey: (env.SARVAM_API_KEY ?? env.SARVAM_API_SUBSCRIPTION_KEY ?? '').trim(),
    sarvamBaseUrl,
    chatModel: env.SARVAM_CHAT_MODEL ?? DEFAULT_CHAT_MODEL,
    sttModel: env.SARVAM_STT_MODEL?.trim() || DEFAULT_STT_MODEL,
    visionModel: env.SARVAM_VISION_MODEL?.trim() || DEFAULT_VISION_MODEL,
    translateModel: env.SARVAM_TRANSLATE_MODEL?.trim() || DEFAULT_TRANSLATE_MODEL,
    ttsModel: env.SARVAM_TTS_MODEL?.trim() || '',
    ttsSpeaker: env.SARVAM_TTS_SPEAKER?.trim() || '',
    ttsVoices: parseVoiceMap(env.SARVAM_TTS_VOICES),
    dictateModel: env.SARVAM_DICTATE_MODEL?.trim() || '',
    prismModel: env.SARVAM_PRISM_MODEL?.trim() || DEFAULT_PRISM_MODEL,
    dubbingBaseUrl,
    coworkBaseUrl,
    coworkAgentId: env.SARVAM_COWORK_AGENT_ID?.trim() || '',
    reasoningEffort: parseReasoning(env.SARVAM_REASONING_EFFORT),
    temperature: Number.isFinite(temperature) ? temperature : 0.2,
    dbPath: env.DATABASE_PATH ?? join(ROOT, 'data', 'kk.db'),
    uploadDir: env.UPLOAD_DIR?.trim() || join(ROOT, 'uploads'),
    nodeEnv,
    cookieSecure: env.COOKIE_SECURE === 'true' || (nodeEnv === 'production' && env.COOKIE_SECURE !== 'false'),
  };
}
