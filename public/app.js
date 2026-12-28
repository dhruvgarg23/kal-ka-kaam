import { SUPPORTED_LANGS, normalizeLang, t } from './i18n.js';

const STAGES = ['captured', 'understood', 'planned', 'ready'];
const LANG_STORAGE_KEY = 'kk_lang';
const MAX_TEXT_LENGTH = 4000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_VOICE_SECONDS = 30;
const RECORDER_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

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
  'or-IN': 'Odia',
  'as-IN': 'Assamese',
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
  snoozed: 'Snoozed',
  done: 'Done',
  failed: 'Failed',
};

const FIELD_LABELS = {
  document_type: 'Document',
  vendor: 'Vendor',
  amount_rupees: 'Amount',
  due_date: 'Due date',
  reference_number: 'Reference',
  action_required: 'Action needed',
  summary: 'Summary',
};

const ICON_PATHS = {
  text: 'M4 20h4L19 9l-4-4L4 16v4z M13.5 6.5l4 4',
  image: 'M4 5h16v14H4z M4 16l4.5-4.5 4 4 2.5-2.5L20 18 M9 9.5h.01',
  doc: 'M7 3h7l4 4v14H7z M14 3v4h4 M10 12h5 M10 16h5',
  voice: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z M5 11a7 7 0 0 0 14 0 M12 18v3 M8 21h8',
  close: 'M6 6l12 12 M18 6L6 18',
  chat: 'M4 5h16v11h-8l-4.5 4v-4H4z',
};

const DOC_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/tiff', 'application/pdf']);
const DOC_EXTS = new Set(['png', 'jpg', 'jpeg', 'tif', 'tiff', 'pdf']);
const AUDIO_EXTS = new Set(['wav', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'webm', 'flac', 'caf', 'aiff', 'aif', 'mp4']);

function readInitialLang() {
  try {
    return normalizeLang(window.localStorage.getItem(LANG_STORAGE_KEY) || 'en-IN');
  } catch {
    return 'en-IN';
  }
}

const state = {
  lang: readInitialLang(),
  config: null,
  currentTaskId: null,
  source: null,
  pollTimer: null,
  detail: null,
  originalDetail: null,
  translating: false,
  translateSeq: 0,
  dubTargetByTask: {},
  dubErrorByTask: {},
  dubPollTimers: new Map(),
  coworkErrorByTask: {},
  coworkDraftByTask: {},
  callPhoneByTask: {},
  busy: false,
  mode: 'text',
  submitMode: 'text',
  samples: [],
  activeSampleId: null,
  sampleStage: null,
  file: null, // { file, url, isImage }
  voiceClip: null, // { file, url, source, durationSec }
  recording: {
    recorder: null,
    stream: null,
    chunks: [],
    requestedMime: '',
    startedAt: 0,
    elapsed: 0,
    tickId: null,
    starting: false,
    stopping: false,
    discard: false,
  },
};

function tr(key) {
  return t(state.lang, key);
}

function localizedLabel(prefix, code, fallbackMap) {
  if (!code) return '';
  const key = `${prefix}_${code}`;
  const value = tr(key);
  if (value !== key) return value;
  return (fallbackMap && fallbackMap[code]) || code;
}

function applyTranslations() {
  const lang = normalizeLang(state.lang);
  document.documentElement.lang = lang;
  const select = $('lang-select');
  if (select && select.value !== lang) select.value = lang;

  for (const el of document.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = tr(key);
  }
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.setAttribute('placeholder', tr(key));
  }
  for (const el of document.querySelectorAll('[data-i18n-aria-label]')) {
    const key = el.getAttribute('data-i18n-aria-label');
    if (key) el.setAttribute('aria-label', tr(key));
  }

  $('submit-btn').textContent = state.busy ? tr('btnPlanning') : tr('btnPlanText');
  $('file-submit-btn').textContent = state.busy ? tr('btnPlanning') : tr('btnPlanFile');
  $('voice-submit-btn').textContent = state.busy ? tr('btnPlanning') : tr('btnPlanVoice');
  updateRecorderUI();
  if (state.samples.length > 0) renderSamples(state.samples);
  if (state.detail) renderTask(state.detail);
  void refreshRecent();
}

function populateLanguageSelect() {
  const select = $('lang-select');
  if (!select) return;
  select.replaceChildren(
    ...SUPPORTED_LANGS.map((lang) =>
      h('option', { value: lang.code, text: lang.native, title: lang.english }),
    ),
  );
  select.value = state.lang;
}

async function translateActiveTask(targetLang) {
  const base = state.originalDetail || state.detail;
  if (!base || !base.task || !base.task.id) return;
  const taskId = base.task.id;
  const seq = ++state.translateSeq;

  if (normalizeLang(base.task.language) === targetLang) {
    state.translating = false;
    state.detail = base;
    renderTask(base);
    return;
  }

  state.translating = true;
  renderTask(state.detail);

  try {
    const result = await api(`/api/tasks/${encodeURIComponent(taskId)}/translate`, {
      method: 'POST',
      body: JSON.stringify({ targetLanguage: targetLang }),
    });
    if (seq !== state.translateSeq || state.currentTaskId !== taskId) return;
    state.translating = false;
    state.detail = result;
    renderTask(result);
  } catch (err) {
    if (seq !== state.translateSeq || state.currentTaskId !== taskId) return;
    state.translating = false;
    renderTask(state.detail);
    if (err && (err.status === 402 || err.status === 429)) showError(friendlyError(err));
    else showError(tr('translateFailed'));
  }
}

function setLanguage(code) {
  const next = normalizeLang(code);
  if (next === state.lang) return;
  state.lang = next;
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, next);
  } catch {
    // ignore storage failures
  }
  showError('');
  applyTranslations();
  if (state.originalDetail || state.detail) {
    void translateActiveTask(next);
  }
}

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
  for (const child of [children].flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function icon(name, size = 16) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICON_PATHS[name] || ICON_PATHS.text);
  svg.append(path);
  return svg;
}

// ---------- API + errors ----------

function defaultHttpMessage(status) {
  if (status === 402) return 'The server needs a working Sarvam key before it can plan this.';
  if (status === 413) return 'That file is too big for the server to accept.';
  if (status === 415) return "That file type isn't supported.";
  if (status === 429) return 'Too many requests right now. Try again in a moment.';
  return `Request failed (${status}).`;
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  const isForm = typeof FormData !== 'undefined' && options.body instanceof FormData;
  // Never set Content-Type for FormData — the browser adds the multipart boundary.
  if (options.body !== undefined && !isForm && !headers['content-type'] && !headers['Content-Type']) {
    headers['content-type'] = 'application/json';
  }
  let response;
  try {
    response = await fetch(path, { ...options, headers });
  } catch {
    throw new Error("Couldn't reach the server. Check your connection and try again.");
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const envelope = data && typeof data === 'object' && data.error && typeof data.error === 'object' ? data.error : {};
    const message = envelope.message || defaultHttpMessage(response.status);
    const hint = envelope.hint ? ` ${envelope.hint}` : '';
    const error = new Error(`${message}${hint}`);
    error.status = envelope.status || response.status;
    error.code = typeof envelope.code === 'string' ? envelope.code : '';
    error.hint = envelope.hint || '';
    error.requestId = envelope.requestId || '';
    error.retryAfter = envelope.retryAfter ?? response.headers.get('retry-after') ?? '';
    if (error.status === 402) showCreditsBanner();
    throw error;
  }
  return data;
}

function showCreditsBanner() {
  const banner = $('credits-banner');
  if (!banner) return;
  banner.hidden = false;
}

function retrySeconds(value) {
  const seconds = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 60;
}

function friendlyError(err) {
  if (err && typeof err === 'object') {
    if (err.status === 402) {
      showCreditsBanner();
      return tr('creditsBannerBody');
    }
    if (err.status === 429) {
      const seconds = retrySeconds(err.retryAfter);
      const key = err.code === 'heavy_limit' ? 'rateLimitHeavyMessage' : 'rateLimitMessage';
      return tr(key).replace('{seconds}', String(seconds));
    }
  }
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return 'Something went wrong. Try again.';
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

// ---------- Busy state ----------

function setBusy(busy) {
  if (busy && isRecording()) stopRecording();
  state.busy = busy;
  if (!busy) {
    state.activeSampleId = null;
    state.sampleStage = null;
  }
  const card = $('capture-card');
  for (const el of card.querySelectorAll('button, input, textarea')) {
    el.disabled = busy;
  }
  $('submit-btn').textContent = busy ? tr('btnPlanning') : tr('btnPlanText');
  $('file-submit-btn').textContent = busy ? tr('btnPlanning') : tr('btnPlanFile');
  $('voice-submit-btn').textContent = busy ? tr('btnPlanning') : tr('btnPlanVoice');
  card.setAttribute('aria-busy', busy ? 'true' : 'false');
  updateSampleButtons();
  updateRecorderUI();
}

// ---------- Text ----------

function updateCharCount() {
  const value = $('input-text').value;
  $('char-count').textContent = `${value.length} / ${MAX_TEXT_LENGTH}`;
}

function autoGrowTextarea() {
  const el = $('input-text');
  if (!el) return;
  el.style.height = 'auto';
  const max = 200;
  const next = Math.min(Math.max(el.scrollHeight || 0, 52), max);
  el.style.height = `${next}px`;
  el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
}

// ---------- Mode tabs ----------

function setMode(mode, { focus = false } = {}) {
  if (!['text', 'file', 'voice'].includes(mode)) mode = 'text';
  if (mode !== 'voice' && isRecording()) stopRecording();
  state.mode = mode;
  for (const tab of document.querySelectorAll('.mode-tab')) {
    const selected = tab.dataset.mode === mode;
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
    tab.classList.toggle('is-active', selected);
    if (selected && focus) tab.focus();
  }
  for (const panel of document.querySelectorAll('.mode-panel')) {
    panel.hidden = panel.dataset.panel !== mode;
  }
  if (mode === 'text') requestAnimationFrame(() => autoGrowTextarea());
}

function bindModeTabs() {
  const tabs = Array.from(document.querySelectorAll('.mode-tab'));
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      if (state.busy) return;
      if (tab.dataset.mode !== state.mode) showError('');
      setMode(tab.dataset.mode);
    });
    tab.addEventListener('keydown', (event) => {
      if (state.busy) return;
      const key = event.key;
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(key)) return;
      const current = tabs.indexOf(tab);
      let next = current;
      if (key === 'ArrowRight') next = (current + 1) % tabs.length;
      else if (key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
      else if (key === 'Home') next = 0;
      else if (key === 'End') next = tabs.length - 1;
      event.preventDefault();
      if (tabs[next].dataset.mode !== state.mode) showError('');
      setMode(tabs[next].dataset.mode, { focus: true });
    });
  }
}

