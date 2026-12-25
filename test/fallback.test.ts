import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFallbackPlan, detectLanguage } from '../src/agent/fallback.ts';
import { PlanSchema } from '../src/agent/schema.ts';

test('detects Hinglish roman text as Hindi', () => {
  assert.equal(detectLanguage('Mujhe LIC premium agle hafte tak renew karna hai'), 'hi-IN');
  assert.equal(detectLanguage('Landlord ko message karna hai ki tap leak ho raha hai'), 'hi-IN');
});

test('detects Indian scripts and English correctly', () => {
  assert.equal(detectLanguage('मुझे बिजली का बिल भरना है'), 'hi-IN');
  assert.equal(detectLanguage('என் மின்சார கட்டணத்தை செலுத்த வேண்டும்'), 'ta-IN');
  assert.equal(detectLanguage('Pay the electricity bill before Friday'), 'en-IN');
});

test('fallback plan always satisfies the plan schema and starter rule', () => {
  for (const text of ['Mujhe LIC renew karna hai', 'Pay rent by Friday', 'बिजली बिल भरना है']) {
    const plan = PlanSchema.parse(buildFallbackPlan(text, new Date('2026-12-25T15:00:00Z')));
    assert.equal(plan.steps.length, 3);
    assert.ok((plan.steps[0]?.estimate_min ?? 99) <= 2);
    assert.equal(plan.deadline_source, 'unknown');
    assert.ok(plan.title.length > 0 && plan.title.length <= 70);
  }
});
