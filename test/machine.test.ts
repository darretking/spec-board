import { describe, it, expect } from 'vitest';
import {
  allowedTaskEvents,
  canDragTask,
  deriveRequestStatusFromTasks,
  dragEvent,
  needsPlanTurn,
  needsReview,
  requestColumn,
  reviewDue,
  taskColumn,
  transitionProposal,
  transitionRequest,
  transitionTask,
} from '../src/state/machine.js';
import {
  COLUMNS,
  PROPOSAL_STATUSES,
  REQUEST_STATUSES,
  TASK_STATUSES,
  type Actor,
  type Column,
  type CreatedVia,
  type EntityId,
  type ProposalContext,
  type ProposalEvent,
  type ProposalFrontmatter,
  type ProposalStatus,
  type RequestContext,
  type RequestEvent,
  type RequestFrontmatter,
  type RequestStatus,
  type ReviewStage,
  type TaskContext,
  type TaskEvent,
  type TaskFrontmatter,
  type TaskStatus,
  type TransitionErrorCode,
  type TransitionResult,
} from '../src/model/types.js';

// ===========================================================================
// Fixtures
// ===========================================================================

const ACTORS: Actor[] = ['user', 'agent', 'system'];
const BASE = 'main';
const LEAD_ID = 'TASK-100';
const LEAD_BRANCH = 'specboard/TASK-100-lead';
const TS = '2026-01-01T00:00:00.000Z';

function task(over: Partial<TaskFrontmatter> = {}): TaskFrontmatter {
  return {
    id: 'TASK-001',
    parent: 'REQ-001',
    title: 'Do a thing',
    status: 'planned',
    order: 1,
    branch: null,
    spec_refs: [],
    parent_task: null,
    depends_on: [],
    plan_first: true,
    lead: false,
    review_rounds: 0,
    review_at: ['changes'],
    plan_confirmed_at: null,
    created_by: 'user',
    created_via: 'user',
    created: TS,
    updated: TS,
    ...over,
  };
}

/** A task context with sensible defaults: active request, top-level task, nothing pending. */
function tctx(status: TaskStatus, actor: Actor, over: Partial<TaskFrontmatter> = {}, extra: Partial<TaskContext> = {}): TaskContext {
  const t = task({ status, ...over });
  return {
    actor,
    task: t,
    dependencyStatuses: {},
    requestStatus: 'active',
    subtaskStatuses: [],
    mergeTarget: t.parent_task === null ? BASE : LEAD_BRANCH,
    callerTaskId: null,
    ...extra,
  };
}

function request(over: Partial<RequestFrontmatter> = {}): RequestFrontmatter {
  return {
    id: 'REQ-001',
    title: 'A request',
    status: 'intake',
    confidence: null,
    tasks: [],
    proposal: null,
    created: TS,
    updated: TS,
    ...over,
  };
}

function rctx(status: RequestStatus, actor: Actor, over: Partial<RequestFrontmatter> = {}, extra: Partial<RequestContext> = {}): RequestContext {
  return { actor, request: request({ status, ...over }), taskStatuses: [], ...extra };
}

function proposal(over: Partial<ProposalFrontmatter> = {}): ProposalFrontmatter {
  return {
    id: 'PROP-001',
    request: 'REQ-001',
    origin_task: null,
    status: 'pending',
    rejection_reason: null,
    created: TS,
    updated: TS,
    ...over,
  };
}

// ===========================================================================
// Independent expected-value checker, written from the tables in
// docs/design/m1-contracts.md ("State machine rules … revised per design review 1"), amended by
// R6-6 (turn_finished / start_ai_review from in_progress need closed subtasks) and R6-7 (agent reply).
// It deliberately shares nothing with src/state/machine.ts. Evaluation order per the contract:
// no row for (from, event) -> invalid_transition; actor not listed -> forbidden_actor;
// guard fails -> guard_failed; else ok.
// ===========================================================================

type Exp<S> = { ok: true; to: S } | { ok: false; code: TransitionErrorCode };

function gate<S>(fromOk: boolean, who: Actor[], actor: Actor, guardOk: () => boolean, to: () => S): Exp<S> {
  if (!fromOk) return { ok: false, code: 'invalid_transition' };
  if (!who.includes(actor)) return { ok: false, code: 'forbidden_actor' };
  if (!guardOk()) return { ok: false, code: 'guard_failed' };
  return { ok: true, to: to() };
}

const OPEN: TaskStatus[] = ['planned', 'queued', 'planning', 'awaiting_plan_confirm', 'in_progress', 'ai_review_plan', 'ai_review_changes', 'review'];
const STOPPABLE: TaskStatus[] = ['queued', 'planning', 'awaiting_plan_confirm', 'in_progress', 'ai_review_plan', 'ai_review_changes'];

const oNeedsReview = (t: TaskFrontmatter, stage: ReviewStage) => t.review_rounds > 0 && t.review_at.includes(stage);
const oReviewDue = (c: TaskContext, stage: ReviewStage) =>
  oNeedsReview(c.task, stage) && (c.reviewDue === undefined ? true : c.reviewDue[stage]);
const oNeedsPlanTurn = (t: TaskFrontmatter) => (t.plan_first || t.created_via === 'todo') && !t.plan_confirmed_at;
const oSubtasksClosed = (c: TaskContext) => c.subtaskStatuses.every((s) => s === 'done' || s === 'abandoned');
const oDepsDone = (c: TaskContext) => c.task.depends_on.every((d) => c.dependencyStatuses[d] === 'done');
const blank = (s: string) => s.trim() === '';

