// Regression tests for the independent review of M6–M8 (items 1–10 + Auto default).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { WorktreeManager } from '../src/git/worktree.js';
import { Scheduler } from '../src/orchestrator/scheduler.js';
import { usageReport } from '../src/core/usage.js';
import { GateRunner, activeRequest, cleanupDirs, gitIn, makeGitRepo, makePlainProject, makeRuntime, makeService, sleep, waitFor, type Runtime } from './helpers.js';
import { initProject } from '../src/init/init.js';

let rt: Runtime | null = null;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  if (rt) await rt.close();
  for (const c of closers.splice(0)) await c();
  await sleep(20);
  rt = null;
  cleanupDirs();
});

const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;
const flags = (r: Runtime, id: string) => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === id);
// private seams
type Priv = {
  wakeLead(svc: unknown, lead: string, sub: string, to: string, merged: boolean): Promise<void>;
  subtaskReport(p: string, s: string): Promise<string>;
  startReviewRound(svc: unknown, tid: string): void;
  finishSubtaskMerge(svc: unknown, lead: string, sub: string): Promise<{ ok: boolean }>;
  checkpointLead(c: unknown): Promise<string | null>;
};
const priv = (r: Runtime) => r.orch as unknown as Priv;

function leadAndSub(r: Runtime, subStatus: 'queued' | 'review' = 'queued'): { lead: string; sub: string } {
  const rid = activeRequest(r.svc);
  const lead = r.svc.createTask('user', { request: rid, title: 'Lead', plan_first: false, lead: true }).frontmatter.id;
  expect(r.svc.taskEvent('user', lead, { type: 'start' }).ok).toBe(true);
  expect(r.svc.taskEvent('system', lead, { type: 'slot_acquired' }).ok).toBe(true);
  const sub = r.svc.createTask('agent', { request: rid, title: 'Sub', createdVia: 'subtask', parent_task: lead, plan_first: false }).frontmatter.id;
  expect(r.svc.taskEvent('system', sub, { type: 'start' }).ok).toBe(true);
  if (subStatus === 'review') {
    expect(r.svc.taskEvent('system', sub, { type: 'slot_acquired' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', sub, { type: 'turn_finished' }).ok).toBe(true);
  }
  return { lead, sub };
}

describe('review fixes M6–M8', () => {
  it('#1 a conflicted path that was `git add`ed with markers still blocks the commit; a binary conflict must differ from both sides', async () => {
    const e = makeService();
    closers.push(e.close);
    const root = e.root;
    const bin = (s: string) => Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(s)]);
    fs.writeFileSync(path.join(root, 'text.txt'), 'base\n');
    fs.writeFileSync(path.join(root, 'bin.dat'), bin('base'));
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-q', '-m', 'base');
    gitIn(root, 'checkout', '-q', '-b', 'other');
    fs.writeFileSync(path.join(root, 'text.txt'), 'theirs\n');
    fs.writeFileSync(path.join(root, 'bin.dat'), bin('theirs'));
    gitIn(root, 'commit', '-q', '-am', 'theirs');
    gitIn(root, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(root, 'text.txt'), 'ours\n');
    fs.writeFileSync(path.join(root, 'bin.dat'), bin('ours'));
    gitIn(root, 'commit', '-q', '-am', 'ours');
    const wm = new WorktreeManager({ store: e.store, home: e.home });
    const res = await wm.mergeBranch(root, 'other', 'merge other');
    expect(res.ok).toBe(false);
    const conflicts = (res as { conflicts: string[] }).conflicts.sort();
    expect(conflicts).toEqual(['bin.dat', 'text.txt']);
    e.store.addSubtaskMerge({ projectId: e.svc.id, leadTask: 'TASK-001', subtask: 'TASK-002', kind: 'merge', mergeSha: null, turnId: null, conflictPaths: conflicts });
    // the agent stages the file with its markers: the index no longer lists it as unmerged
    gitIn(root, 'add', 'text.txt');
    expect(gitIn(root, 'diff', '--name-only', '--diff-filter=U')).not.toContain('text.txt');
    await expect(wm.commitTurn(e.svc, 'TASK-001', root, 'conclude')).rejects.toThrow(/text\.txt still contain conflict markers/);
    fs.writeFileSync(path.join(root, 'text.txt'), 'resolved\n');
    await expect(wm.commitTurn(e.svc, 'TASK-001', root, 'conclude')).rejects.toThrow(/bin\.dat is a binary file/);
    fs.writeFileSync(path.join(root, 'bin.dat'), bin('merged'));
    const r = await wm.commitTurn(e.svc, 'TASK-001', root, 'conclude');
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await wm.mergeInProgress(root)).toBe(false);
  });

  it('#2 no TASK id is reserved while off base (a branch whose board/ is behind); the id is assigned back on base', async () => {
    const root = makeGitRepo({ init: true });
    gitIn(root, 'branch', 'behind'); // board/ without any tasks
    rt = makeRuntime(new GateRunner(), { root });
    const r = rt;
    const rid = activeRequest(r.svc);
    for (let i = 0; i < 3; i++) r.svc.createTask('user', { request: rid, title: `t${i}` });
    await r.svc.committer.flush();
    const now = { t: new Date('2026-12-01T08:00:00Z') };
    const sch = new Scheduler({ store: r.store, registry: r.registry, orchestrator: r.orch, now: () => now.t });
    const s = sch.create(r.pid, { request: rid, title: 'Daily', plan_first: false }, { kind: 'daily', time: '09:00', tz: 'UTC' });
    gitIn(root, 'checkout', '-q', 'behind');
    expect(r.svc.nextTaskId()).toBe('TASK-001'); // what an off-base board would hand out
    now.t = new Date('2026-12-01T09:30:00Z');
    sch.tick();
    const run = r.store.scheduleRuns(s.id)[0]!;
    expect(run).toMatchObject({ state: 'pending', taskId: null });
    gitIn(root, 'checkout', '-q', 'main');
    sch.processPending();
    const done = r.store.getScheduleRun(run.id)!;
    expect(done.state).toBe('created');
    expect(done.taskId).toBe('TASK-004');
    expect(r.svc.getTask('TASK-001').frontmatter.title).toBe('t0'); // untouched
    await r.orch.stop(r.pid, 'TASK-004');
  });

  it('#2 a reserved id that another task holds is not adopted: a fresh id is used', () => {
    rt = makeRuntime(new GateRunner());
    const r = rt;
    const rid = activeRequest(r.svc);
    const other = r.svc.createTask('user', { request: rid, title: 'not scheduled' }).frontmatter.id;
    const doc = r.svc.createTask('system', { id: other, request: rid, title: 'Scheduled (x)', createdVia: 'schedule' });
    expect(doc.frontmatter.id).not.toBe(other);
    expect(doc.frontmatter.created_via).toBe('schedule');
    expect(r.svc.getTask(other).frontmatter.title).toBe('not scheduled');
  });

  it('#3 wake-up race: the lead ends its turn while the report is built → it is still resumed', async () => {
    const runner = new GateRunner();
    rt = makeRuntime(runner);
    const r = rt;
    const { lead, sub } = leadAndSub(r);
    r.store.dequeue(r.pid, sub); // keep the subtask out of the way
    r.orch.enqueue(r.pid, lead, 'implementer', 'resume');
    await waitFor(() => runner.started.length === 1, 'lead live');
    const isRunning = () => r.svc.snapshot().tasks.find((t) => t.id === lead)!.running;
    priv(r).subtaskReport = async () => {
      runner.sessions[0]!.endTurn(); // the lead's turn ends right now…
      await waitFor(() => !isRunning(), 'lead released');
      return 'report';
    };
    await priv(r).wakeLead(r.svc, lead, sub, 'review', false);
    await waitFor(() => runner.started.length === 2, 'lead resumed with the wake-up');
    expect(runner.started[1]!.prompt).toContain(`Subtask ${sub} finished`);
    runner.sessions[1]!.endTurn();
  });

  it('#4 a reviewer turn that errors after submit_review still applies the verdict; no round left → ai_review_done', async () => {
    const runner = new FakeAgentRunner({
      stepDelayMs: 2,
      script: (ctx) =>
        ctx.opts.role === 'reviewer'
          ? [{ type: 'call_tool', name: 'submit_review', args: { verdict: 'approve', summary: 'ok' } }, { type: 'error', message: 'stream broke' }]
          : [{ type: 'text', text: 'done' }],
    });
    rt = makeRuntime(runner);
    const r = rt;
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false, review_rounds: 1, review_at: ['changes'] }).frontmatter.id;
    expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
    r.orch.enqueue(r.pid, tid, 'implementer');
    await waitFor(() => status(r, tid) === 'review', 'review');
    await r.orch.idle();
    expect(flags(r, tid).map((f) => f.reason)).toEqual(['review']);

    const t2 = r.svc.createTask('user', { request: rid, title: 'T2', plan_first: false, review_rounds: 1, review_at: ['changes'] }).frontmatter.id;
    expect(r.svc.taskEvent('user', t2, { type: 'start' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', t2, { type: 'slot_acquired' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', t2, { type: 'start_ai_review' }).ok).toBe(true);
    const s = r.store.createSession({ projectId: r.pid, entityId: t2, requestId: rid, role: 'reviewer', cwd: r.home, mode: 'edit' });
    r.store.addReview({ projectId: r.pid, taskId: t2, stage: 'changes', verdict: 'changes_requested', summary: 'no', findings: [], sessionId: s.id });
    const n = runner.started.length;
    priv(r).startReviewRound(r.svc, t2);
    expect(status(r, t2)).toBe('review');
    expect(r.store.queue()).toEqual([]);
    expect(runner.started.length).toBe(n);
    expect(flags(r, t2)[0]!.detail).toContain('Rounds used up');
  });

  it('#5 create_subtask re-checks the lead after the checkpoint; #10 no free slot → "End your turn now"', async () => {
    const runner = new GateRunner();
    rt = makeRuntime(runner, { maxAgents: 1 });
    const r = rt;
    const rid = activeRequest(r.svc);
    const lead = r.svc.createTask('user', { request: rid, title: 'Lead', plan_first: false, lead: true }).frontmatter.id;
    expect(r.svc.taskEvent('user', lead, { type: 'start' }).ok).toBe(true);
    r.orch.enqueue(r.pid, lead, 'implementer');
    await waitFor(() => runner.started.length === 1, 'lead live');
    const tool = (n: string) => runner.started[0]!.tools!.find((t) => t.name === n)!;
    const created = await tool('create_subtask').handler({ title: 'Part', description: 'x' });
    expect(created.isError).toBeFalsy();
    expect(created.text).toContain('End your turn now');
    const sub = /Created and started (TASK-\d+)/.exec(created.text)![1]!;
    expect(status(r, sub)).toBe('queued');
    const waited = await tool('wait_todo').handler({ id: sub });
    expect(waited.text).toContain(`End your turn now — ${sub} cannot start until you do`);
    // the lead is stopped while its checkpoint runs → nothing is created
    const before = r.svc.repo.listTasks().length;
    priv(r).checkpointLead = async () => {
      const d = r.svc.getTask(lead);
      d.frontmatter.status = 'planned';
      r.svc.repo.writeTask(d);
      return null;
    };
    const refused = await tool('create_subtask').handler({ title: 'Late', description: 'x' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('no subtask was created');
    expect(r.svc.repo.listTasks().length).toBe(before);
    await r.orch.stop(r.pid, lead);
    await r.orch.stop(r.pid, sub);
  });

  it('#6 the user stops a subtask its lead waits on → info for the lead and needs-you on the lead', async () => {
    rt = makeRuntime(new GateRunner(), { maxAgents: 1 });
    const r = rt;
    const { lead, sub } = leadAndSub(r);
    r.store.addWait(r.pid, lead, sub);
    expect(r.svc.taskEvent('user', sub, { type: 'stop' }).ok).toBe(true);
    await waitFor(() => flags(r, lead).some((f) => f.reason === 'error'), 'lead flag');
    expect(flags(r, lead)[0]!.detail).toBe(`${sub} was stopped; restart it or abandon it.`);
    expect(r.store.queuedMessages(r.pid, lead).some((m) => (m.content as { info?: string }).info === sub)).toBe(true);
  });

  it('#7 a wake-up does not resume a lead with an open needs-you error; the message stays queued', async () => {
    const runner = new GateRunner();
    rt = makeRuntime(runner);
    const r = rt;
    const { lead, sub } = leadAndSub(r);
    r.store.dequeue(r.pid, sub);
    r.svc.raiseNeedsYou(lead, 'error', 'something');
    await priv(r).wakeLead(r.svc, lead, sub, 'review', false);
    await sleep(30);
    expect(r.store.queue()).toEqual([]);
    expect(runner.started).toHaveLength(0);
    expect(r.store.queuedMessages(r.pid, lead).some((m) => (m.content as { wake?: string }).wake === sub)).toBe(true);
  });

  it('#8 a merge deferred while off base runs its post-merge work when back on base', async () => {
    const root = makeGitRepo({ init: true });
    rt = makeRuntime(new GateRunner(), { root });
    const r = rt;
    const { lead, sub } = leadAndSub(r, 'review');
    r.svc.setTaskBranch(lead, 'specboard/lead');
    r.svc.setStatusLine(sub, 'Waiting for lead');
    await r.svc.committer.flush();
    gitIn(root, 'checkout', '-q', '-b', 'elsewhere');
    expect((await priv(r).finishSubtaskMerge(r.svc, lead, sub)).ok).toBe(true);
    expect(status(r, sub)).toBe('review');
    expect(r.svc.deferredCount).toBe(1);
    gitIn(root, 'checkout', '-q', 'main');
    await r.svc.onHeadChange();
    expect(status(r, sub)).toBe('done');
    await waitFor(() => r.svc.snapshot().tasks.find((t) => t.id === sub)!.statusLine === `Merged into ${lead}`, 'post-merge status line');
  });

  it('#9 usage: a lead row is synthesized when only its subtasks have turns', () => {
    rt = makeRuntime(new GateRunner());
    const r = rt;
    const { lead, sub } = leadAndSub(r);
    const s = r.store.createSession({ projectId: r.pid, entityId: sub, requestId: r.svc.getTask(sub).frontmatter.parent, role: 'implementer', cwd: r.home, mode: 'edit' });
    const t = r.store.startTurn(s.id, null);
    r.store.endTurn(t.id, { status: 'done', usage: { inputTokens: 40, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.04 });
    const u = usageReport(r.store, r.registry, { projectId: r.pid });
    const leadRow = u.byTask.find((x) => x.taskId === lead)!;
    expect(leadRow).toBeTruthy();
    expect(leadRow.own.turns).toBe(0);
    expect(leadRow.inputTokens).toBe(40);
    expect(u.byTask.find((x) => x.taskId === sub)!.parentTask).toBe(lead);
  });

  it('known gap: a newly added project takes Auto from board/config.yml defaults.auto_pickup', () => {
    rt = makeRuntime(new GateRunner());
    const r = rt;
    const root = makePlainProject('Auto on');
    const cfg = path.join(root, 'board', 'config.yml');
    fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace(/auto_pickup:\s*false/, 'auto_pickup: true'));
    expect(fs.readFileSync(cfg, 'utf8')).toMatch(/auto_pickup: true/);
    const p = r.registry.add(root);
    expect(r.store.getProject(p.id)!.autoPickup).toBe(true);
    const off = makePlainProject('Auto off');
    expect(r.store.getProject(r.registry.add(off).id)!.autoPickup).toBe(false);
    void initProject;
  });
});