// ---------- File helpers ----------

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) {
    const kb = n / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function fileExt(name) {
  const parts = String(name || '').toLowerCase().split('.');
  return parts.length > 1 ? parts.pop() : '';
}

function fileKind(file) {
  const type = baseMime(file?.type);
  const ext = fileExt(file?.name);
  if (DOC_MIMES.has(type)) return type === 'application/pdf' ? 'pdf' : 'image';
  if (type.startsWith('audio/')) return 'voice';
  if (type.startsWith('image/') || type.startsWith('video/')) return 'unsupported';
  if (DOC_EXTS.has(ext)) return ext === 'pdf' ? 'pdf' : 'image';
  if (AUDIO_EXTS.has(ext)) return 'voice';
  return 'unsupported';
}

function baseMime(mime) {
  return String(mime || '').split(';')[0].trim().toLowerCase();
}

function validateDocFile(file) {
  const name = file.name || 'That file';
  const kind = fileKind(file);
  if (kind !== 'image' && kind !== 'pdf') {
    return `"${name}" isn't a photo or PDF we can read. Use a PNG, JPEG, TIFF or PDF file.`;
  }
  if (file.size === 0) return `"${name}" looks empty (0 bytes). Pick another file.`;
  if (file.size > MAX_FILE_BYTES) {
    return `"${name}" is ${formatBytes(file.size)} — the limit is 10 MB. Try a smaller photo or PDF.`;
  }
  return '';
}

function validateAudioFile(file) {
  const name = file.name || 'That audio file';
  if (fileKind(file) !== 'voice') {
    return `"${name}" doesn't look like an audio file. Use WAV, MP3, M4A, WebM or OGG.`;
  }
  if (file.size === 0) return `"${name}" looks empty (0 bytes). Pick another file.`;
  if (file.size > MAX_FILE_BYTES) {
    return `"${name}" is ${formatBytes(file.size)} — audio uploads can be up to 10 MB. Try a shorter clip.`;
  }
  return '';
}

// ---------- Photo / PDF selection ----------

function setFileSelection(file) {
  clearFileSelection();
  const isImage = fileKind(file) === 'image';
  let url = '';
  if (isImage) {
    try {
      url = URL.createObjectURL(file);
    } catch {
      url = '';
    }
  }
  state.file = { file, url, isImage };
  renderFileSelection();
}

function clearFileSelection() {
  if (state.file?.url) {
    try {
      URL.revokeObjectURL(state.file.url);
    } catch {
      // ignore
    }
  }
  state.file = null;
  renderFileSelection();
}

function renderFileSelection() {
  const selection = $('file-selection');
  const entry = state.file;
  if (!selection) return;
  if (!entry) {
    selection.hidden = true;
    $('file-thumb').replaceChildren();
    $('file-name').textContent = '';
    $('file-meta').textContent = '';
    return;
  }
  const { file } = entry;
  const kind = fileKind(file);
  const thumb = $('file-thumb');
  if (entry.url) {
    thumb.replaceChildren(h('img', { src: entry.url, alt: '' }));
  } else {
    thumb.replaceChildren(icon(kind === 'pdf' ? 'doc' : 'image', 22));
  }
  $('file-name').textContent = file.name || 'Selected document';
  $('file-meta').textContent = `${kind === 'pdf' ? 'PDF' : 'Photo'} · ${formatBytes(file.size)}`;
  $('file-remove').setAttribute('aria-label', `Remove ${file.name || 'selected file'}`);
  selection.hidden = false;
}

function handleDocFile(file) {
  showError('');
  const problem = validateDocFile(file);
  if (problem) {
    $('file-input').value = '';
    showError(problem);
    return;
  }
  setFileSelection(file);
}

function removeFileSelection() {
  if (state.busy) return;
  clearFileSelection();
  $('file-input').value = '';
  showError('');
  $('file-input').focus();
}

// ---------- Voice: recording + upload ----------

function formatClock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function isRecording() {
  const rec = state.recording;
  return Boolean(rec.recorder && rec.recorder.state && rec.recorder.state !== 'inactive');
}

function pickRecorderMime() {
  const canCheck = typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function';
  for (const type of RECORDER_MIMES) {
    if (!canCheck) return type;
    try {
      if (MediaRecorder.isTypeSupported(type)) return type;
    } catch {
      // try the next candidate
    }
  }
  return '';
}

function voiceFileForMime(mime) {
  const base = baseMime(mime);
  if (base === 'audio/mp4' || base === 'audio/m4a' || base === 'audio/x-m4a') {
    return { name: 'voice-note.m4a', type: base };
  }
  if (base === 'audio/ogg') return { name: 'voice-note.ogg', type: 'audio/ogg' };
  if (base === 'audio/mpeg') return { name: 'voice-note.mp3', type: 'audio/mpeg' };
  if (base === 'audio/wav' || base === 'audio/x-wav' || base === 'audio/wave') {
    return { name: 'voice-note.wav', type: 'audio/wav' };
  }
  if (base === 'audio/webm') return { name: 'voice-note.webm', type: 'audio/webm' };
  return { name: 'voice-note.webm', type: base.startsWith('audio/') ? base : 'audio/webm' };
}

function releaseStream(stream) {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) track.stop();
  } catch {
    // ignore
  }
}

function recordingErrorMessage(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'Microphone access is blocked. Allow microphone access in your browser and try again, or upload an audio file instead.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found on this device. Upload an audio file instead.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Your microphone is busy in another app. Close it and try again, or upload an audio file instead.';
  }
  return "Couldn't start the microphone. Check your browser's microphone settings, or upload an audio file instead.";
}

function updateRecorderUI() {
  const rec = state.recording;
  const recording = isRecording();
  const btn = $('record-btn');
  if (!btn) return;
  btn.setAttribute('aria-pressed', recording ? 'true' : 'false');
  btn.classList.toggle('is-recording', recording);
  $('recorder').classList.toggle('is-recording', recording);
  if (rec.starting) {
    $('record-btn-label').textContent = '…';
  } else {
    $('record-btn-label').textContent = recording ? tr('btnStop') : tr('btnRecord');
  }
  $('record-hint').textContent = recording
    ? `${tr('btnStop')} · 00:30`
    : tr('recHint');
  btn.disabled = state.busy || rec.starting || Boolean(state.voiceClip && !recording);
}

function renderRecorderTimer(seconds) {
  $('record-timer').textContent = `${formatClock(seconds)} / ${formatClock(MAX_VOICE_SECONDS)}`;
  const pct = Math.min(100, Math.max(0, (Number(seconds) / MAX_VOICE_SECONDS) * 100));
  $('record-bar').style.width = `${pct}%`;
}

function resetRecorderControls() {
  const rec = state.recording;
  if (rec.tickId) {
    clearInterval(rec.tickId);
    rec.tickId = null;
  }
  rec.recorder = null;
  rec.stream = null;
  rec.chunks = [];
  rec.requestedMime = '';
  rec.startedAt = 0;
  rec.elapsed = 0;
  rec.starting = false;
  rec.stopping = false;
  rec.discard = false;
  renderRecorderTimer(0);
  updateRecorderUI();
}

function cleanupRecorderStream() {
  const rec = state.recording;
  if (rec.tickId) {
    clearInterval(rec.tickId);
    rec.tickId = null;
  }
  releaseStream(rec.stream);
  rec.stream = null;
  rec.recorder = null;
  rec.chunks = [];
  rec.starting = false;
  rec.stopping = false;
}

function tickRecording() {
  const rec = state.recording;
  if (!rec.recorder || rec.stopping) return;
  const elapsed = Math.min(MAX_VOICE_SECONDS, (performance.now() - rec.startedAt) / 1000);
  renderRecorderTimer(elapsed);
  if (elapsed >= MAX_VOICE_SECONDS) stopRecording();
}

async function startRecording() {
  const rec = state.recording;
  if (rec.starting || isRecording() || state.busy) return;
  showError('');
  if (window.isSecureContext === false || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    showError('Voice recording needs a secure connection (HTTPS or localhost) and microphone support in this browser. Upload an audio file instead.');
    return;
  }
  if (typeof window.MediaRecorder === 'undefined') {
    showError("This browser can't record voice notes. Upload an audio file instead — WAV, MP3, M4A, WebM or OGG.");
    return;
  }
  clearVoiceClip();
  rec.starting = true;
  rec.discard = false;
  rec.stopping = false;
  rec.chunks = [];
  rec.elapsed = 0;
  updateRecorderUI();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    rec.starting = false;
    updateRecorderUI();
    showError(recordingErrorMessage(err));
    return;
  }
  rec.starting = false;
  if (state.mode !== 'voice' || state.busy || state.voiceClip) {
    releaseStream(stream);
    updateRecorderUI();
    return;
  }
  let recorder;
  let requested = '';
  try {
    requested = pickRecorderMime();
    recorder = requested ? new MediaRecorder(stream, { mimeType: requested }) : new MediaRecorder(stream);
  } catch {
    try {
      requested = '';
      recorder = new MediaRecorder(stream);
    } catch {
      releaseStream(stream);
      updateRecorderUI();
      showError("This browser couldn't start a voice recording. Upload an audio file instead.");
      return;
    }
  }
  rec.stream = stream;
  rec.recorder = recorder;
  rec.requestedMime = requested;
  rec.startedAt = performance.now();
  rec.elapsed = 0;
  rec.stopping = false;
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) rec.chunks.push(event.data);
  };
  recorder.onerror = () => {
    const discard = rec.discard;
    cleanupRecorderStream();
    rec.discard = false;
    renderRecorderTimer(0);
    updateRecorderUI();
    if (!discard) showError('The recording stopped unexpectedly. Try again, or upload an audio file instead.');
  };
  recorder.onstop = () => finalizeRecording();
  try {
    recorder.start(250);
  } catch {
    releaseStream(stream);
    cleanupRecorderStream();
    renderRecorderTimer(0);
    updateRecorderUI();
    showError("This browser couldn't start a voice recording. Upload an audio file instead.");
    return;
  }
  updateRecorderUI();
  renderRecorderTimer(0);
  rec.tickId = setInterval(tickRecording, 200);
}

function stopRecording(discard = false) {
  const rec = state.recording;
  if (rec.discard || discard) rec.discard = true;
  if (!rec.recorder) return;
  if (rec.stopping) return;
  rec.stopping = true;
  if (rec.tickId) {
    clearInterval(rec.tickId);
    rec.tickId = null;
  }
  const elapsed = Math.min(MAX_VOICE_SECONDS, (performance.now() - rec.startedAt) / 1000);
  rec.elapsed = elapsed;
  renderRecorderTimer(elapsed);
  try {
    if (rec.recorder.state !== 'inactive') rec.recorder.stop();
    else finalizeRecording();
  } catch {
    cleanupRecorderStream();
    rec.discard = false;
    renderRecorderTimer(0);
    updateRecorderUI();
  }
}

function finalizeRecording() {
  const rec = state.recording;
  const discard = rec.discard;
  const chunks = rec.chunks.slice();
  const elapsed = rec.elapsed || Math.min(MAX_VOICE_SECONDS, (performance.now() - rec.startedAt) / 1000);
  const mime = (rec.recorder && rec.recorder.mimeType) || rec.requestedMime || 'audio/webm';
  cleanupRecorderStream();
  rec.discard = false;
  if (discard) {
    renderRecorderTimer(0);
    updateRecorderUI();
    return;
  }
  const blob = chunks.length > 0 ? new Blob(chunks, { type: baseMime(mime) || 'audio/webm' }) : null;
  if (!blob || blob.size === 0) {
    renderRecorderTimer(0);
    updateRecorderUI();
    showError("That recording came back empty. Try again, or upload an audio file instead.");
    return;
  }
  renderRecorderTimer(0);
  const { name, type } = voiceFileForMime(mime);
  let file;
  try {
    file = new File([blob], name, { type });
  } catch {
    blob.name = name;
    file = blob;
  }
  let url = '';
  try {
    url = URL.createObjectURL(file);
  } catch {
    url = '';
  }
  setVoiceClip(file, { source: 'record', url, durationSec: Math.min(MAX_VOICE_SECONDS, elapsed) });
}

function probeDuration(url, clip) {
  let probe;
  try {
    probe = new Audio();
  } catch {
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    probe.onloadedmetadata = null;
    probe.onerror = null;
    try {
      probe.removeAttribute('src');
      probe.load();
    } catch {
      // ignore
    }
  };
  probe.preload = 'metadata';
  probe.onloadedmetadata = () => {
    if (done) return;
    const duration = Number(probe.duration);
    finish();
    if (state.voiceClip !== clip) return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    if (duration > MAX_VOICE_SECONDS + 0.5) {
      if (state.busy) return;
      clearVoiceClip();
      $('audio-input').value = '';
      showError(`That voice note is ${formatClock(duration)} — voice notes can be up to 30 seconds. Trim it or record a shorter one.`);
      return;
    }
    clip.durationSec = duration;
    if (state.voiceClip === clip) renderVoicePanel();
  };
  probe.onerror = () => finish();
  try {
    probe.src = url;
  } catch {
    finish();
  }
}

function setVoiceClip(file, { source = 'upload', url = '', durationSec = null } = {}) {
  clearVoiceClip();
  let clipUrl = url;
  if (!clipUrl) {
    try {
      clipUrl = URL.createObjectURL(file);
    } catch {
      clipUrl = '';
    }
  }
  const clip = { file, url: clipUrl, source, durationSec };
  state.voiceClip = clip;
  renderVoicePanel();
  if (durationSec === null && clipUrl) probeDuration(clipUrl, clip);
}

function clearVoiceClip() {
  const clip = state.voiceClip;
  state.voiceClip = null;
  const audio = $('voice-preview');
  if (audio) {
    try {
      audio.pause();
    } catch {
      // ignore
    }
    if (audio.getAttribute('src')) {
      audio.removeAttribute('src');
      try {
        audio.load();
      } catch {
        // ignore
      }
    }
  }
  if (clip?.url) {
    try {
      URL.revokeObjectURL(clip.url);
    } catch {
      // ignore
    }
  }
  renderVoicePanel();
}

function renderVoicePanel() {
  const clip = state.voiceClip;
  const hasClip = Boolean(clip);
  const row = $('recorder-row');
  if (!row) return;
  row.hidden = hasClip;
  $('rec-meter').hidden = hasClip;
  $('voice-preview-wrap').hidden = !hasClip;
  $('voice-rerecord-btn').hidden = !hasClip;
  if (hasClip) {
    const audio = $('voice-preview');
    if (audio.getAttribute('src') !== clip.url && clip.url) audio.src = clip.url;
    $('voice-preview-name').textContent = clip.file.name || 'voice-note.webm';
    const sourceLabel = clip.source === 'record' ? 'Recorded' : clip.source === 'sample' ? 'Sample' : 'Uploaded';
    const duration = clip.durationSec ? formatClock(clip.durationSec) : '';
    $('voice-preview-meta').textContent = [sourceLabel, duration, formatBytes(clip.file.size)].filter(Boolean).join(' · ');
  }
  updateRecorderUI();
}

