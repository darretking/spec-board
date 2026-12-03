// M14 orchestrator, tool and API flows with the fake runner: planner tiers (§2), escalation (§3,
// R14-1), the confidence bar (§4, R14-9), request verification (§5, R14-3, R14-7, R14-12),
// recovery (§16), the usage-limit pause (Addendum A) and Auto confirming task plans (Addendum B).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAgentRunner, type FakeStep, type FakeTurnContext } from '../src/agent/fake.js';
import { Orchestrator, type VerifyCommandRunner } from '../src/orchestrator/orchestrator.js';
import { WorktreeManager } from '../src/git/worktree.js';
import { parseConfig, serializeConfig } from '../src/model/config.js';
import type { TaskDoc } from '../src/model/types.js';
import { activeRequest, cleanupDirs, gitIn, makeGitRepo, makePlainProject, makeRuntime, waitFor, type M14Opt, type Runtime } from './helpers.js';

let rt: Runtime | null = null;
afterEach(async () => {
  if (rt) await rt.close().catch(() => undefined);
  rt = null;
  cleanupDirs();
});

const call = (name: string, args: unknown): FakeStep => ({ type: 'call_tool', name, args });
const task = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter;
const reqOf = (r: Runtime, id: string) => r.svc.getRequest(id).frontmatter;
const toolResults = (r: Runtime, eid: string, name: string) =>
  r.store
    .messagesFor(r.pid, eid)
    .filter((m) => m.kind === 'tool_result' && (m.content as { name: string }).name === `mcp__specboard__${name}`)
    .map((m) => m.content as { ok: boolean; summary: string | null });
const flags = (r: Runtime, eid: string) => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === eid);

type Script = (ctx: FakeTurnContext, r: Runtime) => FakeStep[] | null;
function setup(o: { root?: string; script?: Script; verifyCommand?: VerifyCommandRunner; now?: () => number; worktrees?: boolean } = {}) {
  let ref!: Runtime;
  const runner = new FakeAgentRunner({
    stepDelayMs: 0,
    script: (ctx) => {
      const s = o.script?.(ctx, ref);
      if (s) return s;
      if (ctx.opts.role === 'verifier') return defaultVerifier(ctx);
      return ctx.mode === 'plan' ? [{ type: 'plan', plan: '## Plan\n1. do it' }] : [{ type: 'text', text: 'Done.' }];
    },
  });
  ref = makeRuntime(runner, { root: o.root ?? makePlainProject('M14', false, true), verifyCommand: o.verifyCommand, now: o.now, worktrees: o.worktrees });
  rt = ref;
  return { r: ref, runner };
}
// the fake runner's built-in verifier (src/agent/fake.ts) — reused when a custom script defers
import { fakeVerifierSteps } from '../src/agent/fake.js';
const defaultVerifier = (ctx: FakeTurnContext) => fakeVerifierSteps(ctx.opts.prompt);

/** A task through implementation to review, then merged (no worktrees: the merged event). */
async function closeTask(r: Runtime, tid: string): Promise<void> {
  const st = task(r, tid).status;
  if (st === 'planned') {
    expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
    r.orch.enqueue(r.pid, tid, 'implementer', 'start');
  }
  await waitFor(() => task(r, tid).status === 'review' || task(r, tid).status === 'awaiting_plan_confirm', `${tid} review`, 15_000);
  if (task(r, tid).status === 'awaiting_plan_confirm') {
    expect(r.svc.taskEvent('user', tid, { type: 'confirm_plan' }).ok).toBe(true);
    await r.orch.afterConfirmPlan(r.pid, tid);
    await waitFor(() => task(r, tid).status === 'review', `${tid} review`, 15_000);
  }
  await r.orch.idle(15_000);
  const res = r.svc.taskEvent('user', tid, { type: 'merged', into: 'main' });
  expect(res.ok, (res as { reason?: string }).reason).toBe(true);
}

// ------------------------------------------------------------------ §2 planner tiers

describe('planner tiers (§2) and the implementer model', () => {
  it('create_task requires a tier and reason when per_task is on; set_task_model fixes one; the implementer launch gets model_tiers[tier]', async () => {
    const { r, runner } = setup({
      root: makePlainProject('Tiers', { rounds: 0, tasks: false }, { perTask: true, verify: false }),
      script: (ctx) => {
        if (ctx.opts.role === 'clarifier') return [call('skip_clarification', { reason: 'trivial' })];
        if (ctx.opts.role === 'planner')
          return [
            call('set_acceptance_criteria', { markdown: '- works' }),
            call('set_plan', { goal: '1. do', architecture: '1. do' }),
            call('create_task', { title: 'No tier', description: 'd' }),
            call('create_task', { title: 'Rename a field', description: 'd', model: 'haiku', model_reason: 'mechanical rename' }),
            call('create_task', { title: 'Migrate data', description: 'd', model: 'sonnet', model_reason: 'normal' }),
            call('set_task_model', { task: 'TASK-002', model: 'opus', model_reason: 'a data migration is risky' }),
            call('set_task_model', { task: 'TASK-999', model: 'opus', model_reason: 'x' }),
            call('finish_planning', { spec_impact: 'None — no spec change' }),
          ];
        return null;
      },
    });
    r.store.patchSettings({ model_tiers: { haiku: 'claude-haiku-t', sonnet: 'claude-sonnet-t', opus: 'claude-opus-t' } });
    const rid = r.svc.createRequest('user', { text: 'Do it' }).frontmatter.id;
    expect(r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'clear' }).ok).toBe(true);
    await waitFor(() => reqOf(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    const ct = toolResults(r, rid, 'create_task');
    expect(ct[0]).toMatchObject({ ok: false });
    expect(ct[0]!.summary).toMatch(/model is required/);
    expect(toolResults(r, rid, 'set_task_model')[1]).toMatchObject({ ok: false });
    expect(task(r, 'TASK-001')).toMatchObject({ model: 'haiku', model_reason: 'mechanical rename', model_set_by: 'planner' });
    expect(task(r, 'TASK-002')).toMatchObject({ model: 'opus', model_reason: 'a data migration is risky' });
    const prop = reqOf(r, rid).proposal!;
    await r.svc.acceptProposal('user', prop);
    expect(r.svc.taskEvent('user', 'TASK-001', { type: 'start' }).ok).toBe(true);
    r.orch.enqueue(r.pid, 'TASK-001', 'implementer', 'start');
    await waitFor(() => runner.started.some((s) => s.role === 'implementer'), 'implementer', 15_000);
    expect(runner.started.find((s) => s.role === 'implementer')!.model).toBe('claude-haiku-t');
    expect(r.store.latestSessionFor(r.pid, 'TASK-001', { role: 'implementer' })).toMatchObject({ model: 'claude-haiku-t', modelTier: 'haiku', modelSource: 'task', escalationLevel: 0 });
    // the planner ran on the built-in Opus, clamped tiers are reported
    expect(runner.started.find((s) => s.role === 'planner')!.model).toBe('claude-opus-t');
  });

  it('per_task off: the tier arguments are ignored; max_tier clamps the planner tier with a note', async () => {
    const { r } = setup({
      root: makePlainProject('Tiers2', { rounds: 0, tasks: false }, { perTask: true, maxTier: 'sonnet' }),
      script: (ctx) =>
        ctx.opts.role === 'planner'
          ? [call('set_acceptance_criteria', { markdown: '- a' }), call('set_plan', { goal: '1', architecture: '1' }), call('create_task', { title: 'Big', description: 'd', model: 'opus', model_reason: 'design' }), call('finish_planning', { spec_impact: 'None — x' })]
          : ctx.opts.role === 'clarifier'
            ? [call('skip_clarification', { reason: 't' })]
            : null,
    });
    const rid = r.svc.createRequest('user', { text: 'x' }).frontmatter.id;
    r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'c' });
    await waitFor(() => reqOf(r, rid).status === 'proposed', 'proposed', 15_000);
    expect(task(r, 'TASK-001').model).toBe('sonnet');
    expect(toolResults(r, rid, 'create_task')[0]!.summary).toMatch(/capped at Sonnet/);
  });
});

