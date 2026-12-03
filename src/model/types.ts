// Shared types for the Specboard repo file model and state machine.
// This file is the contract between modules. Change it deliberately.

// ---------- IDs ----------

export type IdKind = 'REQ' | 'TASK' | 'PROP' | 'ADR';
/** e.g. "REQ-001", "TASK-012", "PROP-007", "ADR-003". Numbers are zero-padded to at least 3 digits. */
export type EntityId = string;

// ---------- Request ----------

export const REQUEST_STATUSES = [
  'intake', // captured, not yet clarified
  'clarifying', // clarifier session asking questions
  'proposed', // planner wrote plan + tasks + proposal; waiting for user Accept/Reject ("Needs you: approve")
  'active', // proposal accepted; tasks exist and are being worked
  'verifying', // M14 (D14-15): every task closed; a verifier checks the request on the base branch
  'done', // all tasks done
  'cancelled',
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export interface RequestFrontmatter {
  id: EntityId;
  title: string;
  status: RequestStatus;
  /** 0..100, the clarifier's latest confidence; null before clarification */
  confidence: number | null;
  /** task IDs belonging to this request, in order */
  tasks: EntityId[];
  /** current proposal ID (latest), or null */
  proposal: EntityId | null;
  /** true when clarification was skipped for a trivial request */
  clarification_skipped?: boolean;
  skip_reason?: string | null;
  /** true when the request was activated directly without a planning proposal (D-2) */
  proposal_skipped?: boolean;
  /** who filed the request; absent = user (D-3, D-12) */
  created_by?: Actor;
  /** M10 (R9-13): 'terminal' = filed by a terminal Claude Code client over /mcp */
  created_via?: 'terminal';
  /** M10 (R9-13): the label of the terminal token that filed it */
  terminal_label?: string;
  /** options from the New request dialog, applied to tasks created for this request (D-13) */
  task_defaults?: TaskDefaults;
  /** M14 (§7): the latest verification verdict; absent until the first one */
  verification?: RequestVerification;
  /**
   * M15 (§1.1, R15-6): the plan's review focus, most likely first (≤ 6). The owner of item n is
   * the task whose test step tags it (`steps[].focus` contains n). Absent before M15.
   */
  review_focus?: string[];
  created: string; // ISO 8601 with offset
  updated: string;
}

/** Canonical body section headings, in canonical order. */
export const REQUEST_SECTIONS = [
  'Original request',
  'Clarification log',
  'Assumptions',
  'Acceptance criteria',
  'Plan',
  'Spec impact',
] as const;

/** M14 (§7): request frontmatter `verification`. */
export interface RequestVerification {
  result: 'pass' | 'fail' | 'overridden';
  run: number;
  base_commit: string | null;
  at: string;
  reason?: string;
}

// ---------- Model tiers (M14) ----------

/** M14 (§0): tiers in ascending order. Repo files store only tiers, never model ids (D14-1). */
export const MODEL_TIERS = ['haiku', 'sonnet', 'opus'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
/** Who set a task's tier (§2.1). */
export const MODEL_SET_BY = ['planner', 'user', 'verifier'] as const;
export type ModelSetBy = (typeof MODEL_SET_BY)[number];

// ---------- Task ----------

export const TASK_STATUSES = [
  'draft', // created by the planner; waits for the planning proposal to be accepted (D-1)
  'planned', // To Do: waiting to be started
  'queued', // started, waiting for a free agent slot
  'planning', // read-only plan turn running (plan-first)
  'awaiting_plan_confirm', // plan ready; user must Confirm or Revise ("Needs you")
  'in_progress', // implementing (agent turn running or idle between turns before review)
  'ai_review_plan', // reviewer session reviewing the plan / plan revision loop (D-4)
  'ai_review_changes', // reviewer session reviewing the changes / revision loop (D-4)
  'review', // finished work waiting for user
  'done', // branch merged into its target (base branch, or lead's branch for subtasks)
  'abandoned',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** M14 Addendum B: 'auto' — the project's Auto toggle (confirm_plan only, through the orchestrator's guarded path) */
export type Actor = 'user' | 'agent' | 'system' | 'auto';

export interface TaskFrontmatter {
  id: EntityId;
  /** parent request ID */
  parent: EntityId;
  title: string;
  status: TaskStatus;
  /** ordering within the request (1-based) */
  order: number;
  /** git branch, e.g. "specboard/TASK-012-session-tokens"; null until created */
  branch: string | null;
  /** spec paths this task touches/implements, relative to spec/, e.g. ["features/auth.md"] */
  spec_refs: string[];
  /** lead task ID when this is a subtask, else null */
  parent_task: EntityId | null;
  /** task IDs that must be done before this one can start */
  depends_on: EntityId[];
  plan_first: boolean;
  lead: boolean;
  /** AI review rounds: 0 = off */
  review_rounds: number;
  review_at: ReviewStage[];
  /** when the user confirmed the plan; survives stop/restart (D-6). null until confirmed. */
  plan_confirmed_at: string | null;
  /** who filed this task */
  created_by: Actor;
  /** how the task was created (D-3). Only 'todo' forces plan_first. */
  created_via: CreatedVia;
  /** M14 (§2.1): model tier for this task's implementer; absent/null = inherit */
  model?: ModelTier | null;
  /** M14: one line, ≤ 200 chars: why this tier */
  model_reason?: string | null;
  /** M14: who set the tier */
  model_set_by?: ModelSetBy | null;
  /** M15 (§1.1): every file the task creates, modifies, tests or deletes (planner contract) */
  files?: PlanFile[];
  /** M15 (§1.1): what the task consumes from earlier tasks / existing code and produces for later tasks */
  interfaces?: TaskInterfaces;
  /** M15 (§4): the "no tests: <reason>" escape */
  no_tests?: string;
  /** M15 (R15-2): the task's steps — the source of truth; `## Steps` is regenerated from it */
  steps?: PlanStep[];
  created: string;
  updated: string;
}

// ---------- Structured plans (M15) ----------

export const PLAN_FILE_ACTIONS = ['create', 'modify', 'test', 'delete'] as const;
export type PlanFileAction = (typeof PLAN_FILE_ACTIONS)[number];
export interface PlanFile {
  /** repo-relative, forward slashes */
  path: string;
  action: PlanFileAction;
  /** its single responsibility */
  role: string;
}
export interface InterfaceConsumed {
  name: string;
  signature: string;
  /** "TASK-n" or "existing" */
  from: string;
}
export interface InterfaceProduced {
  name: string;
  signature: string;
}
export interface TaskInterfaces {
  consumes: InterfaceConsumed[];
  produces: InterfaceProduced[];
}
export const PLAN_STEP_KINDS = ['test', 'run', 'implement', 'other'] as const;
export type PlanStepKind = (typeof PLAN_STEP_KINDS)[number];
export interface PlanStep {
  kind: PlanStepKind;
  text: string;
  /** required for kind "run" (structured plans on) */
  command?: string;
  expect?: 'fail' | 'pass';
  /** review-focus item numbers (1-based) this test covers */
  focus?: number[];
  /** only exact copy or an otherwise undetermined algorithm */
  code?: string;
}

export const TASK_SECTIONS = [
  'Description',
  'Acceptance criteria',
  'Steps',
  'Plan',
  'Completion summary',
] as const;

// ---------- Proposal ----------

export const PROPOSAL_STATUSES = ['pending', 'accepted', 'rejected', 'superseded'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export interface ProposalFrontmatter {
  id: EntityId;
  /** request ID this proposal belongs to */
  request: EntityId;
  /** null = the request's planning proposal; a task ID = spec-drift proposal from that task (D-11) */
  origin_task: EntityId | null;
  /** R3-10: short title (≤ 50 chars) used in the commit subject. Defaults from the summary. */
  title: string;
  /**
   * M3: the base-branch commit the proposal was written against (display/diffs only, R3-4).
   * Absent in older files; null outside git.
   */
  base_commit?: string | null;
  status: ProposalStatus;
  rejection_reason: string | null;
  created: string;
  updated: string;
}

/** One proposed spec file. `content: null` means delete the file. */
export interface ProposedFile {
  /** path relative to spec/, forward slashes, e.g. "features/profile.md" */
  path: string;
  content: string | null;
  /**
   * R3-4: what the author saw — "sha256:<hex>" of the LF-normalized content, or "absent".
   * Undefined = unknown (older files): treated as stale unless forced.
   */
  base?: string;
}

// ---------- Parsed documents ----------

/** A markdown body split into level-2 sections. Unknown sections are preserved in order. */
export interface Section {
  heading: string; // text after "## "
  content: string; // raw markdown between this heading and the next "## " (trimmed of leading/trailing blank lines)
}

export interface MarkdownDoc<F> {
  frontmatter: F;
  /** text before the first "## " heading (e.g. an H1 title line), trimmed */
  preamble: string;
  sections: Section[];
}

export interface RequestDoc extends MarkdownDoc<RequestFrontmatter> {}
export interface TaskDoc extends MarkdownDoc<TaskFrontmatter> {}

export interface ProposalDoc {
  frontmatter: ProposalFrontmatter;
  summary: string;
  rationale: string;
  files: ProposedFile[];
  /** text before the first "## " heading; preserved on round-trip (optional, default empty) */
  preamble?: string;
  /**
   * Every body section in file order, including Summary/Rationale/Files (whose content is
   * replaced from the fields above on write). Unknown sections are preserved in order.
   */
  sections?: Section[];
}

// ---------- Project config (board/config.yml) ----------

export type MergeStrategy = 'squash' | 'merge' | 'rebase';

export interface ProjectConfig {
  name: string;
  base_branch: string; // default "main"
  defaults: {
    plan_first: boolean; // default true
    review_rounds: number; // default 0
    review_at: ('plan' | 'changes')[]; // default ["changes"]
    auto_pickup: boolean; // default false
  };
  merge_strategy: MergeStrategy; // default "squash"
  board_autocommit: boolean; // default true
  /** M5 (R5-10): clarifier confidence needed for "clarified", 1..100 (default 90) */
  confidence_threshold: number;
  /** M5 (§3, R5-13): user-created requests start clarifying automatically (default true) */
  auto_clarify: boolean;
  /**
   * M12 (R12-8, R12-9): independent plan review. `rounds` (0–3, default 2): maximum reviews of a
   * request plan per planning round (0 = off). `tasks` (default true): a task that plans first
   * gets an AI plan review (review_at gains "plan", review_rounds ≥ 1). A missing key means on.
   */
  plan_review: { rounds: number; tasks: boolean; min_confidence: number };
  /** M14 (§8): model tiers. (R14-13: project role overrides are cut.) */
  models: { per_task: boolean; default: ModelTier | null; max_tier: ModelTier };
  /** M14 (§8, R14-1): escalation of author roles */
  escalation: { on_error: boolean; after_changes_requested: number };
  /** M14 (§8): request verification on the base branch */
  verify: { enabled: boolean; commands: string[]; command_timeout_s: number };
  /** M14 Addendum B: with Auto on, confirm task plans the AI plan review approved (and, opt-in, unreviewed ones) */
  auto: { confirm_plans: boolean; confirm_unreviewed_plans: boolean };
  /** M15 (D15-9, R15-9): structured plans (a missing key means on) */
  plans: { structured: boolean };
}

// ---------- Validation ----------

export interface ValidationIssue {
  severity: 'error' | 'warning';
  /** repo-relative path with forward slashes */
  path: string;
  message: string;
}

// ---------- State machine ----------

export type RequestEvent =
  | { type: 'start_clarifying' } // intake -> clarifying
  | { type: 'skip_clarification'; reason: string } // intake|clarifying, no status change (D-10)
  | { type: 'clarified' } // clarifier reached >= threshold (system; guard checks confidence)
  | { type: 'propose'; proposal: EntityId } // planner produced proposal + draft tasks
  | { type: 'activate_direct'; reason: string } // intake -> active without a proposal (user, D-2)
  | { type: 'accept_proposal' } // proposed -> active (user, via accepting the planning proposal)
  | { type: 'reject_proposal'; reason: string } // proposed -> clarifying (user)
  | { type: 'tasks_changed' } // recompute from task statuses (system)
  | { type: 'verification_passed' } // M14: verifying -> done (system)
  | { type: 'override_verification'; reason: string } // M14: verifying -> done (user, reason required)
  | { type: 'cancel' }; // -> cancelled (user)

export type TaskEvent =
  | { type: 'approve' } // draft -> planned (system, when the planning proposal is accepted)
  | { type: 'start' } // planned -> queued
  | { type: 'slot_acquired' } // queued -> planning | in_progress
  | { type: 'plan_ready' } // planning -> awaiting_plan_confirm
  | { type: 'confirm_plan' } // awaiting_plan_confirm -> in_progress (user only)
  | { type: 'revise_plan'; feedback: string } // awaiting_plan_confirm -> planning (user only)
  | { type: 'start_ai_review' } // planning -> ai_review_plan | in_progress -> ai_review_changes
  | { type: 'ai_review_done' } // ai_review_plan -> awaiting_plan_confirm | ai_review_changes -> review
  | { type: 'turn_finished' } // in_progress -> review
  | { type: 'reply' } // review -> in_progress (user sends more work)
  | { type: 'undo_turn' } // review -> review (user only; no status change)
  | { type: 'merged'; into: string } // review -> done (user Merge; or a lead merging its subtask)
  | { type: 'pr_merged'; into: string; prNumber: number; headSha: string } // any open -> done (system, D-7)
  | { type: 'stop' } // running states -> planned (user only)
  | { type: 'abandon' }; // any open -> abandoned (user only)

/** Context the guards need. Callers build this from the loaded board. */
export interface TaskContext {
  actor: Actor;
  task: TaskFrontmatter;
  /** status of every task id in task.depends_on */
  dependencyStatuses: Record<EntityId, TaskStatus>;
  /** status of the parent request (D-8) */
  requestStatus: RequestStatus;
  /** statuses of this task's subtasks (empty unless it is a lead) (D-7) */
  subtaskStatuses: TaskStatus[];
  /** for subtasks: the lead task's branch; for top-level tasks: the project base branch */
  mergeTarget: string;
  /** for actor 'agent': the task whose session is calling (derived from its MCP token), else null */
  callerTaskId: EntityId | null;
  /**
   * R2-8: whether an AI review round is still due per stage (orchestrator computes it from rounds
   * used vs review_rounds). When absent, the machine falls back to the configuration (needsReview).
   */
  reviewDue?: { plan: boolean; changes: boolean };
}

export type ProposalEvent =
  | { type: 'accept' } // pending -> accepted (user)
  | { type: 'reject'; reason: string } // pending -> rejected (user)
  | { type: 'supersede' }; // pending -> superseded (system)

export interface ProposalContext {
  actor: Actor;
  proposal: ProposalFrontmatter;
}

export interface RequestContext {
  actor: Actor;
  request: RequestFrontmatter;
  taskStatuses: TaskStatus[];
  /** confidence threshold for "clarified", default 90 */
  threshold?: number;
  /** R2-15c: for actor 'agent', the entity whose session is calling (must be this request) */
  callerEntityId?: EntityId | null;
  /** M14 (§5.1): closing the last task goes to 'verifying' instead of 'done' (default false) */
  verify?: boolean;
}

export type TransitionResult<S> =
  | { ok: true; from: S; to: S }
  | { ok: false; from: S; reason: string; code: TransitionErrorCode };

export type TransitionErrorCode =
  | 'invalid_transition' // event not allowed from this state
  | 'forbidden_actor' // actor may not perform this event
  | 'guard_failed' // event allowed but a guard rejected it (e.g. dependencies, confidence, merge target)
  | 'base_behind'; // start: a dependency was merged on GitHub and the local base branch does not have it yet

/** Six board columns, in order. */
export const COLUMNS = ['intake', 'clarifying', 'planned', 'in_progress', 'review', 'done'] as const;
export type Column = (typeof COLUMNS)[number];

// ---------- Added after design review 1 ----------

/** Stage an AI review runs at. */
export type ReviewStage = 'plan' | 'changes';

/** How a task came to exist (D-3). */
export const CREATED_VIA = ['user', 'planner', 'todo', 'subtask', 'schedule', 'adopted', 'verifier'] as const;
export type CreatedVia = (typeof CREATED_VIA)[number];

/** New-request dialog options stored on the request (D-13). */
export interface TaskDefaults {
  plan_first: boolean;
  lead: boolean;
  review_rounds: number; // 0..5
  review_at: ReviewStage[];
  start_now: boolean;
}
