// Typed accessors over the runtime DB.
import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';
import { defaultTerminalArgv } from '../util/spawn.js';

const nowIso = () => new Date().toISOString();

// ---------- types ----------

export interface ProjectRow {
  id: string;
  name: string;
  rootPath: string;
  rootKey: string;
  autoPickup: boolean;
  createdAt: string;
  /** M13: the bundled demo project (R13-4) */
  isDemo: boolean;
}

/** M13 (R13-4): how the demo project was installed (folder deletion checks, R13-5). */
export interface DemoInstallRow {
  projectId: string;
  installId: string;
  pathCreated: string;
  commit: string;
  createdBySpecboard: boolean;
  createdAt: string;
}

/**
 * R13-8: every runtime table keyed by project_id (deleted when a project is removed). Tables keyed
 * through another id (turns → sessions, terminal_items → tokens) are handled in deleteProject.
 */
export const PROJECT_TABLES = [
  'messages',
  'queue',
  'needs_you',
  'questions',
  'status_lines',
  'schedule_runs',
  'schedules',
  'pending_ops',
  'worktrees',
  'worktree_copies',
  'rate_limits',
  'planning_drafts',
  'request_rounds',
  'reviews',
  'review_rounds',
  'waits',
  'subtask_merges',
  'task_flags',
  'prs',
  'merge_records',
  'terminal_items',
  'adopted_tasks',
  'demo_installs',
  'model_escalations',
  'verifications',
] as const;

/** M14 Addendum A: 'waiting_limit' — stopped by a usage limit, resumed when the window resets */
export type SessionStatus = 'starting' | 'running' | 'idle' | 'interrupted' | 'ended' | 'error' | 'waiting_limit';
export interface SessionRow {
  id: string;
  projectId: string;
  entityId: string | null;
  requestId: string | null;
  origin: 'board' | 'adopted';
  role: string;
  claudeSessionId: string | null;
  status: SessionStatus;
  cwd: string;
  mode: 'plan' | 'edit';
  mcpToken: string | null;
  createdAt: string;
  updatedAt: string;
  /** R4-8: undo rewind target for the next launch (SDK resumeSessionAt) */
  resumeAt: string | null;
  /** R4-8: prompt uuid of the undone turn (SDK resumeDropsTurn) */
  dropTurnUuid: string | null;
  /** R4-8: a note prepended to the next prompt (undo via the recap / plain-resume path) */
  rewindNote: string | null;
  /** M5 (R5-4): the request round the session belongs to (bumped on reject); 0 for task sessions */
  round: number;
  /** M5 (R5-13): create_todo calls made by this session */
  todoCount: number;
  /** M10 review #2: the source Claude session of a fork that has not produced its own id yet */
  forkSource: string | null;
  /** M14 (§7): model id passed to the SDK (null = Claude Code's default) */
  model: string | null;
  /** M14: resolved tier after escalation (null = unknown / custom id) */
  modelTier: string | null;
  /** M14: the §1 precedence layer that decided the model */
  modelSource: string | null;
  /** M14: escalation level applied at launch */
  escalationLevel: number;
  /** M14 Addendum A: when the session started waiting for the usage limit (resume order) */
  limitWaitAt: string | null;
}