// ------------------------------------------------------------------ §3 escalation

describe('escalation (§3, R14-1, R14-5)', () => {
  it('an agent-error turn records a pending step; Retry runs on the next tier; Retry without escalating declines it; infra errors never escalate', async () => {
    let turns = 0;
    const { r, runner } = setup({
      root: makePlainProject('Esc', false, { onError: true }),
      script: (ctx) => {
        if (ctx.opts.role !== 'implementer') return null;
        turns++;
        if (turns === 1) return [{ type: 'error', message: 'I could not make the tests pass' }];
        if (turns === 2) return [{ type: 'turn_end', summary: 'API Error: 529 overloaded', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: null, isError: true, errorKind: 'infra', errorCode: 'overloaded' }];
        if (turns === 3) return [{ type: 'error', message: 'still failing' }];
        return [{ type: 'text', text: 'ok' }];
      },
    });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false, model: 'haiku', model_set_by: 'planner' }).frontmatter.id;
    r.svc.taskEvent('user', tid, { type: 'start' });
    r.orch.enqueue(r.pid, tid, 'implementer', 'start');
    await waitFor(() => flags(r, tid).some((f) => f.reason === 'error'), 'error 1', 15_000);
    await r.orch.idle();
    let esc = r.store.escalations(r.pid, tid);
    expect(esc).toHaveLength(1);
    expect(esc[0]).toMatchObject({ reason: 'failed_turn', state: 'pending', fromTier: 'haiku', toTier: 'sonnet', level: 1 });
    const err = r.store.messagesFor(r.pid, tid).filter((m) => m.kind === 'error').at(-1)!.content as { escalateTo?: string };
    expect(err.escalateTo).toBe('sonnet');
    expect(r.svc.snapshot().tasks.find((t) => t.id === tid)!.effectiveModel).toMatchObject({ tier: 'sonnet', pending: true, level: 1 });
    r.orch.restartSession(r.pid, tid); // Retry (escalates)
    await waitFor(() => flags(r, tid).some((f) => f.reason === 'error'), 'infra error', 15_000);
    await r.orch.idle();
    expect(runner.started.filter((s) => s.role === 'implementer').map((s) => s.model)).toEqual(['haiku', 'sonnet']);
    esc = r.store.escalations(r.pid, tid);
    expect(esc.map((e) => e.state)).toEqual(['applied']); // the infra turn added nothing
    r.orch.restartSession(r.pid, tid);
    await waitFor(() => r.store.escalations(r.pid, tid).length === 2, 'second pending', 15_000);
    await r.orch.idle();
    expect(r.store.escalations(r.pid, tid)[1]).toMatchObject({ state: 'pending', toTier: 'opus', level: 2 });
    r.orch.restartSession(r.pid, tid, { escalate: false }); // Retry without escalating
    await waitFor(() => task(r, tid).status === 'review', 'review', 15_000);
    expect(r.store.escalations(r.pid, tid)[1]!.state).toBe('declined');
    expect(runner.started.filter((s) => s.role === 'implementer').at(-1)!.model).toBe('sonnet');
    // a user tier change resets the level
    r.svc.setTaskModel(tid, 'haiku');
    expect(r.store.escalations(r.pid, tid).at(-1)).toMatchObject({ reason: 'user_model_change', level: 0 });
    expect(task(r, tid)).toMatchObject({ model: 'haiku', model_set_by: 'user', model_reason: 'planner suggested haiku' });
  });

  it('changes requested (K=1): each revision runs one tier higher; past Opus nothing escalates', async () => {
    let reviews = 0;
    const { r, runner } = setup({
      root: makePlainProject('EscCR', false, { afterChangesRequested: 1 }),
      script: (ctx) => {
        if (ctx.opts.role !== 'reviewer') return null;
        reviews++;
        const v = reviews <= 3 ? 'changes_requested' : 'approve';
        return [call('submit_review', { verdict: v, summary: v, findings: v === 'approve' ? [] : [{ severity: 'high', text: 'fix it' }] })];
      },
    });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false, review_rounds: 4, review_at: ['changes'], model: 'haiku', model_set_by: 'planner' }).frontmatter.id;
    r.svc.taskEvent('user', tid, { type: 'start' });
    r.orch.enqueue(r.pid, tid, 'implementer', 'start');
    await waitFor(() => task(r, tid).status === 'review', 'review', 30_000);
    await r.orch.idle();
    expect(runner.started.filter((s) => s.role === 'implementer').map((s) => s.model)).toEqual(['haiku', 'sonnet', 'opus', 'opus']);
    expect(runner.started.filter((s) => s.role === 'reviewer').every((s) => s.model === 'sonnet')).toBe(true); // judges never escalate (the suggested Sonnet)
    expect(r.store.escalations(r.pid, tid).map((e) => e.toTier)).toEqual(['sonnet', 'opus']);
    const msgs = r.store.messagesFor(r.pid, tid).map((m) => String((m.content as { text?: string }).text ?? ''));
    expect(msgs.some((t) => /now on Opus after/.test(t))).toBe(true);
    expect(msgs.some((t) => /Already at Opus/.test(t))).toBe(true);
  });
});

