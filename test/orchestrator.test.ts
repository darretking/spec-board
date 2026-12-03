import { describe, it, expect, afterEach } from 'vitest';
import { FakeAgentRunner, type FakeRunnerOptions, type FakeTurnContext } from '../src/agent/fake.js';
import type { AgentEvent } from '../src/agent/types.js';
import { getSection } from '../src/model/markdown.js';
import { GateRunner, activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';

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

function setup(opts: FakeRunnerOptions = {}, maxAgents?: number) {
  const runner = new FakeAgentRunner({ stepDelayMs: 0, ...opts });
  rt = makeRuntime(runner, { maxAgents });
  return { runner, rt };
}

/** A turn with many cheap steps so a test can act while it runs. */
function longTurn(n = 300, extra: (ctx: FakeTurnContext) => AgentEvent[] = () => []) {
  return (ctx: FakeTurnContext): AgentEvent[] => {
    const ev: AgentEvent[] = [{ type: 'text', text: `turn ${ctx.turn} working` }];
    for (let i = 0; i < n; i++) ev.push({ type: 'tool_result', name: 'Read', ok: true });
    if (ctx.mode === 'plan') ev.push({ type: 'plan', plan: '## Plan\n1. Do it' });
    return [...ev, ...extra(ctx)];
  };
}

const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;
const flags = (r: Runtime, id: string) => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === id).map((n) => n.reason);

function newTask(r: Runtime, title: string, planFirst: boolean, rid = activeRequest(r.svc)): string {
  return r.svc.createTask('user', { request: rid, title, plan_first: planFirst }).frontmatter.id;
}

function start(r: Runtime, tid: string): void {
  const res = r.svc.taskEvent('user', tid, { type: 'start' });
  if (!res.ok) throw new Error(res.reason);
  r.orch.enqueue(r.pid, tid, 'implementer');
}

const running = (r: Runtime, tid: string) => r.svc.snapshot().tasks.find((t) => t.id === tid)!.running;

