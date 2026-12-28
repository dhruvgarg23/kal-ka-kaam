import type { ChatClient, ChatOptions, ChatResult } from '../src/sarvam/client.ts';
import type { SpeechClient, SpeechResult, TranscribeOptions } from '../src/sarvam/speech.ts';
import type { ExtractOptions, VisionClient } from '../src/sarvam/vision.ts';
import type {
  DictateClient,
  DictateOptions,
  DictateResult,
} from '../src/sarvam/dictate.ts';
import type { PrismClient, PrismTriageInput } from '../src/sarvam/prism.ts';
import type {
  DubbingClient,
  DubbingCreateInput,
  DubbingCreatedJob,
  DubbingExportEntry,
  DubbingLiveStatus,
} from '../src/sarvam/dubbing.ts';
import type { CoworkClient } from '../src/sarvam/cowork.ts';
import type {
  PlaceCallInput,
  PlaceCallResult,
  VoiceAgentsClient,
} from '../src/sarvam/voiceAgents.ts';
import type { ExtractionResult, TaskTriage } from '../src/types.ts';
import type { Plan } from '../src/agent/schema.ts';

export function basePlan(overrides: Partial<Plan> = {}): Plan {
  return {
    title: 'Pay electricity bill',
    category: 'bill_payment',
    language: 'hi-IN',
    deadline_iso: '2026-12-27T18:00:00+05:30',
    deadline_source: 'stated',
    deadline_confidence: 0.92,
    amount_rupees: 1240,
    vendor: 'BESCOM',
    why_it_matters: 'Late payment adds a penalty.',
    clarifying_questions: [],
    steps: [
      { title: 'Open the bill and find the consumer number', kind: 'do', estimate_min: 2, due_in_hours: 1 },
      { title: 'Pay ₹1,240 on the BESCOM portal', kind: 'pay', estimate_min: 5, due_in_hours: 24 },
    ],
    drafts: [
      { kind: 'message', recipient: '', subject: '', body: 'Namaste, main bill aaj pay kar dunga.', language: 'hi-IN' },
    ],
    ...overrides,
  };
}

export interface FakeChat extends ChatClient {
  calls: ChatOptions[];
}

/** Returns scripted replies in order; the last reply repeats if called again. */
export function fakeChat(responses: Array<string | Error>): FakeChat {
  const calls: ChatOptions[] = [];
  let index = 0;
  return {
    configured: true,
    calls,
    async chat(options: ChatOptions): Promise<ChatResult> {
      calls.push(options);
      const reply = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (reply instanceof Error) throw reply;
      if (reply === undefined) throw new Error('fakeChat: no scripted response');
      return { content: reply, model: options.model };
    },
  };
}