// ------------------------------------------------------------------ §4 the bar

describe('the confidence bar (§4, R14-9)', () => {
  it('request plan: approval below the bar is refused; the revision runs; exhausted below the bar → accept needs the acknowledgement (409 without)', async () => {
    let reviews = 0;
    const { r } = setup({
      root: makePlainProject('Bar', { rounds: 1, tasks: false }, { minConfidence: 90, afterChangesRequested: 0 }),
      script: (ctx) => {
        if (ctx.opts.role === 'clarifier') return [call('skip_clarification', { reason: 't' })];
        if (ctx.opts.role === 'planner') return [call('set_acceptance_criteria', { markdown: '- a' }), call('set_plan', { goal: '1', architecture: '1' }), call('create_task', { title: 'T', description: 'd', model: 'sonnet', model_reason: 'normal' }), call('finish_planning', { spec_impact: 'None — x' })];
        if (ctx.opts.role === 'reviewer') {
          reviews++;
          return [
            call('submit_plan_review', { verdict: 'approve', summary: 'ok', findings: [] }),
            call('submit_plan_review', { verdict: 'approve', summary: 'ok', findings: [], confidence: 78, confidence_rationale: 'risky' }),
            call('submit_plan_review', { verdict: 'changes_requested', summary: 'tests missing', findings: [{ severity: 'high', area: 'models', target: 'TASK-001', text: 'use opus' }], confidence: 78, confidence_rationale: 'tests would raise it' }),
          ];
        }
        return null;
      },
    });
    const rid = r.svc.createRequest('user', { text: 'x' }).frontmatter.id;
    r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'c' });
    await waitFor(() => reqOf(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    const res = toolResults(r, rid, 'submit_plan_review');
    expect(res[0]!.summary).toMatch(/confidence is required/);
    expect(res[1]!.summary).toMatch(/confidence 78 is below the bar 90/);
    expect(res[2]).toMatchObject({ ok: true });
    const review = r.store.planReviews(r.pid, rid).at(-1)!;
    expect(review).toMatchObject({ confidence: 78, belowBar: true, verdict: 'changes_requested' });
    expect(r.svc.snapshot().requests.find((x) => x.id === rid)!.planConfidence).toEqual({ value: 78, bar: 90, belowBar: true });
    expect(r.store.statusLines(r.pid).get(rid)).toMatch(/below the 90% bar/);
    const prop = reqOf(r, rid).proposal!;
    await expect(r.svc.acceptProposal('user', prop)).rejects.toMatchObject({ code: 'below_bar_ack_required', status: 409 });
    await r.svc.acceptProposal('user', prop, { acknowledgeBelowBar: true });
    expect(reqOf(r, rid).status).toBe('active');
    expect(reviews).toBe(1);
  });

  it('task plan: confidence required at the plan stage and refused at the changes stage; below the bar is flagged but confirm needs no acknowledgement (R14-9)', async () => {
    let n = 0;
    const { r } = setup({
      root: makePlainProject('TBar', { rounds: 0, tasks: true }, { minConfidence: 90, afterChangesRequested: 0 }),
      script: (ctx) => {
        if (ctx.opts.role !== 'reviewer') return null;
        n++;
        if (ctx.opts.prompt.includes('— the plan.'))
          return [
            call('submit_review', { verdict: 'approve', summary: 'x', findings: [] }),
            call('submit_review', { verdict: 'changes_requested', summary: 'thin', findings: [{ severity: 'high', text: 'more tests' }], confidence: 60, confidence_rationale: 'tests' }),
          ];
        return [call('submit_review', { verdict: 'approve', summary: 'x', findings: [], confidence: 95 }), call('submit_review', { verdict: 'approve', summary: 'x', findings: [] })];
      },
    });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: true, review_rounds: 1, review_at: ['changes'] }).frontmatter.id;
    expect(task(r, tid).review_at).toContain('plan');
    r.svc.taskEvent('user', tid, { type: 'start' });
    r.orch.enqueue(r.pid, tid, 'implementer', 'start');
    await waitFor(() => task(r, tid).status === 'awaiting_plan_confirm', 'awaiting confirm', 15_000);
    await r.orch.idle();
    const res = toolResults(r, tid, 'submit_review');
    expect(res[0]!.summary).toMatch(/confidence is required/);
    expect(flags(r, tid).find((f) => f.reason === 'plan')!.detail).toMatch(/60% — below the 90% bar/);
    expect(r.svc.taskEvent('user', tid, { type: 'confirm_plan' }).ok).toBe(true);
    await r.orch.afterConfirmPlan(r.pid, tid);
    await waitFor(() => task(r, tid).status === 'review', 'review', 15_000);
    await r.orch.idle();
    const all = toolResults(r, tid, 'submit_review');
    expect(all[2]!.summary).toMatch(/only for plan reviews/);
    expect(all[3]).toMatchObject({ ok: true });
    expect(n).toBe(2);
  });
});

// ------------------------------------------------------------------ §5 verification

const passCmd: VerifyCommandRunner = async () => ({ exit: 0, timedOut: false, durationMs: 5, outputTail: '1 passed' });
const failCmd: VerifyCommandRunner = async () => ({ exit: 1, timedOut: false, durationMs: 5, outputTail: '1 failed' });

function gitProject(m14: M14Opt = { verify: true, verifyCommands: ['npm test'] }) {
  return makeGitRepo({ init: true, m14 });
}

