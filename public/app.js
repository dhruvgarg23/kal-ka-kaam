const STAGES = ['captured', 'understood', 'planned', 'ready'];

const LANG_NAMES = {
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
  'en-IN': 'English',
};

const CATEGORY_LABELS = {
  bill_payment: 'Bill payment',
  form: 'Form',
  renewal: 'Renewal',
  reply: 'Reply',
  booking: 'Booking',
  appointment: 'Appointment',
  other: 'Task',
};

const KIND_LABELS = {
  do: 'Do',
  draft: 'Draft',
  send: 'Send',
  pay: 'Pay',
  call: 'Call',
  wait: 'Wait',
  check: 'Check',
};

const STATUS_LABELS = {
  captured: 'Captured',
  understood: 'Understood',
  planned: 'Planned',
  needs_clarification: 'Needs a quick answer',
  ready: 'Ready',
  done: 'Done',
  failed: 'Failed',
};

const state = {
  config: null,
  currentTaskId: null,
  source: null,
  pollTimer: null,
  detail: null,
};

const $ = (id) => document.getElementById(id);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) el.setAttribute(key, '');
    else if (value !== false && value !== null && value !== undefined) el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(path, { ...options, headers });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data?.error?.message || `Request failed (${response.status}).`;
    const hint = data?.error?.hint ? ` ${data.error.hint}` : '';
    throw new Error(`${message}${hint}`);
  }
  return data;
}

function showError(message) {
  const box = $('error-box');
  if (!message) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.textContent = message;
  box.hidden = false;
}

function setBusy(busy) {
  const btn = $('submit-btn');
  btn.disabled = busy;
  btn.textContent = busy ? 'Planning…' : 'Plan it →';
}

function updateCharCount() {
  const value = $('input-text').value;
  $('char-count').textContent = `${value.length} / 4000`;
}

function renderSamples(samples) {
  const container = $('samples');
  container.replaceChildren(
    ...samples.map((sample) =>
      h('button', {
        type: 'button',
        class: 'chip',
        title: sample.note,
        text: sample.label,
        onclick: () => {
          $('input-text').value = sample.text;
          updateCharCount();
          $('input-text').focus();
        },
      }),
    ),
  );
}

function resetStepper() {
  for (const li of $('stepper').querySelectorAll('li')) {
    li.classList.remove('done', 'active');
  }
}

function markStage(stage) {
  const target = STAGES.indexOf(stage);
  for (const li of $('stepper').querySelectorAll('li')) {
    const idx = STAGES.indexOf(li.dataset.stage);
    li.classList.toggle('done', target >= 0 && idx < target);
    li.classList.toggle('active', target >= 0 && idx === target);
  }
}

function closeStream() {
  if (state.source) {
    state.source.close();
    state.source = null;
  }
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

function handleJobEvent(event, taskId) {
  if (!event || typeof event !== 'object') return;
  if (event.type === 'stage') {
    const { stage } = event.payload || {};
    if (STAGES.includes(stage)) markStage(stage);
    if (stage === 'ready') {
      closeStream();
      void loadTask(taskId).finally(() => setBusy(false));
    } else if (stage === 'failed') {
      closeStream();
      setBusy(false);
      showError(event.payload?.error || 'Planning failed. Try again.');
    }
  }
}

function startEvents(jobId, taskId) {
  closeStream();
  const source = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);
  state.source = source;
  let ended = false;
  source.onmessage = (message) => {
    let event;
    try {
      event = JSON.parse(message.data);
    } catch {
      return;
    }
    handleJobEvent(event, taskId);
  };
  source.addEventListener('end', () => {
    ended = true;
    if (state.source === source) {
      source.close();
      state.source = null;
    }
  });
  source.onerror = () => {
    if (state.source !== source) return;
    source.close();
    state.source = null;
    if (!ended && state.currentTaskId === taskId) {
      state.pollTimer = setTimeout(() => {
        void loadTask(taskId).finally(() => setBusy(false));
      }, 800);
    }
  };
}