export type TurnStatus = 'running' | 'done' | 'error' | 'interrupted' | 'undone';
export interface TurnRow {
  id: number;
  sessionId: string;
  claudeSessionId: string | null;
  idx: number;
  status: TurnStatus;
  startedAt: string;
  endedAt: string | null;
  summary: string | null;
  commitBefore: string | null;
  commitAfter: string | null;
  lastMessageId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
  /** uuid of the user message that opened the turn (R4-8 resumeDropsTurn) */
  firstUserUuid: string | null;
  /** M9 (R9-6): 'agent' (a session turn) or 'revert' (a server-made Revert commit) */
  kind: 'agent' | 'revert';
  /** M14 (R14-10): the model the SDK reported in its init message */
  model: string | null;
  /** M14 (R14-10): per-model usage deltas of this turn */
  modelUsage: Record<string, ModelUsageEntry> | null;
}
/** M14 (R14-10): one model's usage in a turn. */
export interface ModelUsageEntry {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface WorktreeRow {
  projectId: string;
  entityId: string;
  path: string;
  branch: string | null;
  preparedAt: string | null;
  setupStatus: 'ok' | 'failed' | 'pending';
}

export type MessageRole ='user' | 'assistant' | 'tool' | 'system';
export type MessageKind =
  | 'text'
  | 'tool'
  | 'tool_result'
  | 'plan'
  | 'status'
  | 'error'
  | 'setup_log'
  | 'question'
  | 'answer'
  | 'review';
export interface MessageView {
  id: number;
  entityId: string;
  sessionId: string | null;
  turnId: number | null;
  role: MessageRole;
  kind: MessageKind;
  content: unknown;
  delivery: 'queued' | 'delivered' | null;
  createdAt: string;
}

export interface QuestionRow {
  id: number;
  projectId: string;
  entityId: string;
  sessionId: string | null;
  round: number;
  idx: number;
  text: string;
  options: string[] | null;
  status: 'open' | 'answered' | 'cancelled';
  answer: string | null;
  createdAt: string;
}

export interface PlanningDraftRow {
  round: number;
  title: string;
  summary: string;
  rationale: string;
  files: { path: string; content: string | null; base: string }[];
}

function toQuestion(r: Record<string, unknown>): QuestionRow {
  let options: string[] | null = null;
  try {
    options = r.options ? (JSON.parse(r.options as string) as string[]) : null;
  } catch {
    options = null;
  }
  return {
    id: Number(r.id),
    projectId: r.project_id as string,
    entityId: r.entity_id as string,
    sessionId: (r.session_id as string | null) ?? null,
    round: Number(r.round ?? 1),
    idx: Number(r.idx ?? 0),
    text: r.question as string,
    options,
    status: r.status as QuestionRow['status'],
    answer: (r.answer as string | null) ?? null,
    createdAt: r.created_at as string,
  };
}

export type NeedsYouReason = 'approve' | 'plan' | 'question' | 'proposal' | 'review' | 'error' | 'verify';
export interface NeedsYouItem {
  id: number;
  projectId: string;
  entityId: string;
  reason: NeedsYouReason;
  detail: string;
  raisedAt: string;
}

/** R6-1: `review` takes a slot and runs a fresh reviewer session; it fires no transition. */
export type QueueKind = 'start' | 'resume' | 'answer' | 'restart' | 'request' | 'review' | 'verify';

// ---------- M6–M8 rows ----------

export type ReviewVerdict = 'approve' | 'changes_requested';
export interface ReviewFinding {
  severity: 'high' | 'medium' | 'low';
  file?: string;
  line?: number;
  /** M12 (R12-6): request plan reviews — what the finding is about, and its draft task / spec path */
  area?: PlanReviewArea;
  target?: string;
  text: string;
}
/** M12: areas of a request plan review finding (§1). */
/** M15 (§5.1): interfaces, files, tests, placeholders and proportion join the M12/M14 areas (code-only enum). */
export const PLAN_REVIEW_AREAS = ['criteria', 'tasks', 'dependencies', 'spec', 'scope', 'risk', 'models', 'interfaces', 'files', 'tests', 'placeholders', 'proportion'] as const;
export type PlanReviewArea = (typeof PLAN_REVIEW_AREAS)[number];
/** M12 (R12-1): the plan_state of a request's planning round. */
export type PlanState = 'planning' | 'reviewing' | 'revising' | 'proposed';
export interface RequestRoundRow {
  round: number;
  finishedRound: number | null;
  planState: PlanState;
  /** R12-3: bumped by every changes_requested verdict with reviews left */
  revision: number;
  /** R12-3: the revision finish_planning last succeeded in (planner tools are closed while it equals revision) */
  finishedRevision: number | null;
  /** R12-1: the planner worktree HEAD recorded by finish_planning (the proposal's base_commit) */
  baseCommit: string | null;
  /** M12 review #2: bumped by every fresh planner (Retry planning, new round): reviews count per epoch */
  planEpoch: number;
}
export interface ReviewRow {
  id: number;
  projectId: string;
  /** the reviewed entity for task reviews; for request plan reviews the REQ id (compat, R12-6) */
  taskId: string;
  /** M12 (R12-6): REQ or TASK id */
  entityId: string;
  stage: 'plan' | 'changes' | 'request_plan';
  /** M12: request plan reviews — the planning round and plan revision reviewed */
  planningRound: number | null;
  revision: number | null;
  /** M12: the proposal the plan went out as (set at propose time) */
  proposalId: string | null;
  /** M12 review #2: the plan epoch the review belongs to */
  planEpoch: number | null;
  /** M12 review #8: hash of the plan the reviewer was given at review start */
  planHash: string | null;
  round: number;
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  sessionId: string | null;
  createdAt: string;
  /** M14 (§4): the reviewer's plan confidence (0–100); plan stages only */
  confidence: number | null;
  /** M14 (§4): the confidence was below the bar */
  belowBar: boolean;
}

// ---------- M14 rows ----------

export type EscalationReason = 'failed_turn' | 'changes_requested' | 'user_model_change' | 'user_reset' | 'new_epoch';
export type EscalationState = 'pending' | 'applied' | 'declined';
export interface EscalationRow {
  id: number;
  projectId: string;
  entityId: string;
  role: string;
  level: number;
  fromTier: string | null;
  toTier: string | null;
  reason: EscalationReason;
  state: EscalationState;
  detail: string | null;
  sessionId: string | null;
  planEpoch: number | null;
  createdAt: string;
}

export type VerificationState =
  | 'waiting_base'
  | 'queued'
  | 'preparing'
  | 'testing'
  | 'reviewing'
  | 'passed'
  | 'failed'
  | 'error'
  | 'superseded'
  | 'overridden';
/** States in which a run is still open (not decided, not superseded). */
export const OPEN_VERIFICATION_STATES: readonly VerificationState[] = ['waiting_base', 'queued', 'preparing', 'testing', 'reviewing'];
export interface VerifyCommand {
  cmd: string;
  source: 'config' | 'detected';
}
export interface VerifyResult {
  cmd: string;
  source: 'config' | 'detected';
  exit: number | null;
  timedOut: boolean;
  durationMs: number;
  outputTail: string;
  /** R14-4: a failed auto-detected command is evidence only */
  binding: boolean;
}
export interface VerifyCriterion {
  index: number;
  text: string;
  status: 'met' | 'not_met' | 'unverifiable';
  evidence: string;
}
export interface VerifyFollowup {
  title: string;
  description: string;
  acceptance: string;
  model: string;
  model_reason: string;
  created_task?: string;
}
export interface VerificationRow {
  id: number;
  projectId: string;
  requestId: string;
  run: number;
  attempt: number;
  state: VerificationState;
  baseCommit: string | null;
  worktree: string | null;
  commands: VerifyCommand[];
  results: VerifyResult[] | null;
  verdict: 'pass' | 'fail' | null;
  summary: string | null;
  criteria: VerifyCriterion[] | null;
  followups: VerifyFollowup[] | null;
  sessionId: string | null;
  decidedBy: 'agent' | 'user' | null;
  overrideReason: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/** M14 Addendum A: the global usage-limit pause. */
export interface LimitPauseRow {
  window: string | null;
  /** A-5: the weekly Opus window — only Opus launches wait */
  opusOnly: boolean;
  resetsAt: string;
  /** resetsAt was not reported (now + 30 min, re-probed) */
  estimated: boolean;
  /** A-4: the session resumed first as the probe */
  probeSession: string | null;
  /** A-6: "Don't auto-resume" — wait for the user */
  hold: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SubtaskMergeRow {
  id: number;
  projectId: string;
  leadTask: string;
  subtask: string;
  /** 'checkpoint' (create_subtask / merge_subtask snapshot commit), 'merge', or 'base' (M9 Resolve with agent: the target merged into the task branch) */
  kind: 'checkpoint' | 'merge' | 'base';
  /** null while a conflicted merge is still in progress (R6-8) */
  mergeSha: string | null;
  turnId: number | null;
  createdAt: string;
  /** review fix #1: repo-relative paths the merge conflicted on */
  conflictPaths: string[];
}

export type ScheduleKind = 'hourly' | 'daily' | 'weekdays' | 'weekly';
export interface ScheduleRule {
  kind: ScheduleKind;
  /** local wall-clock time "HH:MM" (hourly: only the minute is used, R6-13) */
  time: string;
  /** 0 = Sunday … 6 = Saturday (weekly only) */
  weekday?: number;
  /** IANA time zone the rule is evaluated in */
  tz: string;
}
export interface ScheduleTemplate {
  request: string;
  title: string;
  description?: string;
  plan_first?: boolean;
  lead?: boolean;
  review_rounds?: number;
  review_at?: ('plan' | 'changes')[];
}
export interface ScheduleRow {
  id: number;
  projectId: string;
  template: ScheduleTemplate;
  rule: ScheduleRule;
  nextRunAt: string;
  lastRunAt: string | null;
  enabled: boolean;
  createdAt: string | null;
}
export type ScheduleRunState = 'pending' | 'created' | 'skipped' | 'error';
export interface ScheduleRunRow {
  id: number;
  scheduleId: number;
  projectId: string;
  slotAt: string;
  kind: 'slot' | 'manual';
  taskId: string | null;
  state: ScheduleRunState;
  error: string | null;
  createdAt: string;
}

function toSchedule(r: Record<string, unknown>): ScheduleRow {
  return {
    id: Number(r.id),
    projectId: r.project_id as string,
    template: JSON.parse(r.template as string) as ScheduleTemplate,
    rule: JSON.parse(r.rule as string) as ScheduleRule,
    nextRunAt: r.next_run_at as string,
    lastRunAt: (r.last_run_at as string | null) ?? null,
    enabled: r.enabled === 1 || r.enabled === true,
    createdAt: (r.created_at as string | null) ?? null,
  };
}
function toRun(r: Record<string, unknown>): ScheduleRunRow {
  return {
    id: Number(r.id),
    scheduleId: Number(r.schedule_id),
    projectId: r.project_id as string,
    slotAt: r.slot_at as string,
    kind: r.kind as ScheduleRunRow['kind'],
    taskId: (r.task_id as string | null) ?? null,
    state: r.state as ScheduleRunState,
    error: (r.error as string | null) ?? null,
    createdAt: r.created_at as string,
  };
}
export interface QueueEntry {
  projectId: string;
  entityId: string;
  role: string;
  kind: QueueKind;
  enqueuedAt: string;
  recovery: boolean;
}

export interface Settings {
  port: number;
  max_agents: number;
  editor_command: string[];
  terminal_command: string[];
  notifications: boolean;
  /** R10: the proposal-accept git commit is killed and rolled back after this many seconds */
  accept_commit_timeout_s: number;
  /** M4: Claude Code executable (claude.exe / cli.js); null = the SDK's bundled binary */
  claude_path: string | null;
  /** M4: model for every role (null = Claude Code's default) */
  model: string | null;
  model_clarifier: string | null;
  model_planner: string | null;
  model_implementer: string | null;
  model_reviewer: string | null;
  /** M12 (§0, R12-5): model of request plan reviews. M14 (D14-3): the built-in default is opus */
  model_plan_reviewer: string | null;
  /** M14 (§9): model of the request verifier */
  model_verifier: string | null;
  /** M14 (§9, D14-1): tier → model id (Claude Code's aliases by default) */
  model_tiers: { haiku: string; sonnet: string; opus: string };
  /** M4: worktree setup hook timeout */
  setup_timeout_s: number;
  /** M4 (§2): read-only commands the reviewer may run (token-exact prefixes) */
  reviewer_bash_allow: string[];
  /** M9 (A3): the GitHub CLI as an argv prefix (default ["gh"]); tests point it at a fake script */
  gh_command: string[];
  /** M9 (R9-8): git push timeout */
  push_timeout_s: number;
  /** M14 Addendum A (A-6): resume automatically when a usage-limit window resets */
  limits: { auto_resume: boolean };
  /** M14 Addendum F: how agents write their prose messages (structured outputs are unchanged) */
  agent_style: 'concise' | 'normal';
}

export const MODEL_ROLE_KEYS = ['model_clarifier', 'model_planner', 'model_implementer', 'model_reviewer', 'model_plan_reviewer', 'model_verifier'] as const;
const MODEL_NAME_RE = /^[A-Za-z0-9._:\[\]@/-]*$/;

export function defaultSettings(): Settings {
  return {
    port: 4317,
    max_agents: 3,
    editor_command: ['code', '{path}'],
    terminal_command: defaultTerminalArgv(),
    notifications: true,
    accept_commit_timeout_s: 60,
    claude_path: null,
    model: null,
    model_clarifier: null,
    model_planner: null,
    model_implementer: null,
    model_reviewer: null,
    model_plan_reviewer: null,
    model_verifier: null,
    model_tiers: { haiku: 'haiku', sonnet: 'sonnet', opus: 'opus' },
    setup_timeout_s: 600,
    reviewer_bash_allow: ['npm test', 'npm run test', 'npm run lint', 'pnpm test', 'yarn test', 'pytest', 'cargo test', 'go test'],
    gh_command: ['gh'],
    push_timeout_s: 600,
    limits: { auto_resume: true },
    agent_style: 'concise',
  };
}

/** Validate a settings patch; throws Error with a message on bad input. */
export function validateSettingsPatch(patch: Record<string, unknown>): Partial<Settings> {
  const out: Partial<Settings> = {};
  for (const [k, v] of Object.entries(patch)) {
    switch (k) {
      case 'port':
        if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 65535) throw new Error('port must be 1–65535');
        out.port = v as number;
        break;
      case 'max_agents':
        if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 16) throw new Error('max_agents must be 1–16');
        out.max_agents = v as number;
        break;
      case 'editor_command':
      case 'terminal_command':
        if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string') || !v.some((x) => (x as string).includes('{path}')))
          throw new Error(`${k} must be a non-empty array of strings containing a {path} element`);
        out[k] = v as string[];
        break;
      case 'notifications':
        if (typeof v !== 'boolean') throw new Error('notifications must be a boolean');
        out.notifications = v;
        break;
      case 'accept_commit_timeout_s':
        if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 3600) throw new Error('accept_commit_timeout_s must be 1–3600');
        out.accept_commit_timeout_s = v as number;
        break;
      case 'claude_path':
        if (v !== null && (typeof v !== 'string' || /[\r\n\0]/.test(v))) throw new Error('claude_path must be a path or null');
        out.claude_path = v === null || !(v as string).trim() ? null : (v as string).trim();
        break;
      case 'model':
      case 'model_clarifier':
      case 'model_planner':
      case 'model_implementer':
      case 'model_reviewer':
      case 'model_plan_reviewer':
      case 'model_verifier':
        if (v !== null && (typeof v !== 'string' || !MODEL_NAME_RE.test(v))) throw new Error(`${k} must be a model name or null`);
        out[k] = v === null || !(v as string).trim() ? null : (v as string).trim();
        break;
      case 'model_tiers': {
        // M14 (§9): exactly haiku/sonnet/opus, each a non-empty model name
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('model_tiers must be {haiku, sonnet, opus}');
        const o = v as Record<string, unknown>;
        if (Object.keys(o).sort().join(',') !== 'haiku,opus,sonnet') throw new Error('model_tiers must have exactly the keys haiku, sonnet and opus');
        for (const t of ['haiku', 'sonnet', 'opus']) {
          const x = o[t];
          if (typeof x !== 'string' || !x.trim() || !MODEL_NAME_RE.test(x.trim())) throw new Error(`model_tiers.${t} must be a non-empty model name`);
        }
        out.model_tiers = { haiku: (o.haiku as string).trim(), sonnet: (o.sonnet as string).trim(), opus: (o.opus as string).trim() };
        break;
      }
      case 'setup_timeout_s':
        if (!Number.isInteger(v) || (v as number) < 5 || (v as number) > 7200) throw new Error('setup_timeout_s must be 5–7200');
        out.setup_timeout_s = v as number;
        break;
      case 'reviewer_bash_allow':
        if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x.trim() && !/[;|<>`&\r\n]|\$\(/.test(x)))
          throw new Error('reviewer_bash_allow must be an array of plain commands (no shell operators)');
        out.reviewer_bash_allow = (v as string[]).map((x) => x.trim());
        break;
      case 'gh_command':
        if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string' && x.length > 0 && !/[\r\n\0]/.test(x)))
          throw new Error('gh_command must be a non-empty array of strings (the gh executable and optional leading arguments)');
        out.gh_command = v as string[];
        break;
      case 'push_timeout_s':
        if (!Number.isInteger(v) || (v as number) < 10 || (v as number) > 7200) throw new Error('push_timeout_s must be 10–7200');
        out.push_timeout_s = v as number;
        break;
      case 'agent_style':
        if (v !== 'concise' && v !== 'normal') throw new Error('agent_style must be "concise" or "normal"');
        out.agent_style = v;
        break;
      case 'limits': {
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('limits must be {auto_resume}');
        const o = v as Record<string, unknown>;
        if (Object.keys(o).some((x) => x !== 'auto_resume') || typeof o.auto_resume !== 'boolean') throw new Error('limits must be {auto_resume: true|false}');
        out.limits = { auto_resume: o.auto_resume };
        break;
      }
      default:
        throw new Error(`unknown setting: ${k}`);
    }
  }
  return out;
}

// ---------- mapping ----------

const b = (v: unknown) => v === 1 || v === true;

function toProject(r: Record<string, unknown>): ProjectRow {
  return {
    id: r.id as string,
    name: r.name as string,
    rootPath: r.root_path as string,
    rootKey: r.root_key as string,
    autoPickup: b(r.auto_pickup),
    createdAt: r.created_at as string,
    isDemo: b(r.is_demo),
  };
}
function toSession(r: Record<string, unknown>): SessionRow {
  return {
    id: r.id as string,
    projectId: r.project_id as string,
    entityId: (r.entity_id as string | null) ?? null,
    requestId: (r.request_id as string | null) ?? null,
    origin: r.origin as SessionRow['origin'],
    role: r.role as string,
    claudeSessionId: (r.claude_session_id as string | null) ?? null,
    status: r.status as SessionStatus,
    cwd: r.cwd as string,
    mode: r.mode as SessionRow['mode'],
    mcpToken: (r.mcp_token as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    resumeAt: (r.resume_at as string | null) ?? null,
    dropTurnUuid: (r.drop_turn_uuid as string | null) ?? null,
    rewindNote: (r.rewind_note as string | null) ?? null,
    round: Number(r.round ?? 0),
    todoCount: Number(r.todo_count ?? 0),
    forkSource: (r.fork_source as string | null) ?? null,
    model: (r.model as string | null) ?? null,
    modelTier: (r.model_tier as string | null) ?? null,
    modelSource: (r.model_source as string | null) ?? null,
    escalationLevel: Number(r.escalation_level ?? 0),
    limitWaitAt: (r.limit_wait_at as string | null) ?? null,
  };
}
function jsonOr<T>(v: unknown, d: T): T {
  if (v === null || v === undefined) return d;
  try {
    return JSON.parse(v as string) as T;
  } catch {
    return d;
  }
}
function toEscalation(r: Record<string, unknown>): EscalationRow {
  return {
    id: Number(r.id),
    projectId: r.project_id as string,
    entityId: r.entity_id as string,
    role: r.role as string,
    level: Number(r.level),
    fromTier: (r.from_tier as string | null) ?? null,
    toTier: (r.to_tier as string | null) ?? null,
    reason: r.reason as EscalationReason,
    state: r.state as EscalationState,
    detail: (r.detail as string | null) ?? null,
    sessionId: (r.session_id as string | null) ?? null,
    planEpoch: r.plan_epoch === null || r.plan_epoch === undefined ? null : Number(r.plan_epoch),
    createdAt: r.created_at as string,
  };
}
function toVerification(r: Record<string, unknown>): VerificationRow {
  return {
    id: Number(r.id),
    projectId: r.project_id as string,
    requestId: r.request_id as string,
    run: Number(r.run),
    attempt: Number(r.attempt),
    state: r.state as VerificationState,
    baseCommit: (r.base_commit as string | null) ?? null,
    worktree: (r.worktree as string | null) ?? null,
    commands: jsonOr<VerifyCommand[]>(r.commands, []),
    results: jsonOr<VerifyResult[] | null>(r.results, null),
    verdict: (r.verdict as VerificationRow['verdict']) ?? null,
    summary: (r.summary as string | null) ?? null,
    criteria: jsonOr<VerifyCriterion[] | null>(r.criteria, null),
    followups: jsonOr<VerifyFollowup[] | null>(r.followups, null),
    sessionId: (r.session_id as string | null) ?? null,
    decidedBy: (r.decided_by as VerificationRow['decidedBy']) ?? null,
    overrideReason: (r.override_reason as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}
function toTurn(r: Record<string, unknown>): TurnRow {
  return {
    id: Number(r.id),
    sessionId: r.session_id as string,
    claudeSessionId: (r.claude_session_id as string | null) ?? null,
    idx: Number(r.idx),
    status: r.status as TurnStatus,
    startedAt: r.started_at as string,
    endedAt: (r.ended_at as string | null) ?? null,
    summary: (r.summary as string | null) ?? null,
    commitBefore: (r.commit_before as string | null) ?? null,
    commitAfter: (r.commit_after as string | null) ?? null,
    lastMessageId: (r.last_message_id as string | null) ?? null,
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    cacheReadTokens: Number(r.cache_read_tokens),
    cacheWriteTokens: Number(r.cache_write_tokens),
    costUsd: r.cost_usd === null || r.cost_usd === undefined ? null : Number(r.cost_usd),
    firstUserUuid: (r.first_user_uuid as string | null) ?? null,
    kind: r.kind === 'revert' ? 'revert' : 'agent',
    model: (r.model as string | null) ?? null,
    modelUsage: jsonOr<Record<string, ModelUsageEntry> | null>(r.model_usage, null),
  };
}
function toReview(r: Record<string, unknown>): ReviewRow {
  let findings: ReviewFinding[] = [];
  try {
    findings = JSON.parse(r.findings as string) as ReviewFinding[];
  } catch {
    findings = [];
  }
  return {
    id: Number(r.id),
    projectId: r.project_id as string,
    taskId: r.task_id as string,
    entityId: ((r.entity_id as string | null) ?? (r.task_id as string)) as string,
    stage: r.stage as ReviewRow['stage'],
    planningRound: r.planning_round === null || r.planning_round === undefined ? null : Number(r.planning_round),
    revision: r.revision === null || r.revision === undefined ? null : Number(r.revision),
    proposalId: (r.proposal_id as string | null) ?? null,
    planEpoch: r.plan_epoch === null || r.plan_epoch === undefined ? null : Number(r.plan_epoch),
    planHash: (r.plan_hash as string | null) ?? null,
    round: Number(r.round),
    verdict: r.verdict as ReviewVerdict,
    summary: r.summary as string,
    findings,
    sessionId: (r.session_id as string | null) ?? null,
    createdAt: r.created_at as string,
    confidence: r.confidence === null || r.confidence === undefined ? null : Number(r.confidence),
    belowBar: b(r.below_bar),
  };
}
function toMessage(r: Record<string, unknown>): MessageView {
  let content: unknown = r.content;
  try {
    content = JSON.parse(r.content as string);
  } catch {
    /* raw */
  }
  return {
    id: Number(r.id),
    entityId: r.entity_id as string,
    sessionId: (r.session_id as string | null) ?? null,
    turnId: r.turn_id === null || r.turn_id === undefined ? null : Number(r.turn_id),
    role: r.role as MessageRole,
    kind: r.kind as MessageKind,
    content,
    delivery: (r.delivery as MessageView['delivery']) ?? null,
    createdAt: r.created_at as string,
  };
}

// ---------- store ----------

export class Store {
  constructor(readonly db: Db) {}

  // projects
  listProjects(): ProjectRow[] {
    return this.db.all('SELECT * FROM projects ORDER BY created_at').map(toProject);
  }
  getProject(id: string): ProjectRow | undefined {
    const r = this.db.get('SELECT * FROM projects WHERE id = ?', id);
    return r ? toProject(r) : undefined;
  }
  getProjectByKey(rootKey: string): ProjectRow | undefined {
    const r = this.db.get('SELECT * FROM projects WHERE root_key = ?', rootKey);
    return r ? toProject(r) : undefined;
  }
  /** Insert a project; `slug` gets -2, -3… on collision (D-33). */
  insertProject(slug: string, name: string, rootPath: string, rootKey: string, autoPickup = false, isDemo = false): ProjectRow {
    const base = slug || 'project';
    let id = base;
    for (let n = 2; this.getProject(id); n++) id = `${base}-${n}`;
    this.db.run(
      'INSERT INTO projects (id, name, root_path, root_key, auto_pickup, is_demo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      name,
      rootPath,
      rootKey,
      autoPickup ? 1 : 0,
      isDemo ? 1 : 0,
      nowIso(),
    );
    return this.getProject(id)!;
  }
  /**
   * M13 (R13-3, R13-4): register the demo — is_demo = 1, auto pickup off, and its install record —
   * in one transaction. Stale runtime rows of a reused id are cleared first (R13-8).
   */
  insertDemoProject(slug: string, name: string, rootPath: string, rootKey: string, install: { installId: string; pathCreated: string; commit: string }): ProjectRow {
    return this.db.tx(() => {
      const row = this.insertProject(slug, name, rootPath, rootKey, false, true);
      this.deleteProjectRuntime(row.id);
      this.db.run(
        'INSERT INTO demo_installs (project_id, install_id, path_created, commit_sha, created_by_specboard, created_at) VALUES (?, ?, ?, ?, 1, ?)',
        row.id,
        install.installId,
        install.pathCreated,
        install.commit,
        nowIso(),
      );
      return row;
    });
  }
  getDemoInstall(projectId: string): DemoInstallRow | undefined {
    const r = this.db.get('SELECT * FROM demo_installs WHERE project_id = ?', projectId);
    return r
      ? {
          projectId: r.project_id as string,
          installId: r.install_id as string,
          pathCreated: r.path_created as string,
          commit: r.commit_sha as string,
          createdBySpecboard: b(r.created_by_specboard),
          createdAt: r.created_at as string,
        }
      : undefined;
  }
  demoProject(): ProjectRow | undefined {
    const r = this.db.get('SELECT * FROM projects WHERE is_demo = 1 ORDER BY created_at LIMIT 1');
    return r ? toProject(r) : undefined;
  }
  updateProject(id: string, patch: { name?: string; autoPickup?: boolean }): void {
    if (patch.name !== undefined) this.db.run('UPDATE projects SET name = ? WHERE id = ?', patch.name, id);
    if (patch.autoPickup !== undefined) this.db.run('UPDATE projects SET auto_pickup = ? WHERE id = ?', patch.autoPickup ? 1 : 0, id);
  }
  /** Unregister a project and delete every project-scoped runtime row (R13-8), in one transaction. */
  deleteProject(id: string): void {
    this.db.tx(() => {
      this.db.run('DELETE FROM projects WHERE id = ?', id);
      this.deleteProjectRuntime(id);
    });
  }
  /** R13-8: the project's runtime rows (sessions, turns, messages, queue, … demo_installs). */
  private deleteProjectRuntime(id: string): void {
    this.db.run('DELETE FROM turns WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)', id);
    this.db.run('DELETE FROM sessions WHERE project_id = ?', id);
    // terminal tokens bound to the project, and the items of those tokens
    this.db.run('DELETE FROM terminal_items WHERE token_id IN (SELECT id FROM terminal_tokens WHERE project_id = ?)', id);
    this.db.run('DELETE FROM terminal_tokens WHERE project_id = ?', id);
    for (const t of PROJECT_TABLES) this.db.run(`DELETE FROM ${t} WHERE project_id = ?`, id);
  }

  // settings
  getSettings(scope = 'global'): Settings {
    const s = defaultSettings() as unknown as Record<string, unknown>;
    for (const r of this.db.all<{ key: string; value: string }>('SELECT key, value FROM settings WHERE scope = ?', scope)) {
      try {
        s[r.key] = JSON.parse(r.value);
      } catch {
        /* ignore corrupt */
      }
    }
    return s as unknown as Settings;
  }
  patchSettings(patch: Record<string, unknown>, scope = 'global'): Settings {
    const valid = validateSettingsPatch(patch);
    this.db.tx(() => {
      for (const [k, v] of Object.entries(valid)) {
        this.db.run(
          'INSERT INTO settings (scope, key, value) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value',
          scope,
          k,
          JSON.stringify(v),
        );
      }
    });
    return this.getSettings(scope);
  }

  // sessions
  createSession(s: {
    projectId: string;
    entityId: string | null;
    requestId: string | null;
    role: string;
    cwd: string;
    mode: 'plan' | 'edit';
    origin?: 'board' | 'adopted';
    claudeSessionId?: string | null;
    round?: number;
    /** M14 (§11): the resolved model of this session */
    model?: string | null;
    modelTier?: string | null;
    modelSource?: string | null;
    escalationLevel?: number;
  }): SessionRow {
    const id = randomUUID();
    const t = nowIso();
    this.db.run(
      `INSERT INTO sessions (id, project_id, entity_id, request_id, origin, role, claude_session_id, status, cwd, mode, created_at, updated_at, round, model, model_tier, model_source, escalation_level)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      s.projectId,
      s.entityId,
      s.requestId,
      s.origin ?? 'board',
      s.role,
      s.claudeSessionId ?? null,
      s.cwd,
      s.mode,
      t,
      t,
      s.round ?? 0,
      s.model ?? null,
      s.modelTier ?? null,
      s.modelSource ?? null,
      s.escalationLevel ?? 0,
    );
    return this.getSession(id)!;
  }
  /** M14 (§11): record the resolved model on a session row (a launch that reuses a row). */
  setSessionModel(id: string, m: { model: string | null; modelTier: string | null; modelSource: string | null; escalationLevel: number }): void {
    this.db.run('UPDATE sessions SET model = ?, model_tier = ?, model_source = ?, escalation_level = ? WHERE id = ?', m.model, m.modelTier, m.modelSource, m.escalationLevel, id);
  }
  getSession(id: string): SessionRow | undefined {
    const r = this.db.get('SELECT * FROM sessions WHERE id = ?', id);
    return r ? toSession(r) : undefined;
  }
  latestSessionFor(projectId: string, entityId: string, filter: { role?: string; round?: number } = {}): SessionRow | undefined {
    const where = ['project_id = ?', 'entity_id = ?'];
    const args: unknown[] = [projectId, entityId];
    if (filter.role !== undefined) {
      where.push('role = ?');
      args.push(filter.role);
    }
    if (filter.round !== undefined) {
      where.push('round = ?');
      args.push(filter.round);
    }
    const r = this.db.get(`SELECT * FROM sessions WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT 1`, ...args);
    return r ? toSession(r) : undefined;
  }
  /** R5-13: count one create_todo call; returns the new count. */
  bumpTodoCount(sessionId: string): number {
    this.db.run('UPDATE sessions SET todo_count = todo_count + 1 WHERE id = ?', sessionId);
    return this.getSession(sessionId)?.todoCount ?? 0;
  }
  sessionsWithStatus(statuses: SessionStatus[]): SessionRow[] {
    const qs = statuses.map(() => '?').join(',');
    return this.db.all(`SELECT * FROM sessions WHERE status IN (${qs}) ORDER BY created_at`, ...statuses).map(toSession);
  }
  updateSession(
    id: string,
    patch: Partial<Pick<SessionRow, 'status' | 'claudeSessionId' | 'mode' | 'mcpToken' | 'cwd' | 'resumeAt' | 'dropTurnUuid' | 'rewindNote' | 'forkSource'>>,
  ): void {
    const cols: string[] = [];
    const vals: unknown[] = [];
    const map: Record<string, string> = {
      status: 'status',
      claudeSessionId: 'claude_session_id',
      mode: 'mode',
      mcpToken: 'mcp_token',
      cwd: 'cwd',
      resumeAt: 'resume_at',
      dropTurnUuid: 'drop_turn_uuid',
      rewindNote: 'rewind_note',
      forkSource: 'fork_source',
    };
    for (const [k, v] of Object.entries(patch)) {
      cols.push(`${map[k]} = ?`);
      vals.push(v);
    }
    if (!cols.length) return;
    cols.push('updated_at = ?');
    vals.push(nowIso());
    this.db.run(`UPDATE sessions SET ${cols.join(', ')} WHERE id = ?`, ...vals, id);
  }