describe('request verification (§5)', () => {
  it('the last task closes → verifying → commands run → verifier pass → done (frontmatter verification); the verifier is fresh and read-only', async () => {
    const cmds: string[][] = [];
    const { r, runner } = setup({ root: gitProject(), verifyCommand: async (o) => (cmds.push(o.argv), passCmd(o)) });
    const rid = activeRequest(r.svc);
    r.svc.setRequestSection(rid, 'Acceptance criteria', '- one\n- two');
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    await closeTask(r, tid);
    expect(reqOf(r, rid).status).toBe('verifying');
    await waitFor(() => reqOf(r, rid).status === 'done', 'done', 15_000);
    expect(cmds).toEqual([['npm', 'test']]);
    const v = r.store.verificationsFor(r.pid, rid);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ state: 'passed', verdict: 'pass', run: 1, decidedBy: 'agent' });
    expect(v[0]!.criteria!.map((c) => c.index)).toEqual([1, 2]);
    expect(reqOf(r, rid).verification).toMatchObject({ result: 'pass', run: 1 });
    expect(reqOf(r, rid).verification!.base_commit).toMatch(/^[0-9a-f]{40}$/);
    const verifier = runner.started.find((s) => s.role === 'verifier')!;
    expect(verifier.resumeSessionId).toBeUndefined();
    expect(verifier.forkSession).toBeFalsy();
    expect(verifier.model).toBe('sonnet'); // R14-11 built-in
    expect(verifier.verifyCommands).toEqual(['npm test']);
    expect(verifier.tools!.map((t) => t.name).sort()).toEqual(['read_spec', 'report_status', 'spec_index', 'submit_verification']);
    expect(r.store.statusLines(r.pid).get(rid)).toMatch(/^Verified on main @[0-9a-f]{7}/);
  });

  it('fail → needs-you verify → follow-ups created (idempotent) → active → they close → run 2 → pass; override and re-run', async () => {
    let fail = true;
    const { r } = setup({ root: gitProject(), verifyCommand: (o) => (fail ? failCmd(o) : passCmd(o)) });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    await closeTask(r, tid);
    await waitFor(() => flags(r, rid).some((f) => f.reason === 'verify'), 'verify flag', 15_000);
    expect(reqOf(r, rid)).toMatchObject({ status: 'verifying', verification: { result: 'fail', run: 1 } });
    expect(flags(r, rid).find((f) => f.reason === 'verify')!.detail).toMatch(/Verification failed: 1 of 1 criteria not met, `npm test` failed/);
    const run1 = r.store.verificationsFor(r.pid, rid)[0]!;
    expect(run1.followups).toHaveLength(1);
    const a = r.orch.createFollowups(r.pid, rid, 1, [{ index: 0 }]);
    const b = r.orch.createFollowups(r.pid, rid, 1, [{ index: 0 }]);
    expect(b.created).toEqual(a.created);
    const fu = a.created[0]!;
    expect(task(r, fu)).toMatchObject({ created_via: 'verifier', plan_first: true, model: 'sonnet', model_set_by: 'verifier', status: 'planned' });
    expect(reqOf(r, rid).status).toBe('active');
    fail = false;
    await closeTask(r, fu);
    await waitFor(() => reqOf(r, rid).status === 'done', 'done after run 2', 15_000);
    expect(r.store.verificationsFor(r.pid, rid).map((v) => v.state)).toEqual(['failed', 'passed']);
  });

  it('Mark done anyway (a reason) and Re-run; Add task during a run supersedes it and stops the session', async () => {
    let gate: () => void = () => undefined;
    const held = new Promise<void>((res) => (gate = res));
    let mode: 'hold' | 'fail' = 'fail';
    const { r } = setup({ root: gitProject(), verifyCommand: async (o) => (mode === 'hold' ? (await held, passCmd(o)) : failCmd(o)) });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    await closeTask(r, tid);
    await waitFor(() => flags(r, rid).some((f) => f.reason === 'verify'), 'verify flag', 15_000);
    expect(() => r.orch.retryVerification(r.pid, rid)).not.toThrow();
    await waitFor(() => r.store.verificationsFor(r.pid, rid).length === 2 && r.store.verificationsFor(r.pid, rid)[1]!.state === 'failed', 'run 2 failed', 15_000);
    await expect(r.orch.overrideVerification(r.pid, rid, ' ')).rejects.toMatchObject({ status: 400 });
    await r.orch.overrideVerification(r.pid, rid, 'Tested by hand');
    expect(reqOf(r, rid)).toMatchObject({ status: 'done', verification: { result: 'overridden', reason: 'Tested by hand' } });
    expect(r.store.messagesFor(r.pid, rid).some((m) => (m.content as { audit?: string }).audit === 'verification_overridden')).toBe(true);

    // a second request: a task added while its run is testing supersedes the run
    mode = 'hold';
    const rid2 = activeRequest(r.svc, 'second');
    const t2 = r.svc.createTask('user', { request: rid2, title: 'T2', plan_first: false }).frontmatter.id;
    await closeTask(r, t2);
    await waitFor(() => r.store.openVerification(r.pid, rid2)?.state === 'testing', 'testing', 15_000);
    r.svc.createTask('user', { request: rid2, title: 'More work', plan_first: false });
    await waitFor(() => r.store.verificationsFor(r.pid, rid2)[0]!.state === 'superseded', 'superseded', 15_000);
    expect(reqOf(r, rid2).status).toBe('active');
    gate();
  });

  it('skips verification for non-git projects, verify.enabled false, and schedule-only work (R14-7)', async () => {
    const { r } = setup({ root: makePlainProject('Plain', false, { verify: true }) });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    await closeTask(r, tid);
    expect(reqOf(r, rid).status).toBe('done');
    await r.close();
    const s2 = setup({ root: gitProject({ verify: false }) });
    const rid2 = activeRequest(s2.r.svc);
    const t2 = s2.r.svc.createTask('user', { request: rid2, title: 'T', plan_first: false }).frontmatter.id;
    await closeTask(s2.r, t2);
    expect(reqOf(s2.r, rid2).status).toBe('done');
    // a scheduled run on a done request does not verify
    const t3 = s2.r.svc.createTask('system', { request: rid2, title: 'Nightly', plan_first: false, createdVia: 'schedule' }).frontmatter.id;
    expect(reqOf(s2.r, rid2).status).toBe('active');
    await closeTask(s2.r, t3);
    expect(reqOf(s2.r, rid2).status).toBe('done');
  });

  it('a scheduled run on a verify-enabled done request does not verify (R14-14)', async () => {
    const { r } = setup({ root: gitProject(), verifyCommand: passCmd });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    await closeTask(r, tid);
    await waitFor(() => reqOf(r, rid).status === 'done', 'done', 15_000);
    await r.orch.idle();
    const t3 = r.svc.createTask('system', { request: rid, title: 'Nightly', plan_first: false, createdVia: 'schedule' }).frontmatter.id;
    await closeTask(r, t3);
    expect(reqOf(r, rid).status).toBe('done');
    expect(r.store.verificationsFor(r.pid, rid)).toHaveLength(1);
  });

  it('base behind: a GitHub-merged task missing from the local base waits in waiting_base until the pull', async () => {
    const { r } = setup({ root: gitProject(), verifyCommand: passCmd });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    // a merged PR whose merge commit the local main does not have
    const side = gitIn(r.svc.root, 'rev-parse', 'HEAD');
    gitIn(r.svc.root, 'checkout', '-q', '-b', 'gh-side');
    fs.writeFileSync(path.join(r.svc.root, 'side.txt'), 'x');
    gitIn(r.svc.root, 'add', 'side.txt');
    gitIn(r.svc.root, 'commit', '-q', '-m', 'merged on github');
    const merged = gitIn(r.svc.root, 'rev-parse', 'HEAD');
    gitIn(r.svc.root, 'checkout', '-q', 'main');
    void side;
    r.store.upsertPr({ projectId: r.pid, taskId: tid, number: 7, url: 'https://github.com/x/y/pull/7', repo: 'x/y', host: 'github.com', headRef: 'b', base: 'main', headSha: merged, state: 'merged', body: '' });
    r.store.updatePr(r.pid, tid, { mergedSha: merged });
    await closeTask(r, tid);
    await waitFor(() => r.store.openVerification(r.pid, rid)?.state === 'waiting_base', 'waiting_base', 15_000);
    expect(r.store.statusLines(r.pid).get(rid)).toMatch(/Waiting for you to pull main \(TASK-001 merged on GitHub\)/);
    gitIn(r.svc.root, 'merge', '-q', '--ff-only', 'gh-side');
    void r.orch.pump();
    await waitFor(() => reqOf(r, rid).status === 'done', 'done after pull', 15_000);
  });
});