async function submitTask(text) {
  showError('');
  closeStream();
  setBusy(true);
  state.currentTaskId = null;
  resetStepper();
  $('progress').hidden = false;
  $('task-panel').hidden = true;
  $('task-panel').replaceChildren();

  try {
    const result = await api('/api/inputs', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    state.currentTaskId = result.taskId;
    startEvents(result.jobId, result.taskId);
  } catch (err) {
    setBusy(false);
    $('progress').hidden = true;
    showError(err.message);
  }
}

function formatDeadline(task) {
  if (!task.deadlineIso) return 'No deadline yet';
  const date = new Date(task.deadlineIso);
  if (Number.isNaN(date.getTime())) return 'No deadline yet';
  const formatted = new Intl.DateTimeFormat('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  }).format(date);
  const source = task.deadlineSource === 'stated' ? 'stated' : task.deadlineSource === 'suggested' ? 'suggested' : 'from document';
  return `${formatted} · ${source}`;
}

function formatAmount(amountRupees) {
  return `₹${Number(amountRupees).toLocaleString('en-IN')}`;
}

function formatDue(hours) {
  if (hours <= 0) return 'now';
  if (hours < 24) return `within ${Math.round(hours)}h`;
  const days = Math.round((hours / 24) * 10) / 10;
  return `within ${days} day${days === 1 ? '' : 's'}`;
}

function buildTaskCard(detail) {
  const { task, steps, drafts } = detail;
  const plan = task.plan;
  const isDone = task.status === 'done';

  const meta = h(
    'div',
    { class: 'meta' },
    h('span', { class: 'tag-item' }, h('strong', { text: CATEGORY_LABELS[task.category] || task.category })),
    h('span', { class: 'tag-item' }, 'Language: ', h('strong', { text: LANG_NAMES[task.language] || task.language })),
    h('span', { class: 'tag-item' }, 'Due: ', h('strong', { text: formatDeadline(task) })),
    task.amountRupees
      ? h('span', { class: 'tag-item' }, 'Amount: ', h('strong', { text: formatAmount(task.amountRupees) }))
      : null,
    task.vendor ? h('span', { class: 'tag-item' }, 'Vendor: ', h('strong', { text: task.vendor })) : null,
  );

  const statusClass = isDone ? 'status-badge done' : task.status === 'needs_clarification' ? 'status-badge warn' : 'status-badge';

  const head = h(
    'div',
    { class: 'task-head' },
    h('h2', { text: task.title }),
    h(
      'div',
      { class: 'task-head-actions' },
      h('span', { class: statusClass, text: STATUS_LABELS[task.status] || task.status }),
    ),
  );

  const nodes = [head, meta];

  if (task.degraded) {
    nodes.push(
      h('div', {
        class: 'notice',
        text: 'Sarvam was unavailable just now, so this is a safe fallback plan. Try again in a minute for a sharper plan.',
      }),
    );
  }

  if (task.whyItMatters) {
    nodes.push(h('p', { class: 'why', text: task.whyItMatters }));
  }

  if (plan?.clarifying_questions?.length) {
    nodes.push(
      h(
        'div',
        { class: 'questions' },
        h('h3', { text: 'A couple of quick questions' }),
        ...plan.clarifying_questions.map((q) =>
          h(
            'div',
            { class: 'question-row' },
            h('div', { text: q.question }),
            h('div', { class: 'q-options' }, ...(q.options || []).map((opt) => h('span', { class: 'q-option', text: opt }))),
          ),
        ),
        h('div', { class: 'hint', text: 'Answering these arrives next — for now the plan above is ready to use.' }),
      ),
    );
  }

  if (steps.length > 0) {
    nodes.push(h('h3', { class: 'section-title', text: 'Steps' }));
    nodes.push(
      h(
        'ol',
        { class: 'steps' },
        ...steps.map((step, index) =>
          h(
            'li',
            { class: index === 0 ? 'step starter' : 'step' },
            h('span', { class: 'step-num', text: String(index + 1) }),
            h(
              'div',
              {},
              h('div', { class: 'step-title', text: step.title }),
              h(
                'div',
                { class: 'step-meta' },
                index === 0 ? h('span', { class: 'starter-tag', text: '2-min starter' }) : null,
                h('span', { text: KIND_LABELS[step.kind] || step.kind }),
                h('span', { text: `· ${step.estimateMin} min` }),
                h('span', { text: `· due ${formatDue(step.dueInHours)}` }),
              ),
            ),
          ),
        ),
      ),
    );
  }

  if (drafts.length > 0) {
    nodes.push(h('h3', { class: 'section-title', text: 'Ready to send' }));
    for (const draft of drafts) {
      const copyBtn = h('button', {
        type: 'button',
        class: 'ghost',
        text: 'Copy',
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(draft.body);
            copyBtn.textContent = 'Copied ✓';
            setTimeout(() => {
              copyBtn.textContent = 'Copy';
            }, 1600);
          } catch {
            copyBtn.textContent = 'Select & copy';
          }
        },
      });
      const metaLine = [draft.kind, draft.recipient ? `to ${draft.recipient}` : '', draft.language ? LANG_NAMES[draft.language] || draft.language : '']
        .filter(Boolean)
        .join(' · ');
      nodes.push(
        h(
          'div',
          { class: 'draft' },
          h('div', { class: 'draft-head' }, h('span', { class: 'draft-kind', text: draft.kind }), copyBtn),
          h('div', { class: 'draft-meta', text: [metaLine, draft.subject ? `Subject: ${draft.subject}` : ''].filter(Boolean).join(' — ') }),
          h('pre', { class: 'draft-body', text: draft.body }),
        ),
      );
    }
  }

  const doneBtn = h('button', {
    type: 'button',
    class: isDone ? 'ghost done' : 'primary',
    text: isDone ? '✓ Ho gaya — undo' : 'Ho gaya ✓',
    onclick: async () => {
      doneBtn.disabled = true;
      try {
        const nextStatus = isDone ? 'ready' : 'done';
        const updated = await api(`/api/tasks/${encodeURIComponent(task.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus }),
        });
        state.detail = updated;
        renderTask(updated);
        void refreshRecent();
      } catch (err) {
        doneBtn.disabled = false;
        showError(err.message);
      }
    },
  });

  nodes.push(
    h(
      'div',
      { class: 'task-footer' },
      h('span', { class: 'hint', text: 'The agent prepares drafts and reminders. You press send and pay — always.' }),
      doneBtn,
    ),
  );

  return h('article', { class: isDone ? 'task-card is-done' : 'task-card' }, ...nodes);
}

function renderTask(detail) {
  const panel = $('task-panel');
  panel.replaceChildren(buildTaskCard(detail));
  panel.hidden = false;
}

async function loadTask(taskId) {
  try {
    const detail = await api(`/api/tasks/${encodeURIComponent(taskId)}`);
    if (state.currentTaskId !== taskId) {
      // User moved on to another task; still refresh the list.
      void refreshRecent();
      return;
    }
    state.detail = detail;
    if (STAGES.includes(detail.task.status)) markStage(detail.task.status);
    renderTask(detail);
    if (detail.task.status === 'done' || detail.task.status === 'ready' || detail.task.status === 'needs_clarification') {
      markStage('ready');
      $('progress').hidden = true;
    }
    void refreshRecent();
  } catch (err) {
    showError(err.message);
  }
}

async function refreshRecent() {
  try {
    const { tasks } = await api('/api/tasks');
    const section = $('recent');
    const list = $('recent-list');
    if (!tasks || tasks.length === 0) {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    list.replaceChildren(
      ...tasks.slice(0, 8).map((task) =>
        h(
          'li',
          {},
          h(
            'button',
            {
              type: 'button',
              class: 'recent-item',
              onclick: () => {
                closeStream();
                state.currentTaskId = task.id;
                $('progress').hidden = true;
                setBusy(false);
                void loadTask(task.id).then(() => $('task-panel').scrollIntoView({ behavior: 'smooth', block: 'start' }));
              },
            },
            h('span', { class: 'recent-title', text: task.title }),
            h('span', {
              class: 'recent-meta',
              text: `${STATUS_LABELS[task.status] || task.status} · ${LANG_NAMES[task.language] || task.language}`,
            }),
          ),
        ),
      ),
    );
  } catch {
    // Recent list is non-critical; ignore refresh failures.
  }
}

function bindEvents() {
  $('input-text').addEventListener('input', updateCharCount);
  $('capture-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('input-text').value.trim();
    if (!text) {
      showError('Write something first — even a few words.');
      $('input-text').focus();
      return;
    }
    void submitTask(text);
  });
}

async function init() {
  bindEvents();
  updateCharCount();
  try {
    const [config, sampleData] = await Promise.all([api('/api/config'), api('/api/samples')]);
    state.config = config;
    renderSamples(sampleData.samples || []);
    if (!config.hasSarvamKey) {
      const hint = $('input-hint');
      hint.textContent = 'No Sarvam key on the server — plans will use the safe fallback until SARVAM_API_KEY is set.';
    }
  } catch (err) {
    showError(err.message);
  }
  void refreshRecent();
}

void init();