function cancelRecording() {
  const rec = state.recording;
  if (!rec.recorder) return;
  rec.discard = true;
  stopRecording(true);
}

function handleAudioFile(file) {
  showError('');
  const problem = validateAudioFile(file);
  if (problem) {
    $('audio-input').value = '';
    showError(problem);
    return;
  }
  if (isRecording()) cancelRecording();
  $('audio-input').value = '';
  setVoiceClip(file, { source: 'upload' });
}

function clearVoiceCapture() {
  if (isRecording()) cancelRecording();
  $('audio-input').value = '';
  clearVoiceClip();
  resetRecorderControls();
}

// ---------- Drag and drop ----------

function hasDraggedFiles(event) {
  const types = event.dataTransfer && event.dataTransfer.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}

function bindDragAndDrop() {
  const card = $('capture-card');
  const overlay = $('drag-overlay');
  let depth = 0;
  const showDrag = (show) => {
    card.classList.toggle('is-dragging', show);
    overlay.hidden = !show;
  };
  const resetDrag = () => {
    depth = 0;
    showDrag(false);
  };
  card.addEventListener('dragenter', (event) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    if (state.busy) return;
    depth += 1;
    showDrag(true);
  });
  card.addEventListener('dragover', (event) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = state.busy ? 'none' : 'copy';
  });
  card.addEventListener('dragleave', (event) => {
    if (!hasDraggedFiles(event)) return;
    if (event.relatedTarget && card.contains(event.relatedTarget)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) showDrag(false);
  });
  card.addEventListener('drop', (event) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    resetDrag();
    if (state.busy) return;
    const file = event.dataTransfer?.files?.[0];
    if (file) handleDroppedFile(file);
  });
  window.addEventListener('dragover', (event) => {
    if (hasDraggedFiles(event)) event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    if (hasDraggedFiles(event)) {
      event.preventDefault();
      resetDrag();
    }
  });
  window.addEventListener('dragend', resetDrag);
}

function handleDroppedFile(file) {
  showError('');
  const kind = fileKind(file);
  if (kind === 'voice') {
    setMode('voice');
    handleAudioFile(file);
  } else if (kind === 'image' || kind === 'pdf') {
    setMode('file');
    handleDocFile(file);
  } else {
    showError(`"${file.name || 'That file'}" isn't a photo, PDF or audio file. Use PNG, JPEG, TIFF, PDF or an audio clip.`);
  }
}

// ---------- Samples ----------

function kindIcon(kind) {
  if (kind === 'image') return 'image';
  if (kind === 'pdf') return 'doc';
  if (kind === 'voice') return 'voice';
  return 'text';
}

function normalizeSampleKind(sample) {
  const kind = sample?.kind;
  if (kind === 'image' || kind === 'pdf' || kind === 'voice') return kind;
  return 'text';
}

function localizedSampleLabel(sample) {
  if (sample?.id === 'electricity-bill') return tr('sampleElectricity');
  if (sample?.id === 'lic-renewal') return tr('sampleLic');
  if (sample?.id === 'landlord-tap') return tr('sampleLandlord');
  return sample?.label || sample?.id || '';
}

function sampleSubLabel(sample) {
  const kind = sample?._kind;
  if (kind === 'image') return tr('sampleElectricitySub');
  if (kind === 'pdf') return tr('sampleElectricitySub');
  if (kind === 'voice') return tr('sampleLicSub');
  return tr('sampleLandlordSub');
}

function renderSamples(samples) {
  const container = $('samples');
  const list = (Array.isArray(samples) ? samples : []).filter((sample) => sample && typeof sample === 'object');
  state.samples = list.map((sample, index) => {
    const baseLabel = localizedSampleLabel(sample) || `Sample ${index + 1}`;
    return {
      ...sample,
      _key: `sample-${index}`,
      _kind: normalizeSampleKind(sample),
      _label: baseLabel,
    };
  });
  container.replaceChildren(
    ...state.samples.map((sample) =>
      h(
        'button',
        {
          type: 'button',
          class: 'chip chip-sample',
          'data-sample-key': sample._key,
          'data-sample-id': sample.id ?? '',
          'data-sample-kind': sample._kind,
          'data-sample-label': sample._label,
          title: sample.note || sample._label,
          onclick: (event) => {
            void runSample(sample, event.currentTarget);
          },
        },
        h('span', { class: 'chip-icon', 'aria-hidden': 'true' }, icon(kindIcon(sample._kind), 15)),
        h(
          'span',
          { class: 'chip-text' },
          h('span', { class: 'chip-label', text: sample._label }),
          h('span', { class: 'chip-sub', text: sampleSubLabel(sample) }),
        ),
      ),
    ),
  );
  updateSampleButtons();
}

function updateSampleButtons() {
  const container = $('samples');
  if (!container) return;
  for (const btn of container.querySelectorAll('.chip-sample')) {
    const busyHere = state.busy && btn.dataset.sampleKey === state.activeSampleId;
    const label = btn.querySelector('.chip-label');
    if (label) {
      const original = btn.dataset.sampleLabel || '';
      if (busyHere) label.textContent = state.sampleStage === 'loading' ? tr('sampleLoading') : tr('btnPlanning');
      else label.textContent = original;
    }
    btn.classList.toggle('is-busy', busyHere);
    btn.disabled = state.busy;
    btn.setAttribute('aria-busy', busyHere ? 'true' : 'false');
  }
}

async function runSample(sample, button) {
  if (state.busy) return;
  showError('');
  const kind = normalizeSampleKind(sample);

  if (kind === 'text') {
    const text = typeof sample.text === 'string' ? sample.text : '';
    if (!text.trim()) {
      showError("This sample doesn't have any text yet. Pick another one.");
      return;
    }
    setMode('text');
    $('input-text').value = text;
    updateCharCount();
    autoGrowTextarea();
    state.activeSampleId = sample._key;
    state.sampleStage = 'planning';
    updateSampleButtons();
    await submitCapture({ mode: 'text', text: text.trim() });
    return;
  }

  const targetMode = kind === 'voice' ? 'voice' : 'file';
  closeStream();
  state.currentTaskId = null;
  state.activeSampleId = sample._key;
  state.sampleStage = 'loading';
  resetStepper();
  hideThinking();
  showConversationView();
  renderPendingUserMessage({ mode: targetMode, sampleKind: kind, sampleLabel: sample._label });
  $('task-panel').hidden = true;
  $('task-panel').replaceChildren();
  setProgressStatus('Loading sample…');
  $('progress').hidden = false;
  setBusy(true);
  revealStage($('progress'));

  try {
    const assetUrl = typeof sample.assetUrl === 'string' ? sample.assetUrl : '';
    if (!assetUrl) throw new Error("This sample is missing its file on the server. Pick another one.");
    let response;
    try {
      response = await fetch(assetUrl, { headers: { accept: '*/*' } });
    } catch {
      throw new Error("Couldn't load the sample file. Check your connection and try again.");
    }
    if (!response.ok) throw new Error(`Couldn't load the sample file (error ${response.status}). Try again in a moment.`);
    const blob = await response.blob();
    const isVoice = kind === 'voice';
    const filename = sample.filename || (isVoice ? 'sample.wav' : 'sample.png');
    const mimeType = sample.mimeType || blob.type || (isVoice ? 'audio/wav' : 'image/png');
    let file;
    try {
      file = new File([blob], filename, { type: mimeType });
    } catch {
      file = blob;
      file.name = filename;
    }
    if (isVoice) {
      const problem = validateAudioFile(file);
      if (problem) throw new Error(problem);
      setMode('voice');
      setVoiceClip(file, { source: 'sample' });
    } else {
      const problem = validateDocFile(file);
      if (problem) throw new Error(problem);
      setMode('file');
      setFileSelection(file);
    }
    state.sampleStage = 'planning';
    updateSampleButtons();
    await submitCapture({ mode: targetMode, file }, { alreadyBusy: true });
  } catch (err) {
    setBusy(false);
    $('progress').hidden = true;
    setProgressStatus('');
    showError(friendlyError(err));
  }
}

// ---------- Progress + SSE ----------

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

function setProgressStatus(message) {
  const el = $('progress-status');
  if (!el) return;
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = text;
  el.hidden = false;
}

function prefersReducedMotion() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function isCompactLayout() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1039px)').matches;
}

// Keep the conversation in view as a run starts or finishes.
function revealStage(target, { ifNeeded = false } = {}) {
  if (!target || target.hidden) return;
  const scroller = $('chat-scroll');
  if (!scroller) return;
  if (target.id === 'task-panel') {
    scrollChatToTop(true);
    return;
  }
  if (target.id === 'progress') {
    scrollChatToBottom(true);
    return;
  }
  if (ifNeeded) {
    const rect = target.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    if (rect.top >= view.top && rect.bottom <= view.bottom - 120) return;
  }
  requestAnimationFrame(() => {
    target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
  });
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
  stopDubPolling();
}

// ---------- Chat shell ----------

function scrollChatToTop(smooth = true) {
  const scroller = $('chat-scroll');
  if (!scroller) return;
  const behavior = smooth && !prefersReducedMotion() ? 'smooth' : 'auto';
  requestAnimationFrame(() => scroller.scrollTo({ top: 0, behavior }));
}

function scrollChatToBottom(smooth = true) {
  const scroller = $('chat-scroll');
  if (!scroller) return;
  const behavior = smooth && !prefersReducedMotion() ? 'smooth' : 'auto';
  requestAnimationFrame(() => scroller.scrollTo({ top: scroller.scrollHeight, behavior }));
}

function setTopbarTitle(text) {
  const el = $('chat-topbar-title');
  if (el) el.textContent = text || 'Smaran';
}

function showThinking() {
  const el = $('assistant-thinking');
  if (el) el.hidden = false;
}

function hideThinking() {
  const el = $('assistant-thinking');
  if (el) el.hidden = true;
}

function showConversationView() {
  const welcome = $('welcome');
  const conversation = $('conversation');
  if (welcome) welcome.hidden = true;
  if (conversation) conversation.hidden = false;
}

function showWelcomeView() {
  const welcome = $('welcome');
  const conversation = $('conversation');
  if (welcome) welcome.hidden = false;
  if (conversation) conversation.hidden = true;
}

function userBubbleShell(...children) {
  return h('div', { class: 'user-bubble' }, ...children);
}

function attachmentBubble({ kind, label, filename, text, lang }) {
  const isVoice = kind === 'voice';
  const iconName = isVoice ? 'voice' : kind === 'pdf' ? 'doc' : 'image';
  const attachment = h(
    'div',
    { class: 'user-attachment' },
    h('span', { class: 'user-attachment-icon', 'aria-hidden': 'true' }, icon(iconName, 15)),
    h(
      'span',
      { class: 'user-attachment-copy' },
      h('span', { class: 'user-attachment-label', text: label }),
      filename ? h('span', { class: 'user-attachment-file', text: filename }) : null,
    ),
  );
  const body = text ? h('p', { class: 'user-text', text, lang: lang || null }) : null;
  return userBubbleShell(attachment, body);
}

function renderPendingUserMessage(request) {
  const host = $('user-message');
  if (!host) return;
  let bubble = null;
  if (request?.mode === 'text') {
    bubble = userBubbleShell(h('p', { class: 'user-text', text: request.text || '' }));
  } else if (request?.mode === 'task') {
    bubble = userBubbleShell(h('p', { class: 'user-text', text: request.label || '' }));
  } else if (request) {
    const isVoice = request.mode === 'voice' || request.sampleKind === 'voice';
    const file = request.file || null;
    const filename = file?.name || request.sampleLabel || '';
    const isPdf = /pdf/i.test(file?.type || '') || /\.pdf$/i.test(filename) || request.sampleKind === 'pdf';
    const kind = isVoice ? 'voice' : isPdf ? 'pdf' : 'image';
    const label = isVoice
      ? tr('sourceVoiceBadge')
      : isPdf
        ? tr('sourceDocPdf')
        : tr('sourceDocPhoto');
    bubble = attachmentBubble({ kind, label, filename });
  }
  if (!bubble) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.replaceChildren(bubble);
  host.hidden = false;
}

