import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_TIMEZONE } from './config.ts';
import type { Plan } from './agent/schema.ts';
import type {
  CallRecord,
  CallStatus,
  CallTranscriptTurn,
  CoworkMessageRecord,
  CoworkSessionRecord,
  DraftRecord,
  DubRecord,
  DubStatus,
  EventRecord,
  ExtractionResult,
  InputKind,
  InputRecord,
  JobKind,
  JobRecord,
  JobStatus,
  NudgeRecord,
  PublicInput,
  ReminderRecord,
  ReminderStatus,
  StepRecord,
  TaskDetail,
  TaskRecord,
  TaskStatus,
  TaskTriage,
  TriagePriority,
  Workspace,
} from './types.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  email TEXT,
  phone TEXT,
  default_language TEXT NOT NULL DEFAULT 'auto',
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inputs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  raw_text TEXT,
  language TEXT,
  media_key TEXT,
  media_mime TEXT,
  media_bytes INTEGER,
  transcript TEXT,
  extraction_json TEXT,
  ingest_error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT,
  task_id TEXT,
  workspace_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_job ON events(job_id, id);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  input_id TEXT,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  language TEXT NOT NULL DEFAULT 'en-IN',
  deadline_iso TEXT,
  deadline_source TEXT NOT NULL DEFAULT 'unknown',
  deadline_confidence REAL NOT NULL DEFAULT 0,
  amount_rupees REAL,
  vendor TEXT,
  why_it_matters TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'captured',
  degraded INTEGER NOT NULL DEFAULT 0,
  plan_json TEXT,
  triage_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  snoozed_until TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_id, created_at);

CREATE TABLE IF NOT EXISTS steps (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  estimate_min INTEGER NOT NULL,
  due_in_hours REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo'
);
CREATE INDEX IF NOT EXISTS idx_steps_task ON steps(task_id, position);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  recipient TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  language TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drafts_task ON drafts(task_id);

CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  offset_key TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'in_app',
  due_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  created_at TEXT NOT NULL,
  sent_at TEXT,
  UNIQUE(task_id, offset_key, channel)
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, due_at);
CREATE INDEX IF NOT EXISTS idx_reminders_task ON reminders(task_id);

CREATE TABLE IF NOT EXISTS nudges (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  language TEXT NOT NULL,
  speaker TEXT NOT NULL,
  script TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  audio_mime TEXT NOT NULL,
  audio_bytes BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nudges_task ON nudges(task_id);
CREATE INDEX IF NOT EXISTS idx_nudges_cache ON nudges(cache_key);

CREATE TABLE IF NOT EXISTS dubs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  nudge_id TEXT NOT NULL REFERENCES nudges(id) ON DELETE CASCADE,
  source_language TEXT NOT NULL,
  target_language TEXT NOT NULL,
  status TEXT NOT NULL,
  step_label TEXT,
  progress INTEGER NOT NULL DEFAULT 0,
  job_id TEXT,
  error TEXT,
  audio_mime TEXT,
  audio_bytes BLOB,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(nudge_id, target_language)
);
CREATE INDEX IF NOT EXISTS idx_dubs_task ON dubs(task_id);

CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL,
  phone_masked TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'initiated',
  duration_sec REAL,
  failure_reason TEXT,
  transcript_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_calls_task ON calls(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_calls_attempt ON calls(attempt_id);

CREATE TABLE IF NOT EXISTS cowork_sessions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cowork_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES cowork_sessions(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cowork_messages_task ON cowork_messages(task_id, created_at);

CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function mapWorkspace(row: Row): Workspace {
  return {
    id: str(row.id),
    email: strOrNull(row.email),
    phone: strOrNull(row.phone),
    defaultLanguage: str(row.default_language) || 'auto',
    timezone: str(row.timezone) || DEFAULT_TIMEZONE,
    createdAt: str(row.created_at),
  };
}

function mapExtraction(value: unknown): ExtractionResult | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as ExtractionResult).fields === 'object' &&
      (parsed as ExtractionResult).fields !== null &&
      typeof (parsed as ExtractionResult).confidence === 'object' &&
      (parsed as ExtractionResult).confidence !== null
    ) {
      return parsed as ExtractionResult;
    }
  } catch {
    return null;
  }
  return null;
}

function mapInput(row: Row): InputRecord {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    kind: str(row.kind) as InputKind,
    rawText: strOrNull(row.raw_text),
    language: strOrNull(row.language),
    mediaKey: strOrNull(row.media_key),
    mediaMime: strOrNull(row.media_mime),
    mediaBytes: numOrNull(row.media_bytes),
    transcript: strOrNull(row.transcript),
    extraction: mapExtraction(row.extraction_json),
    ingestError: strOrNull(row.ingest_error),
    createdAt: str(row.created_at),
  };
}

