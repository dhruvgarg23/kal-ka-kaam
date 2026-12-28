import { randomUUID } from 'node:crypto';
import { SarvamError } from './client.ts';
import {
  defaultSleep,
  httpErrorFromResponse,
  makeSignal,
  networkErrorFrom,
  parseJsonSafe,
  retryDelayMs,
} from './http.ts';

export interface CoworkClient {
  readonly configured: boolean;
  /** Create (or reuse) the deployed Cowork/Managed agent and return its id. */
  ensureAgent(): Promise<string>;
  createConversation(agentId: string): Promise<string>;
  sendMessage(conversationId: string, agentId: string, text: string): Promise<string>;
  /** Poll until the turn finishes and return the assistant's text reply. */
  waitForReply(conversationId: string, responseId: string): Promise<string>;
}

export interface SarvamCoworkClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  maxWaitMs?: number;
}

export const COWORK_AGENT_NAME = 'smaran-follow-through';
export const COWORK_AGENT_INSTRUCTIONS =
  'You are Smaran, a warm, practical follow-through coach for everyday chores. ' +
  'Help the user finish the task they have been putting off. Reply in the same language the user writes in, ' +
  'keep it short (2-4 sentences), and give one tiny concrete next step plus a short ready-to-send line when useful. ' +
  'Never shame the user. Do not invent deadlines, amounts or payment details.';

const DEFAULT_BASE_URL = 'https://chat.sarvamclaw.sarvam.ai';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_POLL_INTERVAL_MS = 1_200;
const DEFAULT_MAX_WAIT_MS = 45_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function errorText(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const record = asRecord(value);
  if (!record) return '';
  const message = record.message ?? record.error ?? record.detail;
  return typeof message === 'string' ? message.trim() : '';
}

function extractAssistantText(response: Record<string, unknown>): string {
  const output = response.output;
  if (!Array.isArray(output)) return '';
  const chunks: string[] = [];
  for (const rawItem of output) {
    const item = asRecord(rawItem);
    if (!item || item.role !== 'assistant') continue;
    const parts = item.parts;
    if (!Array.isArray(parts)) continue;
    for (const rawPart of parts) {
      const part = asRecord(rawPart);
      if (!part || part.type !== 'text') continue;
      if (typeof part.text === 'string' && part.text.trim()) chunks.push(part.text.trim());
    }
  }
  return chunks.join('\n\n').trim();
}

/**
 * Server-side client for Cowork agents through Sarvam Managed Agents
 * (`https://chat.sarvamclaw.sarvam.ai`). Agents created here are real
 * `cowork_agent` + `managed_agent` identities visible in Cowork.
 */
export class SarvamCoworkClient implements CoworkClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #pollIntervalMs: number;
  readonly #maxWaitMs: number;
  #agentPromise: Promise<string> | null = null;

  constructor(options: SarvamCoworkClientOptions) {
    this.#apiKey = options.apiKey.trim();
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  }

  get configured(): boolean {
    return this.#apiKey.length > 0;
  }

  async #request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (!this.configured) {
      throw new SarvamError('No Sarvam API key configured.', {
        status: 401,
        hint: 'Add SARVAM_API_KEY to .env and restart the server.',
        retryable: false,
      });
    }
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    let lastError: SarvamError | undefined;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      let response: Response;
      try {
        response = await this.#fetch(`${this.#baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.#apiKey}`,
            'X-Panja-Origin': 'managed_agents',
            accept: 'application/json',
            ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(payload !== undefined ? { body: payload } : {}),
          signal: makeSignal(this.#timeoutMs, signal),
        });
      } catch (err) {
        const netErr = networkErrorFrom(err, signal);
        lastError = netErr;
        if (!signal?.aborted && attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, undefined));
          continue;
        }
        throw netErr;
      }

      const { data, raw } = await parseJsonSafe(response);
      if (!response.ok) {
        const httpErr = httpErrorFromResponse(response, data, raw, this.#maxRetries, attempt);
        lastError = httpErr;
        if (httpErr.retryable && attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, httpErr.retryAfter));
          continue;
        }
        throw httpErr;
      }

      const record = asRecord(data);
      if (!record) {
        throw new SarvamError('Cowork returned an unexpected response.', {
          status: 502,
          retryable: false,
        });
      }
      return record;
    }
    throw lastError ?? new SarvamError('Cowork request failed.', { status: 502, retryable: false });
  }

  ensureAgent(): Promise<string> {
    if (!this.#agentPromise) {
      this.#agentPromise = this.#createAgent().catch((err) => {
        this.#agentPromise = null;
        throw err;
      });
    }
    return this.#agentPromise;
  }

  async #createAgent(): Promise<string> {
    const created = await this.#request('POST', '/v2/agents', {
      name: COWORK_AGENT_NAME,
      instructions: COWORK_AGENT_INSTRUCTIONS,
    });
    const agentId = typeof created.id === 'string' ? created.id : '';
    if (!agentId) {
      throw new SarvamError('Cowork did not return an agent id.', { status: 502, retryable: false });
    }
    await this.#request('POST', `/v2/agents/${encodeURIComponent(agentId)}/versions`, {
      note: 'Initial Smaran follow-through coach',
    });
    await this.#request('POST', `/v2/agents/${encodeURIComponent(agentId)}/deploy`, {});
    return agentId;
  }

  async createConversation(agentId: string): Promise<string> {
    const record = await this.#request('POST', '/v1/conversations', { agentId });
    const id = typeof record.id === 'string' ? record.id : '';
    if (!id) {
      throw new SarvamError('Cowork did not return a conversation id.', {
        status: 502,
        retryable: false,
      });
    }
    return id;
  }

  async sendMessage(conversationId: string, agentId: string, text: string): Promise<string> {
    const record = await this.#request('POST', '/v1/responses', {
      id: conversationId,
      agentId,
      stream: false,
      message: {
        id: randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text }],
      },
    });
    const responseId =
      typeof record.responseId === 'string'
        ? record.responseId
        : typeof record.id === 'string'
          ? record.id
          : '';
    if (!responseId) {
      throw new SarvamError('Cowork did not return a response id.', {
        status: 502,
        retryable: false,
      });
    }
    return responseId;
  }

  async waitForReply(conversationId: string, responseId: string): Promise<string> {
    const conversation = encodeURIComponent(conversationId);
    const response = encodeURIComponent(responseId);
    const deadline = Date.now() + this.#maxWaitMs;
    for (;;) {
      const statusRecord = await this.#request(
        'GET',
        `/v1/conversations/${conversation}/responses/${response}/status`,
      );
      const status = typeof statusRecord.status === 'string' ? statusRecord.status : '';
      if (status === 'completed') break;
      if (status && status !== 'in_progress' && status !== 'queued') {
        const detail = errorText(statusRecord.error) || `Cowork turn ended with status ${status}.`;
        throw new SarvamError(detail, { status: 502, retryable: false });
      }
      if (Date.now() >= deadline) {
        throw new SarvamError('Cowork did not reply in time.', {
          status: 504,
          hint: 'Try asking again in a moment.',
          retryable: false,
        });
      }
      await this.#sleep(this.#pollIntervalMs);
    }

    const result = await this.#request(
      'GET',
      `/v1/conversations/${conversation}/responses/${response}`,
    );
    const text = extractAssistantText(result);
    if (!text) {
      const detail = errorText(result.error) || errorText(result.outputErrors);
      throw new SarvamError(detail || 'Cowork returned an empty reply.', {
        status: 502,
        retryable: false,
      });
    }
    return text;
  }
}