function expectTask(c: TaskContext, e: TaskEvent): Exp<TaskStatus> {
  const s = c.task.status;
  const a = c.actor;
  const always = () => true;
  switch (e.type) {
    case 'approve':
      return gate(s === 'draft', ['system'], a, always, () => 'planned');
    case 'start':
      return gate(s === 'planned', ['user', 'system'], a, () => c.requestStatus === 'active' && oDepsDone(c), () => 'queued');
    case 'slot_acquired':
      return gate(s === 'queued', ['system'], a, () => c.requestStatus === 'active', () =>
        oNeedsPlanTurn(c.task) ? 'planning' : 'in_progress',
      );
    case 'plan_ready':
      return gate(s === 'planning', ['system'], a, () => !oReviewDue(c, 'plan'), () => 'awaiting_plan_confirm');
    case 'start_ai_review':
      if (s === 'planning') return gate(true, ['system'], a, () => oReviewDue(c, 'plan'), () => 'ai_review_plan');
      // R6-6: a lead with open subtasks never starts the changes review
      if (s === 'in_progress') return gate(true, ['system'], a, () => oSubtasksClosed(c) && oReviewDue(c, 'changes'), () => 'ai_review_changes');
      return { ok: false, code: 'invalid_transition' };
    case 'ai_review_done':
      if (s === 'ai_review_plan') return gate(true, ['system'], a, always, () => 'awaiting_plan_confirm');
      if (s === 'ai_review_changes') return gate(true, ['system'], a, always, () => 'review');
      return { ok: false, code: 'invalid_transition' };
    case 'confirm_plan':
      return gate(s === 'awaiting_plan_confirm', ['user'], a, always, () => 'in_progress');
    case 'revise_plan':
      return gate(s === 'awaiting_plan_confirm', ['user'], a, () => !blank(e.feedback), () => 'planning');
    case 'turn_finished':
      // R6-6: nor finishes its turn into review
      return gate(s === 'in_progress', ['system'], a, () => oSubtasksClosed(c) && !oReviewDue(c, 'changes'), () => 'review');
    case 'reply':
      // R6-7: agent only as the lead replying to its own subtask
      return gate(s === 'review', ['user', 'agent'], a, () => a !== 'agent' || (c.task.parent_task !== null && c.callerTaskId === c.task.parent_task), () => 'in_progress');
    case 'undo_turn':
      return gate(s === 'review', ['user'], a, always, () => 'review');
    case 'merged':
      return gate(
        s === 'review',
        ['user', 'agent'],
        a,
        () =>
          e.into === c.mergeTarget &&
          oSubtasksClosed(c) &&
          (a !== 'agent' || (c.task.parent_task !== null && c.callerTaskId === c.task.parent_task)),
        () => 'done',
      );
    case 'pr_merged':
      return gate(OPEN.includes(s), ['system'], a, () => e.into === c.mergeTarget && oSubtasksClosed(c), () => 'done');
    case 'stop':
      return gate(STOPPABLE.includes(s), ['user'], a, always, () => 'planned');
    case 'abandon':
      return gate(OPEN.includes(s), ['user'], a, always, () => 'abandoned');
  }
}

function oDerive(cur: RequestStatus, tasks: TaskStatus[]): RequestStatus {
  if (cur === 'cancelled') return 'cancelled';
  const closed = tasks.every((t) => t === 'done' || t === 'abandoned');
  if (!(closed && tasks.includes('done'))) return 'active';
  // M14 (§10): a verifying request stays verifying; verify is off in this oracle's contexts
  return cur === 'verifying' ? 'verifying' : 'done';
}

function expectRequest(c: RequestContext, e: RequestEvent): Exp<RequestStatus> {
  const s = c.request.status;
  const a = c.actor;
  const thr = c.threshold ?? 90;
  const confident = c.request.confidence !== null && c.request.confidence >= thr;
  const skipped = c.request.clarification_skipped === true;
  const owns = a !== 'agent' || c.callerEntityId === c.request.id;
  switch (e.type) {
    case 'start_clarifying':
      return gate(s === 'intake', ['user', 'system'], a, () => true, () => 'clarifying');
    case 'skip_clarification':
      return gate(s === 'intake' || s === 'clarifying', ['user', 'agent', 'system'], a, () => owns && !blank(e.reason), () => s);
    case 'clarified':
      return gate(s === 'clarifying', ['system'], a, () => confident, () => 'clarifying');
    case 'propose':
      if (s === 'intake') return gate(true, ['agent', 'system'], a, () => owns && skipped, () => 'proposed');
      if (s === 'clarifying') return gate(true, ['agent', 'system'], a, () => owns && (confident || skipped), () => 'proposed');
      return { ok: false, code: 'invalid_transition' };
    case 'activate_direct':
      return gate(s === 'intake' || s === 'clarifying', ['user'], a, () => !blank(e.reason), () => 'active');
    case 'accept_proposal':
      return gate(s === 'proposed', ['user'], a, () => true, () => 'active');
    case 'reject_proposal':
      return gate(s === 'proposed', ['user'], a, () => !blank(e.reason), () => 'clarifying');
    case 'tasks_changed':
      return gate(['active', 'verifying', 'done', 'cancelled'].includes(s), ['system'], a, () => true, () => oDerive(s, c.taskStatuses));
    case 'cancel':
      return gate(['intake', 'clarifying', 'proposed', 'active', 'verifying', 'cancelled'].includes(s), ['user'], a, () => true, () => 'cancelled');
    case 'verification_passed':
      return gate(s === 'verifying', ['system'], a, () => true, () => 'done');
    case 'override_verification':
      return gate(s === 'verifying', ['user'], a, () => !blank(e.reason), () => 'done');
  }
}

function expectProposal(c: ProposalContext, e: ProposalEvent): Exp<ProposalStatus> {
  const pending = c.proposal.status === 'pending';
  switch (e.type) {
    case 'accept':
      return gate(pending, ['user'], c.actor, () => true, () => 'accepted');
    case 'reject':
      return gate(pending, ['user'], c.actor, () => !blank(e.reason), () => 'rejected');
    case 'supersede':
      return gate(pending, ['system'], c.actor, () => true, () => 'superseded');
  }
}

