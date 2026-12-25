import { z } from 'zod';
import { LANGUAGES } from '../config.ts';

export const CATEGORIES = [
  'bill_payment',
  'form',
  'renewal',
  'reply',
  'booking',
  'appointment',
  'other',
] as const;

export const STEP_KINDS = ['do', 'draft', 'send', 'pay', 'call', 'wait', 'check'] as const;
export const DRAFT_KINDS = ['message', 'email', 'application', 'script'] as const;
export const DEADLINE_SOURCES = ['stated', 'suggested', 'unknown'] as const;

export const LanguageSchema = z.enum(LANGUAGES);

export const ClarifyingQuestionSchema = z.strictObject({
  question: z.string(),
  options: z.array(z.string()),
});

export const PlanStepSchema = z.strictObject({
  title: z.string(),
  kind: z.enum(STEP_KINDS),
  estimate_min: z.number().int(),
  due_in_hours: z.number(),
});

export const PlanDraftSchema = z.strictObject({
  kind: z.enum(DRAFT_KINDS),
  recipient: z.string(),
  subject: z.string(),
  body: z.string(),
  language: LanguageSchema,
});

/**
 * Wire schema for the LLM structured output. Bounds are intentionally loose so
 * the model is not forced into invalid generations; business rules are applied
 * deterministically in normalizePlan().
 */
export const PlanSchema = z.strictObject({
  title: z.string(),
  category: z.enum(CATEGORIES),
  language: LanguageSchema,
  deadline_iso: z.string(),
  deadline_source: z.enum(DEADLINE_SOURCES),
  deadline_confidence: z.number(),
  amount_rupees: z.number(),
  vendor: z.string(),
  why_it_matters: z.string(),
  clarifying_questions: z.array(ClarifyingQuestionSchema),
  steps: z.array(PlanStepSchema),
  drafts: z.array(PlanDraftSchema),
});

export type Plan = z.infer<typeof PlanSchema>;
export type PlanStep = z.infer<typeof PlanStepSchema>;
export type PlanDraft = z.infer<typeof PlanDraftSchema>;

export const MAX_STEPS = 5;
export const MAX_DRAFTS = 3;
export const MAX_QUESTIONS = 2;

function jsonSchemaForModel(): Record<string, unknown> {
  const schema = z.toJSONSchema(PlanSchema) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

export const PLAN_JSON_SCHEMA: Record<string, unknown> = jsonSchemaForModel();

export interface NormalizedPlan {
  plan: Plan;
  issues: string[];
  status: 'ready' | 'needs_clarification';
}

function cleanLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Deterministic guardrails on top of the LLM output:
 * - at most 5 steps, starter step <= 2 minutes, first step always present
 * - deadline must be a parseable ISO string or empty/unknown
 * - non-empty deadline can never stay labelled "unknown"
 * - confidence, amount, counts are clamped
 */
export function normalizePlan(input: Plan, now: Date = new Date()): NormalizedPlan {
  const issues: string[] = [];

  let title = cleanLine(input.title).slice(0, 120);
  if (!title) {
    title = 'Untitled task';
    issues.push('title_defaulted');
  }

  let steps = input.steps
    .map((step) => ({
      title: cleanLine(step.title).slice(0, 160),
      kind: step.kind,
      estimate_min: Math.round(clamp(Number.isFinite(step.estimate_min) ? step.estimate_min : 5, 1, 240)),
      due_in_hours: Math.max(0, Number.isFinite(step.due_in_hours) ? step.due_in_hours : 24),
    }))
    .filter((step) => step.title.length > 0);

  if (steps.length > MAX_STEPS) {
    steps = steps.slice(0, MAX_STEPS);
    issues.push('steps_truncated');
  }
  if (steps.length === 0) {
    steps = [
      { title: 'Write the very next physical action in one line', kind: 'do', estimate_min: 2, due_in_hours: 0 },
      { title: 'Spend 10 focused minutes on the task', kind: 'do', estimate_min: 10, due_in_hours: 24 },
      { title: 'Check it is done and save proof', kind: 'check', estimate_min: 2, due_in_hours: 24 },
    ];
    issues.push('steps_defaulted');
  }
  const starter = steps[0];
  if (starter && starter.estimate_min > 2) {
    starter.estimate_min = 2;
    issues.push('starter_clamped');
  }

  const rawDeadline = input.deadline_iso.trim();
  let deadlineIso = '';
  if (rawDeadline) {
    const parsed = new Date(rawDeadline);
    if (Number.isNaN(parsed.getTime())) {
      issues.push('deadline_unparseable');
    } else {
      deadlineIso = rawDeadline;
    }
  }

  let deadlineSource = input.deadline_source;
  let deadlineConfidence = clamp(
    Number.isFinite(input.deadline_confidence) ? input.deadline_confidence : 0,
    0,
    1,
  );
  if (!deadlineIso) {
    deadlineSource = 'unknown';
    deadlineConfidence = 0;
  } else if (deadlineSource === 'unknown') {
    deadlineSource = 'suggested';
    issues.push('deadline_source_inferred');
  } else if (deadlineSource === 'stated' && deadlineConfidence === 0) {
    deadlineConfidence = 0.7;
    issues.push('deadline_confidence_defaulted');
  }

  const amountRupees = Number.isFinite(input.amount_rupees) && input.amount_rupees > 0
    ? Math.round(input.amount_rupees * 100) / 100
    : 0;

  const questions = input.clarifying_questions
    .map((q) => ({
      question: cleanLine(q.question),
      options: q.options.map((o) => cleanLine(o)).filter(Boolean).slice(0, 4),
    }))
    .filter((q) => q.question.length > 0)
    .slice(0, MAX_QUESTIONS);

  const drafts = input.drafts
    .map((d) => ({
      kind: d.kind,
      recipient: cleanLine(d.recipient),
      subject: cleanLine(d.subject),
      body: d.body.trim(),
      language: d.language,
    }))
    .filter((d) => d.body.length > 0)
    .slice(0, MAX_DRAFTS);

  const plan: Plan = {
    title,
    category: input.category,
    language: input.language,
    deadline_iso: deadlineIso,
    deadline_source: deadlineSource,
    deadline_confidence: deadlineConfidence,
    amount_rupees: amountRupees,
    vendor: cleanLine(input.vendor).slice(0, 120),
    why_it_matters: cleanLine(input.why_it_matters).slice(0, 300),
    clarifying_questions: questions,
    steps,
    drafts,
  };

  // `now` is accepted for future date sanity rules (e.g. past deadlines); kept in the signature now
  // so callers and tests do not need to change when that rule lands.
  void now;

  return {
    plan,
    issues,
    status: questions.length > 0 ? 'needs_clarification' : 'ready',
  };
}
