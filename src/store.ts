import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_TIMEZONE } from './config.ts';
import type { Plan } from './agent/schema.ts';
import type {
  DraftRecord,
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
             status = ?, degraded = ?, plan_json = ?, updated_at = ?,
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
      input: input ? toPublicInput(input) : null,
    };
  }
}