const O_COLUMN: Record<TaskStatus, Column> = {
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

function expectDrag(c: TaskContext, to: Column): TaskEvent | null {
  if (c.actor !== 'user') return null;
  const from = O_COLUMN[c.task.status];
  let e: TaskEvent | null = null;
  if (from === 'planned' && to === 'in_progress') e = { type: 'start' };
  if (from === 'in_progress' && to === 'planned') e = { type: 'stop' };
  return e && expectTask(c, e).ok ? e : null;
}

/** Compare a result with the expectation; returns a mismatch description or null. */
function mismatch<S>(res: TransitionResult<S>, exp: Exp<S>): string | null {
  if (res.ok !== exp.ok) return `got ${JSON.stringify(res)}, expected ${JSON.stringify(exp)}`;
  if (res.ok && exp.ok && res.to !== exp.to) return `got to=${String(res.to)}, expected to=${String(exp.to)}`;
  if (!res.ok && !exp.ok && res.code !== exp.code) return `got code=${res.code} (${res.reason}), expected ${exp.code}`;
  return null;
}

// ===========================================================================
// Context variations
// ===========================================================================

/** Every task event variant for a context, including payloads that fail payload guards. */
function taskEvents(c: TaskContext): TaskEvent[] {
  return [
    { type: 'approve' },
    { type: 'start' },
    { type: 'slot_acquired' },
    { type: 'plan_ready' },
    { type: 'confirm_plan' },
    { type: 'revise_plan', feedback: 'please change X' },
    { type: 'revise_plan', feedback: '   ' },
    { type: 'start_ai_review' },
    { type: 'ai_review_done' },
    { type: 'turn_finished' },
    { type: 'reply' },
    { type: 'undo_turn' },
    { type: 'merged', into: c.mergeTarget },
    { type: 'merged', into: c.mergeTarget === BASE ? LEAD_BRANCH : BASE },
    { type: 'pr_merged', into: c.mergeTarget, prNumber: 7, headSha: 'abc123' },
    { type: 'pr_merged', into: 'some-other-branch', prNumber: 7, headSha: 'abc123' },
    { type: 'stop' },
    { type: 'abandon' },
  ];
}

interface Variation {
  requestStatus: RequestStatus;
  deps: { depends_on: EntityId[]; statuses: Record<EntityId, TaskStatus> };
  subtasks: TaskStatus[];
  ident: { parent_task: EntityId | null; caller: EntityId | null };
  review: { review_rounds: number; review_at: ReviewStage[] };
  reviewDue: { plan: boolean; changes: boolean } | undefined;
  plan: { plan_first: boolean; plan_confirmed_at: string | null; created_via: CreatedVia };
}

const DIMS: { [K in keyof Variation]: Variation[K][] } = {
  requestStatus: [...REQUEST_STATUSES].sort((a, b) => (a === 'active' ? -1 : b === 'active' ? 1 : 0)),
  deps: [
    { depends_on: [], statuses: {} },
    { depends_on: ['TASK-050'], statuses: { 'TASK-050': 'done' } },
    { depends_on: ['TASK-050'], statuses: { 'TASK-050': 'review' } },
    { depends_on: ['TASK-050'], statuses: {} }, // unknown status counts as not done
    { depends_on: ['TASK-050', 'TASK-051'], statuses: { 'TASK-050': 'done', 'TASK-051': 'abandoned' } }, // D-14
  ],
  subtasks: [[], ['done', 'abandoned'], ['done', 'review'], ['draft'], ['planned']],
  ident: [
    { parent_task: null, caller: null },
    { parent_task: null, caller: LEAD_ID },
    { parent_task: LEAD_ID, caller: LEAD_ID }, // the lead merging its own subtask
    { parent_task: LEAD_ID, caller: null },
    { parent_task: LEAD_ID, caller: 'TASK-999' }, // another lead
    { parent_task: LEAD_ID, caller: 'TASK-001' }, // the subtask itself
  ],
  review: [
    { review_rounds: 0, review_at: ['changes'] },
    { review_rounds: 0, review_at: ['plan', 'changes'] },
    { review_rounds: 1, review_at: ['plan'] },
    { review_rounds: 2, review_at: ['changes'] },
    { review_rounds: 3, review_at: ['plan', 'changes'] },
    { review_rounds: 1, review_at: [] },
  ],
  reviewDue: [
    undefined,
    { plan: false, changes: false },
    { plan: true, changes: false },
    { plan: false, changes: true },
    { plan: true, changes: true },
  ],
  plan: [
    { plan_first: true, plan_confirmed_at: null, created_via: 'user' },
    { plan_first: false, plan_confirmed_at: null, created_via: 'user' },
    { plan_first: true, plan_confirmed_at: TS, created_via: 'user' },
    { plan_first: false, plan_confirmed_at: null, created_via: 'todo' },
    { plan_first: false, plan_confirmed_at: TS, created_via: 'todo' },
    { plan_first: true, plan_confirmed_at: null, created_via: 'planner' },
    { plan_first: false, plan_confirmed_at: null, created_via: 'subtask' },
  ],
};

const BASE_VARIATION: Variation = {
  requestStatus: 'active',
  deps: DIMS.deps[0]!,
  subtasks: DIMS.subtasks[0]!,
  ident: DIMS.ident[0]!,
  review: DIMS.review[0]!,
  reviewDue: DIMS.reviewDue[0],
  plan: DIMS.plan[0]!,
};

/** Deterministic PRNG (mulberry32) so the sampled contexts are stable across runs. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Context variations: the full product within each group of interacting guards (others at
 * base), plus a seeded random sample of the full cross product.
 */
function variations(): Variation[] {
  const out: Variation[] = [];
  const pair = <A extends keyof Variation, B extends keyof Variation>(a: A, b: B) => {
    for (const x of DIMS[a]) for (const y of DIMS[b]) out.push({ ...BASE_VARIATION, [a]: x, [b]: y });
  };
  pair('requestStatus', 'deps');
  pair('subtasks', 'ident');
  pair('review', 'reviewDue');
  pair('plan', 'requestStatus');
  pair('plan', 'review');
  const r = rng(20261202);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  for (let i = 0; i < 400; i++) {
    out.push({
      requestStatus: pick(DIMS.requestStatus),
      deps: pick(DIMS.deps),
      subtasks: pick(DIMS.subtasks),
      ident: pick(DIMS.ident),
      review: pick(DIMS.review),
      reviewDue: pick(DIMS.reviewDue),
      plan: pick(DIMS.plan),
    });
  }
  return out;
}

function ctxFrom(v: Variation, status: TaskStatus, actor: Actor): TaskContext {
  const ctx = tctx(
    status,
    actor,
    { depends_on: v.deps.depends_on, parent_task: v.ident.parent_task, ...v.review, ...v.plan },
    {
      requestStatus: v.requestStatus,
      dependencyStatuses: v.deps.statuses,
      subtaskStatuses: v.subtasks,
      callerTaskId: v.ident.caller,
    },
  );
  if (v.reviewDue !== undefined) ctx.reviewDue = v.reviewDue;
  return ctx;
}

const VARIATIONS = variations();

/** Every (context, event, result) the sweep produces; computed once and reused by the invariant tests. */
interface Sample {
  ctx: TaskContext;
  event: TaskEvent;
  res: TransitionResult<TaskStatus>;
}
const TASK_SAMPLES: Sample[] = [];
for (const v of VARIATIONS) {
  for (const status of TASK_STATUSES) {
    for (const actor of ACTORS) {
      const ctx = ctxFrom(v, status, actor);
      for (const event of taskEvents(ctx)) TASK_SAMPLES.push({ ctx, event, res: transitionTask(ctx, event) });
    }
  }
}

const REQUEST_EVENTS: RequestEvent[] = [
  { type: 'start_clarifying' },
  { type: 'skip_clarification', reason: 'trivial typo fix' },
  { type: 'skip_clarification', reason: '  ' },
  { type: 'clarified' },
  { type: 'propose', proposal: 'PROP-001' },
  { type: 'activate_direct', reason: 'small, well understood' },
  { type: 'activate_direct', reason: '' },
  { type: 'accept_proposal' },
  { type: 'reject_proposal', reason: 'wrong scope' },
  { type: 'reject_proposal', reason: ' ' },
  { type: 'tasks_changed' },
  { type: 'cancel' },
];

function requestContexts(): RequestContext[] {
  const out: RequestContext[] = [];
  const taskSets: TaskStatus[][] = [[], ['done'], ['done', 'abandoned'], ['abandoned'], ['done', 'in_progress'], ['draft'], ['review']];
  for (const status of REQUEST_STATUSES)
    for (const actor of ACTORS)
      for (const confidence of [null, 89, 90, 95, 100])
        for (const threshold of [undefined, 95])
          for (const skipped of [undefined, false, true])
            for (const caller of [undefined, null, 'REQ-001', 'REQ-002', 'TASK-001'])
              for (const taskStatuses of taskSets) {
                const c = rctx(status, actor, { confidence }, { taskStatuses });
                if (skipped !== undefined) c.request.clarification_skipped = skipped;
                if (threshold !== undefined) c.threshold = threshold;
                if (caller !== undefined) c.callerEntityId = caller;
                out.push(c);
              }
  return out;
}

const REQUEST_SAMPLES = requestContexts().flatMap((ctx) =>
  REQUEST_EVENTS.map((event) => ({ ctx, event, res: transitionRequest(ctx, event) })),
);

const PROPOSAL_EVENTS: ProposalEvent[] = [{ type: 'accept' }, { type: 'reject', reason: 'not needed' }, { type: 'reject', reason: '' }, { type: 'supersede' }];
const PROPOSAL_SAMPLES = PROPOSAL_STATUSES.flatMap((status) =>
  ACTORS.flatMap((actor) =>
    [null, 'TASK-001'].flatMap((origin) => {
      const ctx: ProposalContext = { actor, proposal: proposal({ status, origin_task: origin }) };
      return PROPOSAL_EVENTS.map((event) => ({ ctx, event, res: transitionProposal(ctx, event) }));
    }),
  ),
);

function describeCtx(c: TaskContext): string {
  const t = c.task;
  return JSON.stringify({
    status: t.status,
    actor: c.actor,
    req: c.requestStatus,
    deps: c.dependencyStatuses,
    dependsOn: t.depends_on,
    subs: c.subtaskStatuses,
    pt: t.parent_task,
    caller: c.callerTaskId,
    rr: t.review_rounds,
    ra: t.review_at,
    due: c.reviewDue,
    pf: t.plan_first,
    pca: t.plan_confirmed_at,
    via: t.created_via,
  });
}

// ===========================================================================
// Exhaustive checks against the independent checker
// ===========================================================================

describe('exhaustive status × event × actor × context check', () => {
  it('task: matches the contract for every context variation', () => {
    expect(VARIATIONS.length).toBeGreaterThan(500);
    const bad: string[] = [];
    for (const { ctx, event, res } of TASK_SAMPLES) {
      const m = mismatch(res, expectTask(ctx, event));
      if (m) bad.push(`${JSON.stringify(event)} ${describeCtx(ctx)}: ${m}`);
    }
    expect(bad.slice(0, 10)).toEqual([]);
    // Sanity: the sweep exercised every outcome code and every target status except draft.
    const codes = new Set(TASK_SAMPLES.map((s) => (s.res.ok ? 'ok' : s.res.code)));
    expect([...codes].sort()).toEqual(['forbidden_actor', 'guard_failed', 'invalid_transition', 'ok']);
    const targets = new Set(TASK_SAMPLES.flatMap((s) => (s.res.ok ? [s.res.to] : [])));
    expect([...targets].sort()).toEqual(TASK_STATUSES.filter((s) => s !== 'draft').sort());
  });

  it('request: matches the contract for every context variation', () => {
    const bad: string[] = [];
    for (const { ctx, event, res } of REQUEST_SAMPLES) {
      const m = mismatch(res, expectRequest(ctx, event));
      if (m) {
        bad.push(
          `${JSON.stringify(event)} ${JSON.stringify({ s: ctx.request.status, a: ctx.actor, conf: ctx.request.confidence, thr: ctx.threshold, skip: ctx.request.clarification_skipped, caller: ctx.callerEntityId, tasks: ctx.taskStatuses })}: ${m}`,
        );
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
    const codes = new Set(REQUEST_SAMPLES.map((s) => (s.res.ok ? 'ok' : s.res.code)));
    expect([...codes].sort()).toEqual(['forbidden_actor', 'guard_failed', 'invalid_transition', 'ok']);
  });

  it('proposal: matches the contract (D-11)', () => {
    const bad: string[] = [];
    for (const { ctx, event, res } of PROPOSAL_SAMPLES) {
      const m = mismatch(res, expectProposal(ctx, event));
      if (m) bad.push(`${JSON.stringify(event)} ${ctx.proposal.status}/${ctx.actor}: ${m}`);
    }
    expect(bad).toEqual([]);
  });

  it('allowedTaskEvents lists exactly the event types the checker allows with well-formed payloads', () => {
    const bad: string[] = [];
    for (const v of VARIATIONS) {
      for (const status of TASK_STATUSES) {
        for (const actor of ACTORS) {
          const ctx = ctxFrom(v, status, actor);
          const expected = [
            ...new Set(
              taskEvents(ctx)
                .filter((e) => !(e.type === 'revise_plan' && blank(e.feedback)))
                .filter((e) => !((e.type === 'merged' || e.type === 'pr_merged') && e.into !== ctx.mergeTarget))
                .filter((e) => expectTask(ctx, e).ok)
                .map((e) => e.type),
            ),
          ].sort();
          const got = [...allowedTaskEvents(ctx)].sort();
          if (JSON.stringify(got) !== JSON.stringify(expected)) bad.push(`${describeCtx(ctx)}: got ${got}, expected ${expected}`);
        }
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
  });

  it('dragEvent / canDragTask match the contract for every status × column × actor × context', () => {
    const bad: string[] = [];
    for (const v of VARIATIONS) {
      for (const status of TASK_STATUSES) {
        for (const actor of ACTORS) {
          const ctx = ctxFrom(v, status, actor);
          for (const col of COLUMNS) {
            const exp = expectDrag(ctx, col);
            const got = dragEvent(ctx, col);
            if (JSON.stringify(got) !== JSON.stringify(exp) || canDragTask(ctx, col) !== (exp !== null)) {
              bad.push(`${describeCtx(ctx)} -> ${col}: got ${JSON.stringify(got)}, expected ${JSON.stringify(exp)}`);
            }
          }
        }
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
  });
});

// ===========================================================================
// Enforced invariants (one dedicated test each)
// ===========================================================================

describe('enforced invariants', () => {
  it('invariant: nothing reaches done except merged (from review) or pr_merged (system), with a matching target and no open subtasks', () => {
    let reached = 0;
    for (const { ctx, event, res } of TASK_SAMPLES) {
      if (!res.ok || res.to !== 'done') continue;
      reached++;
      const label = `${JSON.stringify(event)} ${describeCtx(ctx)}`;
      if (event.type === 'merged') {
        expect(ctx.task.status, label).toBe('review');
        expect(ctx.actor, label).not.toBe('system');
      } else {
        expect(event.type, label).toBe('pr_merged');
        expect(ctx.actor, label).toBe('system');
      }
      expect((event as { into: string }).into, label).toBe(ctx.mergeTarget);
      expect(ctx.subtaskStatuses.every((s) => s === 'done' || s === 'abandoned'), label).toBe(true);
    }
    expect(reached).toBeGreaterThan(0);
    // And the guards really bite: wrong target / open subtask.
    expect(transitionTask(tctx('review', 'user'), { type: 'merged', into: 'dev' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(tctx('review', 'user', {}, { subtaskStatuses: ['planned'] }), { type: 'merged', into: BASE })).toMatchObject({
      ok: false,
      code: 'guard_failed',
    });
    expect(transitionTask(tctx('in_progress', 'system', {}, { subtaskStatuses: ['draft'] }), { type: 'pr_merged', into: BASE, prNumber: 1, headSha: 'x' })).toMatchObject({
      ok: false,
      code: 'guard_failed',
    });
  });

  it('invariant (reachability): a needsPlanTurn task cannot reach in_progress without confirm_plan, even through AI review', () => {
    // Node = (status, confirmed). confirm_plan is the only event whose caller sets plan_confirmed_at.
    // Explore over every event, actor and context variation whose task needs a plan turn.
    const planVariants = DIMS.plan.filter((p) => oNeedsPlanTurn(task(p)));
    expect(planVariants.length).toBeGreaterThanOrEqual(3);
    const contexts = VARIATIONS.filter((v) => oNeedsPlanTurn(task(v.plan)));
    for (const p of planVariants) for (const r of DIMS.review) for (const d of DIMS.reviewDue) contexts.push({ ...BASE_VARIATION, plan: p, review: r, reviewDue: d });

    type Node = { status: TaskStatus; confirmed: boolean };
    const key = (n: Node) => `${n.status}|${n.confirmed}`;
    const start: Node[] = [
      { status: 'draft', confirmed: false },
      { status: 'planned', confirmed: false },
    ];
    const seen = new Set(start.map(key));
    const queue = [...start];
    const violations: string[] = [];
    while (queue.length) {
      const n = queue.shift()!;
      for (const v of contexts) {
        for (const actor of ACTORS) {
          const ctx = ctxFrom(v, n.status, actor);
          ctx.task.plan_confirmed_at = n.confirmed ? TS : null;
          for (const e of taskEvents(ctx)) {
            const res = transitionTask(ctx, e);
            if (!res.ok) continue;
            const next: Node = { status: res.to, confirmed: n.confirmed || e.type === 'confirm_plan' };
            if (!next.confirmed && (next.status === 'in_progress' || next.status === 'ai_review_changes' || next.status === 'review')) {
              violations.push(`${key(n)} --${e.type}/${actor}--> ${next.status} ${describeCtx(ctx)}`);
            }
            if (!seen.has(key(next))) {
              seen.add(key(next));
              queue.push(next);
            }
          }
        }
      }
    }
    expect(violations.slice(0, 5)).toEqual([]);
    // The exploration really went through planning, both AI review statuses and on to the end.
    for (const k of ['planning|false', 'ai_review_plan|false', 'awaiting_plan_confirm|false', 'in_progress|true', 'ai_review_changes|true', 'review|true', 'done|true', 'done|false', 'planned|true']) {
      expect(seen.has(k), k).toBe(true);
    }
    expect(seen.has('in_progress|false')).toBe(false);
    // Control: without a plan turn, in_progress is reachable unconfirmed.
    expect(transitionTask(tctx('queued', 'system', { plan_first: false }), { type: 'slot_acquired' })).toMatchObject({ ok: true, to: 'in_progress' });
  });

  it('invariant: agents fire only request propose/skip_clarification and task merged/reply (as the lead of the subtask, never into base)', () => {
    const taskOk = new Set(TASK_SAMPLES.filter((s) => s.ctx.actor === 'agent' && s.res.ok).map((s) => s.event.type));
    expect([...taskOk].sort()).toEqual(['merged', 'reply']);
    for (const { ctx, event, res } of TASK_SAMPLES) {
      if (ctx.actor !== 'agent' || !res.ok) continue;
      expect(ctx.task.parent_task).not.toBeNull();
      expect(ctx.callerTaskId).toBe(ctx.task.parent_task);
      if (event.type === 'merged') expect((event as { into: string }).into).not.toBe(BASE);
    }
    // Even with into === base, an agent can never merge a top-level task.
    expect(transitionTask(tctx('review', 'agent', {}, { callerTaskId: 'TASK-001' }), { type: 'merged', into: BASE })).toMatchObject({
      ok: false,
      code: 'guard_failed',
    });
    // Every listed task event is refused for agents in every sampled context.
    const forbiddenTask = ['approve', 'start', 'slot_acquired', 'plan_ready', 'turn_finished', 'start_ai_review', 'ai_review_done', 'confirm_plan', 'revise_plan', 'undo_turn', 'pr_merged', 'stop', 'abandon'];
    for (const s of TASK_SAMPLES) if (s.ctx.actor === 'agent' && forbiddenTask.includes(s.event.type)) expect(s.res.ok).toBe(false);

    const reqOk = new Set(REQUEST_SAMPLES.filter((s) => s.ctx.actor === 'agent' && s.res.ok).map((s) => s.event.type));
    expect([...reqOk].sort()).toEqual(['propose', 'skip_clarification']);
    for (const s of REQUEST_SAMPLES) if (s.ctx.actor === 'agent' && s.res.ok) expect(s.ctx.callerEntityId).toBe(s.ctx.request.id);

    expect(PROPOSAL_SAMPLES.filter((s) => s.ctx.actor === 'agent' && s.res.ok)).toEqual([]);
  });

  it('invariant: no task leaves draft except via system approve; start/slot_acquired require an active request', () => {
    for (const { ctx, event, res } of TASK_SAMPLES) {
      if (ctx.task.status === 'draft' && res.ok) {
        expect(event.type).toBe('approve');
        expect(ctx.actor).toBe('system');
        expect(res.to).toBe('planned');
      }
      if (res.ok && (event.type === 'start' || event.type === 'slot_acquired')) expect(ctx.requestStatus).toBe('active');
    }
    // Draft tasks are never startable, draggable or abandonable.
    for (const actor of ACTORS) {
      const c = tctx('draft', actor);
      for (const type of ['start', 'abandon', 'stop'] as const) expect(transitionTask(c, { type }).ok).toBe(false);
      for (const col of COLUMNS) expect(canDragTask(c, col)).toBe(false);
    }
    for (const rs of REQUEST_STATUSES.filter((s) => s !== 'active')) {
      expect(transitionTask(tctx('planned', 'user', {}, { requestStatus: rs }), { type: 'start' })).toMatchObject({ ok: false, code: 'guard_failed' });
      expect(transitionTask(tctx('queued', 'system', {}, { requestStatus: rs }), { type: 'slot_acquired' })).toMatchObject({ ok: false, code: 'guard_failed' });
    }
  });

  it('invariant: error results carry a human-readable reason and a code', () => {
    const codes = new Set<TransitionErrorCode>(['invalid_transition', 'forbidden_actor', 'guard_failed']);
    const all = [...TASK_SAMPLES, ...REQUEST_SAMPLES, ...PROPOSAL_SAMPLES] as { res: TransitionResult<string> }[];
    let errors = 0;
    const bad: string[] = [];
    for (const { res } of all) {
      if (res.ok) continue;
      errors++;
      const fine =
        codes.has(res.code) && typeof res.reason === 'string' && res.reason.trim().length > 10 && !/undefined|\[object/.test(res.reason);
      if (!fine) bad.push(JSON.stringify(res));
    }
    expect(bad.slice(0, 10)).toEqual([]);
    expect(errors).toBeGreaterThan(1000);
  });
});

// ===========================================================================
// Focused behaviour tests (incl. the lead's post-review additions)
// ===========================================================================

describe('task guards and helpers', () => {
  it('needsPlanTurn: plan_first or todo, until plan_confirmed_at is set (D-6)', () => {
    expect(needsPlanTurn(task({ plan_first: true }))).toBe(true);
    expect(needsPlanTurn(task({ plan_first: false }))).toBe(false);
    expect(needsPlanTurn(task({ plan_first: false, created_via: 'todo' }))).toBe(true);
    expect(needsPlanTurn(task({ plan_first: true, plan_confirmed_at: TS }))).toBe(false);
    expect(needsPlanTurn(task({ plan_first: false, created_via: 'todo', plan_confirmed_at: TS }))).toBe(false);
  });

  it('a stopped task whose plan was confirmed resumes straight into in_progress (D-6)', () => {
    const c = tctx('awaiting_plan_confirm', 'user');
    expect(transitionTask(c, { type: 'stop' })).toMatchObject({ ok: true, to: 'planned' });
    expect(transitionTask(tctx('queued', 'system', { plan_confirmed_at: TS }), { type: 'slot_acquired' })).toMatchObject({ ok: true, to: 'in_progress' });
    expect(transitionTask(tctx('queued', 'system'), { type: 'slot_acquired' })).toMatchObject({ ok: true, to: 'planning' });
  });

  it('needsReview needs rounds > 0 and the stage in review_at', () => {
    expect(needsReview(task({ review_rounds: 0, review_at: ['plan', 'changes'] }), 'plan')).toBe(false);
    expect(needsReview(task({ review_rounds: 1, review_at: ['changes'] }), 'plan')).toBe(false);
    expect(needsReview(task({ review_rounds: 1, review_at: ['changes'] }), 'changes')).toBe(true);
  });

  it('reviewDue: false without needsReview; else ctx.reviewDue[stage] when present, else true', () => {
    const off = tctx('planning', 'system', { review_rounds: 0, review_at: ['plan'] }, { reviewDue: { plan: true, changes: true } });
    expect(reviewDue(off, 'plan')).toBe(false);
    const on = tctx('planning', 'system', { review_rounds: 2, review_at: ['plan', 'changes'] });
    expect(reviewDue(on, 'plan')).toBe(true);
    expect(reviewDue(on, 'changes')).toBe(true);
    expect(reviewDue({ ...on, reviewDue: { plan: false, changes: true } }, 'plan')).toBe(false);
    expect(reviewDue({ ...on, reviewDue: { plan: false, changes: true } }, 'changes')).toBe(true);
  });

  it('exhausted review rounds: plan_ready/turn_finished allowed, start_ai_review refused', () => {
    const cfg = { review_rounds: 2, review_at: ['plan', 'changes'] as ReviewStage[] };
    const exhausted = { reviewDue: { plan: false, changes: false } };
    const due = { reviewDue: { plan: true, changes: true } };
    // Rounds still due: must review first.
    expect(transitionTask(tctx('planning', 'system', cfg, due), { type: 'plan_ready' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(tctx('planning', 'system', cfg, due), { type: 'start_ai_review' })).toMatchObject({ ok: true, to: 'ai_review_plan' });
    expect(transitionTask(tctx('in_progress', 'system', cfg, due), { type: 'turn_finished' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(tctx('in_progress', 'system', cfg, due), { type: 'start_ai_review' })).toMatchObject({ ok: true, to: 'ai_review_changes' });
    // Rounds used up.
    expect(transitionTask(tctx('planning', 'system', cfg, exhausted), { type: 'plan_ready' })).toMatchObject({ ok: true, to: 'awaiting_plan_confirm' });
    expect(transitionTask(tctx('planning', 'system', cfg, exhausted), { type: 'start_ai_review' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(tctx('in_progress', 'system', cfg, exhausted), { type: 'turn_finished' })).toMatchObject({ ok: true, to: 'review' });
    expect(transitionTask(tctx('in_progress', 'system', cfg, exhausted), { type: 'start_ai_review' })).toMatchObject({ ok: false, code: 'guard_failed' });
    // Absent reviewDue falls back to the configuration.
    expect(transitionTask(tctx('planning', 'system', cfg), { type: 'plan_ready' })).toMatchObject({ ok: false, code: 'guard_failed' });
  });

  it('ai_review_done exits to the stage the review status encodes (D-4)', () => {
    expect(transitionTask(tctx('ai_review_plan', 'system'), { type: 'ai_review_done' })).toMatchObject({ ok: true, to: 'awaiting_plan_confirm' });
    expect(transitionTask(tctx('ai_review_changes', 'system'), { type: 'ai_review_done' })).toMatchObject({ ok: true, to: 'review' });
  });

  it('start requires every dependency done (abandoned or unknown does not count, D-14)', () => {
    const c = (deps: Record<string, TaskStatus>) => tctx('planned', 'user', { depends_on: ['TASK-002', 'TASK-003'] }, { dependencyStatuses: deps });
    expect(transitionTask(c({ 'TASK-002': 'done', 'TASK-003': 'done' }), { type: 'start' })).toMatchObject({ ok: true, to: 'queued' });
    const r = transitionTask(c({ 'TASK-002': 'done', 'TASK-003': 'abandoned' }), { type: 'start' });
    expect(r).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(!r.ok && r.reason).toMatch(/TASK-003/);
    expect(transitionTask(c({ 'TASK-002': 'done' }), { type: 'start' })).toMatchObject({ ok: false, code: 'guard_failed' });
  });

  it('agent merged: only the lead merging its own subtask (D-7)', () => {
    const sub = (caller: string | null) => tctx('review', 'agent', { parent_task: LEAD_ID }, { callerTaskId: caller });
    expect(transitionTask(sub(LEAD_ID), { type: 'merged', into: LEAD_BRANCH })).toMatchObject({ ok: true, to: 'done' });
    expect(transitionTask(sub('TASK-999'), { type: 'merged', into: LEAD_BRANCH })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(sub(null), { type: 'merged', into: LEAD_BRANCH })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(sub(LEAD_ID), { type: 'merged', into: BASE })).toMatchObject({ ok: false, code: 'guard_failed' });
    // The user may merge a subtask into its lead branch.
    expect(transitionTask(tctx('review', 'user', { parent_task: LEAD_ID }), { type: 'merged', into: LEAD_BRANCH })).toMatchObject({ ok: true });
  });

  it('pr_merged works from every open status and is system-only', () => {
    for (const s of OPEN) {
      expect(transitionTask(tctx(s, 'system'), { type: 'pr_merged', into: BASE, prNumber: 3, headSha: 'f00' })).toMatchObject({ ok: true, to: 'done' });
      expect(transitionTask(tctx(s, 'user'), { type: 'pr_merged', into: BASE, prNumber: 3, headSha: 'f00' })).toMatchObject({ ok: false, code: 'forbidden_actor' });
    }
    for (const s of ['draft', 'done', 'abandoned'] as const) {
      expect(transitionTask(tctx(s, 'system'), { type: 'pr_merged', into: BASE, prNumber: 3, headSha: 'f00' })).toMatchObject({ ok: false, code: 'invalid_transition' });
    }
  });
});

describe('request guards', () => {
  it('activate_direct is legal from intake and clarifying (user, reason) and nowhere else', () => {
    for (const s of ['intake', 'clarifying'] as const) {
      expect(transitionRequest(rctx(s, 'user'), { type: 'activate_direct', reason: 'tiny' })).toMatchObject({ ok: true, to: 'active' });
      expect(transitionRequest(rctx(s, 'user'), { type: 'activate_direct', reason: ' ' })).toMatchObject({ ok: false, code: 'guard_failed' });
      expect(transitionRequest(rctx(s, 'agent', {}, { callerEntityId: 'REQ-001' }), { type: 'activate_direct', reason: 'tiny' })).toMatchObject({
        ok: false,
        code: 'forbidden_actor',
      });
    }
    for (const s of ['proposed', 'active', 'done', 'cancelled'] as const) {
      expect(transitionRequest(rctx(s, 'user'), { type: 'activate_direct', reason: 'tiny' })).toMatchObject({ ok: false, code: 'invalid_transition' });
    }
  });

  it('agent skip_clarification/propose require callerEntityId === request.id (agentOwnsRequest)', () => {
    const skip: RequestEvent = { type: 'skip_clarification', reason: 'trivial' };
    const propose: RequestEvent = { type: 'propose', proposal: 'PROP-001' };
    const ready = { confidence: 95 };
    for (const caller of [undefined, null, 'REQ-002', 'TASK-001']) {
      const extra = caller === undefined ? {} : { callerEntityId: caller };
      expect(transitionRequest(rctx('clarifying', 'agent', ready, extra), skip), String(caller)).toMatchObject({ ok: false, code: 'guard_failed' });
      expect(transitionRequest(rctx('clarifying', 'agent', ready, extra), propose), String(caller)).toMatchObject({ ok: false, code: 'guard_failed' });
      expect(transitionRequest(rctx('intake', 'agent', { clarification_skipped: true }, extra), propose)).toMatchObject({ ok: false, code: 'guard_failed' });
    }
    const own = { callerEntityId: 'REQ-001' };
    expect(transitionRequest(rctx('clarifying', 'agent', ready, own), skip)).toMatchObject({ ok: true, to: 'clarifying' });
    expect(transitionRequest(rctx('clarifying', 'agent', ready, own), propose)).toMatchObject({ ok: true, to: 'proposed' });
    expect(transitionRequest(rctx('intake', 'agent', { clarification_skipped: true }, own), propose)).toMatchObject({ ok: true, to: 'proposed' });
    // User and system are not affected by the caller check.
    expect(transitionRequest(rctx('intake', 'user'), skip)).toMatchObject({ ok: true, to: 'intake' });
    expect(transitionRequest(rctx('clarifying', 'system', ready), propose)).toMatchObject({ ok: true, to: 'proposed' });
  });

  it('skip_clarification keeps the status (D-10)', () => {
    expect(transitionRequest(rctx('intake', 'user'), { type: 'skip_clarification', reason: 'x' })).toMatchObject({ ok: true, to: 'intake' });
    expect(transitionRequest(rctx('clarifying', 'system'), { type: 'skip_clarification', reason: 'x' })).toMatchObject({ ok: true, to: 'clarifying' });
  });

  it('clarified / propose honour the threshold, boundary included', () => {
    expect(transitionRequest(rctx('clarifying', 'system', { confidence: 90 }), { type: 'clarified' }).ok).toBe(true);
    expect(transitionRequest(rctx('clarifying', 'system', { confidence: 89 }), { type: 'clarified' }).ok).toBe(false);
    expect(transitionRequest(rctx('clarifying', 'system', { confidence: 94 }, { threshold: 95 }), { type: 'propose', proposal: 'PROP-001' }).ok).toBe(false);
    expect(transitionRequest(rctx('clarifying', 'system', { confidence: 95 }, { threshold: 95 }), { type: 'propose', proposal: 'PROP-001' }).ok).toBe(true);
  });

  it('tasks_changed derives done/active; cancelled stays cancelled', () => {
    expect(transitionRequest(rctx('active', 'system', {}, { taskStatuses: ['done', 'abandoned'] }), { type: 'tasks_changed' })).toMatchObject({ to: 'done' });
    expect(transitionRequest(rctx('done', 'system', {}, { taskStatuses: ['done', 'review'] }), { type: 'tasks_changed' })).toMatchObject({ to: 'active' });
    expect(transitionRequest(rctx('cancelled', 'system', {}, { taskStatuses: ['done'] }), { type: 'tasks_changed' })).toMatchObject({ ok: true, to: 'cancelled' });
  });

  it('deriveRequestStatusFromTasks', () => {
    expect(deriveRequestStatusFromTasks('active', [])).toBe('active');
    expect(deriveRequestStatusFromTasks('active', ['abandoned'])).toBe('active');
    expect(deriveRequestStatusFromTasks('active', ['done', 'abandoned'])).toBe('done');
    expect(deriveRequestStatusFromTasks('done', ['done', 'draft'])).toBe('active');
    expect(deriveRequestStatusFromTasks('cancelled', ['done'])).toBe('cancelled');
    expect(deriveRequestStatusFromTasks('proposed', ['done'])).toBe('proposed');
  });
});

describe('proposal transitions (D-11)', () => {
  const pc = (status: ProposalStatus, actor: Actor, origin: EntityId | null = null): ProposalContext => ({
    actor,
    proposal: proposal({ status, origin_task: origin }),
  });

  it('pending -> accepted (user), rejected (user, reason), superseded (system)', () => {
    expect(transitionProposal(pc('pending', 'user'), { type: 'accept' })).toMatchObject({ ok: true, to: 'accepted' });
    expect(transitionProposal(pc('pending', 'user', 'TASK-004'), { type: 'reject', reason: 'out of scope' })).toMatchObject({ ok: true, to: 'rejected' });
    expect(transitionProposal(pc('pending', 'system'), { type: 'supersede' })).toMatchObject({ ok: true, to: 'superseded' });
  });

  it('refuses blank reasons, wrong actors and non-pending proposals', () => {
    expect(transitionProposal(pc('pending', 'user'), { type: 'reject', reason: '  ' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionProposal(pc('pending', 'system'), { type: 'accept' })).toMatchObject({ ok: false, code: 'forbidden_actor' });
    expect(transitionProposal(pc('pending', 'user'), { type: 'supersede' })).toMatchObject({ ok: false, code: 'forbidden_actor' });
    for (const origin of [null, 'TASK-004']) {
      for (const e of PROPOSAL_EVENTS) expect(transitionProposal(pc('pending', 'agent', origin), e)).toMatchObject({ ok: false, code: 'forbidden_actor' });
    }
    for (const s of ['accepted', 'rejected', 'superseded'] as const) {
      for (const e of PROPOSAL_EVENTS) expect(transitionProposal(pc(s, 'user'), e)).toMatchObject({ ok: false, code: 'invalid_transition' });
    }
  });
});

describe('columns', () => {
  it('taskColumn follows the contract', () => {
    for (const s of TASK_STATUSES) expect(taskColumn(s), s).toBe(O_COLUMN[s]);
  });

  it('requestColumn (active is not a card)', () => {
    expect(requestColumn('intake')).toBe('intake');
    expect(requestColumn('clarifying')).toBe('clarifying');
    expect(requestColumn('proposed')).toBe('clarifying');
    expect(requestColumn('active')).toBeNull();
    expect(requestColumn('done')).toBe('done');
    expect(requestColumn('cancelled')).toBe('done');
  });

  it('exactly two drags exist: planned -> in_progress (start) and in_progress -> planned (stop)', () => {
    expect(dragEvent(tctx('planned', 'user'), 'in_progress')).toEqual({ type: 'start' });
    expect(dragEvent(tctx('awaiting_plan_confirm', 'user'), 'planned')).toEqual({ type: 'stop' });
    expect(dragEvent(tctx('review', 'user'), 'done')).toBeNull();
    expect(dragEvent(tctx('planned', 'user', {}, { requestStatus: 'proposed' }), 'in_progress')).toBeNull();
  });
});

describe('M6/M7 machine changes (R6-6, R6-7)', () => {
  it('invariant (R6-6): a task with open subtasks never reaches review or ai_review_changes from in_progress', () => {
    let checked = 0;
    for (const { ctx, event, res } of TASK_SAMPLES) {
      if (!res.ok || ctx.task.status !== 'in_progress') continue;
      if (res.to !== 'review' && res.to !== 'ai_review_changes') continue;
      checked++;
      expect(ctx.subtaskStatuses.every((s) => s === 'done' || s === 'abandoned'), `${JSON.stringify(event)} ${describeCtx(ctx)}`).toBe(true);
    }
    expect(checked).toBeGreaterThan(0);
    const cfg = { review_rounds: 2, review_at: ['changes'] as ReviewStage[], lead: true };
    for (const open of [['planned'], ['in_progress'], ['review'], ['done', 'queued']] as TaskStatus[][]) {
      expect(transitionTask(tctx('in_progress', 'system', { lead: true }, { subtaskStatuses: open }), { type: 'turn_finished' })).toMatchObject({ ok: false, code: 'guard_failed' });
      expect(transitionTask(tctx('in_progress', 'system', cfg, { subtaskStatuses: open }), { type: 'start_ai_review' })).toMatchObject({ ok: false, code: 'guard_failed' });
    }
    expect(transitionTask(tctx('in_progress', 'system', { lead: true }, { subtaskStatuses: ['done', 'abandoned'] }), { type: 'turn_finished' })).toMatchObject({ ok: true, to: 'review' });
    expect(transitionTask(tctx('in_progress', 'system', cfg, { subtaskStatuses: ['done'] }), { type: 'start_ai_review' })).toMatchObject({ ok: true, to: 'ai_review_changes' });
    // The plan stage is not affected (a lead plans before it has subtasks).
    expect(transitionTask(tctx('planning', 'system', { review_rounds: 1, review_at: ['plan'] }, { subtaskStatuses: ['planned'] }), { type: 'start_ai_review' })).toMatchObject({ ok: true });
  });

  it('invariant (R6-7): an agent reply is legal only from review, only by the lead of that subtask', () => {
    let ok = 0;
    for (const { ctx, event, res } of TASK_SAMPLES) {
      if (event.type !== 'reply' || ctx.actor !== 'agent' || !res.ok) continue;
      ok++;
      expect(ctx.task.status).toBe('review');
      expect(ctx.task.parent_task).not.toBeNull();
      expect(ctx.callerTaskId).toBe(ctx.task.parent_task);
    }
    expect(ok).toBeGreaterThan(0);
    const sub = (caller: string | null) => tctx('review', 'agent', { parent_task: LEAD_ID }, { callerTaskId: caller });
    expect(transitionTask(sub(LEAD_ID), { type: 'reply' })).toMatchObject({ ok: true, to: 'in_progress' });
    expect(transitionTask(sub('TASK-999'), { type: 'reply' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(sub(null), { type: 'reply' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(tctx('review', 'agent', {}, { callerTaskId: 'TASK-001' }), { type: 'reply' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(tctx('in_progress', 'agent', { parent_task: LEAD_ID }, { callerTaskId: LEAD_ID }), { type: 'reply' })).toMatchObject({ ok: false, code: 'invalid_transition' });
    expect(transitionTask(tctx('review', 'system', { parent_task: LEAD_ID }), { type: 'reply' })).toMatchObject({ ok: false, code: 'forbidden_actor' });
  });
});