  // turns
  startTurn(sessionId: string, claudeSessionId: string | null, commitBefore: string | null = null, firstUserUuid: string | null = null): TurnRow {
    const idx = (this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM turns WHERE session_id = ?', sessionId)?.n ?? 0) + 1;
    const { lastInsertRowid } = this.db.run(
      "INSERT INTO turns (session_id, claude_session_id, idx, status, started_at, commit_before, first_user_uuid) VALUES (?, ?, ?, 'running', ?, ?, ?)",
      sessionId,
      claudeSessionId,
      idx,
      nowIso(),
      commitBefore,
      firstUserUuid,
    );
    return this.getTurn(lastInsertRowid)!;
  }
  getTurn(id: number): TurnRow | undefined {
    const r = this.db.get('SELECT * FROM turns WHERE id = ?', id);
    return r ? toTurn(r) : undefined;
  }
  runningTurn(sessionId: string): TurnRow | undefined {
    const r = this.db.get("SELECT * FROM turns WHERE session_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1", sessionId);
    return r ? toTurn(r) : undefined;
  }
  endTurn(
    id: number,
    p: {
      status: TurnStatus;
      summary?: string | null;
      usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
      costUsd?: number | null;
      commitAfter?: string | null;
      lastMessageId?: string | null;
      claudeSessionId?: string | null;
      /** M14 (R14-10) */
      model?: string | null;
      modelUsage?: Record<string, ModelUsageEntry> | null;
    },
  ): void {
    this.db.run(
      `UPDATE turns SET status = ?, ended_at = ?, summary = COALESCE(?, summary),
        input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?,
        cost_usd = ?, commit_after = COALESCE(?, commit_after), last_message_id = COALESCE(?, last_message_id),
        claude_session_id = COALESCE(?, claude_session_id), model = COALESCE(?, model), model_usage = COALESCE(?, model_usage)
       WHERE id = ?`,
      p.status,
      nowIso(),
      p.summary ?? null,
      p.usage?.inputTokens ?? 0,
      p.usage?.outputTokens ?? 0,
      p.usage?.cacheReadTokens ?? 0,
      p.usage?.cacheWriteTokens ?? 0,
      p.costUsd ?? null,
      p.commitAfter ?? null,
      p.lastMessageId ?? null,
      p.claudeSessionId ?? null,
      p.model ?? null,
      p.modelUsage ? JSON.stringify(p.modelUsage) : null,
      id,
    );
  }
  markRunningTurnsInterrupted(): number {
    return this.db.run("UPDATE turns SET status = 'interrupted', ended_at = ? WHERE status = 'running'", nowIso()).changes;
  }
  turnsForEntity(projectId: string, entityId: string): TurnRow[] {
    return this.db
      .all(
        `SELECT t.* FROM turns t JOIN sessions s ON s.id = t.session_id
         WHERE s.project_id = ? AND s.entity_id = ? ORDER BY t.id`,
        projectId,
        entityId,
      )
      .map(toTurn);
  }

  setTurnStatus(id: number, status: TurnStatus): void {
    this.db.run('UPDATE turns SET status = ? WHERE id = ?', status, id);
  }
  /** Cost already recorded for a Claude session (the resumed process continues its total). */
  priorCostFor(claudeSessionId: string): number {
    return Number(this.db.get<{ c: number | null }>('SELECT SUM(cost_usd) AS c FROM turns WHERE claude_session_id = ?', claudeSessionId)?.c ?? 0);
  }
  /** M14 (R14-10): per-model usage already recorded for a Claude session (per-model baselines). */
  priorModelUsageFor(claudeSessionId: string): Record<string, ModelUsageEntry> {
    const out: Record<string, ModelUsageEntry> = {};
    for (const r of this.db.all<{ u: string | null }>('SELECT model_usage AS u FROM turns WHERE claude_session_id = ? AND model_usage IS NOT NULL ORDER BY id', claudeSessionId)) {
      for (const [m, x] of Object.entries(jsonOr<Record<string, ModelUsageEntry>>(r.u, {}))) {
        const o = (out[m] ??= { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
        o.costUsd = Math.round((o.costUsd + (x.costUsd || 0)) * 1e6) / 1e6;
        o.inputTokens += x.inputTokens || 0;
        o.outputTokens += x.outputTokens || 0;
        o.cacheReadTokens += x.cacheReadTokens || 0;
        o.cacheWriteTokens += x.cacheWriteTokens || 0;
      }
    }
    return out;
  }
  turnsForSession(sessionId: string): TurnRow[] {
    return this.db.all('SELECT * FROM turns WHERE session_id = ? ORDER BY id', sessionId).map(toTurn);
  }

  // worktrees (R4-10)
  getWorktree(projectId: string, entityId: string): WorktreeRow | undefined {
    const r = this.db.get('SELECT * FROM worktrees WHERE project_id = ? AND entity_id = ?', projectId, entityId);
    return r
      ? {
          projectId: r.project_id as string,
          entityId: r.entity_id as string,
          path: r.path as string,
          branch: (r.branch as string | null) ?? null,
          preparedAt: (r.prepared_at as string | null) ?? null,
          setupStatus: r.setup_status as WorktreeRow['setupStatus'],
        }
      : undefined;
  }
  /** M13: every worktree row of a project (removal dialog, R13-6). */
  worktreesOf(projectId: string): WorktreeRow[] {
    return this.db
      .all<{ entity_id: string }>('SELECT entity_id FROM worktrees WHERE project_id = ? ORDER BY entity_id', projectId)
      .map((r) => this.getWorktree(projectId, r.entity_id)!)
      .filter(Boolean);
  }
  upsertWorktree(w: { projectId: string; entityId: string; path: string; branch: string | null }): void {
    this.db.run(
      `INSERT INTO worktrees (project_id, entity_id, path, branch, setup_status) VALUES (?, ?, ?, ?, 'pending')
       ON CONFLICT(project_id, entity_id) DO UPDATE SET path = excluded.path, branch = excluded.branch`,
      w.projectId,
      w.entityId,
      w.path,
      w.branch,
    );
  }
  setWorktreeSetup(projectId: string, entityId: string, status: WorktreeRow['setupStatus']): void {
    this.db.run(
      'UPDATE worktrees SET setup_status = ?, prepared_at = ? WHERE project_id = ? AND entity_id = ?',
      status,
      status === 'ok' ? nowIso() : null,
      projectId,
      entityId,
    );
  }
  deleteWorktree(projectId: string, entityId: string): void {
    this.db.run('DELETE FROM worktrees WHERE project_id = ? AND entity_id = ?', projectId, entityId);
    this.db.run('DELETE FROM worktree_copies WHERE project_id = ? AND task_id = ?', projectId, entityId);
  }
  setWorktreeCopies(projectId: string, taskId: string, paths: string[]): void {
    this.db.tx(() => {
      this.db.run('DELETE FROM worktree_copies WHERE project_id = ? AND task_id = ?', projectId, taskId);
      for (const p of paths) this.db.run('INSERT OR IGNORE INTO worktree_copies (project_id, task_id, path) VALUES (?, ?, ?)', projectId, taskId, p);
    });
  }
  worktreeCopies(projectId: string, taskId: string): string[] {
    return this.db
      .all<{ path: string }>('SELECT path FROM worktree_copies WHERE project_id = ? AND task_id = ? ORDER BY path', projectId, taskId)
      .map((r) => r.path);
  }

  // rate limits (R4-15; M8 displays the latest per window, R6-14)
  addRateLimit(projectId: string | null, entityId: string | null, info: unknown): void {
    // R6-14: the window is the payload's `rateLimitType` (SDKRateLimitInfo, see m4-sdk-notes)
    const w = (info as { rateLimitType?: unknown } | null)?.rateLimitType;
    const window = typeof w === 'string' && w ? w : null;
    this.db.run(
      'INSERT INTO rate_limits (project_id, entity_id, info, created_at, window) VALUES (?, ?, ?, ?, ?)',
      projectId,
      entityId,
      JSON.stringify(info),
      nowIso(),
      window,
    );
    this.db.run('DELETE FROM rate_limits WHERE id NOT IN (SELECT id FROM rate_limits ORDER BY id DESC LIMIT 200)');
  }
  /** R6-14: the latest payload per window (`window` NULL = the payload named no window). */
  latestRateLimitsByWindow(): { window: string | null; info: unknown; createdAt: string }[] {
    return this.db
      .all<{ window: string | null; info: string; created_at: string }>(
        `SELECT r.window, r.info, r.created_at FROM rate_limits r
         WHERE r.id = (SELECT MAX(id) FROM rate_limits x WHERE x.window IS r.window)
         ORDER BY r.window`,
      )
      .map((r) => ({ window: r.window ?? null, info: JSON.parse(r.info) as unknown, createdAt: r.created_at }));
  }

  // reviews (R2-8, R6-1)
  /** R6-1: rounds used = reviews of the stage since the last reset marker. */
  reviewRoundsUsed(projectId: string, taskId: string, stage: 'plan' | 'changes'): number {
    const after = this.db.get<{ r: number }>('SELECT reset_after AS r FROM review_rounds WHERE project_id = ? AND task_id = ? AND stage = ?', projectId, taskId, stage)?.r ?? 0;
    return Number(
      this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM reviews WHERE project_id = ? AND task_id = ? AND stage = ? AND id > ?', projectId, taskId, stage, after)?.n ?? 0,
    );
  }
  /** R2-8: reset a stage's count (plan on revise_plan, changes on a user reply). */
  resetReviewRounds(projectId: string, taskId: string, stage: 'plan' | 'changes'): void {
    const max = Number(this.db.get<{ m: number | null }>('SELECT MAX(id) AS m FROM reviews')?.m ?? 0);
    this.db.run(
      `INSERT INTO review_rounds (project_id, task_id, stage, reset_after) VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, task_id, stage) DO UPDATE SET reset_after = excluded.reset_after`,
      projectId,
      taskId,
      stage,
      max,
    );
  }
  /** The reset marker of a stage (reviews with a larger id count). */
  reviewResetAfter(projectId: string, taskId: string, stage: 'plan' | 'changes'): number {
    return Number(this.db.get<{ r: number }>('SELECT reset_after AS r FROM review_rounds WHERE project_id = ? AND task_id = ? AND stage = ?', projectId, taskId, stage)?.r ?? 0);
  }
  /**
   * R6-1: record a verdict. The row (with its round = used + 1) is inserted in one transaction;
   * a session records at most one verdict. Returns the row and the rounds used afterwards.
   */
  addReview(r: {
    projectId: string;
    taskId: string;
    stage: 'plan' | 'changes';
    verdict: ReviewVerdict;
    summary: string;
    findings: ReviewFinding[];
    sessionId: string;
    /** M14 (§4): plan stage only */
    confidence?: number | null;
    belowBar?: boolean;
    /** M14 (§3.2, R6-1): an escalation step written in the same unit as the verdict */
    then?: (review: ReviewRow, used: number) => void;
  }): { review: ReviewRow; used: number } {
    return this.db.tx(() => {
      if (this.db.get('SELECT id FROM reviews WHERE session_id = ?', r.sessionId)) throw new Error('This review round already has a verdict.');
      const used = this.reviewRoundsUsed(r.projectId, r.taskId, r.stage);
      const { lastInsertRowid } = this.db.run(
        'INSERT INTO reviews (project_id, task_id, entity_id, stage, round, verdict, summary, findings, session_id, created_at, confidence, below_bar) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        r.projectId,
        r.taskId,
        r.taskId,
        r.stage,
        used + 1,
        r.verdict,
        r.summary,
        JSON.stringify(r.findings),
        r.sessionId,
        nowIso(),
        r.confidence ?? null,
        r.belowBar ? 1 : 0,
      );
      const review = this.getReview(lastInsertRowid)!;
      r.then?.(review, used + 1);
      return { review, used: used + 1 };
    });
  }
  getReview(id: number): ReviewRow | undefined {
    const r = this.db.get('SELECT * FROM reviews WHERE id = ?', id);
    return r ? toReview(r) : undefined;
  }
  reviewForSession(sessionId: string): ReviewRow | undefined {
    const r = this.db.get('SELECT * FROM reviews WHERE session_id = ? ORDER BY id DESC LIMIT 1', sessionId);
    return r ? toReview(r) : undefined;
  }
  reviewsFor(projectId: string, taskId: string): ReviewRow[] {
    return this.db.all("SELECT * FROM reviews WHERE project_id = ? AND task_id = ? AND stage != 'request_plan' ORDER BY id", projectId, taskId).map(toReview);
  }

  // M12: request plan reviews (R12-6)
  /** Reviews used in a planning round (reject / Retry planning start a new count). */
  planReviewsUsed(projectId: string, requestId: string, planningRound: number, planEpoch = 0): number {
    return Number(
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM reviews WHERE project_id = ? AND entity_id = ? AND stage = 'request_plan' AND planning_round = ? AND IFNULL(plan_epoch, 0) = ?",
        projectId,
        requestId,
        planningRound,
        planEpoch,
      )?.n ?? 0,
    );
  }
  /** Reviews of the request's current planning round and epoch (what counts now). */
  currentPlanReviews(projectId: string, requestId: string): ReviewRow[] {
    const rr = this.requestRound(projectId, requestId);
    return this.planReviews(projectId, requestId, rr.round).filter((r) => (r.planEpoch ?? 0) === rr.planEpoch);
  }
  /** Plan reviews of a request (one planning round, or all), oldest first. */
  planReviews(projectId: string, requestId: string, planningRound?: number): ReviewRow[] {
    return (
      planningRound === undefined
        ? this.db.all("SELECT * FROM reviews WHERE project_id = ? AND entity_id = ? AND stage = 'request_plan' ORDER BY id", projectId, requestId)
        : this.db.all("SELECT * FROM reviews WHERE project_id = ? AND entity_id = ? AND stage = 'request_plan' AND planning_round = ? ORDER BY id", projectId, requestId, planningRound)
    ).map(toReview);
  }
  /** R12-6: record a plan verdict atomically (round = used + 1; one verdict per session). */
  addPlanReview(r: {
    projectId: string;
    requestId: string;
    planningRound: number;
    revision: number;
    planEpoch?: number;
    verdict: ReviewVerdict;
    summary: string;
    findings: ReviewFinding[];
    sessionId: string;
    /** M14 (§4) */
    confidence?: number | null;
    belowBar?: boolean;
    /** M14 (§3.2, R6-1): an escalation step written in the same unit as the verdict */
    then?: (review: ReviewRow, used: number) => void;
  }): { review: ReviewRow; used: number } {
    return this.db.tx(() => {
      if (this.db.get('SELECT id FROM reviews WHERE session_id = ?', r.sessionId)) throw new Error('This plan review already has a verdict.');
      const epoch = r.planEpoch ?? 0;
      const used = this.planReviewsUsed(r.projectId, r.requestId, r.planningRound, epoch);
      const hash = this.db.get<{ h: string | null }>('SELECT plan_hash AS h FROM sessions WHERE id = ?', r.sessionId)?.h ?? null;
      const { lastInsertRowid } = this.db.run(
        "INSERT INTO reviews (project_id, task_id, entity_id, stage, round, verdict, summary, findings, session_id, created_at, planning_round, revision, plan_epoch, plan_hash, confidence, below_bar) VALUES (?, ?, ?, 'request_plan', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        r.projectId,
        r.requestId,
        r.requestId,
        used + 1,
        r.verdict,
        r.summary,
        JSON.stringify(r.findings),
        r.sessionId,
        nowIso(),
        r.planningRound,
        r.revision,
        epoch,
        hash,
        r.confidence ?? null,
        r.belowBar ? 1 : 0,
      );
      const review = this.getReview(lastInsertRowid)!;
      r.then?.(review, used + 1);
      return { review, used: used + 1 };
    });
  }
  /** R12-6: the plan reviews of a planning round are attached to the proposal it went out as. */
  linkPlanReviews(projectId: string, requestId: string, planningRound: number, proposalId: string, planEpoch = 0): void {
    this.db.run(
      "UPDATE reviews SET proposal_id = ? WHERE project_id = ? AND entity_id = ? AND stage = 'request_plan' AND planning_round = ? AND IFNULL(plan_epoch, 0) = ? AND proposal_id IS NULL",
      proposalId,
      projectId,
      requestId,
      planningRound,
      planEpoch,
    );
  }
  /** M12 review #8: the plan hash a reviewer session was given at its start. */
  setSessionPlanHash(sessionId: string, hash: string): void {
    this.db.run('UPDATE sessions SET plan_hash = ? WHERE id = ?', hash, sessionId);
  }
  reviewsForProposal(projectId: string, proposalId: string): ReviewRow[] {
    return this.db.all('SELECT * FROM reviews WHERE project_id = ? AND proposal_id = ? ORDER BY id', projectId, proposalId).map(toReview);
  }

  // waits (R6-5)
  addWait(projectId: string, waiter: string, target: string): void {
    this.db.run('INSERT OR IGNORE INTO waits (project_id, waiter_task, target_task, created_at) VALUES (?, ?, ?, ?)', projectId, waiter, target, nowIso());
  }
  waitsOf(projectId: string, waiter: string): string[] {
    return this.db.all<{ t: string }>('SELECT target_task AS t FROM waits WHERE project_id = ? AND waiter_task = ? ORDER BY created_at, target_task', projectId, waiter).map((r) => r.t);
  }
  waitersOn(projectId: string, target: string): string[] {
    return this.db.all<{ w: string }>('SELECT waiter_task AS w FROM waits WHERE project_id = ? AND target_task = ?', projectId, target).map((r) => r.w);
  }
  deleteWait(projectId: string, waiter: string, target: string): void {
    this.db.run('DELETE FROM waits WHERE project_id = ? AND waiter_task = ? AND target_task = ?', projectId, waiter, target);
  }
  deleteWaitsOf(projectId: string, waiter: string): void {
    this.db.run('DELETE FROM waits WHERE project_id = ? AND waiter_task = ?', projectId, waiter);
  }

  // subtask merges and checkpoints (R6-8, R6-9)
  addSubtaskMerge(m: { projectId: string; leadTask: string; subtask: string; kind: 'checkpoint' | 'merge' | 'base'; mergeSha: string | null; turnId: number | null; conflictPaths?: string[] }): number {
    return this.db.run(
      'INSERT INTO subtask_merges (project_id, lead_task, subtask, kind, merge_sha, turn_id, created_at, conflict_paths) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      m.projectId,
      m.leadTask,
      m.subtask,
      m.kind,
      m.mergeSha,
      m.turnId,
      nowIso(),
      m.conflictPaths?.length ? JSON.stringify(m.conflictPaths) : null,
    ).lastInsertRowid;
  }
  completeSubtaskMerge(id: number, mergeSha: string, turnId: number | null): void {
    this.db.run('UPDATE subtask_merges SET merge_sha = ?, turn_id = COALESCE(?, turn_id) WHERE id = ?', mergeSha, turnId, id);
  }
  deleteSubtaskMerge(id: number): void {
    this.db.run('DELETE FROM subtask_merges WHERE id = ?', id);
  }
  subtaskMerges(projectId: string, leadTask: string): SubtaskMergeRow[] {
    return this.db.all('SELECT * FROM subtask_merges WHERE project_id = ? AND lead_task = ? ORDER BY id', projectId, leadTask).map((r) => ({
      id: Number(r.id),
      projectId: r.project_id as string,
      leadTask: r.lead_task as string,
      subtask: r.subtask as string,
      kind: r.kind as SubtaskMergeRow['kind'],
      mergeSha: (r.merge_sha as string | null) ?? null,
      turnId: r.turn_id === null || r.turn_id === undefined ? null : Number(r.turn_id),
      createdAt: r.created_at as string,
      conflictPaths: r.conflict_paths ? (JSON.parse(r.conflict_paths as string) as string[]) : [],
    }));
  }
  /** R6-9: the turns a subtask merge or checkpoint happened in. */
  turnHasSubtaskMerge(turnId: number): boolean {
    return !!this.db.get('SELECT id FROM subtask_merges WHERE turn_id = ?', turnId);
  }

  // task runtime flags (R6-10 fork_sha, R6-12 stopped_by_user)
  private taskFlags(projectId: string, taskId: string): { fork_sha: string | null; stopped_by_user: number } | undefined {
    return this.db.get('SELECT fork_sha, stopped_by_user FROM task_flags WHERE project_id = ? AND task_id = ?', projectId, taskId);
  }
  setForkSha(projectId: string, taskId: string, sha: string): void {
    this.db.run(
      'INSERT INTO task_flags (project_id, task_id, fork_sha) VALUES (?, ?, ?) ON CONFLICT(project_id, task_id) DO UPDATE SET fork_sha = excluded.fork_sha',
      projectId,
      taskId,
      sha,
    );
  }
  forkSha(projectId: string, taskId: string): string | null {
    return this.taskFlags(projectId, taskId)?.fork_sha ?? null;
  }
  setStoppedByUser(projectId: string, taskId: string, v: boolean): void {
    this.db.run(
      'INSERT INTO task_flags (project_id, task_id, stopped_by_user) VALUES (?, ?, ?) ON CONFLICT(project_id, task_id) DO UPDATE SET stopped_by_user = excluded.stopped_by_user',
      projectId,
      taskId,
      v ? 1 : 0,
    );
  }
  stoppedByUser(projectId: string, taskId: string): boolean {
    return (this.taskFlags(projectId, taskId)?.stopped_by_user ?? 0) === 1;
  }

  // schedules (D-38, C2, R6-3, R6-4, R6-13)
  createSchedule(projectId: string, template: ScheduleTemplate, rule: ScheduleRule, nextRunAt: string): ScheduleRow {
    const { lastInsertRowid } = this.db.run(
      'INSERT INTO schedules (project_id, template, rule, next_run_at, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)',
      projectId,
      JSON.stringify(template),
      JSON.stringify(rule),
      nextRunAt,
      nowIso(),
    );
    return this.getSchedule(lastInsertRowid)!;
  }
  getSchedule(id: number): ScheduleRow | undefined {
    const r = this.db.get('SELECT * FROM schedules WHERE id = ?', id);
    return r ? toSchedule(r) : undefined;
  }
  schedules(projectId?: string): ScheduleRow[] {
    return (projectId ? this.db.all('SELECT * FROM schedules WHERE project_id = ? ORDER BY id', projectId) : this.db.all('SELECT * FROM schedules ORDER BY id')).map(toSchedule);
  }
  updateSchedule(id: number, patch: { enabled?: boolean; nextRunAt?: string; lastRunAt?: string; rule?: ScheduleRule }): void {
    if (patch.enabled !== undefined) this.db.run('UPDATE schedules SET enabled = ? WHERE id = ?', patch.enabled ? 1 : 0, id);
    if (patch.nextRunAt !== undefined) this.db.run('UPDATE schedules SET next_run_at = ? WHERE id = ?', patch.nextRunAt, id);
    if (patch.lastRunAt !== undefined) this.db.run('UPDATE schedules SET last_run_at = ? WHERE id = ?', patch.lastRunAt, id);
    if (patch.rule !== undefined) this.db.run('UPDATE schedules SET rule = ? WHERE id = ?', JSON.stringify(patch.rule), id);
  }
  deleteSchedule(id: number): void {
    this.db.tx(() => {
      this.db.run('DELETE FROM schedules WHERE id = ?', id);
      this.db.run("DELETE FROM schedule_runs WHERE schedule_id = ? AND state <> 'pending'", id);
    });
  }
  /** Insert a run row; null when the (schedule, slot) already has one (UNIQUE, exactly-once). */
  insertScheduleRun(r: { scheduleId: number; projectId: string; slotAt: string; kind: 'slot' | 'manual'; taskId: string | null; state: ScheduleRunState; error?: string | null }): ScheduleRunRow | null {
    const res = this.db.run(
      'INSERT OR IGNORE INTO schedule_runs (schedule_id, project_id, slot_at, kind, task_id, state, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      r.scheduleId,
      r.projectId,
      r.slotAt,
      r.kind,
      r.taskId,
      r.state,
      r.error ?? null,
      nowIso(),
    );
    if (!res.changes) return null;
    return this.getScheduleRun(res.lastInsertRowid)!;
  }
  getScheduleRun(id: number): ScheduleRunRow | undefined {
    const r = this.db.get('SELECT * FROM schedule_runs WHERE id = ?', id);
    return r ? toRun(r) : undefined;
  }
  setScheduleRun(id: number, patch: { state: ScheduleRunState; error?: string | null; taskId?: string | null }): void {
    this.db.run('UPDATE schedule_runs SET state = ?, error = ?, task_id = COALESCE(?, task_id) WHERE id = ?', patch.state, patch.error ?? null, patch.taskId ?? null, id);
  }
  scheduleRuns(scheduleId: number, limit = 20): ScheduleRunRow[] {
    return this.db.all('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT ?', scheduleId, limit).map(toRun);
  }
  pendingScheduleRuns(): ScheduleRunRow[] {
    return this.db.all("SELECT * FROM schedule_runs WHERE state = 'pending' ORDER BY id").map(toRun);
  }
  /** R6-4: TASK ids reserved by pending runs of a project (never handed out to anyone else). */
  reservedTaskIds(projectId: string): string[] {
    return this.db
      .all<{ t: string }>("SELECT task_id AS t FROM schedule_runs WHERE project_id = ? AND state = 'pending' AND task_id IS NOT NULL", projectId)
      .map((r) => r.t);
  }
  /** The latest run of a schedule that created a task (R6-13 skip-while-open). */
  lastCreatedRun(scheduleId: number): ScheduleRunRow | undefined {
    const r = this.db.get("SELECT * FROM schedule_runs WHERE schedule_id = ? AND state IN ('created', 'pending') ORDER BY id DESC LIMIT 1", scheduleId);
    return r ? toRun(r) : undefined;
  }
  latestRateLimit(): { info: unknown; createdAt: string } | null {
    const r = this.db.get<{ info: string; created_at: string }>('SELECT info, created_at FROM rate_limits ORDER BY id DESC LIMIT 1');
    return r ? { info: JSON.parse(r.info) as unknown, createdAt: r.created_at } : null;
  }

  // messages
  addMessage(m: {
    projectId: string;
    entityId: string;
    sessionId?: string | null;
    turnId?: number | null;
    role: MessageRole;
    kind: MessageKind;
    content: unknown;
    delivery?: 'queued' | 'delivered' | null;
  }): MessageView {
    const { lastInsertRowid } = this.db.run(
      'INSERT INTO messages (project_id, entity_id, session_id, turn_id, role, kind, content, delivery, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      m.projectId,
      m.entityId,
      m.sessionId ?? null,
      m.turnId ?? null,
      m.role,
      m.kind,
      JSON.stringify(m.content),
      m.delivery ?? null,
      nowIso(),
    );
    return this.getMessage(lastInsertRowid)!;
  }
  getMessage(id: number): MessageView | undefined {
    const r = this.db.get('SELECT * FROM messages WHERE id = ?', id);
    return r ? toMessage(r) : undefined;
  }
  messagesFor(projectId: string, entityId: string, afterId = 0): MessageView[] {
    return this.db
      .all('SELECT * FROM messages WHERE project_id = ? AND entity_id = ? AND id > ? ORDER BY id', projectId, entityId, afterId)
      .map(toMessage);
  }
  queuedMessages(projectId: string, entityId: string): MessageView[] {
    return this.db
      .all("SELECT * FROM messages WHERE project_id = ? AND entity_id = ? AND delivery = 'queued' ORDER BY id", projectId, entityId)
      .map(toMessage);
  }
  setDelivery(id: number, delivery: 'queued' | 'delivered'): MessageView | undefined {
    this.db.run('UPDATE messages SET delivery = ? WHERE id = ?', delivery, id);
    return this.getMessage(id);
  }

  // queue
  enqueue(projectId: string, entityId: string, role: string, kind: QueueKind = 'start', recovery = false): void {
    this.db.run(
      'INSERT INTO queue (project_id, entity_id, role, kind, enqueued_at, recovery) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, entity_id) DO NOTHING',
      projectId,
      entityId,
      role,
      kind,
      nowIso(),
      recovery ? 1 : 0,
    );
  }
  /** Put an entry back with its original kind and enqueued_at (a launch that could not proceed). */
  requeue(e: QueueEntry): void {
    this.db.run(
      'INSERT INTO queue (project_id, entity_id, role, kind, enqueued_at, recovery) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, entity_id) DO NOTHING',
      e.projectId,
      e.entityId,
      e.role,
      e.kind,
      e.enqueuedAt,
      e.recovery ? 1 : 0,
    );
  }
  dequeueProject(projectId: string): QueueEntry[] {
    const q = this.queue().filter((e) => e.projectId === projectId);
    this.db.run('DELETE FROM queue WHERE project_id = ?', projectId);
    return q;
  }
  dequeue(projectId: string, entityId: string): void {
    this.db.run('DELETE FROM queue WHERE project_id = ? AND entity_id = ?', projectId, entityId);
  }
  queue(): QueueEntry[] {
    const rows = this.db
      .all('SELECT * FROM queue ORDER BY recovery DESC, enqueued_at, rowid')
      .map((r) => ({
        projectId: r.project_id as string,
        entityId: r.entity_id as string,
        role: r.role as string,
        kind: r.kind as QueueKind,
        enqueuedAt: r.enqueued_at as string,
        recovery: b(r.recovery),
      }));
    // R12-10 / review #11: a REQ plan review is served ahead of plain task `start` entries only
    // (answers, resumes and restarts keep their place), within its recovery class
    const isStart = (e: QueueEntry) => e.kind === 'start' && e.entityId.startsWith('TASK-');
    const out: QueueEntry[] = [];
    for (const e of rows) {
      if ((e.kind === 'review' || e.kind === 'verify') && e.entityId.startsWith('REQ-')) {
        let i = out.length;
        while (i > 0 && isStart(out[i - 1]!) && out[i - 1]!.recovery === e.recovery) i--;
        out.splice(i, 0, e);
      } else out.push(e);
    }
    return out;
  }

  // pending ops (R3-2)
  addPendingOp(projectId: string, kind: string, proposal: string, snapshot: unknown): number {
    return this.db.run(
      'INSERT INTO pending_ops (project_id, kind, proposal, snapshot, created_at) VALUES (?, ?, ?, ?, ?)',
      projectId,
      kind,
      proposal,
      JSON.stringify(snapshot),
      nowIso(),
    ).lastInsertRowid;
  }
  updatePendingOp(id: number, snapshot: unknown): void {
    this.db.run('UPDATE pending_ops SET snapshot = ? WHERE id = ?', JSON.stringify(snapshot), id);
  }
  deletePendingOp(id: number): void {
    this.db.run('DELETE FROM pending_ops WHERE id = ?', id);
  }
  pendingOps(projectId: string): { id: number; kind: string; proposal: string; snapshot: unknown; createdAt: string }[] {
    return this.db.all('SELECT * FROM pending_ops WHERE project_id = ? ORDER BY id', projectId).map((r) => ({
      id: Number(r.id),
      kind: r.kind as string,
      proposal: r.proposal as string,
      snapshot: JSON.parse(r.snapshot as string) as unknown,
      createdAt: r.created_at as string,
    }));
  }

  // needs-you
  /**
   * Raise (or refresh) a flag. One open flag per entity + reason; with `key` (R3-9: a proposal
   * id carried as the "<key>: " detail prefix), one open flag per entity + reason + key.
   */
  raiseNeedsYou(projectId: string, entityId: string, reason: NeedsYouReason, detail = '', key?: string): NeedsYouItem {
    const existing = key
      ? this.db.get<{ id: number }>(
          'SELECT id FROM needs_you WHERE project_id = ? AND entity_id = ? AND reason = ? AND cleared_at IS NULL AND substr(detail, 1, ?) = ?',
          projectId,
          entityId,
          reason,
          key.length + 1,
          `${key}:`,
        )
      : this.db.get<{ id: number }>(
          'SELECT id FROM needs_you WHERE project_id = ? AND entity_id = ? AND reason = ? AND cleared_at IS NULL',
          projectId,
          entityId,
          reason,
        );
    if (existing) {
      this.db.run('UPDATE needs_you SET detail = ? WHERE id = ?', detail, existing.id);
      return this.openNeedsYou(projectId).find((n) => n.id === existing.id)!;
    }
    const { lastInsertRowid } = this.db.run(
      'INSERT INTO needs_you (project_id, entity_id, reason, detail, raised_at) VALUES (?, ?, ?, ?, ?)',
      projectId,
      entityId,
      reason,
      detail,
      nowIso(),
    );
    return this.openNeedsYou(projectId).find((n) => n.id === lastInsertRowid)!;
  }
  clearNeedsYou(projectId: string, entityId: string, reason?: NeedsYouReason): number {
    if (reason)
      return this.db.run(
        'UPDATE needs_you SET cleared_at = ? WHERE project_id = ? AND entity_id = ? AND reason = ? AND cleared_at IS NULL',
        nowIso(),
        projectId,
        entityId,
        reason,
      ).changes;
    return this.db.run('UPDATE needs_you SET cleared_at = ? WHERE project_id = ? AND entity_id = ? AND cleared_at IS NULL', nowIso(), projectId, entityId)
      .changes;
  }
  /**
   * Clear the open flags of `entityId` except proposal flags (detail "PROP-nnn: …", R3-9): those
   * clear only when that proposal is opened, accepted or rejected.
   */
  clearNeedsYouUnkeyed(projectId: string, entityId: string): number {
    return this.db.run(
      "UPDATE needs_you SET cleared_at = ? WHERE project_id = ? AND entity_id = ? AND cleared_at IS NULL AND reason <> 'question' AND NOT (detail GLOB 'PROP-[0-9][0-9][0-9]*:*')",
      nowIso(),
      projectId,
      entityId,
    ).changes;
  }
  /** R3-9: clear the open flags of `entityId` whose detail starts with "<key>:". */
  clearNeedsYouKeyed(projectId: string, entityId: string, key: string): number {
    return this.db.run(
      'UPDATE needs_you SET cleared_at = ? WHERE project_id = ? AND entity_id = ? AND cleared_at IS NULL AND substr(detail, 1, ?) = ?',
      nowIso(),
      projectId,
      entityId,
      key.length + 1,
      `${key}:`,
    ).changes;
  }
  openNeedsYou(projectId?: string): NeedsYouItem[] {
    const rows = projectId
      ? this.db.all('SELECT * FROM needs_you WHERE cleared_at IS NULL AND project_id = ? ORDER BY raised_at, id', projectId)
      : this.db.all('SELECT * FROM needs_you WHERE cleared_at IS NULL ORDER BY raised_at, id');
    return rows.map((r) => ({
      id: Number(r.id),
      projectId: r.project_id as string,
      entityId: r.entity_id as string,
      reason: r.reason as NeedsYouReason,
      detail: r.detail as string,
      raisedAt: r.raised_at as string,
    }));
  }

  // questions (D-29, R5-5): one batch ("round") per ask_user call
  addQuestions(projectId: string, entityId: string, sessionId: string | null, turnId: number | null, qs: { text: string; options: string[] | null }[]): QuestionRow[] {
    return this.db.tx(() => {
      const round = (this.db.get<{ r: number | null }>('SELECT MAX(round) AS r FROM questions WHERE project_id = ? AND entity_id = ?', projectId, entityId)?.r ?? 0) + 1;
      const t = nowIso();
      qs.forEach((q, i) =>
        this.db.run(
          'INSERT INTO questions (project_id, entity_id, session_id, turn_id, question, options, status, created_at, round, idx) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          projectId,
          entityId,
          sessionId,
          turnId,
          q.text,
          q.options && q.options.length ? JSON.stringify(q.options) : null,
          'open',
          t,
          round,
          i,
        ),
      );
      return this.questionsFor(projectId, entityId).filter((q) => q.round === round);
    });
  }
  questionsFor(projectId: string, entityId?: string, status?: QuestionRow['status']): QuestionRow[] {
    const where = ['project_id = ?'];
    const args: unknown[] = [projectId];
    if (entityId !== undefined) {
      where.push('entity_id = ?');
      args.push(entityId);
    }
    if (status !== undefined) {
      where.push('status = ?');
      args.push(status);
    }
    return this.db.all(`SELECT * FROM questions WHERE ${where.join(' AND ')} ORDER BY round, idx, id`, ...args).map(toQuestion);
  }
  openQuestions(projectId: string, entityId?: string): QuestionRow[] {
    return this.questionsFor(projectId, entityId, 'open');
  }
  answerQuestion(id: number, answer: string): void {
    this.db.run("UPDATE questions SET status = 'answered', answer = ?, answered_at = ? WHERE id = ? AND status = 'open'", answer, nowIso(), id);
  }
  /** R5-11: close every open question of an entity (cancel, skip, handoff, reject…). */
  closeQuestions(projectId: string, entityId: string): number {
    return this.db.run("UPDATE questions SET status = 'cancelled', answered_at = ? WHERE project_id = ? AND entity_id = ? AND status = 'open'", nowIso(), projectId, entityId)
      .changes;
  }

  // staged planning proposal (R5-1)
  stagePlanningDraft(d: { projectId: string; requestId: string; round: number; title: string; summary: string; rationale: string; files: unknown }): void {
    this.db.run(
      `INSERT INTO planning_drafts (project_id, request_id, round, title, summary, rationale, files, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, request_id, round) DO UPDATE SET title = excluded.title, summary = excluded.summary, rationale = excluded.rationale, files = excluded.files, updated_at = excluded.updated_at`,
      d.projectId,
      d.requestId,
      d.round,
      d.title,
      d.summary,
      d.rationale,
      JSON.stringify(d.files),
      nowIso(),
    );
  }
  planningDraft(projectId: string, requestId: string, round: number): PlanningDraftRow | undefined {
    const r = this.db.get('SELECT * FROM planning_drafts WHERE project_id = ? AND request_id = ? AND round = ?', projectId, requestId, round);
    return r
      ? {
          title: r.title as string,
          summary: r.summary as string,
          rationale: r.rationale as string,
          files: JSON.parse(r.files as string) as PlanningDraftRow['files'],
          round: Number(r.round),
        }
      : undefined;
  }
  /** Every staged draft of other requests (R5-14 ADR numbers). */
  planningDrafts(projectId: string): (PlanningDraftRow & { requestId: string })[] {
    return this.db.all('SELECT * FROM planning_drafts WHERE project_id = ?', projectId).map((r) => ({
      requestId: r.request_id as string,
      title: r.title as string,
      summary: r.summary as string,
      rationale: r.rationale as string,
      files: JSON.parse(r.files as string) as PlanningDraftRow['files'],
      round: Number(r.round),
    }));
  }
  deletePlanningDrafts(projectId: string, requestId: string): void {
    this.db.run('DELETE FROM planning_drafts WHERE project_id = ? AND request_id = ?', projectId, requestId);
  }

  // request rounds (R5-2, R5-4)
  requestRound(projectId: string, requestId: string): RequestRoundRow {
    const r = this.db.get<Record<string, unknown>>('SELECT * FROM request_rounds WHERE project_id = ? AND request_id = ?', projectId, requestId);
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    return {
      round: Number(r?.round ?? 0),
      finishedRound: num(r?.finished_round),
      planState: ((r?.plan_state as PlanState | undefined) ?? 'planning') as PlanState,
      revision: Number(r?.revision ?? 0),
      finishedRevision: num(r?.finished_revision),
      baseCommit: (r?.base_commit as string | null | undefined) ?? null,
      planEpoch: Number(r?.plan_epoch ?? 0),
    };
  }
  /** M12 (R12-1, R12-3): update the plan_state machine of the request's current planning round. */
  setPlanState(projectId: string, requestId: string, patch: { planState?: PlanState; revision?: number; finishedRevision?: number | null; finishedRound?: number | null; baseCommit?: string | null; bumpEpoch?: boolean }): void {
    this.db.run('INSERT INTO request_rounds (project_id, request_id, round) VALUES (?, ?, 0) ON CONFLICT(project_id, request_id) DO NOTHING', projectId, requestId);
    const cols: [string, unknown][] = [];
    if (patch.planState !== undefined) cols.push(['plan_state', patch.planState]);
    if (patch.revision !== undefined) cols.push(['revision', patch.revision]);
    if (patch.finishedRevision !== undefined) cols.push(['finished_revision', patch.finishedRevision]);
    if (patch.finishedRound !== undefined) cols.push(['finished_round', patch.finishedRound]);
    if (patch.baseCommit !== undefined) cols.push(['base_commit', patch.baseCommit]);
    if (patch.bumpEpoch) this.db.run('UPDATE request_rounds SET plan_epoch = plan_epoch + 1 WHERE project_id = ? AND request_id = ?', projectId, requestId);
    if (!cols.length) return;
    this.db.run(`UPDATE request_rounds SET ${cols.map(([c]) => `${c} = ?`).join(', ')} WHERE project_id = ? AND request_id = ?`, ...cols.map(([, v]) => v), projectId, requestId);
  }
  bumpRequestRound(projectId: string, requestId: string): number {
    this.db.run(
      "INSERT INTO request_rounds (project_id, request_id, round) VALUES (?, ?, 1) ON CONFLICT(project_id, request_id) DO UPDATE SET round = round + 1, plan_state = 'planning', revision = 0, finished_revision = NULL, base_commit = NULL, plan_epoch = plan_epoch + 1",
      projectId,
      requestId,
    );
    return this.requestRound(projectId, requestId).round;
  }
  setFinishedRound(projectId: string, requestId: string, round: number | null): void {
    this.db.run(
      'INSERT INTO request_rounds (project_id, request_id, round, finished_round) VALUES (?, ?, 0, ?) ON CONFLICT(project_id, request_id) DO UPDATE SET finished_round = excluded.finished_round',
      projectId,
      requestId,
      round,
    );
  }

  // status lines
  setStatusLine(projectId: string, entityId: string, text: string): void {
    this.db.run(
      'INSERT INTO status_lines (project_id, entity_id, text, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(project_id, entity_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at',
      projectId,
      entityId,
      text,
      nowIso(),
    );
  }
  clearStatusLine(projectId: string, entityId: string): void {
    this.db.run('DELETE FROM status_lines WHERE project_id = ? AND entity_id = ?', projectId, entityId);
  }
  statusLines(projectId: string): Map<string, string> {
    return new Map(
      this.db.all<{ entity_id: string; text: string }>('SELECT entity_id, text FROM status_lines WHERE project_id = ?', projectId).map((r) => [
        r.entity_id,
        r.text,
      ]),
    );
  }

  // ---------------------------------------------------------------- M9: pull requests (A3, R9-9, R9-10)
  getPr(projectId: string, taskId: string): PrRow | undefined {
    const r = this.db.get('SELECT * FROM prs WHERE project_id = ? AND task_id = ?', projectId, taskId);
    return r ? toPr(r) : undefined;
  }
  prs(filter: { projectId?: string; states?: PrRow['state'][] } = {}): PrRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId) {
      where.push('project_id = ?');
      args.push(filter.projectId);
    }
    if (filter.states?.length) {
      where.push(`state IN (${filter.states.map(() => '?').join(',')})`);
      args.push(...filter.states);
    }
    return this.db.all(`SELECT * FROM prs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at`, ...args).map(toPr);
  }
  upsertPr(p: Omit<PrRow, 'createdAt' | 'updated' | 'note' | 'mergedSha'> & { note?: string | null; mergedSha?: string | null }): PrRow {
    const t = nowIso();
    this.db.run(
      `INSERT INTO prs (project_id, task_id, number, url, repo, host, head_ref, base, head_sha, state, body, note, merged_sha, created_at, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, task_id) DO UPDATE SET number = excluded.number, url = excluded.url, repo = excluded.repo, host = excluded.host,
         head_ref = excluded.head_ref, base = excluded.base, head_sha = excluded.head_sha, state = excluded.state, body = excluded.body,
         note = excluded.note, merged_sha = excluded.merged_sha, updated = excluded.updated`,
      p.projectId,
      p.taskId,
      p.number,
      p.url,
      p.repo,
      p.host,
      p.headRef,
      p.base,
      p.headSha,
      p.state,
      p.body,
      p.note ?? null,
      p.mergedSha ?? null,
      t,
      t,
    );
    return this.getPr(p.projectId, p.taskId)!;
  }
  updatePr(projectId: string, taskId: string, patch: Partial<Pick<PrRow, 'headSha' | 'state' | 'body' | 'note' | 'mergedSha'>>): void {
    const map: Record<string, string> = { headSha: 'head_sha', state: 'state', body: 'body', note: 'note', mergedSha: 'merged_sha' };
    const cols: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      cols.push(`${map[k]} = ?`);
      vals.push(v);
    }
    if (!cols.length) return;
    cols.push('updated = ?');
    vals.push(nowIso());
    this.db.run(`UPDATE prs SET ${cols.join(', ')} WHERE project_id = ? AND task_id = ?`, ...vals, projectId, taskId);
  }

