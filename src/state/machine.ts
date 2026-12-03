// Specboard state machine (milestone 1, revised by design review 1: D-1 … D-11).
//
// Table-driven: every allowed transition is one row in REQUEST_TRANSITIONS, TASK_TRANSITIONS or
// PROPOSAL_TRANSITIONS. A row says which statuses it applies from, which actors may fire it, an
// optional guard, and the target status (fixed, or computed from the context/event).
//
// Evaluation order for an event:
//   1. No row for (from, event type)            -> 'invalid_transition'
//   2. Row exists but the actor is not listed   -> 'forbidden_actor'
//   3. Guard returns a reason string            -> 'guard_failed'
//   4. Otherwise                                -> ok, to = row.to(...)

import type {
  Actor,
  Column,
  ProposalContext,
  ProposalEvent,
  ProposalStatus,
  RequestContext,
  RequestEvent,
  RequestStatus,
  ReviewStage,
  TaskContext,
  TaskEvent,
  TaskStatus,
  TransitionResult,
} from '../model/types.js';

export const DEFAULT_CONFIDENCE_THRESHOLD = 90;

type EventOfType<E extends { type: string }, T extends E['type']> = Extract<E, { type: T }>;

/** A guard returns null when it passes, or a human-readable reason when it fails. */
interface Row<S extends string, C, E extends { type: string }, T extends E['type'] = E['type']> {
  event: T;
  from: readonly S[];
  who: readonly Actor[];
  guard?: (ctx: C, event: EventOfType<E, T>) => string | null;
  to: S | ((ctx: C, event: EventOfType<E, T>) => S);
}

// Helper so each row keeps the precise event type for its guard/to callbacks.
function row<S extends string, C, E extends { type: string }>() {
  return <T extends E['type']>(r: Row<S, C, E, T>): Row<S, C, E> => r as unknown as Row<S, C, E>;
}

const ALL_ACTORS: readonly Actor[] = ['user', 'agent', 'system'];

const isBlank = (s: string | undefined | null): boolean => !s || s.trim() === '';

