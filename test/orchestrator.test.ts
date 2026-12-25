import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { SarvamError } from '../src/sarvam/client.ts';
import { runPlanJob } from '../src/agent/orchestrator.ts';
import { basePlan, fakeChat } from './helpers.ts';

function seed(store: Store, rawText: string) {
  const workspace = store.createWorkspace();
  const input = store.createInput({ workspaceId: workspace.id, kind: 'text', rawText });
  const task = store.createTask({ workspaceId: workspace.id, inputId: input.id, title: 'placeholder' });
  const job = store.createJob({ workspaceId: workspace.id, kind: 'plan', refId: task.id });
  return {
    args: { jobId: job.id, taskId: task.id, workspaceId: workspace.id, rawText },
    taskId: task.id,
    jobId: job.id,
  };
}

const depsBase = {
  model: 'sarvam-105b',
  reasoningEffort: 'low' as const,
  temperature: 0.2,
  now: () => new Date('2026-12-25T15:00:00Z'),
};

test('happy path: captured -> understood -> planned -> ready', async () => {
  const store = new Store(':memory:');
  const { args, taskId, jobId } = seed(store, 'Mera BESCOM bill due 27 Dec, ₹1,240');
  const sarvam = fakeChat([JSON.stringify(basePlan())]);

  await runPlanJob({ store, sarvam, ...depsBase }, args);

  const job = store.getJob(jobId);
  assert.equal(job?.status, 'done');
  const detail = store.getTaskDetail(taskId, args.workspaceId);
  assert.ok(detail);
  assert.equal(detail.task.status, 'ready');
  assert.equal(detail.task.degraded, false);
  assert.equal(detail.task.title, 'Pay electricity bill');
  assert.equal(detail.task.amountRupees, 1240);
  assert.equal(detail.task.deadlineIso, '2026-12-27T18:00:00+05:30');
  assert.equal(detail.steps.length, 2);
  assert.equal(detail.steps[0]?.position, 0);
  assert.ok((detail.steps[0]?.estimateMin ?? 99) <= 2);
  assert.equal(detail.drafts.length, 1);
  assert.equal(detail.drafts[0]?.language, 'hi-IN');

  const stages = detail.events.filter((e) => e.type === 'stage').map((e) => e.payload.stage);
  assert.deepEqual(stages, ['captured', 'understood', 'planned', 'ready']);
  assert.equal(sarvam.calls.length, 1);
  assert.equal(sarvam.calls[0]?.responseFormat?.type, 'json_schema');
  store.close();
});

test('repairs once when the model returns invalid JSON', async () => {
  const store = new Store(':memory:');
  const { args, taskId, jobId } = seed(store, 'Landlord ko message karna hai');
  const sarvam = fakeChat(['this is not json', JSON.stringify(basePlan({ category: 'reply', title: 'Message landlord' }))]);

  await runPlanJob({ store, sarvam, ...depsBase }, args);

  assert.equal(sarvam.calls.length, 2);
  const repairMessages = sarvam.calls[1]?.messages ?? [];
  assert.equal(repairMessages[repairMessages.length - 1]?.role, 'user');
  assert.match(repairMessages[repairMessages.length - 1]?.content ?? '', /could not be accepted/i);
  assert.equal(store.getJob(jobId)?.status, 'done');
  const detail = store.getTaskDetail(taskId, args.workspaceId);
  assert.equal(detail?.task.status, 'ready');
  assert.equal(detail?.task.degraded, false);
  assert.equal(detail?.task.title, 'Message landlord');
  store.close();
});

test('falls back to a deterministic plan when Sarvam is down', async () => {
  const store = new Store(':memory:');
  const { args, taskId, jobId } = seed(store, 'Mujhe LIC premium agle hafte renew karna hai');
  const sarvam = fakeChat([new SarvamError('Overloaded', { status: 503, retryable: false })]);

  await runPlanJob({ store, sarvam, ...depsBase }, args);

  assert.equal(sarvam.calls.length, 1);
  assert.equal(store.getJob(jobId)?.status, 'done');
  const detail = store.getTaskDetail(taskId, args.workspaceId);
  assert.ok(detail);
  assert.equal(detail.task.degraded, true);
  assert.equal(detail.task.status, 'ready');
  assert.equal(detail.task.language, 'hi-IN');
  assert.equal(detail.steps.length, 3);
  assert.ok((detail.steps[0]?.estimateMin ?? 99) <= 2);
  assert.ok(detail.events.some((e) => e.type === 'degraded' && e.payload.reason === 'sarvam_503'));
  assert.ok(detail.events.some((e) => e.type === 'stage' && e.payload.stage === 'ready'));
  store.close();
});

test('falls back after two invalid model outputs and reports the reason', async () => {
  const store = new Store(':memory:');
  const { args, taskId, jobId } = seed(store, 'Pay bill');
  const sarvam = fakeChat(['{"title": 123}', 'still not valid']);

  await runPlanJob({ store, sarvam, ...depsBase }, args);

  assert.equal(sarvam.calls.length, 2);
  assert.equal(store.getJob(jobId)?.status, 'done');
  const detail = store.getTaskDetail(taskId, args.workspaceId);
  assert.equal(detail?.task.degraded, true);
  assert.ok(detail?.events.some((e) => e.type === 'degraded' && e.payload.reason === 'invalid_model_output'));
  store.close();
});

test('falls back without calling Sarvam when no key is configured', async () => {
  const store = new Store(':memory:');
  const { args, taskId } = seed(store, 'Kuch kaam hai');
  const sarvam = { ...fakeChat([JSON.stringify(basePlan())]), configured: false };

  await runPlanJob({ store, sarvam, ...depsBase }, args);

  assert.equal(sarvam.calls.length, 0);
  const detail = store.getTaskDetail(taskId, args.workspaceId);
  assert.equal(detail?.task.degraded, true);
  assert.ok(detail?.events.some((e) => e.type === 'degraded' && e.payload.reason === 'no_api_key'));
  store.close();
});

test('guardrails apply to real model output before persisting', async () => {
  const store = new Store(':memory:');
  const { args, taskId } = seed(store, 'Long task');
  const longPlan = basePlan({
    steps: Array.from({ length: 7 }, (_, i) => ({
      title: `Step ${i + 1}`,
      kind: 'do' as const,
      estimate_min: 30,
      due_in_hours: i,
    })),
    clarifying_questions: [{ question: 'When is it due?', options: ['Today', 'Tomorrow'] }],
  });
  const sarvam = fakeChat([JSON.stringify(longPlan)]);

  await runPlanJob({ store, sarvam, ...depsBase }, args);

  const detail = store.getTaskDetail(taskId, args.workspaceId);
  assert.ok(detail);
  assert.equal(detail.task.status, 'needs_clarification');
  assert.equal(detail.steps.length, 5);
  assert.equal(detail.steps[0]?.estimateMin, 2);
  store.close();
});