// ------------------------------------------------------------------ §16 recovery

describe('recovery (§16)', () => {
  it('a run cut off while testing restarts on a new path (attempt + 1); attempt > 3 raises needs-you; a pending escalation survives a restart', async () => {
    let gate: () => void = () => undefined;
    let held = true;
    const { r } = setup({
      root: gitProject(),
      verifyCommand: async (o) =>
        held ? new Promise((res) => {
          gate = () => res({ exit: null, timedOut: false, durationMs: 1, outputTail: 'killed' });
          o.signal.addEventListener('abort', () => gate());
        }) : passCmd(o),
    });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    await closeTask(r, tid);
    await waitFor(() => r.store.openVerification(r.pid, rid)?.state === 'testing', 'testing', 15_000);
    const before = r.store.openVerification(r.pid, rid)!;
    // a held file in the old path (Windows lock): recovery never reuses or force-removes it
    const lock = fs.openSync(path.join(before.worktree!, 'held.txt'), 'w');
    // a pending escalation on another task
    const t2 = r.svc.createTask('user', { request: activeRequest(r.svc, 'other'), title: 'X', plan_first: false }).frontmatter.id;
    r.store.addEscalation({ projectId: r.pid, entityId: t2, role: 'implementer', level: 1, fromTier: 'sonnet', toTier: 'opus', reason: 'failed_turn', state: 'pending' });
    // restart: a new orchestrator over the same store
    held = false;
    await r.orch.shutdown();
    const orch2 = new Orchestrator({ registry: r.registry, store: r.store, runner: new FakeAgentRunner({ stepDelayMs: 0 }), bus: r.bus, home: r.home, verifyCommand: passCmd });
    r.orch = orch2;
    orch2.recover();
    await waitFor(() => reqOf(r, rid).status === 'done', 'done after recovery', 15_000);
    const after = r.store.verificationsFor(r.pid, rid)[0]!;
    expect(after.attempt).toBe(2);
    expect(after.worktree).not.toBe(before.worktree);
    expect(after.worktree).toMatch(/-verify-1-2$/);
    expect(fs.existsSync(before.worktree!)).toBe(true);
    fs.closeSync(lock);
    expect(r.store.escalations(r.pid, t2)[0]!.state).toBe('pending');
    // loop guard
    const rid3 = activeRequest(r.svc, 'third');
    const req3 = r.svc.getRequest(rid3);
    req3.frontmatter.status = 'verifying';
    r.svc.repo.writeRequest(req3);
    const v3 = r.store.insertVerification({ projectId: r.pid, requestId: rid3, state: 'testing', attempt: 3 });
    orch2.recover();
    await waitFor(() => r.store.getVerification(v3.id)!.state === 'error', 'loop guard', 15_000);
    expect(flags(r, rid3).find((f) => f.reason === 'error')!.detail).toMatch(/keeps getting interrupted/);
  });

  it('Windows: a command holding a file is killed on timeout and the verify worktree is still removed (R14-14)', async () => {
    const root = gitProject();
    const { r } = setup({ root, worktrees: true });
    const wm = r.worktrees as WorktreeManager;
    const w = await wm.addVerifyWorktree(r.svc, 'REQ-001', 1, 1);
    const script = "require('fs').openSync('held.txt','w'); setInterval(()=>{}, 1000)";
    const res = await wm.runVerifyCommand(w.path, w.cwd, [process.execPath, '-e', script], 2, process.env);
    expect(res.timedOut).toBe(true);
    await wm.removeVerifyWorktree(r.svc, w.path);
    expect(fs.existsSync(w.path)).toBe(false);
  });
});

// ------------------------------------------------------------------ Addendum A: usage-limit pause

