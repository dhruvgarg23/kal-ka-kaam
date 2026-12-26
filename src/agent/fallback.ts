import type { Plan } from './schema.ts';
import type { LanguageCode } from '../config.ts';
import type { ExtractionResult } from '../types.ts';

const SCRIPT_RULES: Array<[RegExp, LanguageCode]> = [
  [/[\u0900-\u097F]/, 'hi-IN'],
  [/[\u0980-\u09FF]/, 'bn-IN'],
  [/[\u0A00-\u0A7F]/, 'pa-IN'],
  [/[\u0A80-\u0AFF]/, 'gu-IN'],
  [/[\u0B00-\u0B7F]/, 'od-IN'],
  [/[\u0B80-\u0BFF]/, 'ta-IN'],
  [/[\u0C00-\u0C7F]/, 'te-IN'],
  [/[\u0C80-\u0CFF]/, 'kn-IN'],
  [/[\u0D00-\u0D7F]/, 'ml-IN'],
];

// Common Roman-script Hinglish markers. Used only as a fallback when the LLM
// is unavailable; the model itself decides the language on the happy path.
const HINGLISH_MARKERS = new Set([
  'mujhe', 'mera', 'meri', 'mujhko', 'hume', 'hamara', 'karna', 'karni', 'karne', 'karo', 'karwa',
  'karwana', 'karwao', 'kijiye', 'dijiye', 'chahiye', 'hai', 'hain', 'nahi', 'nahin', 'ka', 'ki',
  'ke', 'ko', 'tak', 'se', 'mein', 'kal', 'agle', 'agli', 'hafte', 'hafta', 'kuch', 'bhejna',
  'bhejo', 'bolna', 'likhna', 'wala', 'wali', 'raha', 'rahi', 'rahe', 'gaya', 'gayi', 'dunga',
  'dungi', 'hoga', 'hogi', 'paise', 'paisa', 'bharna', 'bhar', 'jaldi', 'aaj', 'abhi', 'parso',
  'aur', 'ye', 'yeh', 'wo', 'woh', 'tha', 'thi', 'hona', 'padhega', 'lagana', 'lagta', 'kya',
  'kaise', 'kab', 'kahan', 'kyun', 'kyunki', 'lekin', 'agar', 'toh', 'phir', 'warna',
]);

export function detectLanguage(rawText: string): LanguageCode {
  for (const [pattern, code] of SCRIPT_RULES) {
    if (pattern.test(rawText)) return code;
  }
  const words = rawText.toLowerCase().match(/[a-z]+/g) ?? [];
  let hits = 0;
  for (const word of words) {
    if (HINGLISH_MARKERS.has(word)) hits += 1;
    if (hits >= 2) return 'hi-IN';
  }
  return 'en-IN';
}

/**
 * Deterministic degraded-mode plan used when the LLM is unavailable or returns
 * unusable output twice. It must always validate against PlanSchema so the
 * user still gets a usable card instead of an error page.
 */
export function buildFallbackPlan(rawText: string, _now: Date = new Date()): Plan {
  const firstLine = rawText.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? 'Your task';
  const title = firstLine.replace(/\s+/g, ' ').slice(0, 70);
  return {
    title,
    category: 'other',
    language: detectLanguage(rawText),
    deadline_iso: '',
    deadline_source: 'unknown',
    deadline_confidence: 0,
    amount_rupees: 0,
    vendor: '',
    why_it_matters: 'Small steps today beat a last-minute scramble.',
    clarifying_questions: [],
    steps: [
      {
        title: 'Write the very next physical action on one line',
        kind: 'do',
        estimate_min: 2,
        due_in_hours: 0,
      },
      {
        title: 'Spend 10 focused minutes on the task',
        kind: 'do',
        estimate_min: 10,
        due_in_hours: 24,
      },
      {
        title: 'Check what is left and finish or reschedule',
        kind: 'check',
        estimate_min: 5,
        due_in_hours: 48,
      },
    ],
    drafts: [],
  };
}