describe('Orchestrator', () => {
  it('respects max_agents: the third task queues at position 1 and completes after a slot frees', async () => {
    const { rt: r } = setup({}, 2);
    const rid = activeRequest(r.svc);
    const ids = [1, 2, 3].map((i) => newTask(r, `T${i}`, false, rid));
    let maxSeen = 0;
    r.bus.subscribe((e) => {
      if (e.type === 'agents') maxSeen = Math.max(maxSeen, e.running);
    });
    for (const id of ids) start(r, id);
    expect(r.orch.runningCount()).toBe(2);
    expect(r.orch.queuePosition(r.pid, ids[2]!)).toBe(1);
    const view = r.svc.snapshot().tasks.find((t) => t.id === ids[2])!;
    expect(view.queuePosition).toBe(1);
    expect(view.status).toBe('queued');
    expect(r.svc.snapshot().agents).toEqual({ running: 2, max: 2 });
    await waitFor(() => ids.every((id) => status(r, id) === 'review'), 'all tasks in review');
    expect(maxSeen).toBeLessThanOrEqual(2);
    expect(r.orch.queuePosition(r.pid, ids[2]!)).toBeNull();
    for (const id of ids) expect(flags(r, id)).toEqual(['review']);
    await r.orch.idle();
    expect(r.orch.runningCount()).toBe(0);
  });

  it('plan-first: planning → awaiting_plan_confirm (plan) → confirm → in_progress → review, resuming the same Claude session', async () => {
    const { runner, rt: r } = setup();
    const tid = newTask(r, 'Plan me', true);
    start(r, tid);
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm', 'awaiting_plan_confirm');
    await waitFor(() => !running(r, tid), 'plan session released');
    expect(runner.started[0]!.mode).toBe('plan');
    expect(flags(r, tid)).toEqual(['plan']);
    expect(getSection(r.svc.getTask(tid).sections, 'Plan')).toMatch(/1\. Read the relevant spec sections/);
    const first = r.store.latestSessionFor(r.pid, tid)!;
    expect(first.claudeSessionId).toBeTruthy();
    expect(first.status).toBe('idle');

    expect(r.svc.taskEvent('user', tid, { type: 'confirm_plan' }).ok).toBe(true);
    r.orch.afterConfirmPlan(r.pid, tid);
    expect(flags(r, tid)).toEqual([]);
    await waitFor(() => status(r, tid) === 'review', 'review');
    expect(flags(r, tid)).toEqual(['review']);
    expect(runner.started).toHaveLength(2);
    expect(runner.started[1]!.mode).toBe('edit');
    expect(runner.started[1]!.resumeSessionId).toBe(first.claudeSessionId);
    expect(runner.started[1]!.prompt).toContain('Plan confirmed. Implement it.');
    const msgs = r.store.messagesFor(r.pid, tid);
    expect(msgs.some((m) => m.kind === 'plan')).toBe(true);
    expect(msgs.filter((m) => m.delivery === 'queued')).toEqual([]);
    const turns = r.store.turnsForEntity(r.pid, tid);
    expect(turns).toHaveLength(2);
    for (const t of turns) {
      expect(t.status).toBe('done');
      expect(t.inputTokens).toBe(1200);
      expect(t.outputTokens).toBe(350);
    }
  });

  it('delivers a message mid-run', async () => {
    const { runner, rt: r } = setup({ script: longTurn() });
    const tid = newTask(r, 'Chatty', false);
    start(r, tid);
    await waitFor(() => r.store.messagesFor(r.pid, tid).some((m) => m.kind === 'tool_result'), 'turn running');
    const d = await r.orch.sendMessage(r.pid, tid, 'also add docs');
    expect(d).toBe('delivered');
    const userMsg = r.store.messagesFor(r.pid, tid).find((m) => m.role === 'user')!;
    expect(userMsg.delivery).toBe('delivered');
    expect(userMsg.content).toEqual({ text: 'also add docs' });
    await waitFor(() => r.store.messagesFor(r.pid, tid).some((m) => (m.content as { text?: string }).text === 'Noted: also add docs'), 'echo');
    await waitFor(() => status(r, tid) === 'review', 'review');
    expect(runner.started).toHaveLength(1);
  });

  it('a message queued at turn end keeps the task in_progress with no review flag until the follow-up turn ends', async () => {
    const inputs: string[][] = [];
    const script = longTurn(150);
    const { rt: r } = setup({
      queueMidTurn: true,
      script: (ctx) => {
        inputs.push([...ctx.inputs]);
        return script(ctx);
      },
    });
    const reviewEvents: number[] = [];
    const tid = newTask(r, 'Follow-up', false);
    r.bus.subscribe((e) => {
      if (e.type === 'needs_you' && e.entityId === tid && e.reason === 'review') reviewEvents.push(e.seq);
    });
    start(r, tid);
    await waitFor(() => r.store.messagesFor(r.pid, tid).some((m) => m.kind === 'tool_result'), 'turn running');
    expect(await r.orch.sendMessage(r.pid, tid, 'one more thing')).toBe('queued');
    expect(r.store.queuedMessages(r.pid, tid)).toHaveLength(1);
    // Follow-up turn is running: still in_progress, nothing flagged.
    await waitFor(() => r.store.messagesFor(r.pid, tid).some((m) => (m.content as { text?: string }).text === 'turn 2 working'), 'turn 2');
    expect(status(r, tid)).toBe('in_progress');
    expect(flags(r, tid)).toEqual([]);
    expect(reviewEvents).toEqual([]);
    expect(r.store.queuedMessages(r.pid, tid)).toEqual([]);
    await waitFor(() => status(r, tid) === 'review', 'review');
    await r.orch.idle();
    expect(reviewEvents).toHaveLength(1);
    expect(flags(r, tid)).toEqual(['review']);
    // The message reached the agent exactly once.
    expect(inputs.filter((i) => i.includes('one more thing'))).toHaveLength(1);
    const turns = r.store.turnsForEntity(r.pid, tid);
    expect(turns.map((t) => t.status)).toEqual(['done', 'done']);
  });

  it('an errored turn raises needs-you error without a transition', async () => {
    const { rt: r } = setup({
      script: () => [
        { type: 'text', text: 'trying' },
        { type: 'error', message: 'boom' },
      ],
    });
    const tid = newTask(r, 'Breaks', false);
    start(r, tid);
    await waitFor(() => flags(r, tid).includes('error'), 'error flag');
    await r.orch.idle();
    expect(status(r, tid)).toBe('in_progress');
    expect(flags(r, tid)).toEqual(['error']);
    const s = r.store.latestSessionFor(r.pid, tid)!;
    expect(s.status).toBe('error');
    expect(r.store.turnsForEntity(r.pid, tid).map((t) => t.status)).toEqual(['error']);
    expect(r.store.messagesFor(r.pid, tid).some((m) => m.kind === 'error')).toBe(true);
  });

  it('a planning turn without a plan raises needs-you error and stays in planning', async () => {
    const { rt: r } = setup({ script: () => [{ type: 'text', text: 'I looked around.' }] });
    const tid = newTask(r, 'No plan', true);
    start(r, tid);
    await waitFor(() => flags(r, tid).includes('error'), 'error flag');
    await r.orch.idle();
    expect(status(r, tid)).toBe('planning');
    expect(flags(r, tid)).toEqual(['error']);
    expect(r.store.openNeedsYou(r.pid)[0]!.detail).toMatch(/without a plan/);
  });

  it('stop interrupts the session and drops its later events; starting again resumes the Claude session', async () => {
    const { runner, rt: r } = setup({ script: longTurn() });
    const tid = newTask(r, 'Stop me', false);
    start(r, tid);
    await waitFor(() => r.store.messagesFor(r.pid, tid).some((m) => m.kind === 'tool_result'), 'turn running');
    const sess = r.store.latestSessionFor(r.pid, tid)!;
    expect(r.svc.taskEvent('user', tid, { type: 'stop' }).ok).toBe(true);
    await r.orch.stop(r.pid, tid);
    const n = r.store.messagesFor(r.pid, tid).length;
    await sleep(100);
    expect(r.store.messagesFor(r.pid, tid).length).toBe(n);
    expect(status(r, tid)).toBe('planned');
    expect(r.orch.runningCount()).toBe(0);
    expect(r.store.getSession(sess.id)!.status).toBe('interrupted');
    expect(r.store.turnsForEntity(r.pid, tid).map((t) => t.status)).toEqual(['interrupted']);
    expect(flags(r, tid)).toEqual([]);

    start(r, tid);
    await waitFor(() => status(r, tid) === 'review', 'review after restart');
    expect(runner.started[1]!.resumeSessionId).toBe(r.store.getSession(sess.id)!.claudeSessionId);
  });

  it('abandon while running stops it', async () => {
    const { rt: r } = setup({ script: longTurn() });
    const tid = newTask(r, 'Abandon me', false);
    start(r, tid);
    await waitFor(() => r.store.messagesFor(r.pid, tid).some((m) => m.kind === 'tool_result'), 'turn running');
    expect(r.svc.taskEvent('user', tid, { type: 'abandon' }).ok).toBe(true);
    await r.orch.stop(r.pid, tid);
    const n = r.store.messagesFor(r.pid, tid).length;
    await sleep(100);
    expect(r.store.messagesFor(r.pid, tid).length).toBe(n);
    expect(status(r, tid)).toBe('abandoned');
    expect(r.orch.runningCount()).toBe(0);
    expect(flags(r, tid)).toEqual([]);
  });

  it('sendMessage on a planned task stores it queued and delivers it with the first prompt', async () => {
    const { runner, rt: r } = setup();
    const tid = newTask(r, 'Pre-briefed', false);
    expect(await r.orch.sendMessage(r.pid, tid, 'use the v2 API')).toBe('queued');
    expect(r.store.queuedMessages(r.pid, tid)).toHaveLength(1);
    start(r, tid);
    await waitFor(() => status(r, tid) === 'review', 'review');
    expect(runner.started[0]!.prompt).toContain('use the v2 API');
    expect(runner.started[0]!.prompt).toContain(tid);
    expect(r.store.queuedMessages(r.pid, tid)).toEqual([]);
  });

  it('a reply in review resumes the session and returns to review', async () => {
    const { runner, rt: r } = setup();
    const tid = newTask(r, 'Reply', false);
    start(r, tid);
    await waitFor(() => status(r, tid) === 'review', 'review');
    await r.orch.idle();
    expect(await r.orch.sendMessage(r.pid, tid, 'please rename it')).toBe('queued');
    expect(status(r, tid)).toBe('in_progress');
    expect(flags(r, tid)).toEqual([]);
    await waitFor(() => status(r, tid) === 'review' && runner.started.length === 2, 'review again');
    expect(runner.started[1]!.prompt).toBe('please rename it');
  });

  it('startup recovery marks running sessions interrupted and resumes them ahead of the queue', async () => {
    const { runner, rt: r } = setup({}, 1);
    const rid = activeRequest(r.svc);
    const crashed = newTask(r, 'Was running', false, rid);
    expect(r.svc.taskEvent('user', crashed, { type: 'start' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', crashed, { type: 'slot_acquired' })).toMatchObject({ ok: true, to: 'in_progress' });
    const old = r.store.createSession({
      projectId: r.pid,
      entityId: crashed,
      requestId: rid,
      role: 'implementer',
      cwd: r.home,
      mode: 'edit',
      claudeSessionId: 'claude-abc',
    });
    r.store.updateSession(old.id, { status: 'running' });
    const oldTurn = r.store.startTurn(old.id, 'claude-abc');
    const waiting = newTask(r, 'Waiting', false, rid);
    expect(r.svc.taskEvent('user', waiting, { type: 'start' }).ok).toBe(true);
    r.store.enqueue(r.pid, waiting, 'implementer', 'start');

    const res = r.orch.recover();
    expect(res).toEqual({ interrupted: 1, resumed: [crashed] });
    expect(r.store.getSession(old.id)!.status).toBe('interrupted');
    expect(r.store.getTurn(oldTurn.id)!.status).toBe('interrupted');
    expect(runner.started).toHaveLength(1);
    expect(runner.started[0]!.resumeSessionId).toBe('claude-abc');
    expect(r.orch.queuePosition(r.pid, waiting)).toBe(1);
    await waitFor(() => status(r, crashed) === 'review' && status(r, waiting) === 'review', 'both in review');
    expect(runner.started[1]!.resumeSessionId).toBeUndefined();
  });
});

describe('Orchestrator review regressions', () => {
  it('#4/#9: off base, a finished turn defers its exit and queued work waits; back on base both proceed', async () => {
    const root = makeGitRepo({ init: true });
    const runner = new GateRunner();
    rt = makeRuntime(runner, { root, maxAgents: 1 });
    const r = rt;
    const rid = activeRequest(r.svc);
    const t1 = newTask(r, 'First', false, rid);
    const t2 = newTask(r, 'Second', false, rid);
    start(r, t1);
    start(r, t2);
    expect(r.orch.queuePosition(r.pid, t2)).toBe(1);
    await waitFor(() => runner.sessions.length === 1 && running(r, t1), 't1 running');
    await r.svc.committer.flush(); // the user switches branches after the board commit landed
    gitIn(root, 'checkout', '-q', '-b', 'side');
    runner.sessions[0]!.endTurn();
    await waitFor(() => r.store.turnsForEntity(r.pid, t1).some((t) => t.status === 'done') && r.orch.runningCount() === 0, 't1 turn ended');
    await sleep(50);
    expect(status(r, t1)).toBe('in_progress'); // exit deferred, not an error
    expect(flags(r, t1)).toEqual([]);
    expect(r.svc.deferredCount).toBe(1);
    expect(r.orch.queuePosition(r.pid, t2)).toBe(1); // stays queued while off base
    expect(status(r, t2)).toBe('queued');
    expect(runner.started).toHaveLength(1);

    gitIn(root, 'checkout', '-q', 'main');
    await r.svc.onHeadChange();
    await waitFor(() => status(r, t1) === 'review' && runner.sessions.length === 2, 't1 review, t2 launched');
    expect(r.svc.deferredCount).toBe(0);
    expect(flags(r, t1)).toEqual(['review']);
    runner.sessions[1]!.endTurn();
    await waitFor(() => status(r, t2) === 'review', 't2 review');
  }, 20_000);

  it('#7: confirming while a plan-question turn runs interrupts it and resumes in edit mode', async () => {
    const { runner, rt: r } = setup({
      script: (ctx) =>
        ctx.inputs.some((i) => i.includes('QUESTION'))
          ? longTurn(300)({ ...ctx, mode: 'edit' })
          : ctx.mode === 'plan'
            ? [{ type: 'plan', plan: '## Plan\n1. x' }]
            : [{ type: 'text', text: 'implemented' }],
    });
    const tid = newTask(r, 'Ask about plan', true);
    start(r, tid);
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm' && !running(r, tid), 'plan ready');
    expect(await r.orch.sendMessage(r.pid, tid, 'QUESTION: why step 1?')).toBe('queued');
    await waitFor(() => runner.started.length === 2 && r.store.messagesFor(r.pid, tid).some((m) => m.kind === 'tool_result'), 'question turn running');
    const qSession = r.store.latestSessionFor(r.pid, tid)!;
    expect(r.svc.taskEvent('user', tid, { type: 'confirm_plan' }).ok).toBe(true);
    r.orch.afterConfirmPlan(r.pid, tid);
    await waitFor(() => status(r, tid) === 'review', 'review');
    expect(runner.started).toHaveLength(3);
    expect(runner.started[2]!.mode).toBe('edit');
    expect(runner.started[2]!.prompt).toContain('Plan confirmed. Implement it.');
    expect(r.store.getSession(qSession.id)!.status).toBe('interrupted');
    expect(flags(r, tid)).toEqual(['review']);
  });

  it('#8: stop while the workdir is being prepared starts nothing', async () => {
    let release: (v: string) => void = () => undefined;
    const runner = new FakeAgentRunner({ stepDelayMs: 0 });
    rt = makeRuntime(runner, { workdir: () => new Promise<string>((res) => (release = res)) });
    const r = rt;
    const tid = newTask(r, 'Slow setup', false);
    start(r, tid);
    expect(r.orch.runningCount()).toBe(1);
    expect(r.svc.taskEvent('user', tid, { type: 'stop' }).ok).toBe(true);
    await r.orch.stop(r.pid, tid);
    release(r.home);
    await waitFor(() => r.orch.runningCount() === 0, 'slot freed');
    await sleep(30);
    expect(runner.started).toHaveLength(0);
    expect(status(r, tid)).toBe('planned');
    expect(r.store.latestSessionFor(r.pid, tid)).toBeUndefined();
  });

  it('#17: stop clears the status line', async () => {
    const { rt: r } = setup({ script: longTurn() });
    const tid = newTask(r, 'Status', false);
    start(r, tid);
    await waitFor(() => r.svc.snapshot().tasks.find((t) => t.id === tid)!.statusLine, 'status line');
    expect(r.svc.taskEvent('user', tid, { type: 'stop' }).ok).toBe(true);
    await r.orch.stop(r.pid, tid);
    expect(r.svc.snapshot().tasks.find((t) => t.id === tid)!.statusLine).toBeNull();
  });
});