export function toPublicInput(input: InputRecord): PublicInput {
  return {
    id: input.id,
    kind: input.kind,
    rawText: input.rawText,
    language: input.language,
    transcript: input.transcript,
    extraction: input.extraction,
    ingestError: input.ingestError,
    createdAt: input.createdAt,
  };
}

function mapJob(row: Row): JobRecord {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    kind: str(row.kind) as JobKind,
    refId: str(row.ref_id),
    status: str(row.status) as JobStatus,
    error: strOrNull(row.error),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapEvent(row: Row): EventRecord {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(str(row.payload) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    id: Number(row.id),
    jobId: strOrNull(row.job_id),
    taskId: strOrNull(row.task_id),
    workspaceId: str(row.workspace_id),
    type: str(row.type),
    payload,
    createdAt: str(row.created_at),
  };
}

function mapPlan(value: unknown): Plan | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as Plan) : null;
  } catch {
    return null;
  }
}

const TRIAGE_PRIORITIES: readonly TriagePriority[] = ['now', 'today', 'this_week', 'later'];

function isTriagePriority(value: unknown): value is TriagePriority {
  return typeof value === 'string' && (TRIAGE_PRIORITIES as readonly string[]).includes(value);
}

function mapTriage(value: unknown): TaskTriage | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const row = parsed as Record<string, unknown>;
    if (!isTriagePriority(row.priority)) return null;
    return {
      priority: row.priority,
      priorityConfidence: typeof row.priorityConfidence === 'number' ? row.priorityConfidence : 0,
      quickWin: row.quickWin === true,
      quickWinProbability: typeof row.quickWinProbability === 'number' ? row.quickWinProbability : 0,
      putoffRisk: typeof row.putoffRisk === 'number' ? row.putoffRisk : 0,
      putoffScore: typeof row.putoffScore === 'number' ? row.putoffScore : 0,
      putoffLabel: str(row.putoffLabel),
      model: str(row.model),
    };
  } catch {
    return null;
  }
}

function mapTask(row: Row): TaskRecord {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    inputId: strOrNull(row.input_id),
    title: str(row.title),
    category: str(row.category) || 'other',
    language: str(row.language) || 'en-IN',
    deadlineIso: strOrNull(row.deadline_iso),
    deadlineSource: str(row.deadline_source) || 'unknown',
    deadlineConfidence: typeof row.deadline_confidence === 'number' ? row.deadline_confidence : 0,
    amountRupees: numOrNull(row.amount_rupees),
    vendor: strOrNull(row.vendor),
    whyItMatters: str(row.why_it_matters),
    status: str(row.status) as TaskStatus,
    degraded: Number(row.degraded) === 1,
    plan: mapPlan(row.plan_json),
    triage: mapTriage(row.triage_json),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    completedAt: strOrNull(row.completed_at),
    snoozedUntil: strOrNull(row.snoozed_until),
  };
}

function mapReminder(row: Row): ReminderRecord {
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    workspaceId: str(row.workspace_id),
    offsetKey: str(row.offset_key),
    channel: str(row.channel) || 'in_app',
    dueAt: str(row.due_at),
    status: str(row.status) as ReminderStatus,
    createdAt: str(row.created_at),
    sentAt: strOrNull(row.sent_at),
  };
}

function mapNudge(row: Row): NudgeRecord {
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    workspaceId: str(row.workspace_id),
    language: str(row.language),
    speaker: str(row.speaker),
    script: str(row.script),
    cacheKey: str(row.cache_key),
    audioMime: str(row.audio_mime),
    createdAt: str(row.created_at),
  };
}

function mapDub(row: Row): DubRecord {
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    workspaceId: str(row.workspace_id),
    nudgeId: str(row.nudge_id),
    sourceLanguage: str(row.source_language),
    targetLanguage: str(row.target_language),
    status: str(row.status) as DubStatus,
    stepLabel: strOrNull(row.step_label),
    progress: typeof row.progress === 'number' ? row.progress : 0,
    jobId: strOrNull(row.job_id),
    error: strOrNull(row.error),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    completedAt: strOrNull(row.completed_at),
  };
}

function parseCallTranscript(value: unknown): CallTranscriptTurn[] | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return null;
    const turns: CallTranscriptTurn[] = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object') continue;
      const record = raw as Record<string, unknown>;
      const text = typeof record.text === 'string' ? record.text.trim() : '';
      if (!text) continue;
      turns.push({ role: record.role === 'user' ? 'user' : 'agent', text });
    }
    return turns.length > 0 ? turns : null;
  } catch {
    return null;
  }
}

