import { describe, it, expect } from 'vitest';
import {
  transitionTask,
  transitionRequest,
  allowedTaskEvents,
  taskColumn,
  requestColumn,
  canDragTask,
  dragEvent,
  deriveRequestStatusFromTasks,
  reviewStageFor,
} from '../src/state/machine.js';
import {
  COLUMNS,
  REQUEST_STATUSES,
  TASK_STATUSES,
  type Actor,
  type Column,
  type RequestContext,
  type RequestEvent,
  type RequestFrontmatter,
  type RequestStatus,
  type TaskContext,
  type TaskEvent,
  type TaskFrontmatter,
  type TaskStatus,
  type TransitionErrorCode,
} from '../src/model/types.js';

const ACTORS: Actor[] = ['user', 'agent', 'system'];
const BASE = 'main';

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
    created_by: 'user',
    created: '2026-01-01T00:00:00.000Z',
    updated: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function tctx(status: TaskStatus, actor: Actor, over: Partial<TaskFrontmatter> = {}, extra: Partial<TaskContext> = {}): TaskContext {
  return { actor, task: task({ status, ...over }), dependencyStatuses: {}, mergeTarget: BASE, ...extra };
}

function request(over: Partial<RequestFrontmatter> = {}): RequestFrontmatter {
  return {
    id: 'REQ-001',
    title: 'A request',
    status: 'intake',
    confidence: null,
    tasks: [],
    proposal: null,
    created: '2026-01-01T00:00:00.000Z',
    updated: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function rctx(status: RequestStatus, actor: Actor, over: Partial<RequestFrontmatter> = {}, taskStatuses: TaskStatus[] = []): RequestContext {
  return { actor, request: request({ status, ...over }), taskStatuses };
}

// Every task event variant, with payloads that satisfy payload guards.
const TASK_EVENTS: TaskEvent[] = [
  { type: 'start' },
  { type: 'slot_acquired' },
  { type: 'plan_ready' },
  { type: 'confirm_plan' },
  { type: 'revise_plan', feedback: 'please change X' },
  { type: 'start_ai_review' },
  { type: 'ai_review_done', stage: 'plan' },
  { type: 'ai_review_done', stage: 'changes' },
  { type: 'turn_finished' },
  { type: 'reply' },
  { type: 'undo_turn' },
  { type: 'merged', into: BASE },
  { type: 'stop' },
  { type: 'abandon' },
];

const REQUEST_EVENTS: RequestEvent[] = [
  { type: 'start_clarifying' },
  { type: 'skip_clarification', reason: 'trivial typo fix' },
  { type: 'clarified' },
  { type: 'propose', proposal: 'PROP-001' },
  { type: 'accept_proposal' },
  { type: 'reject_proposal', reason: 'wrong scope' },
  { type: 'tasks_changed' },
  { type: 'cancel' },
];

type Expected<S> = { to: S } | { code: TransitionErrorCode };

// ---------------------------------------------------------------------------
// Independent oracle, written straight from docs/design/m1-contracts.md as a switch
// (deliberately not sharing any structure with the implementation's table).
// Contexts given to the oracle satisfy all guards; guard failures are tested separately.
// ---------------------------------------------------------------------------

function expectedTask(status: TaskStatus, e: TaskEvent, actor: Actor, planFirst: boolean): Expected<TaskStatus> {
  const bad: Expected<TaskStatus> = { code: 'invalid_transition' };
  const forbid: Expected<TaskStatus> = { code: 'forbidden_actor' };
  const who = (allowed: Actor[], to: TaskStatus): Expected<TaskStatus> => (allowed.includes(actor) ? { to } : forbid);
  switch (e.type) {
    case 'start':
      return status === 'planned' ? who(['user', 'system'], 'queued') : bad;
    case 'slot_acquired':
      return status === 'queued' ? who(['system'], planFirst ? 'planning' : 'in_progress') : bad;
    case 'plan_ready':
      return status === 'planning' ? who(['agent', 'system'], 'awaiting_plan_confirm') : bad;
    case 'confirm_plan':
      return status === 'awaiting_plan_confirm' ? who(['user'], 'in_progress') : bad;
    case 'revise_plan':
      return status === 'awaiting_plan_confirm' ? who(['user'], 'planning') : bad;
    case 'start_ai_review':
      return status === 'planning' || status === 'in_progress' ? who(['system'], 'ai_review') : bad;
    case 'ai_review_done':
      if (status !== 'ai_review') return bad;
      return who(['system'], e.stage === 'plan' ? 'awaiting_plan_confirm' : 'review');
    case 'turn_finished':
      return status === 'in_progress' ? who(['agent', 'system'], 'review') : bad;
    case 'reply':
      return status === 'review' ? who(['user'], 'in_progress') : bad;
    case 'undo_turn':
      return status === 'review' ? who(['user'], 'review') : bad;
    case 'merged':
      return status === 'review' ? who(['user', 'system'], 'done') : bad;
    case 'stop':
      return ['queued', 'planning', 'awaiting_plan_confirm', 'in_progress', 'ai_review'].includes(status)
        ? who(['user'], 'planned')
        : bad;
    case 'abandon':
      return status !== 'done' && status !== 'abandoned' ? who(['user'], 'abandoned') : bad;
  }
}

function expectedRequest(status: RequestStatus, e: RequestEvent, actor: Actor): Expected<RequestStatus> {
  const bad: Expected<RequestStatus> = { code: 'invalid_transition' };
  const who = (allowed: Actor[], to: RequestStatus): Expected<RequestStatus> =>
    allowed.includes(actor) ? { to } : { code: 'forbidden_actor' };
  switch (e.type) {
    case 'start_clarifying':
      return status === 'intake' ? who(['user', 'system'], 'clarifying') : bad;
    case 'skip_clarification':
      return status === 'intake' ? who(['user', 'agent', 'system'], 'intake') : bad;
    case 'clarified':
      return status === 'clarifying' ? who(['agent', 'system'], 'clarifying') : bad;
    case 'propose':
      return status === 'intake' || status === 'clarifying' ? who(['agent', 'system'], 'proposed') : bad;
    case 'accept_proposal':
      return status === 'proposed' ? who(['user'], 'active') : bad;
    case 'reject_proposal':
      return status === 'proposed' ? who(['user'], 'clarifying') : bad;
    case 'tasks_changed':
      // oracle contexts use taskStatuses = ['done'] → all done → done
      return status === 'active' || status === 'done' ? who(['system'], 'done') : bad;
    case 'cancel':
      return status !== 'done' ? who(['user'], 'cancelled') : bad;
  }
}

function check<S>(res: { ok: true; to: S } | { ok: false; code: TransitionErrorCode; reason: string }, exp: Expected<S>, label: string) {
  if ('to' in exp) {
    expect(res, label).toMatchObject({ ok: true, to: exp.to });
  } else {
    expect(res, label).toMatchObject({ ok: false, code: exp.code });
    if (!res.ok) expect(res.reason.length, label).toBeGreaterThan(0);
  }
}

describe('exhaustive table check', () => {
  it('task: every status × event × actor × plan_first matches the contract', () => {
    let n = 0;
    for (const createdBy of ['user', 'agent'] as Actor[]) {
      for (const planFirst of [true, false]) {
        for (const status of TASK_STATUSES) {
          for (const e of TASK_EVENTS) {
            for (const actor of ACTORS) {
              // Guard-satisfying context: deps done, AI review configured for both stages, and
              // (in ai_review) the review started at the stage the event reports.
              const ctx = tctx(
                status,
                actor,
                {
                  plan_first: planFirst,
                  created_by: createdBy,
                  depends_on: ['TASK-002'],
                  review_rounds: 1,
                  review_at: ['plan', 'changes'],
                  ...(status === 'ai_review' && e.type === 'ai_review_done' ? { review_stage: e.stage } : {}),
                },
                { dependencyStatuses: { 'TASK-002': 'done' } },
              );
              check(
                transitionTask(ctx, e),
                expectedTask(status, e, actor, planFirst || createdBy === 'agent'),
                `${status} ${JSON.stringify(e)} ${actor} pf=${planFirst} by=${createdBy}`,
              );
              n++;
            }
          }
        }
      }
    }
    expect(n).toBe(4 * TASK_STATUSES.length * TASK_EVENTS.length * ACTORS.length);
  });

  it('request: every status × event × actor matches the contract', () => {
    for (const status of REQUEST_STATUSES) {
      for (const e of REQUEST_EVENTS) {
        for (const actor of ACTORS) {
          const ctx = rctx(status, actor, { confidence: 95, clarification_skipped: true }, ['done']);
          check(transitionRequest(ctx, e), expectedRequest(status, e, actor), `${status} ${e.type} ${actor}`);
        }
      }
    }
  });
});

describe('invariants', () => {
  it('invariant: nothing reaches done except via merged with a matching merge target', () => {
    for (const status of TASK_STATUSES) {
      for (const e of [...TASK_EVENTS, { type: 'merged', into: 'other-branch' } as TaskEvent]) {
        for (const actor of ACTORS) {
          const ctx = tctx(status, actor, { review_rounds: 1, review_at: ['plan', 'changes'] });
          const res = transitionTask(ctx, e);
          if (res.ok && res.to === 'done') {
            expect(e.type).toBe('merged');
            expect(e.type === 'merged' && e.into).toBe(ctx.mergeTarget);
            expect(status).toBe('review');
          }
        }
      }
    }
    // Subtask: must merge into the lead's branch, not base.
    const sub = tctx('review', 'user', { parent_task: 'TASK-009' }, { mergeTarget: 'specboard/TASK-009-lead' });
    expect(transitionTask(sub, { type: 'merged', into: 'main' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(sub, { type: 'merged', into: 'specboard/TASK-009-lead' })).toMatchObject({ ok: true, to: 'done' });
    // Top-level: must merge into base.
    const top = tctx('review', 'system');
    expect(transitionTask(top, { type: 'merged', into: 'develop' })).toMatchObject({ ok: false, code: 'guard_failed' });
  });

  it('invariant: a plan-first task cannot reach in_progress without confirm_plan', () => {
    // slot_acquired from queued goes to planning
    expect(transitionTask(tctx('queued', 'system', { plan_first: true }), { type: 'slot_acquired' })).toMatchObject({
      ok: true,
      to: 'planning',
    });
    // Every edge into in_progress from the pre-implementation states is confirm_plan.
    const preImpl: TaskStatus[] = ['planned', 'queued', 'planning', 'awaiting_plan_confirm', 'ai_review'];
    for (const status of preImpl) {
      for (const e of TASK_EVENTS) {
        for (const actor of ACTORS) {
          const res = transitionTask(tctx(status, actor, { plan_first: true, review_rounds: 1, review_at: ['plan', 'changes'] }), e);
          if (res.ok && res.to === 'in_progress') {
            expect({ status, type: e.type, actor }).toEqual({ status: 'awaiting_plan_confirm', type: 'confirm_plan', actor: 'user' });
          }
        }
      }
    }
    // No event takes planning directly to in_progress.
    for (const e of TASK_EVENTS) {
      for (const actor of ACTORS) {
        const res = transitionTask(tctx('planning', actor, { plan_first: true, review_rounds: 1, review_at: ['plan', 'changes'] }), e);
        expect(res.ok && res.to === 'in_progress').toBe(false);
      }
    }
  });

  it('invariant: agents can never confirm_plan, revise_plan, merged, undo_turn, stop, abandon', () => {
    const userOnlyTask: TaskEvent[] = [
      { type: 'confirm_plan' },
      { type: 'revise_plan', feedback: 'x' },
      { type: 'merged', into: BASE },
      { type: 'undo_turn' },
      { type: 'stop' },
      { type: 'abandon' },
    ];
    for (const status of TASK_STATUSES) {
      for (const e of userOnlyTask) {
        const res = transitionTask(tctx(status, 'agent'), e);
        expect(res.ok, `${status} ${e.type}`).toBe(false);
      }
    }
  });

  it('invariant: agents can never accept_proposal, reject_proposal, cancel', () => {
    const events: RequestEvent[] = [{ type: 'accept_proposal' }, { type: 'reject_proposal', reason: 'x' }, { type: 'cancel' }];
    for (const status of REQUEST_STATUSES) {
      for (const e of events) {
        expect(transitionRequest(rctx(status, 'agent'), e).ok, `${status} ${e.type}`).toBe(false);
      }
    }
    expect(transitionRequest(rctx('proposed', 'agent'), { type: 'accept_proposal' })).toMatchObject({ code: 'forbidden_actor' });
  });

  it('invariant: agent-created tasks can only be started by user or system', () => {
    const t = { created_by: 'agent' as Actor, plan_first: true };
    expect(transitionTask(tctx('planned', 'agent', t), { type: 'start' })).toMatchObject({ ok: false, code: 'forbidden_actor' });
    expect(transitionTask(tctx('planned', 'user', t), { type: 'start' })).toMatchObject({ ok: true, to: 'queued' });
    expect(transitionTask(tctx('planned', 'system', t), { type: 'start' })).toMatchObject({ ok: true, to: 'queued' });
    // and since they are plan-first, pickup goes to planning
    expect(transitionTask(tctx('queued', 'system', t), { type: 'slot_acquired' })).toMatchObject({ to: 'planning' });
  });

  it('invariant: an agent-created task plans first even if its file says plan_first: false', () => {
    const agentNoPlan = { created_by: 'agent' as Actor, plan_first: false };
    expect(transitionTask(tctx('queued', 'system', agentNoPlan), { type: 'slot_acquired' })).toMatchObject({ ok: true, to: 'planning' });
    // Control: the same context created by a user goes straight to in_progress.
    expect(transitionTask(tctx('queued', 'system', { ...agentNoPlan, created_by: 'user' }), { type: 'slot_acquired' })).toMatchObject({
      ok: true,
      to: 'in_progress',
    });
  });

  it('invariant: an AI review must finish at the stage it started from', () => {
    const cfg = { plan_first: true, review_rounds: 1, review_at: ['plan', 'changes'] as ('plan' | 'changes')[] };
    // The reviewer's sequence: planned -> queued -> planning -> ai_review (plan) -> done{changes}
    let status: TaskStatus = 'planned';
    let stage: 'plan' | 'changes' | null = null;
    const step = (actor: Actor, e: TaskEvent) => {
      const res = transitionTask(tctx(status, actor, { ...cfg, review_stage: stage }), e);
      if (res.ok) {
        if (e.type === 'start_ai_review') stage = reviewStageFor(status);
        status = res.to;
      }
      return res;
    };
    expect(step('system', { type: 'start' })).toMatchObject({ ok: true, to: 'queued' });
    expect(step('system', { type: 'slot_acquired' })).toMatchObject({ ok: true, to: 'planning' });
    expect(step('system', { type: 'start_ai_review' })).toMatchObject({ ok: true, to: 'ai_review' });
    expect(stage).toBe('plan');
    expect(step('system', { type: 'ai_review_done', stage: 'changes' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(status).toBe('ai_review');
    expect(step('system', { type: 'ai_review_done', stage: 'plan' })).toMatchObject({ ok: true, to: 'awaiting_plan_confirm' });

    // Reverse: a changes review cannot finish as a plan review.
    const changes = tctx('ai_review', 'system', { ...cfg, review_stage: 'changes' });
    expect(transitionTask(changes, { type: 'ai_review_done', stage: 'plan' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionTask(changes, { type: 'ai_review_done', stage: 'changes' })).toMatchObject({ ok: true, to: 'review' });
    // Unknown stage: cannot finish at all.
    expect(transitionTask(tctx('ai_review', 'system', cfg), { type: 'ai_review_done', stage: 'changes' })).toMatchObject({
      ok: false,
      code: 'guard_failed',
    });
    expect(reviewStageFor('planning')).toBe('plan');
    expect(reviewStageFor('in_progress')).toBe('changes');
    expect(reviewStageFor('review')).toBeNull();
  });

  it('invariant (reachability): every path to in_progress, review or done of a plan-first task passes confirm_plan', () => {
    // BFS over (status, review_stage, confirmed-since-last-plan) using every event × actor.
    // `confirmed` resets whenever the task goes back to planned or planning.
    type Node = { status: TaskStatus; stage: 'plan' | 'changes' | null; confirmed: boolean };
    for (const over of [
      { plan_first: true, created_by: 'user' as Actor },
      { plan_first: false, created_by: 'agent' as Actor },
    ]) {
      const cfg = { ...over, review_rounds: 2, review_at: ['plan', 'changes'] as ('plan' | 'changes')[] };
      const key = (n: Node) => `${n.status}|${n.stage}|${n.confirmed}`;
      const start: Node = { status: 'planned', stage: null, confirmed: false };
      const seen = new Set([key(start)]);
      const queue: Node[] = [start];
      const reached = new Set<TaskStatus>();
      while (queue.length) {
        const n = queue.shift()!;
        reached.add(n.status);
        if (['in_progress', 'review', 'done'].includes(n.status)) {
          expect(n.confirmed, `${JSON.stringify(over)} reached ${n.status} without confirm_plan`).toBe(true);
        }
        for (const e of TASK_EVENTS) {
          for (const actor of ACTORS) {
            const res = transitionTask(tctx(n.status, actor, { ...cfg, review_stage: n.stage }), e);
            if (!res.ok) continue;
            const next: Node = {
              status: res.to,
              stage: e.type === 'start_ai_review' ? reviewStageFor(n.status) : res.to === 'ai_review' ? n.stage : null,
              confirmed: e.type === 'confirm_plan' ? true : res.to === 'planned' || res.to === 'planning' ? false : n.confirmed,
            };
            if (!seen.has(key(next))) {
              seen.add(key(next));
              queue.push(next);
            }
          }
        }
      }
      // Sanity: the search really explored the whole lifecycle.
      for (const s of ['ai_review', 'awaiting_plan_confirm', 'in_progress', 'review', 'done', 'abandoned'] as TaskStatus[]) {
        expect(reached.has(s), s).toBe(true);
      }
    }
  });

  it('invariant: error results carry a human-readable reason and a code', () => {
    const results = [
      transitionTask(tctx('done', 'user'), { type: 'start' }),
      transitionTask(tctx('review', 'agent'), { type: 'merged', into: BASE }),
      transitionTask(tctx('review', 'user'), { type: 'merged', into: 'nope' }),
      transitionRequest(rctx('clarifying', 'agent', { confidence: 10 }), { type: 'clarified' }),
    ];
    expect(results.map((r) => (r.ok ? 'ok' : r.code))).toEqual([
      'invalid_transition',
      'forbidden_actor',
      'guard_failed',
      'guard_failed',
    ]);
    for (const r of results) {
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(typeof r.reason).toBe('string');
        expect(r.reason.trim().length).toBeGreaterThan(10);
      }
    }
  });
});

describe('task guards', () => {
  it('start requires all dependencies done (missing status counts as not done)', () => {
    const deps = { depends_on: ['TASK-002', 'TASK-003'] };
    const partial = tctx('planned', 'user', deps, { dependencyStatuses: { 'TASK-002': 'done', 'TASK-003': 'review' } });
    const res = transitionTask(partial, { type: 'start' });
    expect(res).toMatchObject({ ok: false, code: 'guard_failed' });
    if (!res.ok) expect(res.reason).toContain('TASK-003');
    expect(transitionTask(tctx('planned', 'user', deps, { dependencyStatuses: { 'TASK-002': 'done' } }), { type: 'start' }).ok).toBe(false);
    expect(
      transitionTask(tctx('planned', 'user', deps, { dependencyStatuses: { 'TASK-002': 'done', 'TASK-003': 'done' } }), { type: 'start' }).ok,
    ).toBe(true);
  });

  it('slot_acquired without plan_first goes straight to in_progress', () => {
    expect(transitionTask(tctx('queued', 'system', { plan_first: false }), { type: 'slot_acquired' })).toMatchObject({ to: 'in_progress' });
  });

  it('revise_plan requires non-empty feedback', () => {
    expect(transitionTask(tctx('awaiting_plan_confirm', 'user'), { type: 'revise_plan', feedback: '  ' })).toMatchObject({
      ok: false,
      code: 'guard_failed',
    });
  });

  it('start_ai_review needs review_rounds > 0 and the matching review_at stage', () => {
    const go = (status: TaskStatus, over: Partial<TaskFrontmatter>) => transitionTask(tctx(status, 'system', over), { type: 'start_ai_review' });
    expect(go('in_progress', { review_rounds: 0, review_at: ['changes'] })).toMatchObject({ code: 'guard_failed' });
    expect(go('in_progress', { review_rounds: 2, review_at: ['plan'] })).toMatchObject({ code: 'guard_failed' });
    expect(go('in_progress', { review_rounds: 2, review_at: ['changes'] })).toMatchObject({ ok: true, to: 'ai_review' });
    expect(go('planning', { review_rounds: 2, review_at: ['changes'] })).toMatchObject({ code: 'guard_failed' });
    expect(go('planning', { review_rounds: 1, review_at: ['plan'] })).toMatchObject({ ok: true, to: 'ai_review' });
  });
});

describe('request guards', () => {
  it('skip_clarification needs a reason and keeps intake', () => {
    expect(transitionRequest(rctx('intake', 'agent'), { type: 'skip_clarification', reason: '' })).toMatchObject({ code: 'guard_failed' });
    expect(transitionRequest(rctx('intake', 'agent'), { type: 'skip_clarification', reason: 'trivial' })).toMatchObject({
      ok: true,
      to: 'intake',
    });
  });

  it('clarified checks confidence against threshold (default 90)', () => {
    expect(transitionRequest(rctx('clarifying', 'agent', { confidence: 89 }), { type: 'clarified' }).ok).toBe(false);
    expect(transitionRequest(rctx('clarifying', 'agent', { confidence: null }), { type: 'clarified' }).ok).toBe(false);
    expect(transitionRequest(rctx('clarifying', 'agent', { confidence: 90 }), { type: 'clarified' }).ok).toBe(true);
    const custom = { ...rctx('clarifying', 'agent', { confidence: 75 }), threshold: 70 };
    expect(transitionRequest(custom, { type: 'clarified' })).toMatchObject({ ok: true, to: 'clarifying' });
  });

  it('propose from intake only when clarification_skipped; from clarifying when confident or skipped', () => {
    const p: RequestEvent = { type: 'propose', proposal: 'PROP-001' };
    expect(transitionRequest(rctx('intake', 'agent', { confidence: 99 }), p)).toMatchObject({ code: 'guard_failed' });
    expect(transitionRequest(rctx('intake', 'agent', { clarification_skipped: true }), p)).toMatchObject({ to: 'proposed' });
    expect(transitionRequest(rctx('clarifying', 'agent', { confidence: 50 }), p)).toMatchObject({ code: 'guard_failed' });
    expect(transitionRequest(rctx('clarifying', 'agent', { confidence: 92 }), p)).toMatchObject({ to: 'proposed' });
    expect(transitionRequest(rctx('clarifying', 'system', { confidence: 10, clarification_skipped: true }), p)).toMatchObject({ to: 'proposed' });
  });

  it('propose from clarifying honours a custom threshold (boundary included)', () => {
    const p: RequestEvent = { type: 'propose', proposal: 'PROP-001' };
    const at = (confidence: number) => ({ ...rctx('clarifying', 'agent', { confidence }), threshold: 70 });
    expect(transitionRequest(at(75), p)).toMatchObject({ ok: true, to: 'proposed' });
    expect(transitionRequest(at(70), p)).toMatchObject({ ok: true, to: 'proposed' });
    expect(transitionRequest(at(69), p)).toMatchObject({ ok: false, code: 'guard_failed' });
    // Default threshold boundary
    expect(transitionRequest(rctx('clarifying', 'agent', { confidence: 90 }), p)).toMatchObject({ to: 'proposed' });
    expect(transitionRequest(rctx('clarifying', 'agent', { confidence: 89 }), p)).toMatchObject({ code: 'guard_failed' });
    // A stricter custom threshold blocks what the default would allow
    expect(transitionRequest({ ...rctx('clarifying', 'agent', { confidence: 92 }), threshold: 95 }, p)).toMatchObject({
      code: 'guard_failed',
    });
  });

  it('reject_proposal needs a reason and returns to clarifying', () => {
    expect(transitionRequest(rctx('proposed', 'user'), { type: 'reject_proposal', reason: ' ' })).toMatchObject({ code: 'guard_failed' });
    expect(transitionRequest(rctx('proposed', 'user'), { type: 'reject_proposal', reason: 'no' })).toMatchObject({ to: 'clarifying' });
  });

  it('tasks_changed derives done/active from task statuses', () => {
    const tc: RequestEvent = { type: 'tasks_changed' };
    expect(transitionRequest(rctx('active', 'system', {}, ['done', 'abandoned']), tc)).toMatchObject({ to: 'done' });
    expect(transitionRequest(rctx('active', 'system', {}, ['abandoned', 'abandoned']), tc)).toMatchObject({ to: 'active' });
    expect(transitionRequest(rctx('active', 'system', {}, []), tc)).toMatchObject({ to: 'active' });
    expect(transitionRequest(rctx('done', 'system', {}, ['done', 'review']), tc)).toMatchObject({ to: 'active' });
    expect(transitionRequest(rctx('active', 'user', {}, ['done']), tc)).toMatchObject({ code: 'forbidden_actor' });
  });

  it('deriveRequestStatusFromTasks', () => {
    expect(deriveRequestStatusFromTasks('active', ['done'])).toBe('done');
    expect(deriveRequestStatusFromTasks('active', ['done', 'in_progress'])).toBe('active');
    expect(deriveRequestStatusFromTasks('done', ['planned'])).toBe('active');
    expect(deriveRequestStatusFromTasks('active', ['abandoned'])).toBe('active');
    expect(deriveRequestStatusFromTasks('proposed', ['done'])).toBe('proposed');
    expect(deriveRequestStatusFromTasks('cancelled', ['done'])).toBe('cancelled');
  });
});

describe('columns', () => {
  it('taskColumn', () => {
    const expected: Record<TaskStatus, Column> = {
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
    for (const s of TASK_STATUSES) expect(taskColumn(s), s).toBe(expected[s]);
  });

  it('requestColumn (active is not a card)', () => {
    expect(REQUEST_STATUSES.map((s) => [s, requestColumn(s)])).toEqual([
      ['intake', 'intake'],
      ['clarifying', 'clarifying'],
      ['proposed', 'clarifying'],
      ['active', null],
      ['done', 'done'],
      ['cancelled', 'done'],
    ]);
  });
});

describe('allowedTaskEvents', () => {
  it('lists what each actor can do', () => {
    expect(allowedTaskEvents(tctx('planned', 'user'))).toEqual(['start', 'abandon']);
    expect(allowedTaskEvents(tctx('planned', 'agent'))).toEqual([]);
    expect(allowedTaskEvents(tctx('awaiting_plan_confirm', 'user'))).toEqual(['confirm_plan', 'revise_plan', 'stop', 'abandon']);
    expect(allowedTaskEvents(tctx('review', 'user'))).toEqual(['reply', 'undo_turn', 'merged', 'abandon']);
    expect(allowedTaskEvents(tctx('in_progress', 'agent'))).toEqual(['turn_finished']);
    expect(allowedTaskEvents(tctx('in_progress', 'system', { review_rounds: 1 }))).toEqual(['start_ai_review', 'turn_finished']);
    expect(allowedTaskEvents(tctx('ai_review', 'system', { review_stage: 'changes' }))).toEqual(['ai_review_done']);
    // Without a recorded review stage the review cannot be finished (only stopped/abandoned by the user).
    expect(allowedTaskEvents(tctx('ai_review', 'system'))).toEqual([]);
    expect(allowedTaskEvents(tctx('done', 'user'))).toEqual([]);
  });

  it('applies context guards (unmet dependency hides start)', () => {
    const ctx = tctx('planned', 'user', { depends_on: ['TASK-002'] }, { dependencyStatuses: { 'TASK-002': 'planned' } });
    expect(allowedTaskEvents(ctx)).toEqual(['abandon']);
  });
});

describe('drag matrix', () => {
  // Expected, from the contract: only planned→in_progress (start) and in_progress-column→planned (stop).
  function expectedDrag(status: TaskStatus, to: Column): TaskEvent['type'] | null {
    if (status === 'planned' && to === 'in_progress') return 'start';
    if (['queued', 'planning', 'awaiting_plan_confirm', 'in_progress', 'ai_review'].includes(status) && to === 'planned') return 'stop';
    return null;
  }

  it('full from-status × to-column matrix for a user', () => {
    for (const status of TASK_STATUSES) {
      for (const col of COLUMNS) {
        const ctx = tctx(status, 'user');
        const exp = expectedDrag(status, col);
        expect(dragEvent(ctx, col)?.type ?? null, `${status} -> ${col}`).toBe(exp);
        expect(canDragTask(ctx, col), `${status} -> ${col}`).toBe(exp !== null);
      }
    }
  });

  it('nothing can be dragged into done', () => {
    for (const status of TASK_STATUSES) expect(canDragTask(tctx(status, 'user'), 'done')).toBe(false);
  });

  it('non-user actors can never drag', () => {
    for (const actor of ['agent', 'system'] as Actor[]) {
      for (const status of TASK_STATUSES) {
        for (const col of COLUMNS) expect(canDragTask(tctx(status, actor), col)).toBe(false);
      }
    }
  });

  it('drag to in_progress is blocked by unmet dependencies', () => {
    const ctx = tctx('planned', 'user', { depends_on: ['TASK-002'] }, { dependencyStatuses: { 'TASK-002': 'in_progress' } });
    expect(canDragTask(ctx, 'in_progress')).toBe(false);
    expect(dragEvent(ctx, 'in_progress')).toBeNull();
  });
});