function renderUserMessageFromDetail(detail) {
  const host = $('user-message');
  const input = detail?.input;
  if (!host || !input) return;
  const rawKind = input.kind;
  const kind = rawKind === 'photo' ? 'image' : rawKind;
  const fallbackTitle = detail?.task?.title || '';
  if (kind === 'text') {
    const text = (typeof input.rawText === 'string' && input.rawText.trim()) || fallbackTitle;
    host.replaceChildren(userBubbleShell(h('p', { class: 'user-text', text })));
  } else if (kind === 'voice') {
    const transcript = typeof input.transcript === 'string' ? input.transcript.trim() : '';
    host.replaceChildren(
      attachmentBubble({
        kind: 'voice',
        label: tr('sourceVoiceBadge'),
        filename: '',
        text: transcript || fallbackTitle,
        lang: input.language || null,
      }),
    );
  } else {
    const extraction = input.extraction && typeof input.extraction === 'object' ? input.extraction : null;
    const fields = extraction && extraction.fields && typeof extraction.fields === 'object' ? extraction.fields : {};
    const summary = typeof fields.summary === 'string' && fields.summary.trim() ? fields.summary.trim() : '';
    const parts = [];
    if (!summary) {
      if (detail?.task?.vendor) parts.push(detail.task.vendor);
      if (detail?.task?.amountRupees) parts.push(formatAmount(detail.task.amountRupees));
    }
    host.replaceChildren(
      attachmentBubble({
        kind: kind === 'pdf' ? 'pdf' : 'image',
        label: kind === 'pdf' ? tr('sourceDocPdf') : tr('sourceDocPhoto'),
        filename: '',
        text: summary || parts.join(' · ') || fallbackTitle,
      }),
    );
  }
  host.hidden = false;
  showConversationView();
}

function sidebarIsMobile() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 900px)').matches;
}

function sidebarIsOpen() {
  const sidebar = $('sidebar');
  if (!sidebar) return false;
  if (sidebarIsMobile()) return sidebar.classList.contains('is-open');
  return !$('app-shell')?.classList.contains('sidebar-collapsed');
}

function setSidebarOpen(open, { focus = false } = {}) {
  const shell = $('app-shell');
  const sidebar = $('sidebar');
  const overlay = $('sidebar-overlay');
  const toggle = $('sidebar-toggle');
  if (sidebarIsMobile()) {
    if (sidebar) sidebar.classList.toggle('is-open', open);
    if (overlay) overlay.hidden = !open;
    document.body.classList.toggle('sidebar-open', open);
  } else {
    if (sidebar) sidebar.classList.remove('is-open');
    if (overlay) overlay.hidden = true;
    document.body.classList.remove('sidebar-open');
    if (shell) shell.classList.toggle('sidebar-collapsed', !open);
  }
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open && focus && sidebar) {
    const first = sidebar.querySelector('#new-chat-btn');
    if (first) first.focus({ preventScroll: true });
  }
}

function closeSidebarOnMobile() {
  if (sidebarIsMobile() && sidebarIsOpen()) setSidebarOpen(false);
}

function bindSidebar() {
  const toggle = $('sidebar-toggle');
  if (toggle) toggle.addEventListener('click', () => setSidebarOpen(!sidebarIsOpen()));
  const close = $('sidebar-close');
  if (close) close.addEventListener('click', () => setSidebarOpen(false, { focus: true }));
  const overlay = $('sidebar-overlay');
  if (overlay) overlay.addEventListener('click', () => setSidebarOpen(false));
  const newChatBtn = $('new-chat-btn');
  if (newChatBtn) newChatBtn.addEventListener('click', () => newChat());
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && sidebarIsMobile() && sidebarIsOpen()) setSidebarOpen(false);
  });
  window.addEventListener('resize', () => {
    const shell = $('app-shell');
    const sidebar = $('sidebar');
    const overlay = $('sidebar-overlay');
    const toggleBtn = $('sidebar-toggle');
    if (!sidebarIsMobile()) {
      sidebar?.classList.remove('is-open');
      if (overlay) overlay.hidden = true;
      document.body.classList.remove('sidebar-open');
      const open = !shell?.classList.contains('sidebar-collapsed');
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    } else {
      shell?.classList.remove('sidebar-collapsed');
      const open = Boolean(sidebar?.classList.contains('is-open'));
      if (overlay) overlay.hidden = !open;
      document.body.classList.toggle('sidebar-open', open);
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
  });
}

function newChat() {
  closeStream();
  if (isRecording()) cancelRecording();
  state.currentTaskId = null;
  state.originalDetail = null;
  state.detail = null;
  state.translating = false;
  state.translateSeq += 1;
  state.activeSampleId = null;
  state.sampleStage = null;
  setBusy(false);
  showError('');
  resetStepper();
  setProgressStatus('');
  hideThinking();
  const progress = $('progress');
  if (progress) progress.hidden = true;
  const panel = $('task-panel');
  if (panel) {
    panel.hidden = true;
    panel.replaceChildren();
  }
  const host = $('user-message');
  if (host) {
    host.hidden = true;
    host.replaceChildren();
  }
  const input = $('input-text');
  if (input) input.value = '';
  updateCharCount();
  clearFileSelection();
  const fileInput = $('file-input');
  if (fileInput) fileInput.value = '';
  clearVoiceCapture();
  setMode('text');
  autoGrowTextarea();
  showWelcomeView();
  setTopbarTitle('Smaran');
  const scroller = $('chat-scroll');
  if (scroller) scroller.scrollTo({ top: 0, behavior: 'auto' });
  closeSidebarOnMobile();
  void refreshRecent();
  if (input && !sidebarIsMobile()) input.focus({ preventScroll: true });
}

function openTaskFromSidebar(task) {
  if (!task || !task.id) return;
  closeStream();
  if (isRecording()) cancelRecording();
  state.currentTaskId = task.id;
  state.originalDetail = null;
  state.detail = null;
  state.translating = false;
  state.translateSeq += 1;
  state.activeSampleId = null;
  state.sampleStage = null;
  setBusy(false);
  showError('');
  resetStepper();
  setProgressStatus('');
  hideThinking();
  const progress = $('progress');
  if (progress) progress.hidden = true;
  const panel = $('task-panel');
  if (panel) {
    panel.hidden = true;
    panel.replaceChildren();
  }
  showConversationView();
  renderPendingUserMessage({ mode: 'task', label: task.title || '' });
  setTopbarTitle(task.title || 'Smaran');
  showThinking();
  closeSidebarOnMobile();
  scrollChatToTop(false);
  void refreshRecent();
  void loadTask(task.id);
}

function failureMessage(payload) {
  const raw = payload?.error;
  if (typeof raw === 'string' && raw.trim()) return raw;
  if (raw && typeof raw === 'object' && typeof raw.message === 'string') {
    return raw.hint ? `${raw.message} ${raw.hint}` : raw.message;
  }
  if (typeof payload?.message === 'string' && payload.message.trim()) return payload.message;
  return 'Planning failed. Try again.';
}

function handleJobEvent(event, taskId) {
  if (!event || typeof event !== 'object') return;
  if (event.type === 'progress') {
    const message = event.payload?.message;
    if (typeof message === 'string') setProgressStatus(message);
    return;
  }
  if (event.type === 'degraded' || event.type === 'status') return;
  if (event.type === 'stage') {
    const { stage } = event.payload || {};
    if (STAGES.includes(stage)) markStage(stage);
    if (stage === 'ready') {
      setProgressStatus('');
      closeStream();
      void loadTask(taskId).finally(() => setBusy(false));
    } else if (stage === 'failed') {
      setProgressStatus('');
      closeStream();
      $('progress').hidden = true;
      hideThinking();
      setBusy(false);
      showError(failureMessage(event.payload));
    }
  }
}

function scheduleTaskFallback(taskId, delay) {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(() => {
    state.pollTimer = null;
    if (state.currentTaskId !== taskId) return;
    void loadTask(taskId).finally(() => setBusy(false));
  }, delay);
}

function startEvents(jobId, taskId) {
  closeStream();
  const source = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);
  state.source = source;
  let ended = false;
  let settled = false;
  source.onmessage = (message) => {
    let event;
    try {
      event = JSON.parse(message.data);
    } catch {
      return;
    }
    if (event?.type === 'stage' && (event.payload?.stage === 'ready' || event.payload?.stage === 'failed')) {
      settled = true;
    }
    handleJobEvent(event, taskId);
  };
  source.addEventListener('end', () => {
    ended = true;
    if (state.source === source) {
      source.close();
      state.source = null;
    }
    if (!settled && state.currentTaskId === taskId) {
      scheduleTaskFallback(taskId, 300);
    }
  });
  source.onerror = () => {
    if (state.source !== source) return;
    source.close();
    state.source = null;
    if (!ended && state.currentTaskId === taskId) {
      scheduleTaskFallback(taskId, 800);
    }
  };
}

// ---------- Submit flow ----------

async function submitCapture(request, { alreadyBusy = false } = {}) {
  const { mode } = request;
  if (state.busy && !alreadyBusy) return;
  showError('');
  closeStream();
  state.currentTaskId = null;
  state.originalDetail = null;
  state.detail = null;
  state.translating = false;
  state.translateSeq += 1;
  state.submitMode = mode;
  resetStepper();
  hideThinking();
  showConversationView();
  renderPendingUserMessage(request);
  $('task-panel').hidden = true;
  $('task-panel').replaceChildren();
  setProgressStatus(mode === 'file' ? 'Uploading your document…' : mode === 'voice' ? 'Uploading your voice note…' : '');
  $('progress').hidden = false;
  setBusy(true);
  scrollChatToBottom();
  revealStage($('progress'));

  try {
    const options = { method: 'POST' };
    if (mode === 'text') {
      options.headers = { 'content-type': 'application/json' };
      const payload = { text: request.text };
      if (state.lang && state.lang !== 'en-IN') payload.language = state.lang;
      options.body = JSON.stringify(payload);
    } else {
      const form = new FormData();
      form.append('file', request.file);
      if (state.lang && state.lang !== 'en-IN') form.append('language', state.lang);
      options.body = form;
    }
    const result = await api('/api/inputs', options);
    if (!result || !result.taskId || !result.jobId) {
      throw new Error('The server accepted the request but sent back an unexpected reply. Try again.');
    }
    state.currentTaskId = result.taskId;
    setProgressStatus('');
    if (mode === 'text') {
      const textInput = $('input-text');
      if (textInput) {
        textInput.value = '';
        updateCharCount();
        autoGrowTextarea();
      }
    }
    if (state.activeSampleId) {
      state.sampleStage = 'planning';
      updateSampleButtons();
    }
    // The server has the capture now — release local previews and object URLs.
    if (mode === 'file') {
      clearFileSelection();
      $('file-input').value = '';
    }
    if (mode === 'voice') {
      $('audio-input').value = '';
      clearVoiceClip();
    }
    startEvents(result.jobId, result.taskId);
  } catch (err) {
    setBusy(false);
    $('progress').hidden = true;
    setProgressStatus('');
    showError(friendlyError(err));
  }
}

async function submitFromMode(mode) {
  if (state.busy) return;
  showError('');

  if (mode === 'text') {
    const text = $('input-text').value.trim();
    if (!text) {
      showError('Write something first — even a few words.');
      $('input-text').focus();
      return;
    }
    state.activeSampleId = null;
    await submitCapture({ mode: 'text', text });
    return;
  }

  if (mode === 'file') {
    if (!state.file) {
      showError('Choose a photo or PDF first — or tap a sample below.');
      $('file-input').focus();
      return;
    }
    state.activeSampleId = null;
    await submitCapture({ mode: 'file', file: state.file.file });
    return;
  }

  if (mode === 'voice') {
    if (!state.voiceClip) {
      showError('Record a voice note or upload an audio file first — or tap a sample below.');
      const target = $('recorder-row').hidden ? $('audio-input') : $('record-btn');
      target.focus();
      return;
    }
    state.activeSampleId = null;
    await submitCapture({ mode: 'voice', file: state.voiceClip.file });
  }
}

// ---------- Task card ----------

