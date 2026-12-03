// Specboard state machine (milestone 1).
//
// Table-driven: every allowed transition is one row in REQUEST_TRANSITIONS or TASK_TRANSITIONS.
// A row says which statuses it applies from, which actors may fire it, an optional guard, and
// the target status (fixed, or computed from the context/event).
//
// Evaluation order for an event:
//   1. No row for (from, event type)            -> 'invalid_transition'
//   2. Row exists but the actor is not listed   -> 'forbidden_actor'
//   3. Guard returns a reason string            -> 'guard_failed'
//   4. Otherwise                                -> ok, to = row.to(...)

import type {
  Actor,
  Column,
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

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

const reqRow = row<RequestStatus, RequestContext, RequestEvent>();

function threshold(ctx: RequestContext): number {
  return ctx.threshold ?? DEFAULT_CONFIDENCE_THRESHOLD;
}

function confidenceReached(ctx: RequestContext): boolean {
  const c = ctx.request.confidence;
  return c !== null && c !== undefined && c >= threshold(ctx);
}

export const REQUEST_TRANSITIONS: readonly Row<RequestStatus, RequestContext, RequestEvent>[] = [
  reqRow({ event: 'start_clarifying', from: ['intake'], who: ['user', 'system'], to: 'clarifying' }),
  reqRow({
    event: 'skip_clarification',
    from: ['intake'],
    who: ALL_ACTORS,
    guard: (_ctx, e) => (isBlank(e.reason) ? 'Skipping clarification needs a non-empty reason.' : null),
    to: 'intake',
  }),
  reqRow({
    event: 'clarified',
    from: ['clarifying'],
    who: ['agent', 'system'],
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
    guard: (ctx) =>
      ctx.request.clarification_skipped === true
        ? null
        : 'A request can only be proposed straight from intake when clarification was skipped.',
    to: 'proposed',
  }),
  reqRow({
    event: 'propose',
    from: ['clarifying'],
    who: ['agent', 'system'],
    guard: (ctx) =>
      confidenceReached(ctx) || ctx.request.clarification_skipped === true
        ? null
        : `Confidence ${ctx.request.confidence ?? 'unset'} is below the threshold of ${threshold(ctx)} and clarification was not skipped.`,
    to: 'proposed',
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
    from: ['active', 'done'],
    who: ['system'],
    to: (ctx) => deriveRequestStatusFromTasks(ctx.request.status, ctx.taskStatuses),
  }),
  reqRow({
    event: 'cancel',
    from: ['intake', 'clarifying', 'proposed', 'active', 'cancelled'],
    who: ['user'],
    to: 'cancelled',
  }),
];

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

const taskRow = row<TaskStatus, TaskContext, TaskEvent>();

/** Statuses from which the user may `stop` a task (all "In Progress" column statuses). */
export const STOPPABLE_TASK_STATUSES: readonly TaskStatus[] = [
  'queued',
  'planning',
  'awaiting_plan_confirm',
  'in_progress',
  'ai_review',
];

/** Agent-created tasks always plan first, whatever their plan_first field says. */
function mustPlanFirst(ctx: TaskContext): boolean {
  return ctx.task.plan_first || ctx.task.created_by === 'agent';
}

/**
 * The review stage a `start_ai_review` from `status` starts: 'plan' from planning, 'changes'
 * from in_progress, else null. Callers store it in `task.review_stage` when the transition
 * succeeds (and clear it when the task leaves ai_review).
 */
export function reviewStageFor(status: TaskStatus): ReviewStage | null {
  if (status === 'planning') return 'plan';
  if (status === 'in_progress') return 'changes';
  return null;
}

function reviewGuard(stage: ReviewStage) {
  return (ctx: TaskContext): string | null => {
    if (ctx.task.review_rounds <= 0) return 'AI review is off for this task (review_rounds is 0).';
    if (!ctx.task.review_at.includes(stage)) return `AI review is not configured for the ${stage} stage.`;
    return null;
  };
}

export const TASK_TRANSITIONS: readonly Row<TaskStatus, TaskContext, TaskEvent>[] = [
  taskRow({
    event: 'start',
    from: ['planned'],
    who: ['user', 'system'],
    guard: (ctx) => {
      const unmet = ctx.task.depends_on.filter((id) => ctx.dependencyStatuses[id] !== 'done');
      return unmet.length === 0 ? null : `Waiting on dependencies that are not done: ${unmet.join(', ')}.`;
    },
    to: 'queued',
  }),
  taskRow({
    event: 'slot_acquired',
    from: ['queued'],
    who: ['system'],
    // Agent-created tasks always plan first, even if their file says otherwise.
    to: (ctx) => (mustPlanFirst(ctx) ? 'planning' : 'in_progress'),
  }),
  taskRow({ event: 'plan_ready', from: ['planning'], who: ['agent', 'system'], to: 'awaiting_plan_confirm' }),
  taskRow({ event: 'confirm_plan', from: ['awaiting_plan_confirm'], who: ['user'], to: 'in_progress' }),
  taskRow({
    event: 'revise_plan',
    from: ['awaiting_plan_confirm'],
    who: ['user'],
    guard: (_ctx, e) => (isBlank(e.feedback) ? 'Revising a plan needs non-empty feedback.' : null),
    to: 'planning',
  }),
  taskRow({ event: 'start_ai_review', from: ['planning'], who: ['system'], guard: reviewGuard('plan'), to: 'ai_review' }),
  taskRow({
    event: 'start_ai_review',
    from: ['in_progress'],
    who: ['system'],
    guard: reviewGuard('changes'),
    to: 'ai_review',
  }),
  taskRow({
    event: 'ai_review_done',
    from: ['ai_review'],
    who: ['system'],
    // The target depends on where the review started (recorded in task.review_stage), never on
    // the payload alone: a plan review must not be able to finish as a changes review.
    guard: (ctx, e) => {
      const started = ctx.task.review_stage;
      if (started !== 'plan' && started !== 'changes') {
        return 'The task does not record which stage its AI review started from (review_stage is not set).';
      }
      return e.stage === started
        ? null
        : `This AI review was started at the ${started} stage and cannot finish as a ${e.stage} review.`;
    },
    to: (_ctx, e) => (e.stage === 'plan' ? 'awaiting_plan_confirm' : 'review'),
  }),
  taskRow({ event: 'turn_finished', from: ['in_progress'], who: ['agent', 'system'], to: 'review' }),
  taskRow({ event: 'reply', from: ['review'], who: ['user'], to: 'in_progress' }),
  taskRow({ event: 'undo_turn', from: ['review'], who: ['user'], to: 'review' }),
  taskRow({
    event: 'merged',
    from: ['review'],
    who: ['user', 'system'],
    guard: (ctx, e) =>
      e.into === ctx.mergeTarget
        ? null
        : `This task must merge into "${ctx.mergeTarget}", not "${e.into}".`,
    to: 'done',
  }),
  taskRow({ event: 'stop', from: STOPPABLE_TASK_STATUSES, who: ['user'], to: 'planned' }),
  taskRow({
    event: 'abandon',
    from: ['planned', 'queued', 'planning', 'awaiting_plan_confirm', 'in_progress', 'ai_review', 'review'],
    who: ['user'],
    to: 'abandoned',
  }),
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

// ---------------------------------------------------------------------------
// Derived helpers
// ---------------------------------------------------------------------------

/**
 * Request status implied by its tasks. Only `active` and `done` requests are driven by tasks:
 * `done` when every task is done or abandoned and at least one is done, otherwise `active`.
 * Any other status is returned unchanged.
 */
export function deriveRequestStatusFromTasks(current: RequestStatus, taskStatuses: readonly TaskStatus[]): RequestStatus {
  if (current !== 'active' && current !== 'done') return current;
  const allClosed = taskStatuses.every((s) => s === 'done' || s === 'abandoned');
  const anyDone = taskStatuses.some((s) => s === 'done');
  return allClosed && anyDone ? 'done' : 'active';
}

const TASK_COLUMN: Record<TaskStatus, Column> = {
  planned: 'planned',
  queued: 'in_progress',
  planning: 'in_progress',
  awaiting_plan_confirm: 'in_progress',
  in_progress: 'in_progress',
  ai_review: 'in_progress',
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
    { type: 'start' },
    { type: 'slot_acquired' },
    { type: 'plan_ready' },
    { type: 'confirm_plan' },
    { type: 'revise_plan', feedback: 'feedback' },
    { type: 'start_ai_review' },
    { type: 'ai_review_done', stage: 'plan' },
    { type: 'ai_review_done', stage: 'changes' },
    { type: 'turn_finished' },
    { type: 'reply' },
    { type: 'undo_turn' },
    { type: 'merged', into: ctx.mergeTarget },
    { type: 'stop' },
    { type: 'abandon' },
  ];
}

/**
 * Event types `ctx.actor` can fire on this task right now. Guards that depend only on the
 * context (dependencies, review config) are applied; guards on event payloads (revise feedback,
 * merge target) are assumed to be satisfied by a well-formed event.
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
 * or the state machine rejects it.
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