  // M9 (R9-11): what a merge recorded as merged (branch deletion only when the tip still equals it)
  recordMerge(m: { projectId: string; taskId: string; strategy: string; mergedSha: string; resultSha: string | null; target: string }): void {
    this.db.run(
      `INSERT INTO merge_records (project_id, task_id, strategy, merged_sha, result_sha, target, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, task_id) DO UPDATE SET strategy = excluded.strategy, merged_sha = excluded.merged_sha, result_sha = excluded.result_sha, target = excluded.target, created_at = excluded.created_at`,
      m.projectId,
      m.taskId,
      m.strategy,
      m.mergedSha,
      m.resultSha,
      m.target,
      nowIso(),
    );
  }
  mergeRecord(projectId: string, taskId: string): { strategy: string; mergedSha: string; resultSha: string | null; target: string; createdAt: string } | undefined {
    const r = this.db.get('SELECT * FROM merge_records WHERE project_id = ? AND task_id = ?', projectId, taskId);
    return r
      ? { strategy: r.strategy as string, mergedSha: r.merged_sha as string, resultSha: (r.result_sha as string | null) ?? null, target: r.target as string, createdAt: r.created_at as string }
      : undefined;
  }

  /** R9-6: a server-made turn (revert) on a synthetic session row (role 'revert', never resumed). */
  addRevertTurn(t: { projectId: string; entityId: string; requestId: string | null; cwd: string; commitBefore: string; commitAfter: string; summary: string }): TurnRow {
    const s = this.createSession({ projectId: t.projectId, entityId: t.entityId, requestId: t.requestId, role: 'revert', cwd: t.cwd, mode: 'edit' });
    this.updateSession(s.id, { status: 'ended' });
    const turn = this.startTurn(s.id, null, t.commitBefore, null);
    this.db.run("UPDATE turns SET kind = 'revert' WHERE id = ?", turn.id);
    this.endTurn(turn.id, { status: 'done', summary: t.summary, commitAfter: t.commitAfter });
    return this.getTurn(turn.id)!;
  }