function formatDeadline(task) {
  if (!task.deadlineIso) return tr('noDeadline');
  const date = new Date(task.deadlineIso);
  if (Number.isNaN(date.getTime())) return tr('noDeadline');
  const formatted = new Intl.DateTimeFormat(state.lang || 'en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  }).format(date);
  const source =
    task.deadlineSource === 'stated'
      ? tr('deadlineStated')
      : task.deadlineSource === 'suggested'
        ? tr('deadlineSuggested')
        : tr('deadlineDoc');
  return `${formatted} · ${source}`;
}

function formatIndianRupees(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return String(amount);
  return `₹${num.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function formatAmount(amountRupees) {
  return formatIndianRupees(amountRupees);
}

function formatShortDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(state.lang || 'en-IN', {
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'Asia/Kolkata',
    }).format(date);
  } catch {
    return '';
  }
}

function nudgeLanguageFor(task) {
  if (state.lang && state.lang !== 'en-IN') return normalizeLang(state.lang);
  return normalizeLang(task?.language || 'en-IN');
}

function iconSvg(path) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 18 18');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'btn-icon');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', path);
  svg.append(p);
  return svg;
}

function applyUpdatedDetail(updated) {
  state.originalDetail = updated;
  state.detail = updated;
  renderTask(updated);
  if (state.lang && state.lang !== 'en-IN' && normalizeLang(updated?.task?.language) !== state.lang) {
    void translateActiveTask(state.lang);
  }
  void refreshRecent();
}

function stopDubPolling() {
  for (const timer of state.dubPollTimers.values()) clearTimeout(timer);
  state.dubPollTimers.clear();
}

function dubRecordId(dub) {
  return (dub && (dub.id || dub.dubId)) || '';
}

function applyDubToDetail(detail, dub) {
  if (!detail || !detail.task) return detail;
  const id = dubRecordId(dub);
  if (!id) return detail;
  const list = Array.isArray(detail.dubs) ? detail.dubs : [];
  const index = list.findIndex((item) => dubRecordId(item) === id);
  const dubs =
    index >= 0 ? list.map((item, i) => (i === index ? { ...item, ...dub, id } : item)) : [...list, { ...dub, id }];
  return { ...detail, dubs };
}

function updateDubInDetails(dub) {
  if (!dubRecordId(dub)) return;
  const record = { ...dub, id: dubRecordId(dub) };
  state.detail = applyDubToDetail(state.detail, record);
  state.originalDetail = applyDubToDetail(state.originalDetail, record);
}

function ensureDubPolling(taskId, dubId) {
  if (!dubId || state.dubPollTimers.has(dubId)) return;
  const poll = async () => {
    state.dubPollTimers.delete(dubId);
    if (state.currentTaskId !== taskId) return;
    let nextDelay = 3000;
    try {
      const res = await api(`/api/dubs/${encodeURIComponent(dubId)}`);
      if (state.currentTaskId !== taskId) return;
      if (res && res.dubId) {
        const dub = { ...res, id: res.dubId };
        updateDubInDetails(dub);
        if (dub.status === 'processing') {
          state.dubPollTimers.set(dubId, setTimeout(poll, 3000));
        }
        if (state.detail) renderTask(state.detail);
        return;
      }
    } catch (err) {
      if (state.currentTaskId !== taskId) return;
      if (err && err.status === 404) return;
      nextDelay = 5000;
    }
    if (state.currentTaskId === taskId) {
      state.dubPollTimers.set(dubId, setTimeout(poll, nextDelay));
    }
  };
  state.dubPollTimers.set(dubId, setTimeout(poll, 2500));
}

function ensureProcessingDubPolls() {
  const taskId = state.currentTaskId;
  const detail = state.detail;
  if (!taskId || !detail?.task) return;
  const dubs = Array.isArray(detail.dubs) ? detail.dubs : [];
  for (const dub of dubs) {
    const id = dubRecordId(dub);
    if (id && dub.status === 'processing') ensureDubPolling(taskId, id);
  }
}

function dubTargetFor(task, latest, dubs) {
  const source = normalizeLang(latest?.language || 'en-IN');
  const saved = state.dubTargetByTask[task.id];
  if (saved && normalizeLang(saved) !== source) return normalizeLang(saved);
  const forNudge = dubs.filter((d) => d && d.nudgeId === latest.id);
  const latestDub = forNudge[forNudge.length - 1];
  if (latestDub && latestDub.targetLanguage && normalizeLang(latestDub.targetLanguage) !== source) {
    return normalizeLang(latestDub.targetLanguage);
  }
  return source === 'en-IN' ? 'hi-IN' : 'en-IN';
}

function buildTriageStrip(triage) {
  if (!triage || typeof triage !== 'object') return null;
  const priority = ['now', 'today', 'this_week', 'later'].includes(triage.priority) ? triage.priority : 'today';
  const priorityKey = {
    now: 'triagePriorityNow',
    today: 'triagePriorityToday',
    this_week: 'triagePriorityThisWeek',
    later: 'triagePriorityLater',
  }[priority];
  const chips = [
    h('span', { class: `triage-chip is-${priority.replace('_', '-')}`, text: tr(priorityKey) }),
  ];
  if (triage.quickWin === true) {
    chips.push(h('span', { class: 'triage-chip is-quick', text: tr('triageQuickWin') }));
  }
  const risk = Number(triage.putoffRisk);
  if (Number.isFinite(risk)) {
    const riskKey = risk >= 0.67 ? 'triageRiskHigh' : risk >= 0.34 ? 'triageRiskMedium' : 'triageRiskLow';
    const riskClass = risk >= 0.67 ? 'is-high' : risk >= 0.34 ? 'is-medium' : 'is-low';
    chips.push(h('span', { class: `triage-chip ${riskClass}`, text: tr(riskKey) }));
  }
  return h(
    'div',
    { class: 'triage-strip', role: 'note', 'aria-label': tr('triageTitle') },
    h('span', { class: 'triage-title', text: tr('triageTitle') }),
    h('div', { class: 'triage-chips' }, ...chips),
  );
}

function buildDubPanel(detail, task, latest) {
  const dubs = Array.isArray(detail?.dubs) ? detail.dubs : [];
  const source = normalizeLang(latest.language);
  const target = dubTargetFor(task, latest, dubs);
  const configured = Boolean(state.config?.products);
  const dubbingOn = configured ? Boolean(state.config.products.dubbing) : true;
  const languageOptions = SUPPORTED_LANGS.filter((lang) => normalizeLang(lang.code) !== source);
  const related = dubs
    .filter((d) => d && d.nudgeId === latest.id && d.targetLanguage === target)
    .slice(-1)[0];
  const relatedId = related ? dubRecordId(related) : '';
  const errorText = state.dubErrorByTask[task.id] || '';

  const nodes = [
    h(
      'div',
      { class: 'dub-head' },
      h('span', { class: 'dub-title', text: tr('dubTitle') }),
      h('span', { class: 'dub-hint', text: tr('dubHint') }),
    ),
  ];

  if (!dubbingOn) {
    nodes.push(h('p', { class: 'dub-unavailable', text: tr('dubUnavailable') }));
    return h('div', { class: 'dub-panel' }, ...nodes);
  }

  const select = h(
    'select',
    {
      class: 'dub-select',
      id: `dub-lang-${task.id}`,
      'aria-label': tr('dubLanguageLabel'),
    },
    ...languageOptions.map((lang) => h('option', { value: lang.code, text: lang.native, title: lang.english })),
  );
  select.value = target;
  select.addEventListener('change', () => {
    state.dubTargetByTask[task.id] = select.value;
    delete state.dubErrorByTask[task.id];
    if (state.detail) renderTask(state.detail);
  });

  const dubBtn = h('button', {
    type: 'button',
    class: 'ghost dub-btn',
    text: tr('btnDub'),
  });
  dubBtn.addEventListener('click', async () => {
    if (dubBtn.disabled) return;
    const chosen = select.value;
    if (!chosen || normalizeLang(chosen) === source) {
      state.dubErrorByTask[task.id] = tr('dubSameLanguage');
      if (state.detail) renderTask(state.detail);
      return;
    }
    dubBtn.disabled = true;
    dubBtn.textContent = tr('btnDubbing');
    delete state.dubErrorByTask[task.id];
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/dubs`, {
        method: 'POST',
        body: JSON.stringify({ targetLanguage: chosen, sourceLanguage: latest.language }),
      });
      if (state.currentTaskId !== task.id) return;
      if (res && res.dubId) updateDubInDetails({ ...res, id: res.dubId });
      if (state.detail) renderTask(state.detail);
    } catch (err) {
      if (state.currentTaskId !== task.id) return;
      dubBtn.disabled = false;
      dubBtn.textContent = tr('btnDub');
      const message =
        err && err.status === 503
          ? tr('dubUnavailable')
          : err && err.status === 400
            ? `${err.message || tr('dubSameLanguage')}`
            : friendlyError(err);
      state.dubErrorByTask[task.id] = message;
      if (state.detail) renderTask(state.detail);
    }
  });

  nodes.push(
    h(
      'div',
      { class: 'dub-controls' },
      h('label', { class: 'dub-lang-label', for: `dub-lang-${task.id}`, text: tr('dubLanguageLabel') }),
      select,
      dubBtn,
    ),
  );

  if (related) {
    if (related.status === 'processing') {
      const progress = Math.max(0, Math.min(100, Math.round(Number(related.progress) || 0)));
      nodes.push(
        h(
          'div',
          { class: 'dub-status', role: 'status', 'aria-live': 'polite' },
          h('span', { class: 'dub-status-text', text: tr('dubProcessing') }),
          progress > 0 ? h('span', { class: 'dub-progress', text: `${progress}%` }) : null,
          h(
            'span',
            { class: 'dub-bar', 'aria-hidden': 'true' },
            h('span', { class: 'dub-bar-fill', style: `width:${Math.max(6, progress)}%` }),
          ),
        ),
      );
    } else if (related.status === 'completed' && relatedId) {
      const audioUrl = `/api/dubs/${encodeURIComponent(relatedId)}/audio`;
      nodes.push(
        h(
          'div',
          { class: 'dub-result' },
          h('audio', { class: 'nudge-audio dub-audio', controls: true, preload: 'metadata', src: audioUrl }),
          h(
            'a',
            {
              class: 'ghost action-link',
              href: audioUrl,
              download: `smaran-dub-${related.targetLanguage || target}.wav`,
            },
            tr('dubDownload'),
          ),
        ),
      );
    } else if (related.status === 'failed') {
      nodes.push(h('p', { class: 'dub-failed', role: 'alert', text: tr('dubFailed') }));
    }
  }

  if (errorText) {
    nodes.push(h('p', { class: 'inline-error', role: 'alert', text: errorText }));
  }

  return h('div', { class: 'dub-panel' }, ...nodes);
}

