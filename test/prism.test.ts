import test from 'node:test';
import assert from 'node:assert/strict';
import { SarvamError } from '../src/sarvam/client.ts';
import { SarvamPrismClient } from '../src/sarvam/prism.ts';
import { runPlanJob } from '../src/agent/orchestrator.ts';
import { Store } from '../src/store.ts';
import { basePlan, fakeChat, fakePrism, sampleTriage } from './helpers.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function prismAnswers(overrides: Record<string, unknown> = {}) {
  return {
    model: 'sarvam-prism',
    answers: {
      priority: { choice: 'today', confidence: 0.88, probabilities: { now: 0.05, today: 0.88, this_week: 0.05, later: 0.02 } },
      quick_win: { noul: 0.93 },
      put_off_risk: { score: 3, confidence: 0.71, legend: { 3: 'likely' }, probabilities: [] },
      ...overrides,
    },
  };
}

test('SarvamPrismClient triage asks typed decision questions and parses calibrated answers', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new SarvamPrismClient({
    apiKey: 'secret-key',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse(
        prismAnswers({
          priority: { choice: 'this_week', confidence: 1.4 },
          quick_win: { noul: 0.2 },
          put_off_risk: { score: 9, confidence: 0.5, legend: { 4: 'High' } },
        }),
      );
    }) as typeof fetch,
  });

  const triage = await client.triage({
    title: 'Pay electricity bill',
    whyItMatters: 'Late payment adds a penalty.',
    category: 'bill_payment',
    deadlineIso: '2026-12-27T18:00:00+05:30',
    amountRupees: 1240,
    vendor: 'BESCOM',
    steps: ['Open the bill', 'Pay on the portal'],
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.sarvam.ai/v2/systemone');
  assert.equal(calls[0]!.init.method, 'POST');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers['api-subscription-key'], 'secret-key');
  assert.equal(headers['content-type'], 'application/json');

  const payload = JSON.parse(String(calls[0]!.init.body)) as {
    model: string;
    state: string;
    questions: Record<string, Record<string, unknown>>;
  };
  assert.equal(payload.model, 'sarvam-prism');
  assert.match(payload.state, /Task: Pay electricity bill/);
  assert.match(payload.state, /Category: bill_payment/);
  assert.match(payload.state, /Vendor: BESCOM/);
  assert.match(payload.state, /Amount: Rs 1240/);
  assert.match(payload.state, /Deadline: 2026-12-27T18:00:00\+05:30/);
  assert.match(payload.state, /Why it matters: Late payment adds a penalty\./);
  assert.match(payload.state, /Next steps: 1\) Open the bill 2\) Pay on the portal/);

  assert.equal(payload.questions.priority?.type, 'choice');
  assert.deepEqual(Object.keys(payload.questions.priority?.criteria as object), [
    'now',
    'today',
    'this_week',
    'later',
  ]);
  assert.equal(payload.questions.quick_win?.type, 'noul');
  assert.equal(payload.questions.put_off_risk?.type, 'score');
  assert.deepEqual(payload.questions.put_off_risk?.criteria, [
    'very unlikely',
    'unlikely',
    'possible',
    'likely',
    'very likely',
  ]);

  assert.equal(triage.priority, 'this_week');
  assert.equal(triage.priorityConfidence, 1);
  assert.equal(triage.quickWin, false);
  assert.equal(triage.quickWinProbability, 0.2);
  assert.equal(triage.putoffScore, 4);
  assert.equal(triage.putoffRisk, 1);
  assert.equal(triage.putoffLabel, 'High');
  assert.equal(triage.model, 'sarvam-prism');
});

test('SarvamPrismClient defaults unknown choice, thresholds quick win and clamps malformed scores', async () => {
  const client = new SarvamPrismClient({
    apiKey: 'secret-key',
    model: 'custom-prism',
    fetchImpl: (async () =>
      jsonResponse({
        model: 'sarvam-prism',
        answers: {
          priority: { choice: 'someday', confidence: -2 },
          quick_win: { noul: 0.5 },
          put_off_risk: { score: -3, confidence: 0.4 },
        },
      })) as typeof fetch,
  });
  const triage = await client.triage({ title: 'Call plumber' });
  assert.equal(triage.priority, 'today');
  assert.equal(triage.priorityConfidence, 0);
  assert.equal(triage.quickWin, true);
  assert.equal(triage.quickWinProbability, 0.5);
  assert.equal(triage.putoffScore, 0);
  assert.equal(triage.putoffRisk, 0);
  assert.equal(triage.putoffLabel, 'very unlikely');
  assert.equal(triage.model, 'sarvam-prism');
});

