import type { ChatClient, ChatOptions, ChatResult } from '../src/sarvam/client.ts';
import type { SpeechClient, SpeechResult, TranscribeOptions } from '../src/sarvam/speech.ts';
import type { ExtractOptions, VisionClient } from '../src/sarvam/vision.ts';
import type { ExtractionResult } from '../src/types.ts';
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
