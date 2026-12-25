import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_JSON_SCHEMA, PlanSchema, normalizePlan } from '../src/agent/schema.ts';
import { basePlan } from './helpers.ts';

test('schema accepts a well-formed plan and normalizes without issues', () => {
  const parsed = PlanSchema.parse(basePlan());
  const result = normalizePlan(parsed, new Date('2026-12-25T15:00:00Z'));
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.issues, []);
  assert.equal(result.plan.title, 'Pay electricity bill');
  assert.equal(result.plan.steps.length, 2);
  assert.equal(result.plan.drafts.length, 1);
  assert.equal(result.plan.deadline_iso, '2026-12-27T18:00:00+05:30');
});

test('starter step is clamped to 2 minutes', () => {
  const plan = basePlan({
    steps: [
      { title: 'Do the whole thing', kind: 'do', estimate_min: 45, due_in_hours: 0 },
      { title: 'Pay', kind: 'pay', estimate_min: 5, due_in_hours: 24 },
    ],
  });
  const result = normalizePlan(plan);
  assert.equal(result.plan.steps[0]?.estimate_min, 2);
  assert.ok(result.issues.includes('starter_clamped'));
});

test('steps are truncated to 5 and defaulted when empty', () => {
  const seven = Array.from({ length: 7 }, (_, i) => ({
    title: `Step ${i + 1}`,
    kind: 'do' as const,
    estimate_min: 2,
    due_in_hours: i,
  }));
  const truncated = normalizePlan(basePlan({ steps: seven }));
  assert.equal(truncated.plan.steps.length, 5);
  assert.ok(truncated.issues.includes('steps_truncated'));

  const defaulted = normalizePlan(basePlan({ steps: [] }));
  assert.equal(defaulted.plan.steps.length, 3);
  assert.ok((defaulted.plan.steps[0]?.estimate_min ?? 99) <= 2);
  assert.ok(defaulted.issues.includes('steps_defaulted'));
});

test('deadline normalization handles bad, empty and mislabelled dates', () => {
  const bad = normalizePlan(basePlan({ deadline_iso: 'next friday', deadline_source: 'stated' }));
  assert.equal(bad.plan.deadline_iso, '');
  assert.equal(bad.plan.deadline_source, 'unknown');
  assert.equal(bad.plan.deadline_confidence, 0);
  assert.ok(bad.issues.includes('deadline_unparseable'));

  const mislabelled = normalizePlan(basePlan({ deadline_iso: '2026-12-30T10:00:00+05:30', deadline_source: 'unknown' }));
  assert.equal(mislabelled.plan.deadline_source, 'suggested');
  assert.ok(mislabelled.issues.includes('deadline_source_inferred'));

  const empty = normalizePlan(basePlan({ deadline_iso: '', deadline_source: 'stated', deadline_confidence: 0.9 }));
  assert.equal(empty.plan.deadline_iso, '');
  assert.equal(empty.plan.deadline_source, 'unknown');
  assert.equal(empty.plan.deadline_confidence, 0);
});

test('clarifying questions flip status to needs_clarification and are capped at 2', () => {
  const result = normalizePlan(
    basePlan({
      clarifying_questions: [
        { question: 'When is it due?', options: ['Today', 'Tomorrow', 'This week'] },
        { question: 'Which bill?', options: ['Electricity', 'Water'] },
        { question: 'Third?', options: ['A', 'B'] },
      ],
    }),
  );
  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.plan.clarifying_questions.length, 2);
});

test('drafts with empty bodies are dropped, amount and confidence are clamped', () => {
  const result = normalizePlan(
    basePlan({
      drafts: [
        { kind: 'message', recipient: '', subject: '', body: '   ', language: 'hi-IN' },
        { kind: 'email', recipient: 'landlord@example.com', subject: 'Tap leak', body: 'Hello', language: 'en-IN' },
      ],
      amount_rupees: -50,
      deadline_confidence: 4,
    }),
  );
  assert.equal(result.plan.drafts.length, 1);
  assert.equal(result.plan.amount_rupees, 0);
  assert.equal(result.plan.deadline_confidence, 1);
});

test('wire JSON schema is strict and self-contained', () => {
  const text = JSON.stringify(PLAN_JSON_SCHEMA);
  assert.ok(!text.includes('$schema'));
  assert.equal(PLAN_JSON_SCHEMA.type, 'object');
  assert.ok(Array.isArray(PLAN_JSON_SCHEMA.required));
  assert.ok((PLAN_JSON_SCHEMA.required as string[]).includes('steps'));
  assert.ok(text.includes('"additionalProperties":false'));
  assert.ok(text.includes('"hi-IN"'));
});
