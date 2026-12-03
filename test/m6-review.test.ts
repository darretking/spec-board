// M6: AI review rounds (A1, R2-8, R6-1, R6-2) with fake reviewer scripts (call_tool submit_review).
import { describe, it, expect, afterEach } from 'vitest';
import { FakeAgentRunner, type FakeStep, type FakeTurnContext } from '../src/agent/fake.js';
import { activeRequest, cleanupDirs, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';
import type { ReviewStage } from '../src/model/types.js';

let rt: Runtime | null = null;
afterEach(async () => {
  if (rt) {
    await rt.orch.idle().catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  cleanupDirs();
});

const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;
const flags = (r: Runtime, id: string) => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === id);

type Verdict = 'approve' | 'changes_requested' | 'none';

/** A fake runner: implementers plan/implement; reviewers submit the next verdict of `verdicts`. */
function reviewRunner(verdicts: Verdict[], opts: { revisionPlan?: boolean; delay?: number } = {}) {
  let i = 0;
  const script = (ctx: FakeTurnContext): FakeStep[] => {
    if (ctx.opts.role === 'reviewer') {
      const v = verdicts[Math.min(i, verdicts.length - 1)]!;
      i++;
      if (v === 'none') return [{ type: 'text', text: 'I looked around and forgot to decide.' }];
      return [
        { type: 'text', text: 'Reviewing.' },
        {
          type: 'call_tool',
          name: 'submit_review',
          args: {
            verdict: v,
            summary: v === 'approve' ? 'Looks good.' : 'Missing tests.',
            findings: v === 'approve' ? [] : [{ severity: 'high', file: 'src/x.ts', line: 3, text: 'add a test' }],
          },
        },
      ];
    }
    if (ctx.mode === 'plan') {
      const revising = ctx.inputs.some((x) => x.includes('An AI reviewer requested changes'));
      if (revising && opts.revisionPlan === false) return [{ type: 'text', text: 'I will think about it.' }];
      return [{ type: 'plan', plan: revising ? '1. revised plan' : '1. first plan' }];
    }
    return [{ type: 'text', text: 'implemented' }];
  };
  return new FakeAgentRunner({ stepDelayMs: opts.delay ?? 2, script });
}

function newTask(r: Runtime, o: { planFirst?: boolean; rounds: number; at: ReviewStage[] }): string {
  const rid = activeRequest(r.svc);
  return r.svc.createTask('user', { request: rid, title: 'Reviewed task', description: 'Do X', plan_first: o.planFirst ?? false, review_rounds: o.rounds, review_at: o.at }).frontmatter.id;
}

function start(r: Runtime, tid: string): void {
  expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
  r.orch.enqueue(r.pid, tid, 'implementer');
}

describe('M6 AI review rounds', () => {
  it('approve in the first round → review + needs-you review; one reviews row; reviewer is a fresh read-only session', async () => {
    const runner = reviewRunner(['approve']);
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { rounds: 2, at: ['changes'] });
    start(r, tid);
    await waitFor(() => status(r, tid) === 'review', 'review', 10_000);
    await r.orch.idle();
    const reviews = r.store.reviewsFor(r.pid, tid);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ stage: 'changes', round: 1, verdict: 'approve' });
    expect(flags(r, tid).map((f) => f.reason)).toEqual(['review']);
    const roles = runner.started.map((s) => s.role);
    expect(roles).toEqual(['implementer', 'reviewer']);
    const rev = runner.started[1]!;
    expect(rev.resumeSessionId).toBeUndefined();
    expect(rev.mode).toBe('edit');
    expect(rev.prompt).toContain('Round 1 of 2');
    expect(rev.prompt).toContain('Do X');
    expect(rev.tools!.map((t) => t.name).sort()).toEqual(['read_spec', 'spec_index', 'submit_review']);
    // the Review tab state
    const st = r.orch.reviewState(r.pid, tid);
    expect(st.used).toEqual({ plan: 0, changes: 1 });
    expect(st.running).toBeNull();
  });

  it('changes requested → the implementer revises (resume, findings in the prompt) → approve', async () => {
    const runner = reviewRunner(['changes_requested', 'approve']);
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { rounds: 3, at: ['changes'] });
    start(r, tid);
    await waitFor(() => status(r, tid) === 'review', 'review', 10_000);
    await r.orch.idle();
    expect(runner.started.map((s) => s.role)).toEqual(['implementer', 'reviewer', 'implementer', 'reviewer']);
    const revision = runner.started[2]!;
    expect(revision.resumeSessionId).toBeTruthy(); // the task's own session resumes
    expect(revision.mode).toBe('edit');
    expect(revision.prompt).toContain('An AI reviewer requested changes (round 1 of 3): Missing tests.');
    expect(revision.prompt).toContain('[high] src/x.ts:3 add a test');
    // the second reviewer gets the implementer's last turn summary and the previous round
    expect(runner.started[3]!.prompt).toContain("The implementer's last turn");
    expect(runner.started[3]!.prompt).toContain('Round 1: changes requested');
    expect(r.store.reviewsFor(r.pid, tid).map((x) => [x.round, x.verdict])).toEqual([
      [1, 'changes_requested'],
      [2, 'approve'],
    ]);
    expect(flags(r, tid).map((f) => f.reason)).toEqual(['review']);
  });

  it('rounds exhausted on changes_requested → review with "Rounds used up" (Review tab + needs-you detail)', async () => {
    const runner = reviewRunner(['changes_requested']);
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { rounds: 2, at: ['changes'] });
    start(r, tid);
    await waitFor(() => status(r, tid) === 'review', 'review', 10_000);
    await r.orch.idle();
    expect(r.store.reviewsFor(r.pid, tid)).toHaveLength(2);
    const f = flags(r, tid);
    expect(f.map((x) => x.reason)).toEqual(['review']);
    expect(f[0]!.detail).toContain('Rounds used up — the last review still requested changes');
    expect(r.orch.reviewState(r.pid, tid).exhausted).toEqual({ plan: false, changes: true });
    const msgs = r.store.messagesFor(r.pid, tid).map((m) => (m.content as { text?: string }).text ?? '');
    expect(msgs.some((t) => t.startsWith('Rounds used up'))).toBe(true);
  });

  it('plan stage: changes requested → plan revision in plan mode → approve → awaiting_plan_confirm + needs-you plan', async () => {
    const runner = reviewRunner(['changes_requested', 'approve']);
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { planFirst: true, rounds: 2, at: ['plan'] });
    start(r, tid);
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm', 'awaiting_plan_confirm', 10_000);
    await r.orch.idle();
    expect(runner.started.map((s) => `${s.role}:${s.mode}`)).toEqual(['implementer:plan', 'reviewer:edit', 'implementer:plan', 'reviewer:edit']);
    expect(runner.started[1]!.prompt).toContain('1. first plan');
    expect(runner.started[3]!.prompt).toContain('1. revised plan');
    expect(flags(r, tid).map((x) => x.reason)).toEqual(['plan']);
    expect(r.store.reviewsFor(r.pid, tid).every((x) => x.stage === 'plan')).toBe(true);
  });

  it('R6-2: a plan revision without a new plan → needs-you error; the round pauses', async () => {
    const runner = reviewRunner(['changes_requested'], { revisionPlan: false });
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { planFirst: true, rounds: 2, at: ['plan'] });
    start(r, tid);
    await waitFor(() => flags(r, tid).some((f) => f.reason === 'error'), 'error flag', 10_000);
    await r.orch.idle();
    expect(status(r, tid)).toBe('ai_review_plan');
    expect(flags(r, tid)[0]!.detail).toContain('without a new plan');
    // Restart resumes the paused round with the implementer (no plan yet), not a reviewer
    const n = runner.started.length;
    r.orch.restartSession(r.pid, tid);
    await waitFor(() => runner.started.length > n, 'relaunch', 10_000);
    expect(runner.started[n]!.role).toBe('implementer');
    expect(runner.started[n]!.mode).toBe('plan');
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm', 'rounds used up', 10_000);
  });

  it('reviewer without submit_review → needs-you error; Restart re-runs a fresh reviewer', async () => {
    const runner = reviewRunner(['none', 'approve']);
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { rounds: 1, at: ['changes'] });
    start(r, tid);
    await waitFor(() => flags(r, tid).some((f) => f.reason === 'error'), 'error flag', 10_000);
    await r.orch.idle();
    expect(status(r, tid)).toBe('ai_review_changes');
    expect(flags(r, tid)[0]!.detail).toBe('Reviewer ended without a verdict');
    expect(r.store.reviewsFor(r.pid, tid)).toHaveLength(0);
    r.orch.restartSession(r.pid, tid);
    await waitFor(() => status(r, tid) === 'review', 'review', 10_000);
    expect(runner.started.map((s) => s.role)).toEqual(['implementer', 'reviewer', 'reviewer']);
  });

  it('R2-8: the changes count resets on a user reply, the plan count on revise_plan', async () => {
    const runner = reviewRunner(['changes_requested']);
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { rounds: 1, at: ['plan', 'changes'], planFirst: true });
    start(r, tid);
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm', 'plan exhausted', 10_000);
    await r.orch.idle();
    expect(r.svc.taskContext('system', r.svc.getTask(tid).frontmatter).reviewDue).toEqual({ plan: false, changes: true });
    expect(r.svc.taskEvent('user', tid, { type: 'revise_plan', feedback: 'again' }).ok).toBe(true);
    expect(r.svc.taskContext('system', r.svc.getTask(tid).frontmatter).reviewDue).toEqual({ plan: true, changes: true });
    await r.orch.afterRevisePlan(r.pid, tid, 'again');
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm' && r.store.reviewsFor(r.pid, tid).length === 2, 'plan reviewed again', 10_000);
    await r.orch.idle();
    expect(r.svc.taskEvent('user', tid, { type: 'confirm_plan' }).ok).toBe(true);
    await r.orch.afterConfirmPlan(r.pid, tid);
    await waitFor(() => status(r, tid) === 'review', 'review', 10_000);
    await r.orch.idle();
    expect(r.store.reviewRoundsUsed(r.pid, tid, 'changes')).toBe(1);
    await r.orch.sendMessage(r.pid, tid, 'one more thing');
    expect(r.store.reviewRoundsUsed(r.pid, tid, 'changes')).toBe(0);
    await waitFor(() => status(r, tid) === 'review' && r.store.reviewsFor(r.pid, tid).filter((x) => x.stage === 'changes').length === 2, 'changes reviewed again', 10_000);
  });

  it('R6-1: user messages during a round are held (never sent to the reviewer) and lead the next revision prompt', async () => {
    const runner = reviewRunner(['changes_requested', 'approve'], { delay: 60 });
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { rounds: 2, at: ['changes'] });
    start(r, tid);
    await waitFor(() => runner.started.length === 2, 'reviewer started', 10_000);
    expect(await r.orch.sendMessage(r.pid, tid, 'also rename foo')).toBe('queued');
    await waitFor(() => status(r, tid) === 'review', 'review', 15_000);
    await r.orch.idle();
    const revision = runner.started[2]!;
    expect(revision.role).toBe('implementer');
    const p = revision.prompt;
    expect(p.indexOf('also rename foo')).toBeGreaterThanOrEqual(0);
    expect(p.indexOf('also rename foo')).toBeLessThan(p.indexOf('An AI reviewer requested changes'));
    expect(runner.started[1]!.prompt).not.toContain('also rename foo');
    expect(r.store.queuedMessages(r.pid, tid)).toEqual([]);
  });

  it('R6-1: a held message after an approving round is delivered after ai_review_done (reply → another turn)', async () => {
    const runner = reviewRunner(['approve'], { delay: 60 });
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { rounds: 1, at: ['changes'] });
    start(r, tid);
    await waitFor(() => runner.started.length === 2, 'reviewer started', 10_000);
    expect(await r.orch.sendMessage(r.pid, tid, 'and a docs line')).toBe('queued');
    await waitFor(() => runner.started.length === 3, 'implementer continues with the held message', 15_000);
    expect(runner.started[2]!.role).toBe('implementer');
    expect(runner.started[2]!.prompt).toContain('and a docs line');
    // the user's reply reset the changes count, so the new turn is reviewed again
    await waitFor(() => status(r, tid) === 'review' && runner.started.length === 4, 'reviewed again', 15_000);
  });

  it('R6-1 recovery: a reviewer cut off without a verdict re-runs fresh; with a verdict the verdict is applied', async () => {
    const runner = reviewRunner(['approve']);
    rt = makeRuntime(runner);
    const r = rt;
    const tid = newTask(r, { rounds: 2, at: ['changes'] });
    expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', tid, { type: 'slot_acquired' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', tid, { type: 'start_ai_review' }).ok).toBe(true);
    const s = r.store.createSession({ projectId: r.pid, entityId: tid, requestId: null, role: 'reviewer', cwd: r.home, mode: 'edit' });
    r.store.updateSession(s.id, { status: 'running' });
    r.store.startTurn(s.id, null);
    r.orch.recover();
    await waitFor(() => status(r, tid) === 'review', 'review', 10_000);
    expect(runner.started.map((x) => x.role)).toEqual(['reviewer']);

    // second task: the verdict was recorded before the crash
    const t2 = newTask(r, { rounds: 2, at: ['changes'] });
    expect(r.svc.taskEvent('user', t2, { type: 'start' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', t2, { type: 'slot_acquired' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', t2, { type: 'start_ai_review' }).ok).toBe(true);
    const s2 = r.store.createSession({ projectId: r.pid, entityId: t2, requestId: null, role: 'reviewer', cwd: r.home, mode: 'edit' });
    r.store.updateSession(s2.id, { status: 'running' });
    r.store.addReview({ projectId: r.pid, taskId: t2, stage: 'changes', verdict: 'approve', summary: 'ok', findings: [], sessionId: s2.id });
    await r.orch.idle();
    r.orch.recover();
    await waitFor(() => status(r, t2) === 'review', 'review', 10_000);
    expect(runner.started.map((x) => x.role)).toEqual(['reviewer']); // no new reviewer
  });

  it('submit_review is refused outside a review round and twice in one round', async () => {
    let calls = 0;
    const results: string[] = [];
    const runner = new FakeAgentRunner({
      stepDelayMs: 2,
      script: (ctx) => {
        if (ctx.opts.role !== 'reviewer') return [{ type: 'text', text: 'done' }];
        calls++;
        return [
          { type: 'call_tool', name: 'submit_review', args: { verdict: 'approve', summary: 'ok' } },
          { type: 'call_tool', name: 'submit_review', args: { verdict: 'changes_requested', summary: 'again' } },
        ];
      },
    });
    rt = makeRuntime(runner);
    const r = rt;
    r.bus.subscribe((e) => {
      if (e.type === 'message' && e.message.kind === 'tool_result') results.push(String((e.message.content as { summary?: string }).summary));
    });
    const tid = newTask(r, { rounds: 1, at: ['changes'] });
    start(r, tid);
    await waitFor(() => status(r, tid) === 'review', 'review', 10_000);
    await r.orch.idle();
    expect(calls).toBe(1);
    expect(r.store.reviewsFor(r.pid, tid)).toHaveLength(1);
    expect(results.some((x) => x.includes('already has a verdict'))).toBe(true);
  });
});