test('SarvamPrismClient rejects incomplete responses and retries transient failures', async () => {
  const incomplete = new SarvamPrismClient({
    apiKey: 'secret-key',
    fetchImpl: (async () =>
      jsonResponse({ model: 'sarvam-prism', answers: { priority: { choice: 'today' } } })) as typeof fetch,
  });
  await assert.rejects(
    () => incomplete.triage({ title: 'Pay bill' }),
    (err: unknown) => err instanceof SarvamError && err.status === 502 && /incomplete/i.test(err.message),
  );

  const missingAnswers = new SarvamPrismClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => jsonResponse({ model: 'sarvam-prism' })) as typeof fetch,
  });
  await assert.rejects(
    () => missingAnswers.triage({ title: 'Pay bill' }),
    (err: unknown) => err instanceof SarvamError && err.status === 502,
  );

  let calls = 0;
  const retrying = new SarvamPrismClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ detail: 'busy' }, 503);
      if (calls === 2) return jsonResponse({ detail: 'slow down' }, 429, { 'retry-after': '1' });
      return jsonResponse(prismAnswers());
    }) as typeof fetch,
    sleep: async () => {},
  });
  const triage = await retrying.triage({ title: 'Pay bill' });
  assert.equal(calls, 3);
  assert.equal(triage.priority, 'today');

  let failCalls = 0;
  const noCredits = new SarvamPrismClient({
    apiKey: 'secret-key',
    fetchImpl: (async () => {
      failCalls += 1;
      return jsonResponse({ detail: 'Insufficient credits' }, 402);
    }) as typeof fetch,
    sleep: async () => {},
  });
  await assert.rejects(
    () => noCredits.triage({ title: 'Pay bill' }),
    (err: unknown) => err instanceof SarvamError && err.status === 402,
  );
  assert.equal(failCalls, 1);

  const noKey = new SarvamPrismClient({ apiKey: '' });
  assert.equal(noKey.configured, false);
  await assert.rejects(
    () => noKey.triage({ title: 'Pay bill' }),
    (err: unknown) => err instanceof SarvamError && err.status === 401,
  );
});

function seed(store: Store, rawText: string) {
  const workspace = store.createWorkspace();
  const input = store.createInput({ workspaceId: workspace.id, kind: 'text', rawText });
  const task = store.createTask({ workspaceId: workspace.id, inputId: input.id, title: 'placeholder' });
  const job = store.createJob({ workspaceId: workspace.id, kind: 'plan', refId: task.id });
  return {
    args: { jobId: job.id, taskId: task.id, workspaceId: workspace.id, inputId: input.id },
    taskId: task.id,
    workspaceId: workspace.id,
  };
}

const depsBase = {
  model: 'sarvam-105b',
  reasoningEffort: 'low' as const,
  temperature: 0.2,
  now: () => new Date('2026-12-25T15:00:00Z'),
};

test('orchestrator stores Prism triage on the task and emits a triage event', async () => {
  const store = new Store(':memory:');
  const { args, taskId, workspaceId } = seed(store, 'BESCOM bill due 27 Dec, ₹1,240');
  const sarvam = fakeChat([JSON.stringify(basePlan())]);
  const prism = fakePrism();

  await runPlanJob({ store, sarvam, prism, ...depsBase }, args);

  const detail = store.getTaskDetail(taskId, workspaceId);
  assert.ok(detail);
  assert.deepEqual(detail.task.triage, sampleTriage);
  assert.equal(prism.calls.length, 1);
  assert.equal(prism.calls[0]!.title, 'Pay electricity bill');
  assert.equal(prism.calls[0]!.category, 'bill_payment');
  assert.equal(prism.calls[0]!.amountRupees, 1240);
  assert.equal(prism.calls[0]!.vendor, 'BESCOM');
  assert.equal(prism.calls[0]!.steps?.length, 2);
  const triageEvent = detail.events.find((event) => event.type === 'triage');
  assert.deepEqual(triageEvent?.payload, {
    priority: 'today',
    quickWin: true,
    putoffRisk: 0.75,
  });
  assert.ok(
    detail.events.some((event) => event.type === 'stage' && event.payload.stage === 'ready'),
  );
  store.close();
});

test('orchestrator finishes planning silently when Prism fails', async () => {
  const store = new Store(':memory:');
  const { args, taskId, workspaceId } = seed(store, 'BESCOM bill due 27 Dec, ₹1,240');
  const sarvam = fakeChat([JSON.stringify(basePlan())]);
  const prism = fakePrism({ error: new SarvamError('Prism down', { status: 503, retryable: false }) });

  await runPlanJob({ store, sarvam, prism, ...depsBase }, args);

  const detail = store.getTaskDetail(taskId, workspaceId);
  assert.ok(detail);
  assert.equal(detail.task.status, 'ready');
  assert.equal(detail.task.degraded, false);
  assert.equal(detail.task.triage, null);
  assert.equal(detail.events.some((event) => event.type === 'triage'), false);
  assert.ok(detail.events.some((event) => event.type === 'stage' && event.payload.stage === 'ready'));
  store.close();
});

test('replacing a plan clears stale Prism triage', () => {
  const store = new Store(':memory:');
  const { args, taskId, workspaceId } = seed(store, 'Pay bill');
  store.replacePlan(taskId, {
    plan: {
      title: 'Pay bill',
      category: 'bill_payment',
      language: 'en-IN',
      deadline_iso: '',
      deadline_source: 'unknown',
      deadline_confidence: 0,
      amount_rupees: 0,
      vendor: '',
      why_it_matters: '',
      clarifying_questions: [],
      steps: [],
      drafts: [],
    },
    status: 'ready',
    degraded: false,
  });
  assert.ok(args.taskId);
  store.setTaskTriage(taskId, sampleTriage);
  assert.equal(store.getTaskDetail(taskId, workspaceId)?.task.triage?.priority, 'today');
  store.replacePlan(taskId, {
    plan: {
      title: 'Pay bill again',
      category: 'bill_payment',
      language: 'en-IN',
      deadline_iso: '',
      deadline_source: 'unknown',
      deadline_confidence: 0,
      amount_rupees: 0,
      vendor: '',
      why_it_matters: '',
      clarifying_questions: [],
      steps: [],
      drafts: [],
    },
    status: 'ready',
    degraded: false,
  });
  assert.equal(store.getTaskDetail(taskId, workspaceId)?.task.triage, null);
  store.close();
});