export type IngestFailureKind = 'voice' | 'document';

/**
 * Deterministic clarifying plan shown when speech-to-text or Vision Extract
 * could not read an uploaded file. Asking a short question flips the task to
 * needs_clarification via normalizePlan.
 */
export function buildIngestFailurePlan(
  kind: IngestFailureKind,
  language: LanguageCode = 'en-IN',
): Plan {
  if (kind === 'voice') {
    return {
      title: 'Could not read your voice note',
      category: 'other',
      language,
      deadline_iso: '',
      deadline_source: 'unknown',
      deadline_confidence: 0,
      amount_rupees: 0,
      vendor: '',
      why_it_matters: 'Typing one line about what you wanted to do still gets you a plan in under a minute.',
      clarifying_questions: [
        {
          question: 'What did the voice note ask you to do?',
          options: ['Pay a bill', 'Renew a document', 'Send a message'],
        },
      ],
      steps: [
        {
          title: 'Type one line about what you wanted to do',
          kind: 'do',
          estimate_min: 2,
          due_in_hours: 0,
        },
        {
          title: 'Type any date, amount or name you remember',
          kind: 'do',
          estimate_min: 2,
          due_in_hours: 1,
        },
        {
          title: 'Re-record the voice note in a quieter place and upload it again',
          kind: 'do',
          estimate_min: 2,
          due_in_hours: 2,
        },
      ],
      drafts: [],
    };
  }
  return {
    title: 'Could not read your document',
    category: 'other',
    language,
    deadline_iso: '',
    deadline_source: 'unknown',
    deadline_confidence: 0,
    amount_rupees: 0,
    vendor: '',
    why_it_matters: 'Typing the main details from the document still gets you a ready plan in a minute.',
    clarifying_questions: [
      {
        question: 'What is the document about?',
        options: ['A bill to pay', 'A form or renewal', 'A notice or letter'],
      },
    ],
    steps: [
      {
        title: 'Type the amount and due date from the document',
        kind: 'do',
        estimate_min: 2,
        due_in_hours: 0,
      },
      {
        title: 'Type who sent the document and any reference number',
        kind: 'do',
        estimate_min: 2,
        due_in_hours: 1,
      },
      {
        title: 'Retake the photo in good light and upload it again',
        kind: 'check',
        estimate_min: 2,
        due_in_hours: 2,
      },
    ],
    drafts: [],
  };
}

export interface MediaFallbackHints {
  language?: LanguageCode;
  extraction?: ExtractionResult;
}

/**
 * Deterministic fallback used when media was read successfully but planning
 * failed. Carries over transcript/extraction language, vendor and amount.
 */
export function buildMediaFallbackPlan(
  rawText: string,
  hints: MediaFallbackHints = {},
  now: Date = new Date(),
): Plan {
  const base = buildFallbackPlan(rawText, now);
  const plan: Plan = {
    ...base,
    language: hints.language ?? base.language,
  };

  const extraction = hints.extraction;
  if (extraction) {
    const fields = extraction.fields;
    const vendor = typeof fields.vendor === 'string' ? fields.vendor.trim().slice(0, 120) : '';
    const amount =
      typeof fields.amount_rupees === 'number' && Number.isFinite(fields.amount_rupees) && fields.amount_rupees > 0
        ? fields.amount_rupees
        : 0;
    const documentType = typeof fields.document_type === 'string' ? fields.document_type.trim() : '';
    if (vendor) plan.vendor = vendor;
    if (amount > 0) plan.amount_rupees = amount;
    const titleSource = vendor
      ? `Review ${documentType || 'document'} from ${vendor}`
      : documentType
        ? `Review ${documentType}`
        : 'Review uploaded document';
    plan.title = titleSource.replace(/\s+/g, ' ').slice(0, 70);
    plan.language = hints.language ?? 'en-IN';
  }
  return plan;
}
