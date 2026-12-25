import type { ChatClient, ChatOptions, ChatResult } from '../src/sarvam/client.ts';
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