/** Run guards in order; the first failure wins. */
function all<C, E>(...guards: ((ctx: C, e: E) => string | null)[]) {
  return (ctx: C, e: E): string | null => {
    for (const g of guards) {
      const r = g(ctx, e);
      if (r !== null) return r;
    }
    return null;
  };
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

const reqRow = row<RequestStatus, RequestContext, RequestEvent>();

/** R2-15c: an agent may act only on the request its own session belongs to. */
const agentOwnsRequest = (ctx: RequestContext): string | null =>
  ctx.actor !== 'agent' || ctx.callerEntityId === ctx.request.id
    ? null
    : 'An agent may only act on the request its own session belongs to.';

function threshold(ctx: RequestContext): number {
  return ctx.threshold ?? DEFAULT_CONFIDENCE_THRESHOLD;
}

function confidenceReached(ctx: RequestContext): boolean {
  const c = ctx.request.confidence;
  return c !== null && c !== undefined && c >= threshold(ctx);
}

export const REQUEST_TRANSITIONS: readonly Row<RequestStatus, RequestContext, RequestEvent>[] = [
  reqRow({ event: 'start_clarifying', from: ['intake'], who: ['user', 'system'], to: 'clarifying' }),
  // D-10: legal from intake and clarifying; the status does not change. The caller records
  // clarification_skipped/skip_reason (and from clarifying ends the clarifier session).
  reqRow({
    event: 'skip_clarification',
    from: ['intake', 'clarifying'],
    who: ALL_ACTORS,
    guard: all(agentOwnsRequest, (_ctx, e: { reason: string }) =>
      isBlank(e.reason) ? 'Skipping clarification needs a non-empty reason.' : null,
    ),
    to: (ctx) => ctx.request.status,
  }),
  reqRow({
    event: 'clarified',
    from: ['clarifying'],
    who: ['system'],
    guard: (ctx) =>
      confidenceReached(ctx)
        ? null
        : `Confidence ${ctx.request.confidence ?? 'unset'} is below the threshold of ${threshold(ctx)}.`,
    to: 'clarifying',
  }),
  reqRow({
    event: 'propose',
    from: ['intake'],
    who: ['agent', 'system'],
    guard: all(agentOwnsRequest, (ctx: RequestContext) =>
      ctx.request.clarification_skipped === true
        ? null
        : 'A request can only be proposed straight from intake when clarification was skipped.',
    ),
    to: 'proposed',
  }),
  reqRow({
    event: 'propose',
    from: ['clarifying'],
    who: ['agent', 'system'],
    guard: all(agentOwnsRequest, (ctx: RequestContext) =>
      confidenceReached(ctx) || ctx.request.clarification_skipped === true
        ? null
        : `Confidence ${ctx.request.confidence ?? 'unset'} is below the threshold of ${threshold(ctx)} and clarification was not skipped.`,
    ),
    to: 'proposed',
  }),
  // D-2 / R2-5: the user takes a request straight to active without a planning proposal
  // (from clarifying too; the caller ends the clarifier session and approves existing drafts).
  reqRow({
    event: 'activate_direct',
    from: ['intake', 'clarifying'],
    who: ['user'],
    guard: (_ctx, e) => (isBlank(e.reason) ? 'Activating a request directly needs a non-empty reason.' : null),
    to: 'active',
  }),
  reqRow({ event: 'accept_proposal', from: ['proposed'], who: ['user'], to: 'active' }),
  reqRow({
    event: 'reject_proposal',
    from: ['proposed'],
    who: ['user'],
    guard: (_ctx, e) => (isBlank(e.reason) ? 'Rejecting a proposal needs a non-empty reason.' : null),
    to: 'clarifying',
  }),
  reqRow({
    event: 'tasks_changed',
    from: ['active', 'verifying', 'done', 'cancelled'],
    who: ['system'],
    // A cancelled request stays cancelled (no-op edge so cascades don't fail, D-8).
    to: (ctx) => deriveRequestStatusFromTasks(ctx.request.status, ctx.taskStatuses, ctx.verify ?? false),
  }),
  // M14 (§10): the verifier's pass, and the user's override (with a reason)
  reqRow({ event: 'verification_passed', from: ['verifying'], who: ['system'], to: 'done' }),
  reqRow({
    event: 'override_verification',
    from: ['verifying'],
    who: ['user'],
    guard: (_ctx, e) => (isBlank(e.reason) ? 'Marking a request done without a passing verification needs a non-empty reason.' : null),
    to: 'done',
  }),
  reqRow({
    event: 'cancel',
    from: ['intake', 'clarifying', 'proposed', 'active', 'verifying', 'cancelled'],
    who: ['user'],
    to: 'cancelled',
  }),
];

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

const taskRow = row<TaskStatus, TaskContext, TaskEvent>();

/** Statuses from which the user may `stop` a task. */
export const STOPPABLE_TASK_STATUSES: readonly TaskStatus[] = [
  'queued',
  'planning',
  'awaiting_plan_confirm',
  'in_progress',
  'ai_review_plan',
  'ai_review_changes',
];

/** Open statuses (not draft, not terminal). */
export const OPEN_TASK_STATUSES: readonly TaskStatus[] = [
  'planned',
  'queued',
  'planning',
  'awaiting_plan_confirm',
  'in_progress',
  'ai_review_plan',
  'ai_review_changes',
  'review',
];

/** D-4: whether AI review is configured for a stage. */
export function needsReview(task: TaskContext['task'], stage: ReviewStage): boolean {
  return task.review_rounds > 0 && task.review_at.includes(stage);
}

/** R2-8: whether a review round is still due (orchestrator's count if given, else configuration). */
export function reviewDue(ctx: TaskContext, stage: ReviewStage): boolean {
  if (!needsReview(ctx.task, stage)) return false;
  return ctx.reviewDue ? ctx.reviewDue[stage] : true;
}

/** D-3/D-6: whether the next slot should start a read-only plan turn. */
export function needsPlanTurn(task: TaskContext['task']): boolean {
  const planFirst = task.plan_first || task.created_via === 'todo';
  return planFirst && !task.plan_confirmed_at;
}

const requestActive = (ctx: TaskContext): string | null =>
  ctx.requestStatus === 'active' ? null : `The parent request is ${ctx.requestStatus}, not active.`;

const dependenciesDone = (ctx: TaskContext): string | null => {
  const unmet = ctx.task.depends_on.filter((id) => ctx.dependencyStatuses[id] !== 'done');
  return unmet.length === 0 ? null : `Waiting on dependencies that are not done: ${unmet.join(', ')}.`;
};

const intoTarget = (ctx: TaskContext, e: { into: string }): string | null =>
  e.into === ctx.mergeTarget ? null : `This task must merge into "${ctx.mergeTarget}", not "${e.into}".`;

const subtasksClosed = (ctx: TaskContext): string | null => {
  const open = ctx.subtaskStatuses.filter((s) => s !== 'done' && s !== 'abandoned');
  return open.length === 0 ? null : `${open.length} subtask(s) are still open; finish or abandon them first.`;
};

/** R6-7: an agent may reply only as the lead of this subtask. */
const agentLeadOfSubtask = (ctx: TaskContext): string | null => {
  if (ctx.actor !== 'agent') return null;
  if (ctx.task.parent_task === null || ctx.callerTaskId !== ctx.task.parent_task) return 'Only the lead task may reply to its own subtask.';
  return null;
};

/** D-7: an agent may merge only as a lead merging its own subtask. */
const agentMergeScope = (ctx: TaskContext): string | null => {
  if (ctx.actor !== 'agent') return null;
  if (ctx.task.parent_task === null) return 'Agents cannot merge into the base branch.';
  if (ctx.callerTaskId !== ctx.task.parent_task) return 'Only the lead task may merge its own subtask.';
  return null;
};

export const TASK_TRANSITIONS: readonly Row<TaskStatus, TaskContext, TaskEvent>[] = [
  taskRow({ event: 'approve', from: ['draft'], who: ['system'], to: 'planned' }),
  taskRow({
    event: 'start',
    from: ['planned'],
    who: ['user', 'system'],
    guard: all(requestActive, dependenciesDone),
    to: 'queued',
  }),
  taskRow({
    event: 'slot_acquired',
    from: ['queued'],
    who: ['system'],
    guard: requestActive,
    to: (ctx) => (needsPlanTurn(ctx.task) ? 'planning' : 'in_progress'),
  }),
  taskRow({
    event: 'plan_ready',
    from: ['planning'],
    who: ['system'],
    guard: (ctx) => (reviewDue(ctx, 'plan') ? 'This plan must go through AI review first (start_ai_review).' : null),
    to: 'awaiting_plan_confirm',
  }),
  taskRow({ event: 'confirm_plan', from: ['awaiting_plan_confirm'], who: ['user', 'auto'], to: 'in_progress' }),
  taskRow({
    event: 'revise_plan',
    from: ['awaiting_plan_confirm'],
    who: ['user'],
    guard: (_ctx, e) => (isBlank(e.feedback) ? 'Revising a plan needs non-empty feedback.' : null),
    to: 'planning',
  }),
  taskRow({
    event: 'start_ai_review',
    from: ['planning'],
    who: ['system'],
    guard: (ctx) => (reviewDue(ctx, 'plan') ? null : 'No AI review round is due for the plan stage.'),
    to: 'ai_review_plan',
  }),
  // R6-6: a lead with open subtasks cannot go to review (via AI review or directly).
  taskRow({
    event: 'start_ai_review',
    from: ['in_progress'],
    who: ['system'],
    guard: all(subtasksClosed, (ctx: TaskContext) => (reviewDue(ctx, 'changes') ? null : 'No AI review round is due for the changes stage.')),
    to: 'ai_review_changes',
  }),
  taskRow({ event: 'ai_review_done', from: ['ai_review_plan'], who: ['system'], to: 'awaiting_plan_confirm' }),
  taskRow({ event: 'ai_review_done', from: ['ai_review_changes'], who: ['system'], to: 'review' }),
  taskRow({
    event: 'turn_finished',
    from: ['in_progress'],
    who: ['system'],
    guard: all(subtasksClosed, (ctx: TaskContext) =>
      reviewDue(ctx, 'changes') ? 'These changes must go through AI review first (start_ai_review).' : null,
    ),
    to: 'review',
  }),
  // R6-7: the user replies to any task in review; an agent only as the lead replying to its own subtask.
  taskRow({ event: 'reply', from: ['review'], who: ['user', 'agent'], guard: agentLeadOfSubtask, to: 'in_progress' }),
  taskRow({ event: 'undo_turn', from: ['review'], who: ['user'], to: 'review' }),
  taskRow({
    event: 'merged',
    from: ['review'],
    who: ['user', 'agent'],
    guard: all(agentMergeScope, intoTarget, subtasksClosed),
    to: 'done',
  }),
  taskRow({
    event: 'pr_merged',
    from: OPEN_TASK_STATUSES,
    who: ['system'],
    guard: all(intoTarget, subtasksClosed),
    to: 'done',
  }),
  taskRow({ event: 'stop', from: STOPPABLE_TASK_STATUSES, who: ['user'], to: 'planned' }),
  taskRow({ event: 'abandon', from: OPEN_TASK_STATUSES, who: ['user'], to: 'abandoned' }),
];

// ---------------------------------------------------------------------------
// Proposal (D-11)
// ---------------------------------------------------------------------------

const propRow = row<ProposalStatus, ProposalContext, ProposalEvent>();

export const PROPOSAL_TRANSITIONS: readonly Row<ProposalStatus, ProposalContext, ProposalEvent>[] = [
  propRow({ event: 'accept', from: ['pending'], who: ['user'], to: 'accepted' }),
  propRow({
    event: 'reject',
    from: ['pending'],
    who: ['user'],
    guard: (_ctx, e) => (isBlank(e.reason) ? 'Rejecting a proposal needs a non-empty reason.' : null),
    to: 'rejected',
  }),
  propRow({ event: 'supersede', from: ['pending'], who: ['system'], to: 'superseded' }),
];

// ---------------------------------------------------------------------------
// Generic evaluator
// ---------------------------------------------------------------------------

function evaluate<S extends string, C extends { actor: Actor }, E extends { type: string }>(
  table: readonly Row<S, C, E>[],
  from: S,
  ctx: C,
  event: E,
  kind: string,
): TransitionResult<S> {
  const r = table.find((t) => t.event === event.type && t.from.includes(from));
  if (!r) {
    return {
      ok: false,
      from,
      code: 'invalid_transition',
      reason: `A ${kind} in status "${from}" cannot handle "${event.type}".`,
    };
  }
  if (!r.who.includes(ctx.actor)) {
    return {
      ok: false,
      from,
      code: 'forbidden_actor',
      reason: `"${event.type}" can only be done by ${r.who.join(' or ')}, not ${ctx.actor}.`,
    };
  }
  const failure = r.guard?.(ctx, event as never) ?? null;
  if (failure !== null) {
    return { ok: false, from, code: 'guard_failed', reason: failure };
  }
  const to = typeof r.to === 'function' ? r.to(ctx, event as never) : r.to;
  return { ok: true, from, to };
}

export function transitionRequest(ctx: RequestContext, event: RequestEvent): TransitionResult<RequestStatus> {
  return evaluate(REQUEST_TRANSITIONS, ctx.request.status, ctx, event, 'request');
}

export function transitionTask(ctx: TaskContext, event: TaskEvent): TransitionResult<TaskStatus> {
  return evaluate(TASK_TRANSITIONS, ctx.task.status, ctx, event, 'task');
}

export function transitionProposal(ctx: ProposalContext, event: ProposalEvent): TransitionResult<ProposalStatus> {
  return evaluate(PROPOSAL_TRANSITIONS, ctx.proposal.status, ctx, event, 'proposal');
}

// ---------------------------------------------------------------------------
// Derived helpers
// ---------------------------------------------------------------------------

/**
 * Request status implied by its tasks. Only `active`, `verifying` and `done` requests are
 * driven by tasks: `active` while a task is open (or none is done); otherwise a done request stays
 * done, a verifying one stays verifying, and an active one becomes `verifying` when `verify` is
 * set (M14 §10), else `done`. Any other status (including cancelled) is returned unchanged.
 */
export function deriveRequestStatusFromTasks(current: RequestStatus, taskStatuses: readonly TaskStatus[], verify = false): RequestStatus {
  if (current !== 'active' && current !== 'verifying' && current !== 'done') return current;
  const allClosed = taskStatuses.every((s) => s === 'done' || s === 'abandoned');
  const anyDone = taskStatuses.some((s) => s === 'done');
  if (!allClosed || !anyDone) return 'active';
  if (current === 'done') return 'done';
  if (current === 'verifying') return 'verifying';
  return verify ? 'verifying' : 'done';
}

/** M14 (§10): representative request events, to probe what is currently possible. */
function sampleRequestEvents(): RequestEvent[] {
  return [
    { type: 'start_clarifying' },
    { type: 'skip_clarification', reason: 'r' },
    { type: 'clarified' },
    { type: 'propose', proposal: 'PROP-001' },
    { type: 'activate_direct', reason: 'r' },
    { type: 'accept_proposal' },
    { type: 'reject_proposal', reason: 'r' },
    { type: 'tasks_changed' },
    { type: 'verification_passed' },
    { type: 'override_verification', reason: 'r' },
    { type: 'cancel' },
  ];
}

/** Event types `ctx.actor` can fire on this request right now (payload guards assumed satisfiable). */
export function allowedRequestEvents(ctx: RequestContext): RequestEvent['type'][] {
  const out: RequestEvent['type'][] = [];
  for (const e of sampleRequestEvents()) if (!out.includes(e.type) && transitionRequest(ctx, e).ok) out.push(e.type);
  return out;
}

const TASK_COLUMN: Record<TaskStatus, Column> = {
  draft: 'clarifying',
  planned: 'planned',
  queued: 'in_progress',
  planning: 'in_progress',
  awaiting_plan_confirm: 'in_progress',
  in_progress: 'in_progress',
  ai_review_plan: 'in_progress',
  ai_review_changes: 'in_progress',
  review: 'review',
  done: 'done',
  abandoned: 'done',
};

export function taskColumn(status: TaskStatus): Column {
  return TASK_COLUMN[status];
}

const REQUEST_COLUMN: Record<RequestStatus, Column | null> = {
  intake: 'intake',
  clarifying: 'clarifying',
  proposed: 'clarifying',
  // An active request is not a card: its tasks occupy their own columns in the request's row.
  active: null,
  // M14 (§10): the request card shows in its row's Review column while it is verified
  verifying: 'review',
  done: 'done',
  cancelled: 'done',
};

/** Column for a request card, or null for `active` (shown through its tasks instead). */
export function requestColumn(status: RequestStatus): Column | null {
  return REQUEST_COLUMN[status];
}

/** Representative events used to probe what is currently possible (payload guards assumed satisfiable). */
function sampleTaskEvents(ctx: TaskContext): TaskEvent[] {
  return [
    { type: 'approve' },
    { type: 'start' },
    { type: 'slot_acquired' },
    { type: 'plan_ready' },
    { type: 'confirm_plan' },
    { type: 'revise_plan', feedback: 'feedback' },
    { type: 'start_ai_review' },
    { type: 'ai_review_done' },
    { type: 'turn_finished' },
    { type: 'reply' },
    { type: 'undo_turn' },
    { type: 'merged', into: ctx.mergeTarget },
    { type: 'pr_merged', into: ctx.mergeTarget, prNumber: 1, headSha: '0' },
    { type: 'stop' },
    { type: 'abandon' },
  ];
}

/**
 * Event types `ctx.actor` can fire on this task right now. Guards that depend only on the
 * context are applied; guards on event payloads (revise feedback, merge target) are assumed to
 * be satisfied by a well-formed event.
 */
export function allowedTaskEvents(ctx: TaskContext): TaskEvent['type'][] {
  const out: TaskEvent['type'][] = [];
  for (const e of sampleTaskEvents(ctx)) {
    if (!out.includes(e.type) && transitionTask(ctx, e).ok) out.push(e.type);
  }
  return out;
}

/** Drag map: (from column, to column) -> event. Only two drags exist. */
const DRAGS: readonly { from: Column; to: Column; event: TaskEvent }[] = [
  { from: 'planned', to: 'in_progress', event: { type: 'start' } },
  { from: 'in_progress', to: 'planned', event: { type: 'stop' } },
];

/**
 * The event a user drag of this task into `toColumn` maps to, or null if no such drag exists
 * or the state machine rejects it. Draft tasks (Clarifying column) can never be dragged.
 */
export function dragEvent(ctx: TaskContext, toColumn: Column): TaskEvent | null {
  if (ctx.actor !== 'user') return null;
  const fromColumn = taskColumn(ctx.task.status);
  const drag = DRAGS.find((d) => d.from === fromColumn && d.to === toColumn);
  if (!drag) return null;
  return transitionTask(ctx, drag.event).ok ? drag.event : null;
}

export function canDragTask(ctx: TaskContext, toColumn: Column): boolean {
  return dragEvent(ctx, toColumn) !== null;
}