describe('usage-limit pause (Addendum A)', () => {
  const rejectTurn = (resetsAt: number): FakeStep[] => [
    { type: 'rate_limit', info: { status: 'rejected', resetsAt: Math.floor(resetsAt / 1000), rateLimitType: 'five_hour' } },
    { type: 'turn_end', summary: 'usage limit', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: null, isError: true, errorKind: 'infra', errorCode: 'rate_limit' },
  ];

  it('a rejected window pauses: the session waits (no error, no escalation), nothing else launches; the resume probes one session, then the rest follow in order', async () => {
    let clock = Date.now();
    let rejects = 2;
    const { r, runner } = setup({
      root: makePlainProject('Lim', false, { onError: true }),
      now: () => clock,
      script: (ctx) => (ctx.opts.role === 'implementer' && rejects-- > 0 ? rejectTurn(clock + 60 * 60_000) : null),
    });
    const rid = activeRequest(r.svc);
    const a = r.svc.createTask('user', { request: rid, title: 'A', plan_first: false }).frontmatter.id;
    const b = r.svc.createTask('user', { request: rid, title: 'B', plan_first: false }).frontmatter.id;
    r.svc.taskEvent('user', a, { type: 'start' });
    r.orch.enqueue(r.pid, a, 'implementer', 'start');
    await waitFor(() => r.store.getLimitPause(), 'pause', 15_000);
    await r.orch.idle(5000).catch(() => undefined);
    expect(flags(r, a).some((f) => f.reason === 'error')).toBe(false);
    expect(r.store.escalations(r.pid, a)).toHaveLength(0);
    expect(r.store.limitWaitingSessions().map((s) => s.entityId)).toEqual([a]);
    expect(r.store.statusLines(r.pid).get(a)).toMatch(/Paused — usage limit; resumes at \d\d:\d\d/);
    // nothing launches while paused
    r.svc.taskEvent('user', b, { type: 'start' });
    r.orch.enqueue(r.pid, b, 'implementer', 'start');
    await new Promise((res) => setTimeout(res, 300));
    expect(runner.started.filter((s) => s.role === 'implementer')).toHaveLength(1);
    expect(r.svc.snapshot().tasks.find((t) => t.id === a)!.limitWaiting).toBe(true);
    // the reset: the probe (A) is rejected again → the pause is extended, B still waits
    clock += 63 * 60_000;
    const first = r.store.getLimitPause()!.resetsAt;
    expect(r.orch.limitResume(false).resumed).toBe(a);
    await waitFor(() => Date.parse(r.store.getLimitPause()?.resetsAt ?? '0') > Date.parse(first), 'extended', 15_000);
    expect(runner.started.filter((s) => s.role === 'implementer')).toHaveLength(2);
    // the next reset: the probe succeeds → the pause ends and B runs too
    clock += 63 * 60_000;
    r.orch.limitResume(false);
    await waitFor(() => task(r, a).status === 'review' && task(r, b).status === 'review', 'both done', 15_000);
    expect(r.store.getLimitPause()).toBeNull();
    const resumed = runner.started.filter((s) => s.role === 'implementer' && s.entityId === undefined);
    void resumed;
    expect(r.store.messagesFor(r.pid, a).some((m) => /The usage limit has reset/.test(String((m.content as { text?: string }).text)))).toBe(true);
  });

  it('auto_resume false waits for the user; Resume now resumes; a pause that expired while down resumes on start (timer path)', async () => {
    let clock = Date.now();
    let rejects = 1;
    const { r } = setup({ root: makePlainProject('Lim2'), now: () => clock, script: (ctx) => (ctx.opts.role === 'implementer' && rejects-- > 0 ? rejectTurn(clock + 10 * 60_000) : null) });
    r.store.patchSettings({ limits: { auto_resume: false } });
    const rid = activeRequest(r.svc);
    const a = r.svc.createTask('user', { request: rid, title: 'A', plan_first: false }).frontmatter.id;
    r.svc.taskEvent('user', a, { type: 'start' });
    r.orch.enqueue(r.pid, a, 'implementer', 'start');
    await waitFor(() => r.store.limitWaitingSessions().length === 1, 'waiting', 15_000);
    expect(r.store.statusLines(r.pid).get(a)).toMatch(/waiting for you to resume/);
    clock += 20 * 60_000;
    expect(r.orch.limitResume(false).resumed).toBeNull();
    expect(r.store.limitWaitingSessions()).toHaveLength(1);
    // restart with auto_resume on and an expired pause: the start-up sweep resumes it
    r.store.patchSettings({ limits: { auto_resume: true } });
    await r.orch.shutdown();
    const orch2 = new Orchestrator({ registry: r.registry, store: r.store, runner: new FakeAgentRunner({ stepDelayMs: 0 }), bus: r.bus, home: r.home, now: () => clock });
    r.orch = orch2;
    orch2.recover();
    await waitFor(() => task(r, a).status === 'review', 'resumed', 15_000);
    expect(r.store.getLimitPause()).toBeNull();
  });

  it('a weekly Opus window pauses only Opus launches; the scheduler and auto pickup wait during a full pause', async () => {
    const { r, runner } = setup({ root: makePlainProject('Lim3', false, { perTask: true }) });
    r.orch.limitHit({ status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: 'seven_day_opus' });
    expect(r.store.getLimitPause()!.opusOnly).toBe(true);
    const rid = activeRequest(r.svc);
    const op = r.svc.createTask('user', { request: rid, title: 'O', plan_first: false, model: 'opus' }).frontmatter.id;
    const so = r.svc.createTask('user', { request: rid, title: 'S', plan_first: false, model: 'sonnet' }).frontmatter.id;
    for (const t of [op, so]) {
      r.svc.taskEvent('user', t, { type: 'start' });
      r.orch.enqueue(r.pid, t, 'implementer', 'start');
    }
    await waitFor(() => task(r, so).status === 'review', 'sonnet ran', 15_000);
    expect(task(r, op).status).toBe('queued');
    expect(runner.started.map((s) => s.model)).toEqual(['sonnet']);
    // a full pause: auto pickup takes nothing
    r.store.clearLimitPause();
    r.orch.limitHit({ status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 });
    r.store.updateProject(r.pid, { autoPickup: true });
    r.svc.createTask('user', { request: rid, title: 'P', plan_first: false });
    expect(r.orch.autoPickup()).toBe(true); // pickup itself starts it…
    await new Promise((res) => setTimeout(res, 200));
    expect(runner.started).toHaveLength(1); // …but nothing launches while paused
  });
});

// ------------------------------------------------------------------ Addendum B: Auto confirms reviewed task plans

