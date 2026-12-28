import type { Plan } from './agent/schema.ts';

export type TaskStatus =
  | 'captured'
  | 'understood'
  | 'planned'
  | 'needs_clarification'
  | 'ready'
  | 'snoozed'
  | 'done'
  | 'failed';

export type JobStatus = 'queued' | 'running' | 'done' | 'failed';
export type JobKind = 'plan';
export type InputKind = 'text' | 'voice' | 'image' | 'pdf';
export type ReminderStatus = 'scheduled' | 'sent' | 'cancelled' | 'failed';

export type TriagePriority = 'now' | 'today' | 'this_week' | 'later';

/** Calibrated urgency / quick-win / follow-through-risk read from Sarvam Prism. */
export interface TaskTriage {
  priority: TriagePriority;
  priorityConfidence: number;
  quickWin: boolean;
  quickWinProbability: number;
  putoffRisk: number;
  putoffScore: number;
  putoffLabel: string;
  model: string;
}

export type DubStatus = 'processing' | 'completed' | 'failed';

export type CallStatus = 'initiated' | 'connected' | 'no_answer' | 'busy' | 'failed';

export interface CallTranscriptTurn {
  role: 'agent' | 'user';
  text: string;
}

export interface CallRecord {
  id: string;
  taskId: string;
  workspaceId: string;
  attemptId: string;
  phoneMasked: string;
  status: CallStatus;
  durationSec: number | null;
  failureReason: string | null;
  transcript: CallTranscriptTurn[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface DubRecord {
  id: string;
  taskId: string;
  workspaceId: string;
  nudgeId: string;
  sourceLanguage: string;
  targetLanguage: string;
  status: DubStatus;
  stepLabel: string | null;
  progress: number;
  jobId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface CoworkSessionRecord {
  id: string;
  taskId: string;
  workspaceId: string;
  conversationId: string;
  agentId: string;
  createdAt: string;
  updatedAt: string;
}

export interface CoworkMessageRecord {
  id: string;
  sessionId: string;
  taskId: string;
  workspaceId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

export interface Workspace {
  id: string;
  email: string | null;
  phone: string | null;
  defaultLanguage: string;
  timezone: string;
  createdAt: string;
}

export interface ExtractionResult {
  fields: Record<string, string | number | null>;
  confidence: Record<string, number>;
  status: string;
}

export interface InputRecord {
  id: string;
  workspaceId: string;
  kind: InputKind;
  rawText: string | null;
  language: string | null;
  mediaKey: string | null;
  mediaMime: string | null;
  mediaBytes: number | null;
  transcript: string | null;
  extraction: ExtractionResult | null;
  ingestError: string | null;
  createdAt: string;
}

/** Public projection of an input that never exposes media keys or filesystem paths. */
export interface PublicInput {
  id: string;
  kind: InputKind;
  rawText: string | null;
  language: string | null;
  transcript: string | null;
  extraction: ExtractionResult | null;
  ingestError: string | null;
  createdAt: string;
}

export interface JobRecord {
  id: string;
  workspaceId: string;
  kind: JobKind;
  refId: string;
  status: JobStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EventRecord {
  id: number;
  jobId: string | null;
  taskId: string | null;
  workspaceId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface TaskRecord {
  id: string;
  workspaceId: string;
  inputId: string | null;
  title: string;
  category: string;
  language: string;
  deadlineIso: string | null;
  deadlineSource: string;
  deadlineConfidence: number;
  amountRupees: number | null;
  vendor: string | null;
  whyItMatters: string;
  status: TaskStatus;
  degraded: boolean;
  plan: Plan | null;
  triage: TaskTriage | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  snoozedUntil: string | null;
}

export interface ReminderRecord {
  id: string;
  taskId: string;
  workspaceId: string;
  offsetKey: string;
  channel: string;
  dueAt: string;
  status: ReminderStatus;
  createdAt: string;
  sentAt: string | null;
}

/** Payload published over SSE and persisted as a `reminder` task event. */
export interface ReminderEvent {
  type: 'reminder';
  kind: 'deadline' | 'snooze';
  reminderId: string;
  taskId: string;
  workspaceId: string;
  title: string;
  deadlineIso: string | null;
  offsetKey: string;
  dueAt: string;
}

export interface StepRecord {
  id: string;
  taskId: string;
  position: number;
  title: string;
  kind: string;
  estimateMin: number;
  dueInHours: number;
  status: 'todo' | 'doing' | 'done' | 'skipped';
}

export interface DraftRecord {
  id: string;
  taskId: string;
  kind: string;
  recipient: string;
  subject: string;
  body: string;
  language: string;
  version: number;
  createdAt: string;
}

export interface NudgeRecord {
  id: string;
  taskId: string;
  workspaceId: string;
  language: string;
  speaker: string;
  script: string;
  cacheKey: string;
  audioMime: string;
  createdAt: string;
}

export interface TaskDetail {
  task: TaskRecord;
  steps: StepRecord[];
  drafts: DraftRecord[];
  events: EventRecord[];
  reminders: ReminderRecord[];
  nudges: NudgeRecord[];
  dubs: DubRecord[];
  calls: CallRecord[];
  coworkMessages: CoworkMessageRecord[];
  input: PublicInput | null;
}