  // ---------------------------------------------------------------- M10: terminal tokens (B1, R9-13)
  addTerminalToken(t: { label: string; hash: string; projectId: string | null }): TerminalTokenRow {
    const { lastInsertRowid } = this.db.run('INSERT INTO terminal_tokens (label, hash, project_id, created_at) VALUES (?, ?, ?, ?)', t.label, t.hash, t.projectId, nowIso());
    return this.terminalTokens().find((x) => x.id === lastInsertRowid)!;
  }
  terminalTokens(): TerminalTokenRow[] {
    return this.db.all('SELECT * FROM terminal_tokens ORDER BY id').map(toToken);
  }
  terminalTokenByHash(hash: string): (TerminalTokenRow & { hash: string }) | undefined {
    const r = this.db.get('SELECT * FROM terminal_tokens WHERE hash = ?', hash);
    return r ? { ...toToken(r), hash: r.hash as string } : undefined;
  }
  revokeTerminalToken(id: number): boolean {
    return this.db.run('UPDATE terminal_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', nowIso(), id).changes > 0;
  }
  touchTerminalToken(id: number): void {
    this.db.run('UPDATE terminal_tokens SET last_used_at = ? WHERE id = ?', nowIso(), id);
  }
  addTerminalItem(tokenId: number, projectId: string, entityId: string): void {
    this.db.run('INSERT OR IGNORE INTO terminal_items (token_id, project_id, entity_id, created_at) VALUES (?, ?, ?, ?)', tokenId, projectId, entityId, nowIso());
  }
  terminalOwns(tokenId: number, projectId: string, entityId: string): boolean {
    return !!this.db.get('SELECT 1 AS x FROM terminal_items WHERE token_id = ? AND project_id = ? AND entity_id = ?', tokenId, projectId, entityId);
  }