describe('Auto confirms reviewed task plans (Addendum B)', () => {
  function autoSetup(o: { verdict?: 'approve' | 'changes_requested'; review?: boolean; unreviewed?: boolean; terminal?: boolean; auto?: boolean; confirmPlans?: boolean } = {}) {
    const root = makePlainProject('Auto', { rounds: 0, tasks: o.review !== false }, { minConfidence: 90, afterChangesRequested: 0 });
    const file = path.join(root, 'board', 'config.yml');
    const cfg = parseConfig(fs.readFileSync(file, 'utf8'));
    cfg.auto = { confirm_plans: o.confirmPlans !== false, confirm_unreviewed_plans: !!o.unreviewed };
    fs.writeFileSync(file, serializeConfig(cfg));
    const s = setup({
      root,
      script: (ctx) => {
        if (ctx.opts.role !== 'reviewer') return null;
        const v = o.verdict ?? 'approve';
        return [call('submit_review', { verdict: v, summary: v, findings: v === 'approve' ? [] : [{ severity: 'high', text: 'x' }], confidence: v === 'approve' ? 94 : 60, confidence_rationale: 'r' })];
      },
    });
    s.r.store.updateProject(s.r.pid, { autoPickup: o.auto !== false });
    const rid = s.r.svc.createRequest('user', { text: 'x' }).frontmatter.id;
    if (o.terminal) {
      const d = s.r.svc.getRequest(rid);
      d.frontmatter.created_via = 'terminal';
      s.r.svc.repo.writeRequest(d);
    }
    s.r.svc.requestEvent('user', rid, { type: 'activate_direct', reason: 'test' });
    const tid = s.r.svc.createTask('user', { request: rid, title: 'T', plan_first: true }).frontmatter.id;
    s.r.svc.taskEvent('user', tid, { type: 'start' });
    s.r.orch.enqueue(s.r.pid, tid, 'implementer', 'start');
    return { ...s, tid };
  }

  it('Auto on + an approved review: the plan is confirmed by auto and implementation continues, with the conversation row', async () => {
    const { r, tid } = autoSetup();
    await waitFor(() => task(r, tid).status === 'review', 'implemented', 15_000);
    expect(task(r, tid).plan_confirmed_at).toBeTruthy();
    const row = r.store.messagesFor(r.pid, tid).find((m) => (m.content as { autoConfirmed?: boolean }).autoConfirmed);
    expect(String((row!.content as { text: string }).text)).toBe('Plan confirmed automatically — Auto is on and the plan review approved it (confidence 94%).');
  });

  for (const [name, o] of [
    ['changes requested / below the bar', { verdict: 'changes_requested' as const }],
    ['no review', { review: false }],
    ['a terminal-filed request', { terminal: true }],
    ['Auto off', { auto: false }],
  ] as const) {
    it(`waits for the user: ${name}`, async () => {
      const { r, tid } = autoSetup(o);
      await waitFor(() => task(r, tid).status === 'awaiting_plan_confirm', 'awaiting', 15_000);
      await r.orch.idle();
      expect(task(r, tid).status).toBe('awaiting_plan_confirm');
      expect(flags(r, tid).some((f) => f.reason === 'plan')).toBe(true);
    });
  }

  it('auto.confirm_plans false keeps today’s behaviour; confirm_unreviewed_plans confirms an unreviewed plan', async () => {
    const a = autoSetup({ confirmPlans: false });
    await waitFor(() => task(a.r, a.tid).status === 'awaiting_plan_confirm', 'awaiting', 15_000);
    await a.r.orch.idle();
    expect(task(a.r, a.tid).status).toBe('awaiting_plan_confirm');
    await a.r.close();
    const b = autoSetup({ review: false, unreviewed: true });
    await waitFor(() => task(b.r, b.tid).status === 'review', 'unreviewed confirmed', 15_000);
  });

});

// ------------------------------------------------------------------ review fixes (S1–S9)

import { Scheduler } from '../src/orchestrator/scheduler.js';
import { resolveModel } from '../src/agent/models.js';

