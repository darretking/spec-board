// Regression tests for the independent M4 review (items #1, #8–#14).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { WorktreeManager, _copyEntry } from '../src/git/worktree.js';
import { GateRunner, activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, makeService, sleep, tmpDir, waitFor, type Runtime } from './helpers.js';

let rt: Runtime | null = null;
let svcEnv: ReturnType<typeof makeService> | null = null;
afterEach(async () => {
  if (rt) {
    await rt.orch.idle().catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  await svcEnv?.close();
  svcEnv = null;
  cleanupDirs();
});

const win = process.platform === 'win32';
const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;
function task(r: Runtime, title: string, planFirst = false): string {
  const rid = activeRequest(r.svc);
  return r.svc.createTask('user', { request: rid, title, plan_first: planFirst }).frontmatter.id;
}
function start(r: Runtime, tid: string) {
  expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
  r.orch.enqueue(r.pid, tid, 'implementer');
}
function gitRuntime() {
  const root = makeGitRepo({ init: true });
  const runner = new GateRunner();
  rt = makeRuntime(runner, { root, worktrees: true });
  return { runner, r: rt, root };
}

describe('#1 continuation turns (result.queued_turn_count > 0)', () => {
  it('closes the turn row, opens the next with commit_before, no exit and no release', async () => {
    const { runner, r } = gitRuntime();
    const tid = task(r, 'Continue');
    start(r, tid);
    await waitFor(() => runner.sessions.length === 1, 'session');
    const cwd = runner.sessions[0]!.opts.cwd;
    fs.writeFileSync(path.join(cwd, 'one.txt'), '1');
    runner.sessions[0]!.endTurn({ summary: 'First', continues: true });
    await waitFor(() => r.store.turnsForEntity(r.pid, tid).length === 2, 'second turn row');
    const [t1, t2] = r.store.turnsForEntity(r.pid, tid);
    expect(t1!.status).toBe('done');
    expect(t2!.status).toBe('running');
    expect(t2!.commitBefore).toBe(t1!.commitAfter);
    expect(status(r, tid)).toBe('in_progress');
    expect(r.orch.runningCount()).toBe(1);
    expect(r.store.openNeedsYou(r.pid).filter((n) => n.entityId === tid)).toEqual([]);
    runner.sessions[0]!.endTurn({ summary: 'Second' });
    await waitFor(() => status(r, tid) === 'review', 'review');
    expect(r.store.turnsForEntity(r.pid, tid).map((t) => t.status)).toEqual(['done', 'done']);
  });
});

describe('#11 confirm/revise wait for the interrupt (and its commit) before relaunching', () => {
  it('the interrupted plan-question turn is committed before the edit session starts', async () => {
    const { runner, r } = gitRuntime();
    const tid = task(r, 'Plan me', true);
    start(r, tid);
    await waitFor(() => runner.sessions.length === 1, 'plan session');
    runner.sessions[0]!.push({ type: 'plan', plan: '## Plan\n1. x' });
    runner.sessions[0]!.endTurn();
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm' && !r.orch.runningCount(), 'plan ready');
    await r.orch.sendMessage(r.pid, tid, 'why step 1?');
    await waitFor(() => runner.sessions.length === 2, 'question turn');
    const cwd = runner.sessions[1]!.opts.cwd;
    fs.writeFileSync(path.join(cwd, 'scratch.txt'), 'notes');
    expect(r.svc.taskEvent('user', tid, { type: 'confirm_plan' }).ok).toBe(true);
    const p = r.orch.afterConfirmPlan(r.pid, tid);
    expect(r.store.queue().some((q) => q.entityId === tid)).toBe(false); // not before the interrupt settles
    await p;
    expect(gitIn(cwd, 'log', '--format=%s', '-1')).toMatch(/\(interrupted\)$/);
    await waitFor(() => runner.sessions.length === 3, 'edit session');
    expect(runner.started[2]!.mode).toBe('edit');
    runner.sessions[2]!.endTurn();
    await waitFor(() => status(r, tid) === 'review', 'review');
  });
});

describe('#12 prompt messages are delivered only when the agent received them', () => {
  it('an error turn with no output leaves them queued; the restart folds them in again', async () => {
    const runner = new GateRunner();
    rt = makeRuntime(runner);
    const r = rt;
    const tid = task(r, 'Msgs');
    start(r, tid);
    await waitFor(() => runner.sessions.length === 1, 'session');
    runner.sessions[0]!.endTurn();
    await waitFor(() => status(r, tid) === 'review' && !r.orch.runningCount(), 'review');
    await r.orch.sendMessage(r.pid, tid, 'do more');
    await waitFor(() => runner.sessions.length === 2, 'session 2');
    const msg = () => r.store.messagesFor(r.pid, tid).find((m) => (m.content as { text?: string }).text === 'do more')!;
    expect(msg().delivery).toBe('queued');
    runner.sessions[1]!.endTurn({ isError: true, summary: 'Not logged in' });
    await waitFor(() => !r.orch.runningCount(), 'released');
    expect(msg().delivery).toBe('queued');
    r.orch.restartSession(r.pid, tid);
    await waitFor(() => runner.sessions.length === 3, 'session 3');
    expect(runner.started[2]!.prompt).toContain('do more');
    runner.sessions[2]!.push({ type: 'text', text: 'on it' });
    await waitFor(() => msg().delivery === 'delivered', 'delivered on first output');
    runner.sessions[2]!.endTurn();
    await waitFor(() => status(r, tid) === 'review', 'review 2');
  });
});

describe('#13 recover() and shutdown() commit dirty task worktrees', () => {
  it('recover commits " (interrupted)" before resuming; shutdown commits a live turn', async () => {
    const { runner, r } = gitRuntime();
    const tid = task(r, 'Crash me');
    start(r, tid);
    await waitFor(() => runner.sessions.length === 1, 'session');
    const cwd = runner.sessions[0]!.opts.cwd;
    fs.writeFileSync(path.join(cwd, 'half.txt'), 'half');
    // simulate a crash: the in-memory session vanishes, DB rows stay 'running'
    await r.orch.shutdown(); // review #13: shutdown commits too
    expect(gitIn(cwd, 'log', '--format=%s', '-1')).toBe(`${tid}: turn 1 (interrupted)`);
    fs.writeFileSync(path.join(cwd, 'more.txt'), 'more');
    const res = r.orch.recover();
    expect(res.resumed).toEqual([tid]);
    await r.orch.recovering;
    expect(gitIn(cwd, 'log', '--format=%s', '-1')).toBe(`${tid}: turn 1 (interrupted)`);
    expect(gitIn(cwd, 'show', '--name-only', '--format=', 'HEAD')).toContain('more.txt');
    await waitFor(() => runner.sessions.length === 2, 'resumed');
    expect(runner.started[1]!.resumeSessionId).toBe('gate-1');
    runner.sessions[1]!.endTurn();
    await waitFor(() => status(r, tid) === 'review', 'review');
  });
});

describe('#14 plans directory keyed by task', () => {
  it('every launch of a task gets the same plans directory', async () => {
    const runner = new GateRunner();
    rt = makeRuntime(runner);
    const r = rt;
    const tid = task(r, 'Plans', true);
    start(r, tid);
    await waitFor(() => runner.sessions.length === 1, 'session');
    expect(runner.started[0]!.planDir).toBe(path.join(r.home, 'plans', r.pid, tid));
    runner.sessions[0]!.push({ type: 'plan', plan: 'p' });
    runner.sessions[0]!.endTurn();
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm' && !r.orch.runningCount(), 'plan');
    expect(r.svc.taskEvent('user', tid, { type: 'revise_plan', feedback: 'more' }).ok).toBe(true);
    await r.orch.afterRevisePlan(r.pid, tid, 'more');
    await waitFor(() => runner.sessions.length === 2, 'session 2');
    expect(runner.started[1]!.planDir).toBe(runner.started[0]!.planDir);
    runner.sessions[1]!.push({ type: 'plan', plan: 'p2' });
    runner.sessions[1]!.endTurn();
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm' && !r.orch.runningCount(), 'plan 2');
  });
});

describe('#14 plans directory inside a task worktree', () => {
  it('is <cwd>/.specboard-plans, git-ignored (never committed), and the runner passes it relative', async () => {
    const { runner, r } = gitRuntime();
    const tid = task(r, 'Plan in worktree', true);
    start(r, tid);
    await waitFor(() => runner.sessions.length === 1, 'session');
    const { cwd, planDir } = runner.started[0]!;
    expect(planDir).toBe(path.join(cwd, '.specboard-plans'));
    fs.writeFileSync(path.join(planDir!, 'plan.md'), '## Plan');
    expect(gitIn(cwd, 'status', '--porcelain')).toBe('');
    runner.sessions[0]!.push({ type: 'plan', plan: '## Plan' });
    runner.sessions[0]!.endTurn();
    await waitFor(() => status(r, tid) === 'awaiting_plan_confirm' && !r.orch.runningCount(), 'plan');
    expect(gitIn(cwd, 'log', '--format=%s', '-1')).not.toMatch(new RegExp(tid));
  });
});

describe('worktree prep (#8, #9, #10)', () => {
  function setup(timeoutS = 60) {
    svcEnv = makeService();
    const wm = new WorktreeManager({ store: svcEnv.store, home: svcEnv.home, setupTimeoutS: () => timeoutS });
    const rid = activeRequest(svcEnv.svc);
    const tid = svcEnv.svc.createTask('user', { request: rid, title: 'Prep' }).frontmatter.id;
    return { ...svcEnv, wm, tid };
  }
  const commit = (root: string, rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-q', '-m', `add ${rel}`);
  };

  it('#9 a re-created worktree is prepared again (copies and setup)', async () => {
    const { svc, wm, tid, root, store } = setup();
    commit(root, '.gitignore', '.env*\n');
    commit(root, `.specboard/setup.${win ? 'ps1' : 'sh'}`, win ? 'Set-Content -Path ran.txt -Value x\r\n' : 'echo x > ran.txt\n');
    fs.writeFileSync(path.join(root, '.env'), 'A=1');
    const a = await wm.ensureTask(svc, tid);
    expect(fs.existsSync(path.join(a.path, '.env'))).toBe(true);
    expect(fs.existsSync(path.join(a.path, 'ran.txt'))).toBe(true);
    gitIn(root, 'worktree', 'remove', '--force', a.path);
    const b = await wm.ensureTask(svc, tid);
    expect(fs.existsSync(path.join(b.path, '.env'))).toBe(true);
    expect(fs.existsSync(path.join(b.path, 'ran.txt'))).toBe(true);
    expect(store.getWorktree('p', tid)!.setupStatus).toBe('ok');
    expect(store.worktreeCopies('p', tid)).toEqual(['.env']);
  });

  it('#10 a setup script that leaves a grandchild holding stdout still finishes', async () => {
    const { svc, wm, tid, root, store } = setup();
    const script = win
      ? '$psi = New-Object System.Diagnostics.ProcessStartInfo "ping.exe", "-n 15 127.0.0.1"\r\n$psi.UseShellExecute = $false\r\n[System.Diagnostics.Process]::Start($psi) | Out-Null\r\nWrite-Output "spawned"\r\nexit 0\r\n'
      : '(sleep 15; echo late) &\necho spawned\nexit 0\n';
    commit(root, `.specboard/setup.${win ? 'ps1' : 'sh'}`, script);
    const t0 = Date.now();
    await wm.ensureTask(svc, tid);
    expect(Date.now() - t0).toBeLessThan(12_000);
    expect(store.getWorktree('p', tid)!.setupStatus).toBe('ok');
    const logs = store.messagesFor('p', tid).filter((m) => m.kind === 'setup_log').map((m) => (m.content as { text: string }).text).join('\n');
    expect(logs).toContain('spawned');
  });

  it('#8 absolute in-repo symlink targets are rewritten into the worktree; skipped links are not reported as copied', () => {
    const top = fs.realpathSync.native(tmpDir('sb-ln-top-'));
    const wt = tmpDir('sb-ln-wt-');
    fs.mkdirSync(path.join(top, 'real'));
    fs.writeFileSync(path.join(top, 'real', 'f.txt'), 'x');
    try {
      fs.symlinkSync(path.join(top, 'real'), path.join(top, 'abs-link'), 'dir');
      fs.symlinkSync(path.join(tmpDir('sb-ln-out-')), path.join(top, 'out-link'), 'dir');
    } catch {
      return; // symlinks not permitted for this user
    }
    const warnings: string[] = [];
    expect(_copyEntry(path.join(top, 'abs-link'), path.join(wt, 'abs-link'), top, wt, warnings)).toBe(true);
    expect(path.resolve(fs.readlinkSync(path.join(wt, 'abs-link'))).toLowerCase()).toBe(path.join(wt, 'real').toLowerCase());
    expect(_copyEntry(path.join(top, 'out-link'), path.join(wt, 'out-link'), top, wt, warnings)).toBe(false);
    expect(warnings.join(' ')).toMatch(/outside the repository/);
  });
});