  // ---------------------------------------------------------------- M10: adopted sessions and tasks (R9-1)
  adoptTask(projectId: string, taskId: string, sourceSessionId: string, sourceCwd: string | null): void {
    this.db.run(
      'INSERT OR REPLACE INTO adopted_tasks (project_id, task_id, source_session_id, source_cwd, created_at) VALUES (?, ?, ?, ?, ?)',
      projectId,
      taskId,
      sourceSessionId,
      sourceCwd,
      nowIso(),
    );
  }
  adoptedTask(projectId: string, taskId: string): { sourceSessionId: string; sourceCwd: string | null } | undefined {
    const r = this.db.get('SELECT * FROM adopted_tasks WHERE project_id = ? AND task_id = ?', projectId, taskId);
    return r ? { sourceSessionId: r.source_session_id as string, sourceCwd: (r.source_cwd as string | null) ?? null } : undefined;
  }
  /** Every Claude session id Specboard knows for a project (its own sessions, adopted ones, adopted-task sources). */
  knownClaudeSessionIds(projectId: string): Set<string> {
    const ids = new Set<string>();
    for (const r of this.db.all<{ c: string | null }>('SELECT claude_session_id AS c FROM sessions WHERE project_id = ?', projectId)) if (r.c) ids.add(r.c);
    for (const r of this.db.all<{ c: string | null }>('SELECT t.claude_session_id AS c FROM turns t JOIN sessions s ON s.id = t.session_id WHERE s.project_id = ?', projectId)) if (r.c) ids.add(r.c);
    for (const r of this.db.all<{ c: string }>('SELECT source_session_id AS c FROM adopted_tasks WHERE project_id = ?', projectId)) ids.add(r.c);
    return ids;
  }
  setSessionMeta(id: string, meta: { title?: string | null; fork?: boolean }): void {
    if (meta.title !== undefined) this.db.run('UPDATE sessions SET title = ? WHERE id = ?', meta.title, id);
    if (meta.fork !== undefined) this.db.run('UPDATE sessions SET fork = ? WHERE id = ?', meta.fork ? 1 : 0, id);
  }
  sessionMeta(id: string): { title: string | null; fork: boolean } {
    const r = this.db.get<{ title: string | null; fork: number }>('SELECT title, fork FROM sessions WHERE id = ?', id);
    return { title: r?.title ?? null, fork: r?.fork === 1 };
  }
  // ---------------------------------------------------------------- M14: escalation (§3, §7)