describe('M14 review fixes (server)', () => {
  const limitTurn = (o: { event?: boolean; code?: string } = {}): FakeStep[] => [
    ...(o.event ? [{ type: 'rate_limit' as const, info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 } }] : []),
    { type: 'turn_end', summary: 'limit', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: null, isError: true, errorKind: 'infra', errorCode: o.code ?? 'rate_limit' },
  ];

  it('S1: Auto never confirms a todo (terminal todos are created_via todo) under a UI request', async () => {
    const root = makePlainProject('S1', { rounds: 0, tasks: true }, { minConfidence: 90 });
    const { r } = setup({ root, script: (ctx) => (ctx.opts.role === 'reviewer' ? [call('submit_review', { verdict: 'approve', summary: 'ok', findings: [], confidence: 95, confidence_rationale: 'r' })] : null) });
    r.store.updateProject(r.pid, { autoPickup: true });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('agent', { request: rid, title: 'From the terminal', description: 'x', createdVia: 'todo' }).frontmatter.id;
    r.svc.taskEvent('user', tid, { type: 'start' });
    r.orch.enqueue(r.pid, tid, 'implementer', 'start');
    await waitFor(() => task(r, tid).status === 'awaiting_plan_confirm', 'awaiting', 15_000);
    await r.orch.idle();
    expect(task(r, tid).status).toBe('awaiting_plan_confirm');
  });

  it('S2: a probe limited again without a rejected event extends the pause and is not relaunched at once', async () => {
    let clock = Date.now();
    let n = 0;
    const { r, runner } = setup({ root: makePlainProject('S2'), now: () => clock, script: (ctx) => (ctx.opts.role === 'implementer' && n++ < 2 ? limitTurn() : null) });
    const rid = activeRequest(r.svc);
    const a = r.svc.createTask('user', { request: rid, title: 'A', plan_first: false }).frontmatter.id;
    r.svc.taskEvent('user', a, { type: 'start' });
    r.orch.enqueue(r.pid, a, 'implementer', 'start');
    await waitFor(() => r.store.limitWaitingSessions().length === 1, 'waiting', 15_000);
    clock += 40 * 60_000;
    expect(r.orch.limitResume(false).resumed).toBe(a);
    await waitFor(() => r.store.limitWaitingSessions().length === 1 && !r.store.getLimitPause()?.probeSession, 'probe limited again', 15_000);
    const p = r.store.getLimitPause()!;
    expect(Date.parse(p.resetsAt)).toBeGreaterThan(clock); // re-set to now + 30 min
    await new Promise((res) => setTimeout(res, 300));
    expect(runner.started.filter((s) => s.role === 'implementer')).toHaveLength(2); // no immediate relaunch loop
  });

  it('S3: the probe is cleared when it cannot run (abandoned), when it ends with another error, or when it is stopped', async () => {
    let clock = Date.now();
    let limited = 2;
    let failNext = false;
    const { r } = setup({
      root: makePlainProject('S3', false, { onError: false }),
      now: () => clock,
      script: (ctx) => {
        if (ctx.opts.role !== 'implementer') return null;
        if (limited-- > 0) return limitTurn({ event: true });
        if (failNext) {
          failNext = false;
          return [{ type: 'error', message: 'some other failure' }];
        }
        return null;
      },
    });
    const rid = activeRequest(r.svc);
    const [a, b] = ['A', 'B'].map((t) => r.svc.createTask('user', { request: rid, title: t, plan_first: false }).frontmatter.id) as [string, string];
    for (const t of [a, b]) {
      r.svc.taskEvent('user', t, { type: 'start' });
      r.orch.enqueue(r.pid, t, 'implementer', 'start');
    }
    await waitFor(() => r.store.limitWaitingSessions().length === 2, 'two waiting', 15_000);
    // A was abandoned meanwhile: it is skipped and B becomes the probe
    await r.orch.abandonTask(r.pid, a);
    clock += 3 * 60 * 60_000;
    failNext = true;
    expect(r.orch.limitResume(false).resumed).toBe(b);
    // B's turn ends with a non-limit error: the API answered, so the pause ends
    await waitFor(() => r.store.getLimitPause() === null, 'pause ended', 15_000);
    expect(r.store.limitWaitingSessions()).toHaveLength(0);
    // a stopped probe does not hold a pause either
    r.orch.limitHit({ status: 'rejected', resetsAt: Math.floor(clock / 1000) - 3600 });
    r.store.setLimitPauseProbe(`${r.pid}\u0000${b}`);
    await r.orch.stop(r.pid, b);
    await waitFor(() => r.store.getLimitPause() === null, 'cleared on stop', 5000);
  });

  it('S4: the planner cannot overwrite a tier the user set on a draft', async () => {
    const { r } = setup({ root: makePlainProject('S4', false, { perTask: true }) });
    const rid = r.svc.createRequest('user', { text: 'x' }).frontmatter.id;
    const d = r.svc.createTask('agent', { request: rid, title: 'D', description: 'd', createdVia: 'planner', model: 'haiku', model_reason: 'small', model_set_by: 'planner' }).frontmatter.id;
    r.svc.setTaskModel(d, 'opus');
    expect(() => r.svc.setDraftTaskModel(d, 'haiku', 'cheaper')).toThrow(/user set/);
    expect(task(r, d)).toMatchObject({ model: 'opus', model_set_by: 'user' });
  });

  it('S5: a schedule run waits while its request is being verified', async () => {
    let gate: () => void = () => undefined;
    const { r } = setup({ root: gitProject(), verifyCommand: (o) => new Promise((res) => (gate = () => res(passCmd(o) as never))) });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    await closeTask(r, tid);
    await waitFor(() => r.store.openVerification(r.pid, rid)?.state === 'testing', 'testing', 15_000);
    const sched = new Scheduler({ store: r.store, registry: r.registry, orchestrator: r.orch });
    const s = sched.create(r.pid, { request: rid, title: 'Nightly', description: '' }, { kind: 'daily', time: '09:00' }, { startNow: true });
    expect(s).toBeTruthy();
    sched.processPending();
    expect(reqOf(r, rid).status).toBe('verifying');
    expect(r.svc.repo.listTasks().some((t) => t.frontmatter.created_via === 'schedule')).toBe(false);
    gate();
    await waitFor(() => reqOf(r, rid).status === 'done', 'done', 15_000);
    sched.processPending();
    expect(r.svc.repo.listTasks().some((t) => t.frontmatter.created_via === 'schedule')).toBe(true);
  });

  it('S6: "Retry on Sonnet" comes from the error code, never from the summary text', async () => {
    let n = 0;
    const end = (code: string, summary: string): FakeStep[] => [{ type: 'turn_end', summary, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: null, isError: true, errorKind: 'infra', errorCode: code }];
    const { r } = setup({ root: makePlainProject('S6', false, { perTask: true }), script: (ctx) => (ctx.opts.role === 'implementer' ? (n++ === 0 ? end('overloaded', 'the rate limiter test failed') : end('billing_error', 'billing')) : null) });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false, model: 'opus' }).frontmatter.id;
    r.svc.taskEvent('user', tid, { type: 'start' });
    r.orch.enqueue(r.pid, tid, 'implementer', 'start');
    await waitFor(() => flags(r, tid).some((f) => f.reason === 'error'), 'error 1', 15_000);
    await r.orch.idle();
    const errs = () => r.store.messagesFor(r.pid, tid).filter((m) => m.kind === 'error').map((m) => m.content as { retryOnSonnet?: boolean });
    expect(errs().at(-1)!.retryOnSonnet).toBeUndefined();
    r.orch.restartSession(r.pid, tid);
    await waitFor(() => errs().length === 2, 'error 2', 15_000);
    expect(errs().at(-1)!.retryOnSonnet).toBe(true);
  });

  it('S7: an adopted session resumes on its recorded model', async () => {
    const { r, runner } = setup({ root: makePlainProject('S7') });
    const cwd = fs.mkdtempSync(path.join(r.home, 'out-'));
    r.store.createSession({ projectId: r.pid, entityId: 'OUT-1', requestId: null, role: 'clarifier', cwd, mode: 'edit', origin: 'adopted', claudeSessionId: 'c-1', model: 'claude-opus-x' });
    r.svc.appendMessage({ entityId: 'OUT-1', role: 'user', kind: 'text', content: { text: 'hello' }, delivery: 'queued' });
    r.orch.enqueue(r.pid, 'OUT-1', 'clarifier', 'resume');
    await waitFor(() => runner.started.length === 1, 'adopted launch', 15_000);
    expect(runner.started[0]!.model).toBe('claude-opus-x');
  });

  it('S9: a bare tier as the default model maps through model_tiers', () => {
    const tiers = { haiku: 'h-1', sonnet: 's-1', opus: 'o-1' };
    expect(resolveModel({ settings: { model: 'opus', model_tiers: tiers }, config: { models: { per_task: true, default: null, max_tier: 'opus' } }, role: 'outside' })).toMatchObject({ model: 'o-1', source: 'global_default' });
    expect(resolveModel({ settings: { model: 'custom-x', model_tiers: tiers }, config: { models: { per_task: true, default: null, max_tier: 'opus' } }, role: 'outside' }).model).toBe('custom-x');
  });
});

describe('Addendum F: the style is read at every launch (new sessions and resumes)', () => {
  it('concise by default; normal after the setting changes, on the resumed session too', async () => {
    let n = 0;
    const { r, runner } = setup({ root: makePlainProject('F'), script: (ctx) => (ctx.opts.role === 'implementer' && n++ === 0 ? [{ type: 'error', message: 'x' }] : null) });
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    r.svc.taskEvent('user', tid, { type: 'start' });
    r.orch.enqueue(r.pid, tid, 'implementer', 'start');
    await waitFor(() => flags(r, tid).some((f) => f.reason === 'error'), 'error', 15_000);
    await r.orch.idle();
    expect(runner.started[0]!.appendSystemPrompt).toContain('Writing style (concise)');
    r.store.patchSettings({ agent_style: 'normal' });
    r.orch.restartSession(r.pid, tid);
    await waitFor(() => task(r, tid).status === 'review', 'review', 15_000);
    const resumed = runner.started.at(-1)!;
    expect(resumed.resumeSessionId).toBeTruthy();
    expect(resumed.appendSystemPrompt).not.toContain('Writing style (concise)');
  });
});