function buildNudgePanel(detail, task) {
  const nudges = Array.isArray(detail?.nudges) ? detail.nudges : [];
  const nudgeLang = nudgeLanguageFor(task);
  const latest = [...nudges].reverse().find((n) => normalizeLang(n.language) === nudgeLang);
  const controls = [];
  if (latest) {
    const audioUrl = `/api/nudges/${encodeURIComponent(latest.id)}/audio`;
    controls.push(
      h('audio', { class: 'nudge-audio', controls: true, preload: 'metadata', src: audioUrl }),
      h(
        'a',
        {
          class: 'ghost action-link',
          href: audioUrl,
          download: `smaran-nudge-${latest.language || nudgeLang}.wav`,
        },
        tr('downloadNudge'),
      ),
    );
  } else {
    const btn = h('button', {
      type: 'button',
      class: 'ghost nudge-btn',
      text: tr('btnNudgeMe'),
      onclick: async () => {
        btn.disabled = true;
        btn.textContent = tr('btnNudging');
        try {
          const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/nudges`, {
            method: 'POST',
            body: JSON.stringify({ language: nudgeLang }),
          });
          if (state.currentTaskId !== task.id) return;
          const nudge = {
            id: res.nudgeId,
            taskId: res.taskId,
            language: res.language,
            speaker: res.speaker,
            script: res.script,
            createdAt: res.createdAt,
          };
          const addNudge = (d) =>
            d ? { ...d, nudges: [...(Array.isArray(d.nudges) ? d.nudges : []), nudge] } : d;
          const base = state.detail || detail;
          const next = addNudge(base);
          state.detail = next;
          if (state.originalDetail === base) state.originalDetail = next;
          else if (state.originalDetail) state.originalDetail = addNudge(state.originalDetail);
          renderTask(state.detail);
        } catch (err) {
          btn.disabled = false;
          btn.textContent = tr('btnNudgeMe');
          showError(err && err.status === 503 ? tr('nudgeUnavailable') : friendlyError(err));
        }
      },
    });
    controls.push(btn);
  }
  return h(
    'div',
    { class: 'nudge-panel' },
    h(
      'div',
      { class: 'nudge-info' },
      h('span', { class: 'nudge-title', text: tr('voiceNudgeTitle') }),
      h('span', { class: 'nudge-hint', text: tr('nudgeHint') }),
    ),
    h('div', { class: 'nudge-control' }, ...controls),
    latest ? buildDubPanel(detail, task, latest) : null,
  );
}

function buildCoworkPanel(detail, task) {
  if (!['ready', 'needs_clarification', 'snoozed', 'done'].includes(task.status)) return null;
  if (state.config?.products?.cowork !== true) return null;
  const taskId = task.id;
  const messages = Array.isArray(detail?.coworkMessages)
    ? detail.coworkMessages.filter((m) => m && typeof m.content === 'string' && m.content.trim())
    : [];
  const errorText = state.coworkErrorByTask[taskId] || '';
  const draft = state.coworkDraftByTask[taskId] || '';

  const input = h('textarea', {
    class: 'cowork-input',
    id: `cowork-input-${taskId}`,
    rows: '2',
    maxlength: '1000',
    placeholder: tr('coworkPlaceholder'),
    'aria-label': tr('coworkPlaceholder'),
  });
  input.value = draft;
  input.addEventListener('input', () => {
    state.coworkDraftByTask[taskId] = input.value;
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  const sendBtn = h('button', {
    type: 'submit',
    class: 'ghost cowork-send',
    text: tr('btnCoworkSend'),
  });

  const form = h('form', { class: 'cowork-form' }, input, sendBtn);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (sendBtn.disabled) return;
    const message = input.value.trim();
    if (!message) {
      input.focus();
      return;
    }
    state.coworkDraftByTask[taskId] = input.value;
    delete state.coworkErrorByTask[taskId];
    sendBtn.disabled = true;
    input.disabled = true;
    sendBtn.textContent = tr('coworkSending');
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/cowork`, {
        method: 'POST',
        body: JSON.stringify({ message }),
      });
      if (state.currentTaskId !== taskId) return;
      delete state.coworkDraftByTask[taskId];
      const nextMessages = Array.isArray(res?.messages) ? res.messages : [];
      const apply = (d) => (d && d.task ? { ...d, coworkMessages: nextMessages } : d);
      state.detail = apply(state.detail);
      state.originalDetail = apply(state.originalDetail);
      if (state.detail) renderTask(state.detail);
    } catch (err) {
      if (state.currentTaskId !== taskId) return;
      state.coworkErrorByTask[taskId] =
        err && err.status === 503 ? tr('coworkUnavailable') : friendlyError(err);
      if (state.detail) renderTask(state.detail);
    }
  });

  const bubbles = messages.map((m) => {
    const isUser = m.role === 'user';
    return h(
      'div',
      { class: isUser ? 'cowork-msg is-user' : 'cowork-msg is-coach' },
      h('span', { class: 'cowork-role', text: isUser ? tr('coworkYou') : tr('coworkCoach') }),
      h('div', { class: 'cowork-text', text: m.content }),
    );
  });

  return h(
    'section',
    { class: 'cowork-panel', 'aria-label': tr('coworkTitle') },
    h(
      'div',
      { class: 'cowork-head' },
      h('span', { class: 'cowork-title', text: tr('coworkTitle') }),
      h('span', { class: 'cowork-hint', text: tr('coworkHint') }),
    ),
    bubbles.length > 0 ? h('div', { class: 'cowork-messages' }, ...bubbles) : null,
    errorText ? h('p', { class: 'inline-error', role: 'alert', text: errorText }) : null,
    form,
  );
}

function buildCallPanel(detail, task) {
  if (!['ready', 'needs_clarification', 'snoozed', 'done'].includes(task.status)) return null;
  const taskId = task.id;
  const calls = Array.isArray(detail?.calls)
    ? detail.calls.filter((call) => call && typeof call === 'object')
    : [];
  const configured = state.config?.products?.calls === true;
  const head = h(
    'div',
    { class: 'call-head' },
    h('span', { class: 'call-title', text: tr('callTitle') }),
    h('span', { class: 'call-hint', text: tr('callHint') }),
  );
  if (!configured) {
    return h(
      'section',
      { class: 'call-panel', 'aria-label': tr('callTitle') },
      head,
      h('p', { class: 'call-unavailable', text: tr('callUnavailable') }),
    );
  }

  const phoneInput = h('input', {
    class: 'call-phone-input',
    id: `call-phone-${taskId}`,
    type: 'tel',
    inputmode: 'tel',
    autocomplete: 'tel',
    placeholder: '+91 98765 43210',
    'aria-label': tr('callPhoneLabel'),
  });
  phoneInput.value = state.callPhoneByTask[taskId] || '';
  phoneInput.addEventListener('input', () => {
    state.callPhoneByTask[taskId] = phoneInput.value;
  });
  const errorEl = h('p', { class: 'inline-error call-error', role: 'alert', hidden: true });
  const btn = h('button', { type: 'submit', class: 'primary call-btn', text: tr('btnCallMe') });
  const form = h(
    'form',
    { class: 'call-form' },
    h('label', { class: 'call-phone-label', for: `call-phone-${taskId}`, text: tr('callPhoneLabel') }),
    h('div', { class: 'call-controls' }, phoneInput, btn),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (btn.disabled) return;
    const phoneNumber = phoneInput.value.trim();
    if (!phoneNumber) {
      phoneInput.focus();
      return;
    }
    errorEl.hidden = true;
    errorEl.textContent = '';
    btn.disabled = true;
    phoneInput.disabled = true;
    btn.textContent = tr('btnCalling');
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/calls`, {
        method: 'POST',
        body: JSON.stringify({ phoneNumber }),
      });
      if (state.currentTaskId !== taskId) return;
      const nextCalls = Array.isArray(res?.calls) ? res.calls : res?.call ? [res.call] : [];
      const apply = (d) => (d && d.task ? { ...d, calls: nextCalls } : d);
      state.detail = apply(state.detail);
      state.originalDetail = apply(state.originalDetail);
      if (state.detail) renderTask(state.detail);
    } catch (err) {
      if (state.currentTaskId !== taskId) return;
      btn.disabled = false;
      phoneInput.disabled = false;
      btn.textContent = tr('btnCallMe');
      errorEl.textContent =
        err && err.status === 400
          ? tr('callInvalidPhone')
          : err && err.status === 503
            ? tr('callUnavailable')
            : friendlyError(err) || tr('callError');
      errorEl.hidden = false;
    }
  });

  const statusKeys = {
    initiated: 'callInitiated',
    connected: 'callConnected',
    no_answer: 'callNoAnswer',
    busy: 'callBusy',
    failed: 'callFailed',
  };
  const history =
    calls.length > 0
      ? h(
          'div',
          { class: 'call-history' },
          h('span', { class: 'call-history-title', text: tr('callHistoryTitle') }),
          ...calls.map((call) => {
            const status = Object.prototype.hasOwnProperty.call(statusKeys, call.status)
              ? call.status
              : 'initiated';
            const metaParts = [call.phoneMasked, formatShortDateTime(call.createdAt)];
            if (typeof call.durationSec === 'number' && call.durationSec > 0) {
              metaParts.push(
                tr('callDuration').replace('{seconds}', String(Math.round(call.durationSec))),
              );
            }
            const transcript =
              Array.isArray(call.transcript) && call.transcript.length > 0
                ? h(
                    'details',
                    { class: 'call-transcript' },
                    h('summary', { text: tr('callTranscript') }),
                    h(
                      'div',
                      { class: 'call-transcript-body' },
                      ...call.transcript.map((turn) =>
                        h(
                          'p',
                          {
                            class:
                              turn.role === 'user' ? 'call-turn is-user' : 'call-turn is-agent',
                          },
                          h('span', {
                            class: 'call-turn-role',
                            text: turn.role === 'user' ? tr('coworkYou') : 'Smaran',
                          }),
                          h('span', { class: 'call-turn-text', text: turn.text }),
                        ),
                      ),
                    ),
                  )
                : null;
            return h(
              'div',
              { class: 'call-item' },
              h(
                'div',
                { class: 'call-item-head' },
                h('span', {
                  class: `call-status is-${status}`,
                  text: tr(statusKeys[status]),
                }),
                h('span', {
                  class: 'call-meta',
                  text: metaParts.filter(Boolean).join(' · '),
                }),
              ),
              call.failureReason ? h('p', { class: 'call-failure', text: call.failureReason }) : null,
              transcript,
            );
          }),
        )
      : null;

  return h(
    'section',
    { class: 'call-panel', 'aria-label': tr('callTitle') },
    head,
    form,
    errorEl,
    history,
  );
}

let reminderToastTimer = null;

function showReminderToast(data) {
  let toast = document.getElementById('reminder-toast');
  if (!toast) {
    toast = h('div', {
      id: 'reminder-toast',
      class: 'reminder-toast',
      role: 'status',
      'aria-live': 'polite',
    });
    document.body.append(toast);
  }
  const title = data && data.title ? data.title : '';
  const template = data && data.kind === 'snooze' ? tr('reminderToastSnooze') : tr('reminderToastDeadline');
  const message = template.replace('{title}', title);
  const dismiss = h('button', {
    type: 'button',
    class: 'toast-dismiss',
    'aria-label': tr('reminderToastDismiss'),
    text: '×',
    onclick: () => {
      toast.hidden = true;
    },
  });
  toast.replaceChildren(
    h(
      'div',
      { class: 'toast-body' },
      h('span', { class: 'toast-kicker', text: tr('reminderToastTitle') }),
      h('span', { class: 'toast-message', text: message }),
    ),
    dismiss,
  );
  toast.hidden = false;
  if (reminderToastTimer) clearTimeout(reminderToastTimer);
  reminderToastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 9000);
}

function handleReminderEvent(data) {
  if (!data || typeof data !== 'object') return;
  showReminderToast(data);
  if (typeof Notification === 'function' && Notification.permission === 'granted') {
    try {
      const template = data.kind === 'snooze' ? tr('reminderToastSnooze') : tr('reminderToastDeadline');
      new Notification(tr('reminderToastTitle'), { body: template.replace('{title}', data.title || '') });
    } catch {
      // System notifications are best-effort.
    }
  }
  if (data.taskId && data.taskId === state.currentTaskId) {
    void loadTask(data.taskId);
  } else {
    void refreshRecent();
  }
}

function setupReminderStream() {
  if (typeof EventSource !== 'function') return;
  let source;
  try {
    source = new EventSource('/api/reminders/stream');
  } catch {
    return;
  }
  source.addEventListener('reminder', (event) => {
    try {
      handleReminderEvent(JSON.parse(event.data));
    } catch {
      // Ignore malformed reminder payloads.
    }
  });
  window.addEventListener('pagehide', () => {
    try {
      source.close();
    } catch {
      // ignore
    }
  });
}

function formatDue(hours) {
  if (hours <= 0) return 'now';
  if (hours < 24) return `within ${Math.round(hours)}h`;
  const days = Math.round((hours / 24) * 10) / 10;
  return `within ${days} day${days === 1 ? '' : 's'}`;
}

function humanizeFieldKey(key) {
  const translated = tr(`field_${key}`);
  if (translated !== `field_${key}`) return translated;
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  const spaced = String(key)
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) return 'Detail';
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function isEmptyFieldValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    return t === '' || t === 'null' || t === 'undefined' || t === 'n/a' || t === 'na' || t === 'none' || t === '-' || t === '—';
  }
  if (Array.isArray(value)) return value.every((item) => isEmptyFieldValue(item));
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

function formatFieldValue(key, value) {
  if (key === 'amount_rupees') {
    const asNumber = typeof value === 'number' ? value : Number(String(value).replace(/[^0-9.-]/g, ''));
    if (Number.isFinite(asNumber) && String(value).trim() !== '') return formatIndianRupees(asNumber);
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => !isEmptyFieldValue(item))
      .map((item) => formatFieldValue('', item))
      .filter(Boolean)
      .join(', ');
  }
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .filter(([, v]) => !isEmptyFieldValue(v))
      .map(([k, v]) => `${humanizeFieldKey(k)}: ${formatFieldValue('', v)}`)
      .join(' · ');
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value).trim();
}

function formatConfidence(value) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return '';
  let pct = num <= 1 ? Math.round(num * 100) : Math.round(num);
  pct = Math.min(100, Math.max(0, pct));
  if (pct <= 0) return '';
  return `${pct}% confident`;
}

function confidencePercent(value) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return 0;
  const pct = num <= 1 ? Math.round(num * 100) : Math.round(num);
  return Math.min(100, Math.max(0, pct));
}

function buildSourceBlock(input) {
  if (!input || typeof input !== 'object') return null;
  const rawKind = input.kind;
  const kind = rawKind === 'photo' ? 'image' : rawKind;
  const blocks = [];

  if (kind === 'voice') {
    const transcript = typeof input.transcript === 'string' ? input.transcript.trim() : '';
    if (transcript) {
      const language = typeof input.language === 'string' && input.language ? input.language : '';
      const languageName = language ? LANG_NAMES[language] || language : '';
      blocks.push(
        h(
          'div',
          { class: 'source-block source-voice' },
          h(
            'div',
            { class: 'source-head' },
            h('span', { class: 'source-badge' }, icon('voice', 12), tr('sourceVoiceBadge')),
            languageName ? h('span', { class: 'source-lang' }, `${tr('sourceDetected')} `, h('strong', { text: languageName })) : null,
          ),
          h('h3', { class: 'source-title', text: tr('sourceVoiceTitle') }),
          h('blockquote', { class: 'transcript', text: transcript, lang: language || null }),
        ),
      );
    }
  }

  if (kind === 'image' || kind === 'pdf') {
    const extraction = input.extraction && typeof input.extraction === 'object' ? input.extraction : null;
    const fields = extraction && extraction.fields && typeof extraction.fields === 'object' && !Array.isArray(extraction.fields) ? extraction.fields : null;
    if (fields) {
      const confidenceMap = extraction.confidence && typeof extraction.confidence === 'object' ? extraction.confidence : {};
      const rows = [];
      for (const [key, rawValue] of Object.entries(fields)) {
        if (key === 'confidence' || key === 'status' || key === 'fields' || /_confidence$/.test(key)) continue;
        if (isEmptyFieldValue(rawValue)) continue;
        const value = formatFieldValue(key, rawValue);
        if (!value) continue;
        const pct = confidencePercent(confidenceMap[key]);
        rows.push(
          h(
            'div',
            { class: key === 'summary' ? 'field-row field-wide' : 'field-row' },
            h('dt', { text: humanizeFieldKey(key) }),
            h(
              'dd',
              {},
              h('span', { class: 'field-value', text: value }),
              pct > 0
                ? h(
                    'span',
                    { class: 'field-confidence-row' },
                    h('span', { class: 'conf-track', 'aria-hidden': 'true' }, h('span', { class: 'conf-fill', style: `width:${pct}%` })),
                    h('span', { text: `${pct}${tr('confident')}` }),
                  )
                : null,
            ),
          ),
        );
      }
      if (rows.length > 0) {
        blocks.push(
          h(
            'div',
            { class: 'source-block source-doc' },
            h(
              'div',
              { class: 'source-head' },
              h('span', { class: 'source-badge' }, icon(kind === 'pdf' ? 'doc' : 'image', 12), kind === 'pdf' ? tr('sourceDocPdf') : tr('sourceDocPhoto')),
            ),
            h('h3', { class: 'source-title', text: tr('sourceDocTitle') }),
            h('dl', { class: 'fields' }, ...rows),
          ),
        );
      }
    }
  }

  if (blocks.length === 0) return null;
  return h('section', { class: 'source', 'aria-label': 'What we read from your input' }, ...blocks);
}

function buildMetaCell(label, value, { wide = false } = {}) {
  return h(
    'div',
    { class: wide ? 'meta-cell meta-wide' : 'meta-cell' },
    h('span', { class: 'meta-label', text: label }),
    h('span', { class: 'meta-value', text: value }),
  );
}

function buildCrewSlip(detail) {
  const task = detail?.task || {};
  const input = detail?.input || {};
  const events = Array.isArray(detail?.events) ? detail.events : [];
  const kind = input.kind === 'photo' ? 'image' : input.kind;

  // Compute total wall time from first to last event if timestamps exist
  let totalSec = '';
  if (events.length >= 2) {
    const first = Date.parse(events[0]?.createdAt || '');
    const last = Date.parse(events[events.length - 1]?.createdAt || '');
    if (Number.isFinite(first) && Number.isFinite(last) && last >= first) {
      totalSec = `${((last - first) / 1000).toFixed(1)} s`;
    }
  }

  const crew = [];
  if (kind === 'image' || kind === 'pdf') {
    crew.push({ name: 'Sarvam Vision', role: tr('crewVisionRole') });
  } else if (kind === 'voice') {
    const usedDictate = events.some(
      (event) => event?.type === 'transcription' && event?.payload?.provider === 'dictate',
    );
    crew.push(
      usedDictate
        ? { name: 'Sarvam Dictate', role: tr('crewDictateRole') }
        : { name: 'Saaras v4', role: tr('crewSaarasRole') },
    );
  }
  crew.push({
    name: task.degraded ? tr('crewFallbackName') : 'Sarvam 105B',
    role: task.degraded ? tr('crewFallbackRole') : tr('crewSarvamRole'),
  });
  if (task.triage && typeof task.triage === 'object') {
    crew.push({ name: 'Sarvam Prism', role: tr('crewPrismRole') });
  }
  if (state.originalDetail && state.detail && state.detail !== state.originalDetail) {
    const meta = SUPPORTED_LANGS.find((l) => l.code === normalizeLang(state.lang));
    crew.push({ name: 'Mayura', role: `${tr('crewMayuraRole')} ${meta ? meta.native : state.lang}` });
  }
  if (Array.isArray(detail?.dubs) && detail.dubs.length > 0) {
    crew.push({ name: 'Content Studio', role: tr('crewDubbingRole') });
  }
  if (Array.isArray(detail?.calls) && detail.calls.length > 0) {
    crew.push({ name: 'Sarvam Voice Agents', role: tr('crewCallRole') });
  }
  if (Array.isArray(detail?.coworkMessages) && detail.coworkMessages.length > 0) {
    crew.push({ name: 'Cowork', role: tr('crewCoworkRole') });
  }
  crew.push({ name: tr('crewPlainCode'), role: tr('crewCodeRole'), time: totalSec });

  return h(
    'details',
    { class: 'crew-slip' },
    h(
      'summary',
      {},
      h(
        'span',
        { class: 'crew-summary-left' },
        h('span', { text: tr('crewTitle') }),
        h('span', { class: 'crew-names', text: crew.map((c) => c.name).join(' · ') }),
      ),
      h('span', { class: 'crew-toggle', 'aria-hidden': 'true' }),
    ),
    h(
      'ul',
      { class: 'crew-list' },
      ...crew.map((c) =>
        h(
          'li',
          {},
          h('strong', { text: c.name }),
          h('span', { text: c.role }),
          c.time ? h('time', { text: c.time }) : null,
        ),
      ),
    ),
  );
}

function buildTaskCard(detail) {
  const task = detail?.task || {};
  const steps = Array.isArray(detail?.steps) ? detail.steps : [];
  const drafts = Array.isArray(detail?.drafts) ? detail.drafts : [];
  const input = detail?.input && typeof detail.input === 'object' ? detail.input : null;
  const plan = task.plan || null;
  const isDone = task.status === 'done';
  const isSnoozed = task.status === 'snoozed';
  const hasIngestError = Boolean(input && typeof input.ingestError === 'string' && input.ingestError.trim());

  const meta = h(
    'div',
    { class: 'meta-grid' },
    buildMetaCell(tr('metaType'), localizedLabel('cat', task.category || 'other', CATEGORY_LABELS)),
    buildMetaCell(tr('metaLanguage'), LANG_NAMES[task.language] || task.language || 'Unknown'),
    buildMetaCell(tr('metaDue'), formatDeadline(task)),
    task.amountRupees ? buildMetaCell(tr('metaAmount'), formatAmount(task.amountRupees)) : null,
    task.vendor ? buildMetaCell(tr('metaVendor'), task.vendor, { wide: true }) : null,
  );

  const statusClass = isDone
    ? 'status-badge done'
    : task.status === 'needs_clarification'
      ? 'status-badge warn'
      : isSnoozed
        ? 'status-badge snoozed'
        : 'status-badge';

  const head = h(
    'div',
    { class: 'task-head' },
    h('h2', { text: task.title || 'Your task' }),
    h(
      'div',
      { class: 'task-head-right' },
      state.translating ? h('span', { class: 'translating-pill', text: tr('translating') }) : null,
      h('span', { class: statusClass, text: localizedLabel('status', task.status, STATUS_LABELS) || 'Task' }),
    ),
  );

  const bodyNodes = [];

  const sourceBlock = buildSourceBlock(input);
  if (sourceBlock) bodyNodes.push(sourceBlock);

  if (task.degraded || hasIngestError) {
    bodyNodes.push(
      h('div', {
        class: 'notice',
        text: task.degraded ? tr('degradedNotice') : tr('ingestNotice'),
      }),
    );
  }

  if (task.whyItMatters) {
    bodyNodes.push(h('p', { class: 'why', text: task.whyItMatters }));
  }

  const triageStrip = buildTriageStrip(task.triage);
  if (triageStrip) bodyNodes.push(triageStrip);

  if (isSnoozed) {
    const when = formatShortDateTime(task.snoozedUntil);
    bodyNodes.push(
      h('div', {
        class: 'notice snooze-notice',
        text: tr('snoozedNotice').replace('{time}', when),
      }),
    );
  }

  if (plan?.clarifying_questions?.length) {
    bodyNodes.push(
      h(
        'div',
        { class: 'questions' },
        h('h3', { text: tr('quickQuestions') }),
        ...plan.clarifying_questions.map((q) =>
          h(
            'div',
            { class: 'question-row' },
            h('div', { text: q.question }),
            h('div', { class: 'q-options' }, ...(q.options || []).map((opt) => h('span', { class: 'q-option', text: opt }))),
          ),
        ),
        h('div', { class: 'hint', text: tr('quickQuestionsHint') }),
      ),
    );
  }

  if (steps.length > 0) {
    bodyNodes.push(
      h(
        'div',
        {},
        h(
          'div',
          { class: 'section-head' },
          h('h3', { class: 'section-title', text: tr('actionPlan') }),
          h('span', { class: 'section-count', text: `${steps.length} ${steps.length === 1 ? tr('stepSingular') : tr('stepPlural')}` }),
        ),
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
                { class: 'step-main' },
                h('div', { class: 'step-title', text: step.title }),
                h(
                  'div',
                  { class: 'step-meta' },
                  index === 0 ? h('span', { class: 'starter-tag', text: tr('starterTag') }) : null,
                  h('span', { text: localizedLabel('kind', step.kind, KIND_LABELS) }),
                ),
              ),
              h(
                'div',
                { class: 'step-aside' },
                h('span', { class: 'step-est', text: `${step.estimateMin} min` }),
                h('span', { class: 'step-due', text: `due ${formatDue(step.dueInHours)}` }),
              ),
            ),
          ),
        ),
      ),
    );
  }

  if (drafts.length > 0) {
    const draftCards = [];
    for (const draft of drafts) {
      const copyBtn = h('button', {
        type: 'button',
        class: 'ghost',
        text: tr('btnCopy'),
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(draft.body);
            copyBtn.textContent = tr('btnCopied');
            setTimeout(() => {
              copyBtn.textContent = tr('btnCopy');
            }, 1600);
          } catch {
            copyBtn.textContent = tr('btnSelectCopy');
          }
        },
      });
      const metaLine = [draft.recipient ? `To ${draft.recipient}` : '', draft.language ? LANG_NAMES[draft.language] || draft.language : '']
        .filter(Boolean)
        .join(' · ');
      draftCards.push(
        h(
          'div',
          { class: 'draft' },
          h(
            'div',
            { class: 'draft-head' },
            h(
              'div',
              { class: 'draft-title-group' },
              h('span', { class: 'draft-kind', text: draft.kind }),
              metaLine || draft.subject
                ? h('span', { class: 'draft-meta', text: [metaLine, draft.subject ? `Subject: ${draft.subject}` : ''].filter(Boolean).join(' — ') })
                : null,
            ),
            copyBtn,
          ),
          h('pre', { class: 'draft-body', text: draft.body }),
        ),
      );
    }
    bodyNodes.push(
      h(
        'div',
        {},
        h('div', { class: 'section-head' }, h('h3', { class: 'section-title', text: tr('readyToSend') })),
        h('div', { class: 'drafts-list' }, ...draftCards),
      ),
    );
  }

  if (['ready', 'needs_clarification', 'snoozed', 'done'].includes(task.status)) {
    bodyNodes.push(buildNudgePanel(detail, task));
    const callPanel = buildCallPanel(detail, task);
    if (callPanel) bodyNodes.push(callPanel);
    const coworkPanel = buildCoworkPanel(detail, task);
    if (coworkPanel) bodyNodes.push(coworkPanel);
  }

  const reminders = Array.isArray(detail?.reminders) ? detail.reminders : [];
  const nextReminder = reminders
    .filter((r) => r && r.status === 'scheduled')
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))[0];
  if (nextReminder) {
    bodyNodes.push(
      h('p', {
        class: 'reminder-line',
        text: tr('nextReminder').replace('{time}', formatShortDateTime(nextReminder.dueAt)),
      }),
    );
  }

  bodyNodes.push(buildCrewSlip(detail));

  const checkSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  checkSvg.setAttribute('viewBox', '0 0 18 18');
  checkSvg.setAttribute('aria-hidden', 'true');
  const checkPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  checkPath.setAttribute('pathLength', '1');
  checkPath.setAttribute('d', 'M3.5 9.5L7.2 13.2L14.5 5');
  checkSvg.append(checkPath);

  const snoozeTask = async (button, minutes) => {
    if (button) button.disabled = true;
    try {
      const updated = await api(`/api/tasks/${encodeURIComponent(task.id)}/actions/snooze`, {
        method: 'POST',
        body: JSON.stringify({ minutes }),
      });
      applyUpdatedDetail(updated);
    } catch (err) {
      if (button) button.disabled = false;
      showError(friendlyError(err));
    }
  };

  const wakeTask = async (button) => {
    if (button) button.disabled = true;
    try {
      const updated = await api(`/api/tasks/${encodeURIComponent(task.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'ready' }),
      });
      applyUpdatedDetail(updated);
    } catch (err) {
      if (button) button.disabled = false;
      showError(friendlyError(err));
    }
  };

  const doneBtn = h(
    'button',
    {
      type: 'button',
      class: isDone ? 'ghost done done-btn is-checked' : 'primary done-btn',
      onclick: async () => {
        doneBtn.disabled = true;
        try {
          const nextStatus = isDone ? 'ready' : 'done';
          const updated = await api(`/api/tasks/${encodeURIComponent(task.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ status: nextStatus }),
          });
          applyUpdatedDetail(updated);
        } catch (err) {
          doneBtn.disabled = false;
          showError(friendlyError(err));
        }
      },
    },
    h('span', { class: 'done-box', 'aria-hidden': 'true' }, checkSvg),
    h('span', {
      text: (isDone ? tr('btnUndo') : tr('btnDone'))
        .replace(/^\s*✓\s*/, '')
        .replace(/\s*✓\s*$/, ''),
    }),
  );

  const footerActions = [];
  if (task.deadlineIso) {
    footerActions.push(
      h(
        'a',
        {
          class: 'ghost action-link',
          href: `/api/tasks/${encodeURIComponent(task.id)}/calendar.ics`,
          download: '',
        },
        iconSvg('M3 5h12v10H3z M3 8h12 M6 3v3 M12 3v3'),
        h('span', { text: tr('addToCalendar') }),
      ),
    );
  }
  if (isSnoozed) {
    footerActions.push(
      h('button', {
        type: 'button',
        class: 'ghost',
        text: tr('btnWakeNow'),
        onclick: (event) => void wakeTask(event.currentTarget),
      }),
    );
  } else if (!isDone && ['ready', 'needs_clarification'].includes(task.status)) {
    footerActions.push(
      h('button', {
        type: 'button',
        class: 'ghost',
        text: tr('btnSnooze1h'),
        onclick: (event) => void snoozeTask(event.currentTarget, 60),
      }),
      h('button', {
        type: 'button',
        class: 'ghost',
        text: tr('btnSnoozeTomorrow'),
        onclick: (event) => void snoozeTask(event.currentTarget, 1440),
      }),
    );
  }
  footerActions.push(doneBtn);

  const footer = h(
    'div',
    { class: 'task-footer' },
    h('span', { class: 'hint', text: tr('trustLine') }),
    h('div', { class: 'task-footer-actions' }, ...footerActions),
  );

  return h(
    'article',
    { class: isDone ? 'task-card is-done' : isSnoozed ? 'task-card is-snoozed' : 'task-card' },
    head,
    meta,
    h('div', { class: 'task-body' }, ...bodyNodes),
    footer,
  );
}

function renderTask(detail) {
  const panel = $('task-panel');
  const crewOpen = Boolean(panel.querySelector('.crew-slip')?.open);
  hideThinking();
  showConversationView();
  if (detail?.input) renderUserMessageFromDetail(detail);
  if (detail?.task?.title) setTopbarTitle(detail.task.title);
  panel.replaceChildren(buildTaskCard(detail));
  if (crewOpen) {
    const slip = panel.querySelector('.crew-slip');
    if (slip) slip.open = true;
  }
  panel.hidden = false;
  ensureProcessingDubPolls();
}

function isTerminalStatus(status) {
  return (
    status === 'done' ||
    status === 'ready' ||
    status === 'snoozed' ||
    status === 'needs_clarification' ||
    status === 'failed'
  );
}

async function loadTask(taskId) {
  try {
    const detail = await api(`/api/tasks/${encodeURIComponent(taskId)}`);
    if (state.currentTaskId !== taskId) {
      // User moved on to another task; still refresh the list.
      void refreshRecent();
      return;
    }
    hideThinking();
    if (!detail || !detail.task) {
      throw new Error('The server sent back an unexpected reply. Try again.');
    }
    state.originalDetail = detail;
    state.detail = detail;
    if (STAGES.includes(detail.task.status)) markStage(detail.task.status);
    renderTask(detail);
    if (isTerminalStatus(detail.task.status)) {
      if (detail.task.status !== 'failed') markStage('ready');
      $('progress').hidden = true;
      setProgressStatus('');
      revealStage($('task-panel'), { ifNeeded: true });
      if (state.lang && state.lang !== 'en-IN' && normalizeLang(detail.task.language) !== state.lang) {
        void translateActiveTask(state.lang);
      }
    }
    void refreshRecent();
  } catch (err) {
    if (state.currentTaskId === taskId) hideThinking();
    showError(friendlyError(err));
  }
}

async function refreshRecent() {
  try {
    const { tasks } = await api('/api/tasks');
    const section = $('recent');
    const list = $('recent-list');
    const empty = $('recent-empty');
    if (!section || !list) return;
    const items = Array.isArray(tasks) ? tasks : [];
    if (items.length === 0) {
      section.hidden = true;
      list.replaceChildren();
      if (empty) empty.hidden = false;
      return;
    }
    section.hidden = false;
    if (empty) empty.hidden = true;
    list.replaceChildren(
      ...items.slice(0, 30).map((task) => {
        const active = task.id === state.currentTaskId;
        return h(
          'li',
          {},
          h(
            'button',
            {
              type: 'button',
              class: active ? 'recent-item is-active' : 'recent-item',
              'aria-current': active ? 'page' : null,
              onclick: () => openTaskFromSidebar(task),
            },
            h('span', { class: 'recent-icon', 'aria-hidden': 'true' }, icon('chat', 15)),
            h(
              'span',
              { class: 'recent-copy' },
              h('span', { class: 'recent-title', text: task.title || 'Task' }),
              h('span', {
                class: 'recent-meta',
                text: `${localizedLabel('status', task.status, STATUS_LABELS)} · ${LANG_NAMES[task.language] || task.language || 'Unknown'}`,
              }),
            ),
          ),
        );
      }),
    );
  } catch {
    // Recent list is non-critical; ignore refresh failures.
  }
}

// ---------- Wiring ----------

function bindThumbNav() {
  for (const link of document.querySelectorAll('.thumb-nav [data-jump]')) {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      const jump = link.dataset.jump || '';
      let target = null;
      if (jump === 'task-panel') {
        if (!$('task-panel').hidden) target = $('task-panel');
        else if (!$('progress').hidden) target = $('progress');
        else target = $('capture-card');
      } else if (jump === 'recent') {
        target = !$('recent').hidden ? $('recent') : document.querySelector('.samples-section');
      } else {
        target = $(jump);
      }
      if (!target) return;
      target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
      if (jump === 'capture-card' && !state.busy) {
        window.setTimeout(
          () => {
            if (state.mode === 'text') $('input-text').focus({ preventScroll: true });
            else {
              const activeTab = document.querySelector('.mode-tab.is-active');
              if (activeTab) activeTab.focus({ preventScroll: true });
            }
          },
          prefersReducedMotion() ? 0 : 380,
        );
      }
    });
  }
}

function bindEvents() {
  populateLanguageSelect();
  const langSelect = $('lang-select');
  if (langSelect) {
    langSelect.addEventListener('change', (event) => {
      setLanguage(event.target.value);
    });
  }
  bindModeTabs();
  bindDragAndDrop();
  bindSidebar();

  const creditsDismiss = $('credits-banner-dismiss');
  if (creditsDismiss) {
    creditsDismiss.addEventListener('click', () => {
      const banner = $('credits-banner');
      if (banner) banner.hidden = true;
    });
  }

  const textarea = $('input-text');
  textarea.addEventListener('input', () => {
    updateCharCount();
    autoGrowTextarea();
  });
  textarea.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !state.busy) {
      event.preventDefault();
      void submitFromMode('text');
    }
  });

  $('capture-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.busy) return;
    const submitterMode = event.submitter && event.submitter.dataset ? event.submitter.dataset.submit : '';
    void submitFromMode(submitterMode || state.mode);
  });

  $('file-input').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) handleDocFile(file);
  });
  $('file-remove').addEventListener('click', removeFileSelection);

  $('audio-input').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) handleAudioFile(file);
  });

  $('record-btn').addEventListener('click', () => {
    if (state.busy) return;
    if (isRecording()) stopRecording();
    else void startRecording();
  });

  $('voice-rerecord-btn').addEventListener('click', () => {
    if (state.busy) return;
    showError('');
    clearVoiceClip();
    $('audio-input').value = '';
    void startRecording();
  });

  window.addEventListener('pagehide', () => {
    const rec = state.recording;
    if (rec.recorder) {
      rec.discard = true;
      try {
        stopRecording(true);
      } catch {
        // ignore
      }
    }
    cleanupRecorderStream();
    closeStream();
  });
}

// ---------- Procedural Rosette & Warm Paper Counter ----------

function mountRosette() {
  const host = $('rosette');
  if (!host || typeof document.createElement('canvas').getContext !== 'function') return;
  const bandsList = [
    [
      { from: 0.7, to: 0.99, waves: 26, lines: 16 },
      { from: 0.3, to: 0.52, waves: 14, lines: 14 },
    ],
    [
      { from: 0.46, to: 0.74, waves: 18, lines: 16 },
      { from: 0.08, to: 0.34, waves: 9, lines: 14 },
    ],
  ];
  const size = 760;
  const R = size / 2;
  const TAU = Math.PI * 2;
  for (const bands of bandsList) {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d');
    if (!g) continue;
    g.translate(R, R);
    g.strokeStyle = 'rgba(245, 224, 206, 0.24)';
    g.lineWidth = size / 1100;
    for (const { from, to, waves, lines } of bands) {
      const mid = ((from + to) / 2) * R;
      const swing = ((to - from) / 2) * R;
      const steps = waves * 24;
      for (let l = 0; l < lines; l++) {
        const shift = (l / lines) * TAU;
        const lean = Math.cos(shift / 2);
        g.beginPath();
        for (let i = 0; i <= steps; i++) {
          const a = (i / steps) * TAU;
          const r = mid + swing * lean * Math.sin(waves * a + shift);
          g.lineTo(Math.cos(a) * r, Math.sin(a) * r);
        }
        g.stroke();
      }
    }
    host.append(c);
  }
}

function mountTerrazzo() {
  if (typeof document.createElement('canvas').getContext !== 'function') return;
  const size = 360;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (!g) return;
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  g.fillStyle = '#f6f3ee';
  g.fillRect(0, 0, size, size);
  const colors = ['#ebe4dc', '#dfd5ca', '#f0ebe4', '#fbf9f6', '#fbf9f6', '#d6c8ba', '#f2d5c4', '#e9dcc3'];
  for (let i = 0; i < 110; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    const s = 2.5 + rnd() ** 2.4 * 12;
    const n = 4 + Math.floor(rnd() * 3);
    const turn = rnd() * 6.3;
    const pts = Array.from({ length: n }, (_, k) => [
      Math.cos(turn + (k / n) * 6.283) * s * (0.55 + rnd() * 0.6),
      Math.sin(turn + (k / n) * 6.283) * s * (0.55 + rnd() * 0.6),
    ]);
    g.fillStyle = colors[Math.floor(rnd() * colors.length)];
    for (const dx of [-size, 0, size]) {
      for (const dy of [-size, 0, size]) {
        g.beginPath();
        pts.forEach(([a, b], k) => g[k ? 'lineTo' : 'moveTo'](x + dx + a, y + dy + b));
        g.closePath();
        g.fill();
      }
    }
  }
  document.body.style.backgroundImage = `url(${c.toDataURL()})`;
}

async function init() {
  bindEvents();
  setupReminderStream();
  applyTranslations();
  updateCharCount();
  renderFileSelection();
  setMode('text');
  autoGrowTextarea();
  resetRecorderControls();
  setBusy(false);
  if (!sidebarIsMobile()) $('input-text').focus({ preventScroll: true });
  const [configResult, sampleResult] = await Promise.allSettled([api('/api/config'), api('/api/samples')]);
  if (configResult.status === 'fulfilled') {
    state.config = configResult.value;
    if (state.config && state.config.hasSarvamKey === false) {
      $('input-hint').textContent = 'No Sarvam key on the server — plans will use the safe fallback until SARVAM_API_KEY is set.';
    }
    if (state.config && state.config.creditsExhausted === true) {
      showCreditsBanner();
    }
  }
  if (sampleResult.status === 'fulfilled') {
    renderSamples(sampleResult.value && sampleResult.value.samples);
  }
  if (configResult.status === 'rejected') showError(friendlyError(configResult.reason));
  else if (sampleResult.status === 'rejected') showError(friendlyError(sampleResult.reason));
  void refreshRecent();
}

void init();