  addEscalation(e: {
    projectId: string;
    entityId: string;
    role: string;
    level: number;
    fromTier: string | null;
    toTier: string | null;
    reason: EscalationReason;
    state?: EscalationState;
    detail?: string | null;
    sessionId?: string | null;
    planEpoch?: number | null;
  }): EscalationRow {
    const { lastInsertRowid } = this.db.run(
      'INSERT INTO model_escalations (project_id, entity_id, role, level, from_tier, to_tier, reason, state, detail, session_id, plan_epoch, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      e.projectId,
      e.entityId,
      e.role,
      e.level,
      e.fromTier,
      e.toTier,
      e.reason,
      e.state ?? 'applied',
      e.detail ?? null,
      e.sessionId ?? null,
      e.planEpoch ?? null,
      nowIso(),
    );
    return toEscalation(this.db.get('SELECT * FROM model_escalations WHERE id = ?', lastInsertRowid)!);
  }
  escalations(projectId: string, entityId: string): EscalationRow[] {
    return this.db.all('SELECT * FROM model_escalations WHERE project_id = ? AND entity_id = ? ORDER BY id', projectId, entityId).map(toEscalation);
  }
  /** Every escalation row of a project (snapshot views compute levels with one query, §13). */
  projectEscalations(projectId: string): EscalationRow[] {
    return this.db.all('SELECT * FROM model_escalations WHERE project_id = ? ORDER BY id', projectId).map(toEscalation);
  }
  setEscalationState(id: number, state: EscalationState, sessionId?: string | null): void {
    this.db.run('UPDATE model_escalations SET state = ?, session_id = COALESCE(?, session_id) WHERE id = ?', state, sessionId ?? null, id);
  }

