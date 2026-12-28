import { SarvamError } from './client.ts';
import {
  defaultSleep,
  httpErrorFromResponse,
  makeSignal,
  networkErrorFrom,
  parseJsonSafe,
  retryDelayMs,
} from './http.ts';

export interface PlaceCallInput {
  toPhoneNumber: string;
  taskTitle: string;
  language: string;
  openingMessage?: string;
  variables?: Record<string, string | number | boolean | null>;
  webhookUrl?: string;
  metadata?: Record<string, string>;
}

export interface PlaceCallResult {
  attemptId: string;
}

export interface VoiceAgentsClient {
  readonly configured: boolean;
  placeCall(input: PlaceCallInput): Promise<PlaceCallResult>;
}

export interface SarvamVoiceAgentsClientOptions {
  apiKey: string;
  baseUrl?: string;
  orgId: string;
  workspaceId: string;
  appId: string;
  appVersion: number;
  connectionId: string;
  agentPhoneNumber: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_BASE_URL = 'https://apps.sarvam.ai';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;

const LANGUAGE_NAMES: Record<string, string> = {
  'hi-IN': 'Hindi',
  'bn-IN': 'Bengali',
  'ta-IN': 'Tamil',
  'te-IN': 'Telugu',
  'gu-IN': 'Gujarati',
  'kn-IN': 'Kannada',
  'ml-IN': 'Malayalam',
  'mr-IN': 'Marathi',
  'pa-IN': 'Punjabi',
  'od-IN': 'Odia',
  'or-IN': 'Odia',
  'en-IN': 'English',
  'as-IN': 'Assamese',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Server-side client for Sarvam Voice Agents (Samvaad) instant outbound calls.
 * Uses the workspace-scoped Voice Agents API key and telephony connection.
 */
export class SarvamVoiceAgentsClient implements VoiceAgentsClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #orgId: string;
  readonly #workspaceId: string;
  readonly #appId: string;
  readonly #appVersion: number;
  readonly #connectionId: string;
  readonly #agentPhoneNumber: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: SarvamVoiceAgentsClientOptions) {
    this.#apiKey = options.apiKey.trim();
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#orgId = options.orgId.trim();
    this.#workspaceId = options.workspaceId.trim();
    this.#appId = options.appId.trim();
    this.#appVersion = options.appVersion;
    this.#connectionId = options.connectionId.trim();
    this.#agentPhoneNumber = options.agentPhoneNumber.trim();
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  get configured(): boolean {
    return Boolean(
      this.#apiKey &&
        this.#orgId &&
        this.#workspaceId &&
        this.#appId &&
        this.#appVersion > 0 &&
        this.#connectionId &&
        this.#agentPhoneNumber,
    );
  }

  async placeCall(input: PlaceCallInput): Promise<PlaceCallResult> {
    if (!this.configured) {
      throw new SarvamError('Voice Agents calling is not configured.', {
        status: 503,
        hint: 'Add SARVAM_VOICE_AGENTS_ORG_ID, WORKSPACE_ID, APP_ID, CONNECTION_ID and PHONE_NUMBER to .env and restart the server.',
        retryable: false,
      });
    }

    const appOverrides: Record<string, unknown> = {};
    if (input.openingMessage && input.openingMessage.trim()) {
      appOverrides.initial_bot_message = input.openingMessage.trim();
    }
    const languageName = LANGUAGE_NAMES[input.language];
    if (languageName) appOverrides.initial_language_name = languageName;

    const appConfig: Record<string, unknown> = {
      app_id: this.#appId,
      app_version: this.#appVersion,
      connection_config: {
        connection_id: this.#connectionId,
        agent_phone_number: this.#agentPhoneNumber,
      },
    };
    if (input.variables && Object.keys(input.variables).length > 0) {
      appConfig.agent_variables = input.variables;
    }
    if (Object.keys(appOverrides).length > 0) {
      appConfig.app_overrides = appOverrides;
    }

    const body: Record<string, unknown> = {
      app_config: appConfig,
      user_config: { user_phone_number: input.toPhoneNumber },
    };
    if (input.webhookUrl) {
      body.webhook_config = {
        url: input.webhookUrl,
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };
    }

    const path = `/api/outbounds/v1/orgs/${encodeURIComponent(this.#orgId)}/workspaces/${encodeURIComponent(this.#workspaceId)}/outbounds`;
    const payload = JSON.stringify(body);
    let lastError: SarvamError | undefined;

    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      let response: Response;
      try {
        response = await this.#fetch(`${this.#baseUrl}${path}`, {
          method: 'POST',
          headers: {
            'X-API-Key': this.#apiKey,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: payload,
          signal: makeSignal(this.#timeoutMs),
        });
      } catch (err) {
        const netErr = networkErrorFrom(err);
        lastError = netErr;
        if (attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, undefined));
          continue;
        }
        throw netErr;
      }

      const { data, raw } = await parseJsonSafe(response);
      if (!response.ok) {
        const httpErr = httpErrorFromResponse(response, data, raw, this.#maxRetries, attempt);
        if (httpErr.status === 401 || httpErr.status === 403) {
          httpErr.hint =
            'Check SARVAM_VOICE_AGENTS_API_KEY and the Voice Agents workspace settings.';
        }
        lastError = httpErr;
        if (httpErr.retryable && attempt < this.#maxRetries) {
          await this.#sleep(retryDelayMs(attempt, httpErr.retryAfter));
          continue;
        }
        throw httpErr;
      }

      const record = asRecord(data);
      const attemptId = record && typeof record.attempt_id === 'string' ? record.attempt_id : '';
      if (!attemptId) {
        throw new SarvamError('Voice Agents did not return an attempt id.', {
          status: 502,
          retryable: false,
        });
      }
      return { attemptId };
    }

    throw lastError ?? new SarvamError('Voice Agents call failed.', { status: 502, retryable: false });
  }
}