function mapCall(row: Row): CallRecord {
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    workspaceId: str(row.workspace_id),
    attemptId: str(row.attempt_id),
    phoneMasked: str(row.phone_masked),
    status: str(row.status) as CallStatus,
    durationSec: numOrNull(row.duration_sec),
    failureReason: strOrNull(row.failure_reason),
    transcript: parseCallTranscript(row.transcript_json),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapCoworkSession(row: Row): CoworkSessionRecord {
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    workspaceId: str(row.workspace_id),
    conversationId: str(row.conversation_id),
    agentId: str(row.agent_id),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapCoworkMessage(row: Row): CoworkMessageRecord {
  return {
    id: str(row.id),
    sessionId: str(row.session_id),
    taskId: str(row.task_id),
    workspaceId: str(row.workspace_id),
    role: str(row.role) === 'assistant' ? 'assistant' : 'user',
    content: str(row.content),
    createdAt: str(row.created_at),
  };
}

function bytesFromBlob(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new Uint8Array(0);
}

function mapStep(row: Row): StepRecord {
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    position: typeof row.position === 'number' ? row.position : 0,
    title: str(row.title),
    kind: str(row.kind),
    estimateMin: typeof row.estimate_min === 'number' ? row.estimate_min : 0,
    dueInHours: typeof row.due_in_hours === 'number' ? row.due_in_hours : 0,
    status: str(row.status) as StepRecord['status'],
  };
}

function mapDraft(row: Row): DraftRecord {
  return {
    id: str(row.id),
    taskId: str(row.task_id),
    kind: str(row.kind),
    recipient: str(row.recipient),
    subject: str(row.subject),
    body: str(row.body),
    language: str(row.language),
    version: typeof row.version === 'number' ? row.version : 1,
    createdAt: str(row.created_at),
  };
}

export interface CreateWorkspaceInput {
  email?: string | null;
  phone?: string | null;
  defaultLanguage?: string;
  timezone?: string;
}

export interface UpdateWorkspacePatch {
  email?: string | null;
  phone?: string | null;
  defaultLanguage?: string;
  timezone?: string;
}

export interface TaskPatch {
  title?: string;
  status?: TaskStatus;
  deadlineIso?: string | null;
  completedAt?: string | null;
  snoozedUntil?: string | null;
}

export interface CreateReminderInput {
  taskId: string;
  workspaceId: string;
  offsetKey: string;
  channel?: string;
  dueAt: string;
}

export interface CancelRemindersOptions {
  keepSnooze?: boolean;
}

export interface CreateNudgeInput {
  taskId: string;
  workspaceId: string;
  language: string;
  speaker: string;
  script: string;
  cacheKey: string;
  audioMime: string;
  audioBytes: Uint8Array;
}

export interface CachedNudgeAudio {
  audioMime: string;
  audioBytes: Uint8Array;
}

export interface ReplacePlanInput {
  plan: Plan;
  status: Extract<TaskStatus, 'ready' | 'needs_clarification'>;
  degraded: boolean;
}

export interface UpdateInputIngestPatch {
  transcript?: string | null;
  language?: string | null;
  extraction?: ExtractionResult | null;
  ingestError?: string | null;
}

export interface CreateDubInput {
  taskId: string;
  workspaceId: string;
  nudgeId: string;
  sourceLanguage: string;
  targetLanguage: string;
  jobId: string;
  status?: DubStatus;
  stepLabel?: string | null;
  progress?: number;
}

export interface CreateCoworkSessionInput {
  taskId: string;
  workspaceId: string;
  conversationId: string;
  agentId: string;
}

export interface CreateCallInput {
  taskId: string;
  workspaceId: string;
  attemptId: string;
  phoneMasked: string;
  status?: CallStatus;
  now?: string;
}

export interface UpdateCallPatch {
  status: CallStatus;
  durationSec?: number | null;
  failureReason?: string | null;
  transcript?: CallTranscriptTurn[] | null;
}

/** Columns added to `inputs` after Day 1; applied additively to existing databases. */
const INPUT_MIGRATIONS: Array<[string, string]> = [
  ['media_key', 'TEXT'],
  ['media_mime', 'TEXT'],
  ['media_bytes', 'INTEGER'],
  ['transcript', 'TEXT'],
  ['extraction_json', 'TEXT'],
  ['ingest_error', 'TEXT'],
];

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  private migrate(): void {
    const inputColumns = new Set(
      (this.db.prepare('PRAGMA table_info(inputs)').all() as Row[]).map((row) => str(row.name)),
    );
    for (const [name, type] of INPUT_MIGRATIONS) {
      if (!inputColumns.has(name)) {
        this.db.exec(`ALTER TABLE inputs ADD COLUMN ${name} ${type}`);
      }
    }
    const taskColumns = new Set(
      (this.db.prepare('PRAGMA table_info(tasks)').all() as Row[]).map((row) => str(row.name)),
    );
    if (!taskColumns.has('snoozed_until')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN snoozed_until TEXT');
    }
    if (!taskColumns.has('triage_json')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN triage_json TEXT');
    }
  }

  close(): void {
    this.db.close();
  }

  ping(): boolean {
    try {
      this.db.prepare('SELECT 1 AS ok').get();
      return true;
    } catch {
      return false;
    }
  }

  // ---- workspaces ---------------------------------------------------------

  createWorkspace(input: CreateWorkspaceInput = {}): Workspace {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workspaces (id, email, phone, default_language, timezone, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.email ?? null,
        input.phone ?? null,
        input.defaultLanguage ?? 'auto',
        input.timezone ?? DEFAULT_TIMEZONE,
        now,
      );
    return this.getWorkspace(id) as Workspace;
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as Row | undefined;
    return row ? mapWorkspace(row) : null;
  }

  updateWorkspace(id: string, patch: UpdateWorkspacePatch): Workspace | null {
    const sets: string[] = [];
    const values: Array<string | null> = [];
    if (patch.email !== undefined) {
      sets.push('email = ?');
      values.push(patch.email);
    }
    if (patch.phone !== undefined) {
      sets.push('phone = ?');
      values.push(patch.phone);
    }
    if (patch.defaultLanguage !== undefined) {
      sets.push('default_language = ?');
      values.push(patch.defaultLanguage);
    }
    if (patch.timezone !== undefined) {
      sets.push('timezone = ?');
      values.push(patch.timezone);
    }
    if (sets.length > 0) {
      this.db.prepare(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    }
    return this.getWorkspace(id);
  }

  // ---- inputs & jobs ------------------------------------------------------

  createInput(input: {
    workspaceId: string;
    kind: InputKind;
    rawText?: string | null;
    language?: string | null;
    mediaKey?: string | null;
    mediaMime?: string | null;
    mediaBytes?: number | null;
  }): InputRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO inputs
           (id, workspace_id, kind, raw_text, language, media_key, media_mime, media_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.kind,
        input.rawText ?? null,
        input.language ?? null,
        input.mediaKey ?? null,
        input.mediaMime ?? null,
        input.mediaBytes ?? null,
        now,
      );
    return this.getInput(id) as InputRecord;
  }

  getInput(id: string): InputRecord | null {
    const row = this.db.prepare('SELECT * FROM inputs WHERE id = ?').get(id) as Row | undefined;
    return row ? mapInput(row) : null;
  }

  updateInputIngest(id: string, patch: UpdateInputIngestPatch): InputRecord | null {
    const sets: string[] = [];
    const values: Array<string | null> = [];
    if (patch.transcript !== undefined) {
      sets.push('transcript = ?');
      values.push(patch.transcript);
    }
    if (patch.language !== undefined) {
      sets.push('language = ?');
      values.push(patch.language);
    }
    if (patch.extraction !== undefined) {
      sets.push('extraction_json = ?');
      values.push(patch.extraction === null ? null : JSON.stringify(patch.extraction));
    }
    if (patch.ingestError !== undefined) {
      sets.push('ingest_error = ?');
      values.push(patch.ingestError);
    }
    if (sets.length > 0) {
      this.db.prepare(`UPDATE inputs SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    }
    return this.getInput(id);
  }

  createJob(input: { workspaceId: string; kind: JobKind; refId: string }): JobRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO jobs (id, workspace_id, kind, ref_id, status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', NULL, ?, ?)`,
      )
      .run(id, input.workspaceId, input.kind, input.refId, now, now);
    return this.getJob(id) as JobRecord;
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Row | undefined;
    return row ? mapJob(row) : null;
  }

  updateJob(id: string, patch: { status?: JobStatus; error?: string | null }): JobRecord | null {
    const sets: string[] = [];
    const values: Array<string | null> = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      values.push(patch.status);
    }
    if (patch.error !== undefined) {
      sets.push('error = ?');
      values.push(patch.error);
    }
    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    return this.getJob(id);
  }

  // ---- events -------------------------------------------------------------

  addEvent(input: {
    jobId?: string | null;
    taskId?: string | null;
    workspaceId: string;
    type: string;
    payload?: Record<string, unknown>;
  }): EventRecord {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO events (job_id, task_id, workspace_id, type, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.jobId ?? null,
        input.taskId ?? null,
        input.workspaceId,
        input.type,
        JSON.stringify(input.payload ?? {}),
        now,
      );
    const id = Number(result.lastInsertRowid);
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Row;
    return mapEvent(row);
  }

  listEventsSince(jobId: string, afterId = 0): EventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE job_id = ? AND id > ? ORDER BY id ASC')
      .all(jobId, afterId) as Row[];
    return rows.map(mapEvent);
  }

  listTaskEvents(taskId: string): EventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE task_id = ? ORDER BY id ASC')
      .all(taskId) as Row[];
    return rows.map(mapEvent);
  }

  // ---- tasks --------------------------------------------------------------

  createTask(input: { workspaceId: string; inputId?: string | null; title: string }): TaskRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (id, workspace_id, input_id, title, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'captured', ?, ?)`,
      )
      .run(id, input.workspaceId, input.inputId ?? null, input.title, now, now);
    return this.getTask(id) as TaskRecord;
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return row ? mapTask(row) : null;
  }

  listTasks(workspaceId: string): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE workspace_id = ? ORDER BY created_at DESC')
      .all(workspaceId) as Row[];
    return rows.map(mapTask);
  }

  updateTask(id: string, patch: TaskPatch): TaskRecord | null {
    const sets: string[] = [];
    const values: Array<string | null> = [];
    if (patch.title !== undefined) {
      sets.push('title = ?');
      values.push(patch.title);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      values.push(patch.status);
    }
    if (patch.completedAt !== undefined) {
      sets.push('completed_at = ?');
      values.push(patch.completedAt);
    }
    if (patch.snoozedUntil !== undefined) {
      sets.push('snoozed_until = ?');
      values.push(patch.snoozedUntil);
    }
    if (patch.deadlineIso !== undefined) {
      sets.push('deadline_iso = ?');
      values.push(patch.deadlineIso);
    }
    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    return this.getTask(id);
  }

  listSteps(taskId: string): StepRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM steps WHERE task_id = ? ORDER BY position ASC')
      .all(taskId) as Row[];
    return rows.map(mapStep);
  }

  listDrafts(taskId: string): DraftRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM drafts WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as Row[];
    return rows.map(mapDraft);
  }

  /**
   * Persist a normalized plan (task fields + steps + drafts) atomically.
   */
  replacePlan(taskId: string, input: ReplacePlanInput): TaskRecord | null {
    const { plan, status, degraded } = input;
    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `UPDATE tasks SET
             title = ?, category = ?, language = ?,
             deadline_iso = ?, deadline_source = ?, deadline_confidence = ?,
             amount_rupees = ?, vendor = ?, why_it_matters = ?,
             status = ?, degraded = ?, plan_json = ?, triage_json = NULL, updated_at = ?,
             snoozed_until = NULL
           WHERE id = ?`,
        )
        .run(
          plan.title,
          plan.category,
          plan.language,
          plan.deadline_iso || null,
          plan.deadline_source,
          plan.deadline_confidence,
          plan.amount_rupees > 0 ? plan.amount_rupees : null,
          plan.vendor || null,
          plan.why_it_matters,
          status,
          degraded ? 1 : 0,
          JSON.stringify(plan),
          now,
          taskId,
        );

      this.db.prepare('DELETE FROM steps WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM drafts WHERE task_id = ?').run(taskId);

      const insertStep = this.db.prepare(
        `INSERT INTO steps (id, task_id, position, title, kind, estimate_min, due_in_hours, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'todo')`,
      );
      plan.steps.forEach((step, index) => {
        insertStep.run(
          randomUUID(),
          taskId,
          index,
          step.title,
          step.kind,
          step.estimate_min,
          step.due_in_hours,
        );
      });

      const insertDraft = this.db.prepare(
        `INSERT INTO drafts (id, task_id, kind, recipient, subject, body, language, version, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      );
      for (const draft of plan.drafts) {
        insertDraft.run(
          randomUUID(),
          taskId,
          draft.kind,
          draft.recipient,
          draft.subject,
          draft.body,
          draft.language,
          now,
        );
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getTask(taskId);
  }

  setTaskTriage(taskId: string, triage: TaskTriage | null): TaskRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE tasks SET triage_json = ?, updated_at = ? WHERE id = ?')
      .run(triage ? JSON.stringify(triage) : null, now, taskId);
    return this.getTask(taskId);
  }

  // ---- reminders ----------------------------------------------------------

  /**
   * Insert a reminder unless one already exists for (task, offsetKey, channel).
   * Returns the stored reminder (existing or newly inserted).
   */
  createReminder(input: CreateReminderInput): ReminderRecord {
    const channel = input.channel ?? 'in_app';
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO reminders
           (id, task_id, workspace_id, offset_key, channel, due_at, status, created_at, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, NULL)`,
      )
      .run(
        randomUUID(),
        input.taskId,
        input.workspaceId,
        input.offsetKey,
        channel,
        input.dueAt,
        now,
      );
    const row = this.db
      .prepare('SELECT * FROM reminders WHERE task_id = ? AND offset_key = ? AND channel = ?')
      .get(input.taskId, input.offsetKey, channel) as Row;
    return mapReminder(row);
  }

  /**
   * Insert or re-activate a reminder for (task, offsetKey, channel) as scheduled.
   * Used by snooze, where re-snoozing to the same instant must still fire.
   */
  upsertActiveReminder(input: CreateReminderInput): ReminderRecord {
    const channel = input.channel ?? 'in_app';
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO reminders
           (id, task_id, workspace_id, offset_key, channel, due_at, status, created_at, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, NULL)
         ON CONFLICT(task_id, offset_key, channel) DO UPDATE SET
           due_at = excluded.due_at,
           status = 'scheduled',
           sent_at = NULL`,
      )
      .run(
        randomUUID(),
        input.taskId,
        input.workspaceId,
        input.offsetKey,
        channel,
        input.dueAt,
        now,
      );
    const row = this.db
      .prepare('SELECT * FROM reminders WHERE task_id = ? AND offset_key = ? AND channel = ?')
      .get(input.taskId, input.offsetKey, channel) as Row;
    return mapReminder(row);
  }

  listTaskReminders(taskId: string, workspaceId?: string): ReminderRecord[] {
    const rows = workspaceId
      ? (this.db
          .prepare(
            'SELECT * FROM reminders WHERE task_id = ? AND workspace_id = ? ORDER BY due_at ASC, created_at ASC',
          )
          .all(taskId, workspaceId) as Row[])
      : (this.db
          .prepare('SELECT * FROM reminders WHERE task_id = ? ORDER BY due_at ASC, created_at ASC')
          .all(taskId) as Row[]);
    return rows.map(mapReminder);
  }

  listDueReminders(nowIso: string, limit = 100): ReminderRecord[] {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100;
    const rows = this.db
      .prepare(
        `SELECT * FROM reminders
         WHERE status = 'scheduled' AND due_at <= ?
         ORDER BY due_at ASC, created_at ASC
         LIMIT ?`,
      )
      .all(nowIso, safeLimit) as Row[];
    return rows.map(mapReminder);
  }

  /** Atomically transition a scheduled reminder to sent. False if already claimed/cancelled. */
  claimReminder(id: string, nowIso: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE reminders SET status = 'sent', sent_at = ?
         WHERE id = ? AND status = 'scheduled'`,
      )
      .run(nowIso, id);
    return Number(result.changes) > 0;
  }

  cancelTaskReminders(taskId: string, options: CancelRemindersOptions = {}): number {
    const sql = options.keepSnooze
      ? `UPDATE reminders SET status = 'cancelled'
         WHERE task_id = ? AND status = 'scheduled' AND offset_key NOT LIKE 'snooze:%'`
      : `UPDATE reminders SET status = 'cancelled'
         WHERE task_id = ? AND status = 'scheduled'`;
    const result = this.db.prepare(sql).run(taskId);
    return Number(result.changes);
  }

  // ---- nudges -------------------------------------------------------------

  createNudge(input: CreateNudgeInput): NudgeRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    const bytes = new Uint8Array(input.audioBytes.byteLength);
    bytes.set(input.audioBytes);
    this.db
      .prepare(
        `INSERT INTO nudges
           (id, task_id, workspace_id, language, speaker, script, cache_key, audio_mime, audio_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.workspaceId,
        input.language,
        input.speaker,
        input.script,
        input.cacheKey,
        input.audioMime,
        bytes,
        now,
      );
    return {
      id,
      taskId: input.taskId,
      workspaceId: input.workspaceId,
      language: input.language,
      speaker: input.speaker,
      script: input.script,
      cacheKey: input.cacheKey,
      audioMime: input.audioMime,
      createdAt: now,
    };
  }

  findNudgeByTaskAndCacheKey(taskId: string, cacheKey: string): NudgeRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM nudges WHERE task_id = ? AND cache_key = ? ORDER BY created_at ASC LIMIT 1',
      )
      .get(taskId, cacheKey) as Row | undefined;
    return row ? mapNudge(row) : null;
  }

  findCachedNudgeAudio(cacheKey: string): CachedNudgeAudio | null {
    const row = this.db
      .prepare('SELECT audio_mime, audio_bytes FROM nudges WHERE cache_key = ? ORDER BY created_at ASC LIMIT 1')
      .get(cacheKey) as Row | undefined;
    if (!row) return null;
    const audioBytes = bytesFromBlob(row.audio_bytes);
    if (audioBytes.byteLength === 0) return null;
    return { audioMime: str(row.audio_mime) || 'audio/wav', audioBytes };
  }

  getNudge(id: string, workspaceId?: string): NudgeRecord | null {
    const row = workspaceId
      ? (this.db
          .prepare('SELECT * FROM nudges WHERE id = ? AND workspace_id = ?')
          .get(id, workspaceId) as Row | undefined)
      : (this.db.prepare('SELECT * FROM nudges WHERE id = ?').get(id) as Row | undefined);
    return row ? mapNudge(row) : null;
  }

  getNudgeAudio(id: string, workspaceId: string): { nudge: NudgeRecord; audioBytes: Uint8Array } | null {
    const row = this.db
      .prepare('SELECT * FROM nudges WHERE id = ? AND workspace_id = ?')
      .get(id, workspaceId) as Row | undefined;
    if (!row) return null;
    return { nudge: mapNudge(row), audioBytes: bytesFromBlob(row.audio_bytes) };
  }

  listNudgesForTask(taskId: string, workspaceId?: string): NudgeRecord[] {
    const rows = workspaceId
      ? (this.db
          .prepare('SELECT * FROM nudges WHERE task_id = ? AND workspace_id = ? ORDER BY created_at ASC')
          .all(taskId, workspaceId) as Row[])
      : (this.db
          .prepare('SELECT * FROM nudges WHERE task_id = ? ORDER BY created_at ASC')
          .all(taskId) as Row[]);
    return rows.map(mapNudge);
  }

  // ---- dubs (Sarvam Content Studio) ---------------------------------------

  createDub(input: CreateDubInput): DubRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO dubs
           (id, task_id, workspace_id, nudge_id, source_language, target_language,
            status, step_label, progress, job_id, error, audio_mime, audio_bytes,
            created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        input.taskId,
        input.workspaceId,
        input.nudgeId,
        input.sourceLanguage,
        input.targetLanguage,
        input.status ?? 'processing',
        input.stepLabel ?? null,
        input.progress ?? 0,
        input.jobId,
        now,
        now,
      );
    return this.getDub(id) as DubRecord;
  }

  getDub(id: string, workspaceId?: string): DubRecord | null {
    const row = workspaceId
      ? (this.db
          .prepare('SELECT * FROM dubs WHERE id = ? AND workspace_id = ?')
          .get(id, workspaceId) as Row | undefined)
      : (this.db.prepare('SELECT * FROM dubs WHERE id = ?').get(id) as Row | undefined);
    return row ? mapDub(row) : null;
  }

  findDubByNudgeAndTarget(nudgeId: string, targetLanguage: string): DubRecord | null {
    const row = this.db
      .prepare('SELECT * FROM dubs WHERE nudge_id = ? AND target_language = ?')
      .get(nudgeId, targetLanguage) as Row | undefined;
    return row ? mapDub(row) : null;
  }

  listDubsForTask(taskId: string, workspaceId?: string): DubRecord[] {
    const rows = workspaceId
      ? (this.db
          .prepare('SELECT * FROM dubs WHERE task_id = ? AND workspace_id = ? ORDER BY created_at ASC')
          .all(taskId, workspaceId) as Row[])
      : (this.db
          .prepare('SELECT * FROM dubs WHERE task_id = ? ORDER BY created_at ASC')
          .all(taskId) as Row[]);
    return rows.map(mapDub);
  }

  updateDubProgress(id: string, patch: { progress?: number; stepLabel?: string | null }): DubRecord | null {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.progress !== undefined) {
      sets.push('progress = ?');
      values.push(Math.max(0, Math.min(100, Math.round(patch.progress))));
    }
    if (patch.stepLabel !== undefined) {
      sets.push('step_label = ?');
      values.push(patch.stepLabel);
    }
    if (sets.length > 0) {
      sets.push('updated_at = ?');
      values.push(new Date().toISOString());
      this.db.prepare(`UPDATE dubs SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    }
    return this.getDub(id);
  }

  completeDub(id: string, input: { audioMime: string; audioBytes: Uint8Array }): DubRecord | null {
    const now = new Date().toISOString();
    const bytes = new Uint8Array(input.audioBytes.byteLength);
    bytes.set(input.audioBytes);
    this.db
      .prepare(
        `UPDATE dubs SET status = 'completed', progress = 100, step_label = NULL,
           error = NULL, audio_mime = ?, audio_bytes = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(input.audioMime, bytes, now, now, id);
    return this.getDub(id);
  }

  failDub(id: string, error: string): DubRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE dubs SET status = 'failed', error = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(error, now, now, id);
    return this.getDub(id);
  }

  deleteDub(id: string): boolean {
    const result = this.db.prepare('DELETE FROM dubs WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  getDubAudio(id: string, workspaceId: string): { dub: DubRecord; audioMime: string; audioBytes: Uint8Array } | null {
    const row = this.db
      .prepare('SELECT * FROM dubs WHERE id = ? AND workspace_id = ?')
      .get(id, workspaceId) as Row | undefined;
    if (!row) return null;
    const dub = mapDub(row);
    const audioBytes = bytesFromBlob(row.audio_bytes);
    return {
      dub,
      audioMime: str(row.audio_mime) || 'audio/wav',
      audioBytes,
    };
  }

  // ---- Voice Agents outbound calls ----------------------------------------

  createCall(input: CreateCallInput): CallRecord {
    const id = randomUUID();
    const now = input.now ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO calls
           (id, task_id, workspace_id, attempt_id, phone_masked, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.workspaceId,
        input.attemptId,
        input.phoneMasked,
        input.status ?? 'initiated',
        now,
        now,
      );
    const row = this.db.prepare('SELECT * FROM calls WHERE id = ?').get(id) as Row | undefined;
    return mapCall(row as Row);
  }

  listCallsForTask(taskId: string, workspaceId?: string): CallRecord[] {
    const rows = workspaceId
      ? (this.db
          .prepare(
            'SELECT * FROM calls WHERE task_id = ? AND workspace_id = ? ORDER BY created_at DESC, id DESC',
          )
          .all(taskId, workspaceId) as Row[])
      : (this.db
          .prepare('SELECT * FROM calls WHERE task_id = ? ORDER BY created_at DESC, id DESC')
          .all(taskId) as Row[]);
    return rows.map(mapCall);
  }

  updateCallByAttempt(attemptId: string, patch: UpdateCallPatch): CallRecord | null {
    const existing = this.db
      .prepare('SELECT * FROM calls WHERE attempt_id = ?')
      .get(attemptId) as Row | undefined;
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE calls
            SET status = ?,
                duration_sec = ?,
                failure_reason = ?,
                transcript_json = ?,
                updated_at = ?
          WHERE attempt_id = ?`,
      )
      .run(
        patch.status,
        patch.durationSec ?? null,
        patch.failureReason ?? null,
        patch.transcript && patch.transcript.length > 0 ? JSON.stringify(patch.transcript) : null,
        now,
        attemptId,
      );
    const row = this.db
      .prepare('SELECT * FROM calls WHERE attempt_id = ?')
      .get(attemptId) as Row | undefined;
    return row ? mapCall(row) : null;
  }

  // ---- Cowork follow-through chat -----------------------------------------

  findCoworkSession(taskId: string, workspaceId: string): CoworkSessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM cowork_sessions WHERE task_id = ? AND workspace_id = ?')
      .get(taskId, workspaceId) as Row | undefined;
    return row ? mapCoworkSession(row) : null;
  }

  createCoworkSession(input: CreateCoworkSessionInput): CoworkSessionRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO cowork_sessions
           (id, task_id, workspace_id, conversation_id, agent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.taskId, input.workspaceId, input.conversationId, input.agentId, now, now);
    return this.findCoworkSession(input.taskId, input.workspaceId) as CoworkSessionRecord;
  }

  addCoworkExchange(input: {
    sessionId: string;
    taskId: string;
    workspaceId: string;
    userContent: string;
    assistantContent: string;
    now?: string;
  }): CoworkMessageRecord[] {
    const userCreatedAt = input.now ?? new Date().toISOString();
    const assistantCreatedAt = new Date(Date.parse(userCreatedAt) + 1).toISOString();
    const user: CoworkMessageRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      taskId: input.taskId,
      workspaceId: input.workspaceId,
      role: 'user',
      content: input.userContent,
      createdAt: userCreatedAt,
    };
    const assistant: CoworkMessageRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      taskId: input.taskId,
      workspaceId: input.workspaceId,
      role: 'assistant',
      content: input.assistantContent,
      createdAt: assistantCreatedAt,
    };
    this.db.exec('BEGIN');
    try {
      const insert = this.db.prepare(
        `INSERT INTO cowork_messages (id, session_id, task_id, workspace_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run(
        user.id,
        user.sessionId,
        user.taskId,
        user.workspaceId,
        user.role,
        user.content,
        user.createdAt,
      );
      insert.run(
        assistant.id,
        assistant.sessionId,
        assistant.taskId,
        assistant.workspaceId,
        assistant.role,
        assistant.content,
        assistant.createdAt,
      );
      this.db
        .prepare('UPDATE cowork_sessions SET updated_at = ? WHERE id = ?')
        .run(assistantCreatedAt, input.sessionId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return [user, assistant];
  }

  listCoworkMessages(taskId: string, workspaceId?: string): CoworkMessageRecord[] {
    const rows = workspaceId
      ? (this.db
          .prepare(
            'SELECT * FROM cowork_messages WHERE task_id = ? AND workspace_id = ? ORDER BY created_at ASC, id ASC',
          )
          .all(taskId, workspaceId) as Row[])
      : (this.db
          .prepare('SELECT * FROM cowork_messages WHERE task_id = ? ORDER BY created_at ASC, id ASC')
          .all(taskId) as Row[]);
    return rows.map(mapCoworkMessage);
  }

  // ---- app state ----------------------------------------------------------

  getAppState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as Row | undefined;
    return row ? strOrNull(row.value) : null;
  }

  setAppState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  }

  getTaskDetail(taskId: string, workspaceId: string): TaskDetail | null {
    const task = this.getTask(taskId);
    if (!task || task.workspaceId !== workspaceId) return null;
    const input = task.inputId ? this.getInput(task.inputId) : null;
    return {
      task,
      steps: this.listSteps(taskId),
      drafts: this.listDrafts(taskId),
      events: this.listTaskEvents(taskId),
      reminders: this.listTaskReminders(taskId, workspaceId),
      nudges: this.listNudgesForTask(taskId, workspaceId),
      dubs: this.listDubsForTask(taskId, workspaceId),
      calls: this.listCallsForTask(taskId, workspaceId),
      coworkMessages: this.listCoworkMessages(taskId, workspaceId),
      input: input ? toPublicInput(input) : null,
    };
  }
}