  // ---------------------------------------------------------------- M14: verification (§5, §7)

  insertVerification(v: { projectId: string; requestId: string; state: VerificationState; commands?: VerifyCommand[]; attempt?: number }): VerificationRow {
    const run = (this.db.get<{ n: number | null }>('SELECT MAX(run) AS n FROM verifications WHERE project_id = ? AND request_id = ?', v.projectId, v.requestId)?.n ?? 0) + 1;
    const t = nowIso();
    const { lastInsertRowid } = this.db.run(
      'INSERT INTO verifications (project_id, request_id, run, attempt, state, commands, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      v.projectId,
      v.requestId,
      run,
      v.attempt ?? 1,
      v.state,
      JSON.stringify(v.commands ?? []),
      t,
      t,
    );
    return this.getVerification(lastInsertRowid)!;
  }
  getVerification(id: number): VerificationRow | undefined {
    const r = this.db.get('SELECT * FROM verifications WHERE id = ?', id);
    return r ? toVerification(r) : undefined;
  }
  verificationsFor(projectId: string, requestId: string): VerificationRow[] {
    return this.db.all('SELECT * FROM verifications WHERE project_id = ? AND request_id = ? ORDER BY run', projectId, requestId).map(toVerification);
  }
  projectVerifications(projectId: string): VerificationRow[] {
    return this.db.all('SELECT * FROM verifications WHERE project_id = ? ORDER BY request_id, run', projectId).map(toVerification);
  }
  latestVerification(projectId: string, requestId: string): VerificationRow | undefined {
    const r = this.db.get('SELECT * FROM verifications WHERE project_id = ? AND request_id = ? ORDER BY run DESC LIMIT 1', projectId, requestId);
    return r ? toVerification(r) : undefined;
  }
  openVerification(projectId: string, requestId: string): VerificationRow | undefined {
    const qs = OPEN_VERIFICATION_STATES.map(() => '?').join(',');
    const r = this.db.get(`SELECT * FROM verifications WHERE project_id = ? AND request_id = ? AND state IN (${qs}) ORDER BY run DESC LIMIT 1`, projectId, requestId, ...OPEN_VERIFICATION_STATES);
    return r ? toVerification(r) : undefined;
  }
  openVerifications(): VerificationRow[] {
    const qs = OPEN_VERIFICATION_STATES.map(() => '?').join(',');
    return this.db.all(`SELECT * FROM verifications WHERE state IN (${qs}) ORDER BY id`, ...OPEN_VERIFICATION_STATES).map(toVerification);
  }
  verificationForSession(sessionId: string): VerificationRow | undefined {
    const r = this.db.get('SELECT * FROM verifications WHERE session_id = ? ORDER BY id DESC LIMIT 1', sessionId);
    return r ? toVerification(r) : undefined;
  }
  updateVerification(
    id: number,
    patch: Partial<{
      state: VerificationState;
      attempt: number;
      baseCommit: string | null;
      worktree: string | null;
      commands: VerifyCommand[];
      results: VerifyResult[] | null;
      verdict: 'pass' | 'fail' | null;
      summary: string | null;
      criteria: VerifyCriterion[] | null;
      followups: VerifyFollowup[] | null;
      sessionId: string | null;
      decidedBy: 'agent' | 'user' | null;
      overrideReason: string | null;
      error: string | null;
    }>,
  ): void {
    const map: Record<string, string> = {
      state: 'state',
      attempt: 'attempt',
      baseCommit: 'base_commit',
      worktree: 'worktree',
      commands: 'commands',
      results: 'results',
      verdict: 'verdict',
      summary: 'summary',
      criteria: 'criteria',
      followups: 'followups',
      sessionId: 'session_id',
      decidedBy: 'decided_by',
      overrideReason: 'override_reason',
      error: 'error',
    };
    const json = new Set(['commands', 'results', 'criteria', 'followups']);
    const cols: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      cols.push(`${map[k]} = ?`);
      vals.push(json.has(k) ? (v === null ? null : JSON.stringify(v)) : v);
    }
    if (!cols.length) return;
    cols.push('updated_at = ?');
    vals.push(nowIso());
    this.db.run(`UPDATE verifications SET ${cols.join(', ')} WHERE id = ?`, ...vals, id);
  }
  /** R6-1 style: record a verdict once (only while the run is reviewing and undecided). */
  recordVerificationVerdict(id: number, v: { verdict: 'pass' | 'fail'; summary: string; criteria: VerifyCriterion[]; followups: VerifyFollowup[]; sessionId: string }): boolean {
    return this.db.tx(() => {
      const cur = this.getVerification(id);
      if (!cur || cur.verdict || cur.state !== 'reviewing' || cur.sessionId !== v.sessionId) return false;
      this.updateVerification(id, { verdict: v.verdict, summary: v.summary, criteria: v.criteria, followups: v.followups, decidedBy: 'agent' });
      return true;
    });
  }

  // ---------------------------------------------------------------- M14 Addendum A: usage-limit pause

  getLimitPause(): LimitPauseRow | null {
    const r = this.db.get('SELECT * FROM limit_pause WHERE id = 1');
    if (!r) return null;
    return {
      window: (r.window as string | null) ?? null,
      opusOnly: b(r.opus_only),
      resetsAt: r.resets_at as string,
      estimated: b(r.estimated),
      probeSession: (r.probe_session as string | null) ?? null,
      hold: b(r.hold),
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    };
  }
  /** A-1: create or extend the pause (never shortened unless `force`, i.e. the server reset it). */
  setLimitPause(p: { window: string | null; opusOnly: boolean; resetsAt: string; estimated: boolean; force?: boolean }): LimitPauseRow {
    const cur = this.getLimitPause();
    const t = nowIso();
    if (!cur) {
      this.db.run(
        'INSERT INTO limit_pause (id, window, opus_only, resets_at, estimated, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)',
        p.window,
        p.opusOnly ? 1 : 0,
        p.resetsAt,
        p.estimated ? 1 : 0,
        t,
        t,
      );
    } else {
      const later = p.force || Date.parse(p.resetsAt) > Date.parse(cur.resetsAt);
      // a full (non-Opus) pause widens an Opus-only one; never the other way round
      const opusOnly = cur.opusOnly && p.opusOnly;
      this.db.run(
        'UPDATE limit_pause SET window = ?, opus_only = ?, resets_at = ?, estimated = ?, probe_session = NULL, updated_at = ? WHERE id = 1',
        later ? p.window : cur.window,
        opusOnly ? 1 : 0,
        later ? p.resetsAt : cur.resetsAt,
        later ? (p.estimated ? 1 : 0) : cur.estimated ? 1 : 0,
        t,
      );
    }
    return this.getLimitPause()!;
  }
  setLimitPauseProbe(sessionId: string | null): void {
    this.db.run('UPDATE limit_pause SET probe_session = ?, updated_at = ? WHERE id = 1', sessionId, nowIso());
  }
  /** A-6/A-7: "Don't auto-resume" holds the pause until the user resumes. */
  setLimitPauseHold(hold: boolean): void {
    this.db.run('UPDATE limit_pause SET hold = ?, updated_at = ? WHERE id = 1', hold ? 1 : 0, nowIso());
  }
  clearLimitPause(): void {
    this.db.run('DELETE FROM limit_pause WHERE id = 1');
  }
  /** A-2: sessions waiting for the usage limit, in the order they were stopped. */
  limitWaitingSessions(): SessionRow[] {
    return this.db.all("SELECT * FROM sessions WHERE status = 'waiting_limit' ORDER BY limit_wait_at, rowid").map(toSession);
  }
  markLimitWaiting(sessionId: string): void {
    const t = nowIso();
    this.db.run("UPDATE sessions SET status = 'waiting_limit', limit_wait_at = COALESCE(limit_wait_at, ?), updated_at = ? WHERE id = ?", t, t, sessionId);
  }

  adoptedSessions(projectId: string): SessionRow[] {
    return this.db
      .all("SELECT * FROM sessions WHERE project_id = ? AND origin = 'adopted' ORDER BY created_at DESC, rowid DESC", projectId)
      .map(toSession);
  }
}

// ---------- M9/M10 rows ----------

export type PrState = 'open' | 'merged' | 'closed' | 'merged_pending';
export interface PrRow {
  projectId: string;
  taskId: string;
  number: number;
  url: string;
  /** owner/name of the repository the PR lives in (R9-10) */
  repo: string;
  /** GitHub host derived from the remote URL (R9-8) */
  host: string;
  /** the --head value (`<owner>:<branch>` for forks) */
  headRef: string;
  base: string;
  /** the branch sha of the last successful push (R9-9) */
  headSha: string | null;
  state: PrState;
  body: string;
  note: string | null;
  mergedSha: string | null;
  createdAt: string;
  updated: string;
}
function toPr(r: Record<string, unknown>): PrRow {
  return {
    projectId: r.project_id as string,
    taskId: r.task_id as string,
    number: Number(r.number),
    url: r.url as string,
    repo: r.repo as string,
    host: r.host as string,
    headRef: r.head_ref as string,
    base: r.base as string,
    headSha: (r.head_sha as string | null) ?? null,
    state: r.state as PrState,
    body: r.body as string,
    note: (r.note as string | null) ?? null,
    mergedSha: (r.merged_sha as string | null) ?? null,
    createdAt: r.created_at as string,
    updated: r.updated as string,
  };
}

export interface TerminalTokenRow {
  id: number;
  label: string;
  /** null = a user-scope token (explicit opt-in, R9-13) */
  projectId: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}
function toToken(r: Record<string, unknown>): TerminalTokenRow {
  return {
    id: Number(r.id),
    label: r.label as string,
    projectId: (r.project_id as string | null) ?? null,
    createdAt: r.created_at as string,
    lastUsedAt: (r.last_used_at as string | null) ?? null,
    revokedAt: (r.revoked_at as string | null) ?? null,
  };
}
