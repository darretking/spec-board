// M8 auto pickup (C1, R6-12): order, dependencies, todo tasks, stopped/subtask/error exclusions,
// off-base projects, round-robin across projects, the free-slot formula.
import { describe, it, expect, afterEach } from 'vitest';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { activeRequest, cleanupDirs, gitIn, GateRunner, makeGitRepo, makePlainProject, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';

let rt: Runtime | null = null;
afterEach(async () => {
  if (rt) await rt.close();
  await sleep(20);
  rt = null;
  cleanupDirs();
});

const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;
const auto = (r: Runtime, pid = r.pid) => r.store.updateProject(pid, { autoPickup: true });

describe('M8 auto pickup', () => {
  it('oldest request first, then order; dependencies must be done; it only fills free slots', async () => {
    const runner = new GateRunner();
    rt = makeRuntime(runner, { maxAgents: 1 });
    const r = rt;
    const older = activeRequest(r.svc, 'Older');
    await sleep(5);
    const newer = activeRequest(r.svc, 'Newer');
    const n1 = r.svc.createTask('user', { request: newer, title: 'newer 1', plan_first: false }).frontmatter.id;
    const o2 = r.svc.createTask('user', { request: older, title: 'older 2', plan_first: false, order: 2 }).frontmatter.id;
    const o1 = r.svc.createTask('user', { request: older, title: 'older 1', plan_first: false, order: 1 }).frontmatter.id;
    // o1 depends on n1 (not done) → skipped
    r.svc.patchTask(o1, { depends_on: [n1] });
    auto(r);
    await r.orch.pump();
    await waitFor(() => runner.started.length === 1, 'one pick');
    expect(status(r, o2)).toBe('in_progress');
    expect(status(r, o1)).toBe('planned');
    expect(status(r, n1)).toBe('planned');
    // no free slot: nothing else is enqueued (auto pickup never fills the queue)
    await r.orch.pump();
    expect(r.store.queue()).toEqual([]);
    runner.sessions[0]!.endTurn();
    await waitFor(() => runner.started.length === 2, 'next pick');
    expect(status(r, n1)).toBe('in_progress');
    expect(status(r, o1)).toBe('planned'); // its dependency is not done
    runner.sessions[1]!.endTurn();
    await waitFor(() => status(r, n1) === 'review', 'n1 review');
  });

  it('agent-filed todo tasks are picked (they plan first); stopped, subtask and errored tasks are skipped; manual start clears stopped_by_user', async () => {
    const runner = new GateRunner();
    rt = makeRuntime(runner, { maxAgents: 1 });
    const r = rt;
    const rid = activeRequest(r.svc);
    const stopped = r.svc.createTask('user', { request: rid, title: 'stopped', plan_first: false }).frontmatter.id;
    const errored = r.svc.createTask('user', { request: rid, title: 'errored', plan_first: false }).frontmatter.id;
    const lead = r.svc.createTask('user', { request: rid, title: 'lead', plan_first: false, lead: true }).frontmatter.id;
    const sub = r.svc.createTask('agent', { request: rid, title: 'sub', createdVia: 'subtask', parent_task: lead, plan_first: false }).frontmatter.id;
    const todo = r.svc.createTask('agent', { request: rid, title: 'todo', createdVia: 'todo' }).frontmatter.id;
    // the user stopped this one
    expect(r.svc.taskEvent('user', stopped, { type: 'start' }).ok).toBe(true);
    expect(r.svc.taskEvent('user', stopped, { type: 'stop' }).ok).toBe(true);
    expect(r.store.stoppedByUser(r.pid, stopped)).toBe(true);
    r.svc.raiseNeedsYou(errored, 'error', 'boom');
    // the lead is not a candidate here: make it non-startable by a dependency on the errored task
    r.svc.patchTask(lead, { depends_on: [errored] });
    auto(r);
    await r.orch.pump();
    await waitFor(() => runner.started.length === 1, 'pick');
    expect(status(r, todo)).toBe('planning');
    expect(runner.started[0]!.mode).toBe('plan');
    expect([stopped, errored, sub].map((t) => status(r, t))).toEqual(['planned', 'planned', 'planned']);
    // a manual start clears the stopped mark
    expect(r.svc.taskEvent('user', stopped, { type: 'start' }).ok).toBe(true);
    expect(r.store.stoppedByUser(r.pid, stopped)).toBe(false);
    for (const s of runner.sessions) s.push({ type: 'plan', plan: '1. x' });
  });

  it('skips projects whose checkout is off base; round-robin across projects', async () => {
    const runner = new GateRunner();
    const root = makeGitRepo({ init: true });
    rt = makeRuntime(runner, { root, maxAgents: 2 });
    const r = rt;
    const otherRoot = makePlainProject('Other');
    const p2 = r.registry.add(otherRoot).id;
    const s2 = r.registry.get(p2);
    const a1 = r.svc.createTask('user', { request: activeRequest(r.svc), title: 'a1', plan_first: false }).frontmatter.id;
    const a2 = r.svc.createTask('user', { request: r.svc.getTask(a1).frontmatter.parent, title: 'a2', plan_first: false }).frontmatter.id;
    const b1 = s2.createTask('user', { request: activeRequest(s2), title: 'b1', plan_first: false }).frontmatter.id;
    await r.svc.committer.flush();
    // off base: the first project is skipped
    gitIn(root, 'checkout', '-q', '-b', 'feature');
    auto(r);
    auto(r, p2);
    await r.orch.pump();
    await waitFor(() => runner.started.length === 1, 'b1 picked');
    expect(s2.getTask(b1).frontmatter.status).toBe('in_progress');
    expect(status(r, a1)).toBe('planned');
    gitIn(root, 'checkout', '-q', 'main');
    await r.orch.pump();
    await waitFor(() => runner.started.length === 2, 'a1 picked');
    expect(status(r, a1)).toBe('in_progress');
    expect(status(r, a2)).toBe('planned'); // only one free slot was left
    for (const s of runner.sessions) s.endTurn();
  });

  it('round-robin: two auto projects share the free slots', async () => {
    const runner = new FakeAgentRunner({ stepDelayMs: 200 });
    rt = makeRuntime(runner, { maxAgents: 2 });
    const r = rt;
    const p2 = r.registry.add(makePlainProject('P2')).id;
    const s2 = r.registry.get(p2);
    const ra = activeRequest(r.svc);
    for (let i = 0; i < 3; i++) r.svc.createTask('user', { request: ra, title: `a${i}`, plan_first: false });
    const rb = activeRequest(s2);
    for (let i = 0; i < 3; i++) s2.createTask('user', { request: rb, title: `b${i}`, plan_first: false });
    auto(r);
    auto(r, p2);
    await r.orch.pump();
    await waitFor(() => runner.started.length === 2, 'two picks');
    const projects = runner.started.map((s) => s.projectRoot);
    expect(new Set(projects).size).toBe(2);
    await r.orch.idle(20_000);
  });
});