export async function waitFor<T>(check: () => T | undefined | null | false, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export interface FakeSpeech extends SpeechClient {
  calls: TranscribeOptions[];
}

export function fakeSpeech(
  behavior: { result?: SpeechResult; error?: Error; configured?: boolean } = {},
): FakeSpeech {
  const calls: TranscribeOptions[] = [];
  return {
    configured: behavior.configured ?? true,
    calls,
    async transcribe(options: TranscribeOptions): Promise<SpeechResult> {
      calls.push(options);
      if (behavior.error) throw behavior.error;
      return (
        behavior.result ?? {
          transcript: 'Mujhe LIC premium agle hafte tak renew karna hai',
          languageCode: 'hi-IN',
          languageProbability: 0.99,
          requestId: 'req-stt-1',
        }
      );
    },
  };
}

export interface FakeVision extends VisionClient {
  calls: ExtractOptions[];
}

export const sampleExtraction: ExtractionResult = {
  fields: {
    document_type: 'Electricity Bill / Tax Invoice',
    vendor: 'BESCOM — Bangalore Electricity Supply Company Limited',
    amount_rupees: 1240,
    due_date: '27 December 2026',
    reference_number: '4821 7390 118',
    action_required: 'Pay on or before 27 December 2026.',
    summary: null,
  },
  confidence: {
    document_type: 0.94,
    vendor: 0.79,
    amount_rupees: 0.99,
    due_date: 0.98,
    reference_number: 0.98,
    action_required: 0.78,
  },
  status: 'completed',
};

export function fakeVision(
  behavior: { result?: ExtractionResult; error?: Error; configured?: boolean } = {},
): FakeVision {
  const calls: ExtractOptions[] = [];
  return {
    configured: behavior.configured ?? true,
    calls,
    async extract(options: ExtractOptions): Promise<ExtractionResult> {
      calls.push(options);
      if (behavior.error) throw behavior.error;
      return behavior.result ?? sampleExtraction;
    },
  };
}

export interface FakeDictate extends DictateClient {
  calls: DictateOptions[];
}

export function fakeDictate(
  behavior: { result?: DictateResult; error?: Error; configured?: boolean } = {},
): FakeDictate {
  const calls: DictateOptions[] = [];
  return {
    configured: behavior.configured ?? true,
    calls,
    async dictate(options: DictateOptions): Promise<DictateResult> {
      calls.push(options);
      if (behavior.error) throw behavior.error;
      return (
        behavior.result ?? {
          text: 'LIC premium agle hafte tak renew karna hai.',
          transcript: 'LIC premium agle hafte tak renew karna hai',
          languageCode: 'hi-IN',
          degraded: false,
          requestId: 'req-dictate-1',
        }
      );
    },
  };
}

export const sampleTriage: TaskTriage = {
  priority: 'today',
  priorityConfidence: 0.82,
  quickWin: true,
  quickWinProbability: 0.91,
  putoffRisk: 0.75,
  putoffScore: 3,
  putoffLabel: 'likely',
  model: 'sarvam-prism',
};

export interface FakePrism extends PrismClient {
  calls: PrismTriageInput[];
}

export function fakePrism(
  behavior: { result?: TaskTriage; error?: Error; configured?: boolean } = {},
): FakePrism {
  const calls: PrismTriageInput[] = [];
  return {
    configured: behavior.configured ?? true,
    calls,
    async triage(input: PrismTriageInput): Promise<TaskTriage> {
      calls.push(input);
      if (behavior.error) throw behavior.error;
      return behavior.result ?? sampleTriage;
    },
  };
}

export interface FakeDubbing extends DubbingClient {
  creates: DubbingCreateInput[];
  uploads: Array<{ uploadUrl: string; bytes: Uint8Array; mimeType: string }>;
  starts: string[];
  liveCalls: string[];
  exportCalls: Array<{ jobId: string; limit: number | undefined }>;
  downloads: string[];
  createResult: DubbingCreatedJob;
  live: DubbingLiveStatus;
  exportEntries: DubbingExportEntry[];
  downloadBytes: Uint8Array;
  downloadMime: string;
  errors: {
    create?: Error;
    upload?: Error;
    start?: Error;
    live?: Error;
    exports?: Error;
    download?: Error;
  };
}

export function fakeDubbing(
  options: {
    configured?: boolean;
    createResult?: Partial<DubbingCreatedJob>;
    live?: Partial<DubbingLiveStatus>;
    exportEntries?: DubbingExportEntry[];
    download?: { bytes?: Uint8Array; mimeType?: string };
    errors?: FakeDubbing['errors'];
  } = {},
): FakeDubbing {
  const creates: DubbingCreateInput[] = [];
  const uploads: FakeDubbing['uploads'] = [];
  const starts: string[] = [];
  const liveCalls: string[] = [];
  const exportCalls: FakeDubbing['exportCalls'] = [];
  const downloads: string[] = [];
  const fake: FakeDubbing = {
    configured: options.configured ?? true,
    creates,
    uploads,
    starts,
    liveCalls,
    exportCalls,
    downloads,
    createResult: {
      jobId: 'job-1',
      uploadUrl: 'https://storage.example/upload-1',
      processingStarted: false,
      ...options.createResult,
    },
    live: {
      jobId: 'job-1',
      status: 'processing',
      progress: 0,
      currentStepLabel: null,
      errorMessage: null,
      ...options.live,
    },
    exportEntries: options.exportEntries ?? [],
    downloadBytes: options.download?.bytes ?? new TextEncoder().encode('dubbed-audio'),
    downloadMime: options.download?.mimeType ?? 'audio/wav',
    errors: { ...options.errors },
    async createJob(input: DubbingCreateInput): Promise<DubbingCreatedJob> {
      creates.push(input);
      if (fake.errors.create) throw fake.errors.create;
      return { ...fake.createResult };
    },
    async uploadMedia(uploadUrl: string, bytes: Uint8Array, mimeType: string): Promise<void> {
      uploads.push({ uploadUrl, bytes, mimeType });
      if (fake.errors.upload) throw fake.errors.upload;
    },
    async startJob(jobId: string): Promise<void> {
      starts.push(jobId);
      if (fake.errors.start) throw fake.errors.start;
    },
    async getLiveStatus(jobId: string): Promise<DubbingLiveStatus> {
      liveCalls.push(jobId);
      if (fake.errors.live) throw fake.errors.live;
      return { ...fake.live, jobId };
    },
    async getExportStatus(jobId: string, limit?: number): Promise<DubbingExportEntry[]> {
      exportCalls.push({ jobId, limit });
      if (fake.errors.exports) throw fake.errors.exports;
      return fake.exportEntries.map((entry) => ({ ...entry }));
    },
    async downloadExport(url: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
      downloads.push(url);
      if (fake.errors.download) throw fake.errors.download;
      const bytes = new Uint8Array(fake.downloadBytes);
      return { bytes, mimeType: fake.downloadMime };
    },
  };
  return fake;
}

export interface FakeCowork extends CoworkClient {
  ensureCalls: number;
  conversations: string[];
  sent: Array<{ conversationId: string; agentId: string; text: string }>;
  waits: Array<{ conversationId: string; responseId: string }>;
  agentId: string;
  conversationId: string;
  responseId: string;
  reply: string;
  errors: {
    ensure?: Error;
    createConversation?: Error;
    sendMessage?: Error;
    waitForReply?: Error;
  };
}

export function fakeCowork(
  options: {
    configured?: boolean;
    agentId?: string;
    conversationId?: string;
    responseId?: string;
    reply?: string;
    errors?: FakeCowork['errors'];
  } = {},
): FakeCowork {
  const fake: FakeCowork = {
    configured: options.configured ?? true,
    ensureCalls: 0,
    conversations: [],
    sent: [],
    waits: [],
    agentId: options.agentId ?? 'agent-1',
    conversationId: options.conversationId ?? 'conv-1',
    responseId: options.responseId ?? 'resp-1',
    reply: options.reply ?? 'Pay it on the portal now — it takes two minutes.',
    errors: { ...options.errors },
    async ensureAgent(): Promise<string> {
      fake.ensureCalls += 1;
      if (fake.errors.ensure) throw fake.errors.ensure;
      return fake.agentId;
    },
    async createConversation(agentId: string): Promise<string> {
      fake.conversations.push(agentId);
      if (fake.errors.createConversation) throw fake.errors.createConversation;
      return fake.conversationId;
    },
    async sendMessage(conversationId: string, agentId: string, text: string): Promise<string> {
      fake.sent.push({ conversationId, agentId, text });
      if (fake.errors.sendMessage) throw fake.errors.sendMessage;
      return fake.responseId;
    },
    async waitForReply(conversationId: string, responseId: string): Promise<string> {
      fake.waits.push({ conversationId, responseId });
      if (fake.errors.waitForReply) throw fake.errors.waitForReply;
      return fake.reply;
    },
  };
  return fake;
}

export interface FakeVoiceAgents extends VoiceAgentsClient {
  calls: PlaceCallInput[];
  attemptId: string;
  error?: Error;
}

export function fakeVoiceAgents(
  options: {
    configured?: boolean;
    attemptId?: string;
    error?: Error;
  } = {},
): FakeVoiceAgents {
  const fake: FakeVoiceAgents = {
    configured: options.configured ?? true,
    calls: [],
    attemptId: options.attemptId ?? 'attempt-1',
    error: options.error,
    async placeCall(input: PlaceCallInput): Promise<PlaceCallResult> {
      fake.calls.push(input);
      if (fake.error) throw fake.error;
      return { attemptId: fake.attemptId };
    },
  };
  return fake;
}

export interface MultipartPart {
  name: string;
  value?: string | Uint8Array;
  filename?: string;
  contentType?: string;
}

export function multipartPayload(parts: MultipartPart[]): { payload: Buffer; contentType: string } {
  const boundary = `----kkTestBoundary${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"`;
    if (part.filename !== undefined) header += `; filename="${part.filename}"`;
    header += '\r\n';
    if (part.contentType) header += `Content-Type: ${part.contentType}\r\n`;
    header += '\r\n';
    chunks.push(Buffer.from(header, 'utf8'));
    const value = part.value ?? '';
    chunks.push(typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { payload: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

export function pngBytes(): Buffer {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
}

export function wavBytes(): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  return header;
}

export function pdfBytes(): Buffer {
  return Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
}
