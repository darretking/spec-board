// Regression tests for the independent M9–M10 review (items 1–13).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeAgentRunner, type FakeStep } from '../src/agent/fake.js';
import { TaskGitOps } from '../src/core/git-ops.js';
import { OutsideSessions, type SessionSource } from '../src/core/outside.js';
import { applyRevert, diffFiles, hunkPatch } from '../src/git/changes.js';
import { runCommand, sshSettings } from '../src/git/gh.js';
import { activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, tmpDir, waitFor, type Runtime } from './helpers.js';

const FAKE_GH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-gh.mjs');

let rt: Runtime | null = null;
afterEach(async () => {
  if (rt) {
    await rt.orch.idle(20_000).catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  cleanupDirs();
});

function writer(files: (i: number) => Record<string, string>, opts: { canFork?: boolean; forkReportsId?: (o: never) => string } = {}) {
  let n = 0;
  return new FakeAgentRunner({
    stepDelayMs: 1,
    canFork: opts.canFork,
    forkReportsId: opts.forkReportsId as never,
    script: (ctx): FakeStep[] => {
      const i = ++n;
      return [{ type: 'exec', fn: () => Object.entries(files(i)).forEach(([f, t]) => fs.writeFileSync(path.join(ctx.opts.cwd, f), t)) }];
    },
  });
}

function setup(runner: FakeAgentRunner, root = makeGitRepo({ init: true })) {
  rt = makeRuntime(runner, { root, worktrees: true });
  const ops = new TaskGitOps({ registry: rt.registry, store: rt.store, orchestrator: rt.orch, worktrees: rt.worktrees, bus: rt.bus, home: rt.home });
  return { r: rt, ops, root };
}

async function reviewTask(r: Runtime, title = 'Work'): Promise<string> {
  const rid = activeRequest(r.svc);
  const tid = r.svc.createTask('user', { request: rid, title, plan_first: false }).frontmatter.id;
  r.svc.taskEvent('user', tid, { type: 'start' });
  r.orch.enqueue(r.pid, tid, 'implementer');
  await waitFor(() => r.svc.getTask(tid).frontmatter.status === 'review', 'review', 20_000);
  await r.orch.idle(20_000);
  await r.svc.committer.flush();
  return tid;
}

describe('#1 checked aborts', () => {
  it('a pre-commit hook that edits a squashed file and fails: reset --merge cannot run safely → 409 abort_failed, SQUASH_MSG and the pending op kept, the hook edit not destroyed', async () => {
    const { r, ops, root } = setup(writer(() => ({ 'feature.txt': 'feature\n' })));
    const tid = await reviewTask(r);
    const hook = path.join(r.svc.gitDir!, 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\necho "hook edit" >> feature.txt\nexit 1\n', { mode: 0o755 });
    const e = await ops.merge(r.pid, tid).catch((x) => x);
    expect(e).toMatchObject({ code: 'abort_failed', status: 409 });
    expect(e.message).toMatch(/git reset --merge/);
    expect(e.message).toMatch(/git stash/);
    expect(fs.existsSync(path.join(r.svc.gitDir!, 'SQUASH_MSG'))).toBe(true);
    expect(fs.readFileSync(path.join(root, 'feature.txt'), 'utf8')).toContain('hook edit');
    expect(r.store.pendingOps(r.pid).filter((o) => o.kind === 'merge').map((o) => o.proposal)).toEqual([tid]);
    expect(r.svc.repoState().state).toBe('mid_op');
    expect(r.svc.getTask(tid).frontmatter.status).toBe('review');
  });
});

describe('#8 / #12 reconciliation', () => {
  it('an interrupted squash (HEAD == headBefore, SQUASH_MSG) is cleaned with a checked reset --merge; a failing reset raises needs-you error', async () => {
    const { r, ops, root } = setup(writer((i) => ({ [`f${i}.txt`]: `x${i}\n` })));
    const t1 = await reviewTask(r, 'One');
    const head = gitIn(root, 'rev-parse', 'HEAD');
    r.store.addPendingOp(r.pid, 'merge', t1, { strategy: 'squash', branchSha: 'x', target: 'main', headBefore: head });
    gitIn(root, 'merge', '--squash', r.svc.getTask(t1).frontmatter.branch!);
    expect(fs.existsSync(path.join(r.svc.gitDir!, 'SQUASH_MSG'))).toBe(true);
    expect(await ops.reconcile()).toEqual({ merged: [], dropped: [t1] });
    expect(fs.existsSync(path.join(r.svc.gitDir!, 'SQUASH_MSG'))).toBe(false);
    expect(gitIn(root, 'status', '--porcelain', '--untracked-files=no')).toBe('');
    // failure: the squashed file was edited afterwards → reset --merge refuses → needs-you error
    r.store.addPendingOp(r.pid, 'merge', t1, { strategy: 'squash', branchSha: 'x', target: 'main', headBefore: head });
    gitIn(root, 'merge', '--squash', r.svc.getTask(t1).frontmatter.branch!);
    fs.appendFileSync(path.join(root, 'f1.txt'), 'my edit\n');
    await ops.reconcile();
    const flag = r.store.openNeedsYou(r.pid).find((n) => n.entityId === t1 && n.reason === 'error')!;
    expect(flag.detail).toMatch(/git reset --merge/);
    expect(fs.readFileSync(path.join(root, 'f1.txt'), 'utf8')).toContain('my edit');
  });

  it('the trailer grep is anchored: "Specboard-Task: TASK-0010" does not count as TASK-001', async () => {
    const { r, ops, root } = setup(writer(() => ({ 'a.txt': 'a\n' })));
    const tid = await reviewTask(r);
    expect(tid).toBe('TASK-001');
    const head = gitIn(root, 'rev-parse', 'HEAD');
    r.store.addPendingOp(r.pid, 'merge', tid, { strategy: 'squash', branchSha: 'x', target: 'main', headBefore: head });
    fs.writeFileSync(path.join(root, 'other.txt'), 'o\n');
    gitIn(root, 'add', 'other.txt');
    gitIn(root, 'commit', '-q', '-m', 'TASK-0010: other', '-m', 'Specboard-Task: TASK-0010');
    expect(await ops.reconcile()).toEqual({ merged: [], dropped: [tid] });
    expect(r.svc.getTask(tid).frontmatter.status).toBe('review');
  });
});

describe('#2 fork semantics', () => {
  it('without runner.fork: forkSession: true on every launch until the SDK reports a new id; the source is never resumed plainly', async () => {
    let attempt = 0;
    const runner = writer((i) => ({ [`f${i}.txt`]: 'x\n' }), { canFork: false, forkReportsId: (() => (++attempt === 1 ? 'src-1' : 'forked-2')) as never });
    const { r } = setup(runner);
    const src: SessionSource = { list: async () => [{ sessionId: 'src-1', summary: 'S', lastModified: Date.now() - 3_600_000, cwd: 'C:/a' }], messages: async () => [] };
    const out = new OutsideSessions({ registry: r.registry, store: r.store, orchestrator: r.orch, home: r.home, source: src });
    const res = await out.continueAsTask(r.pid, 'src-1', { text: 'go' });
    await waitFor(() => r.svc.getTask(res.taskId).frontmatter.status === 'review', 'review 1', 20_000);
    await r.orch.idle(20_000);
    expect(runner.started[0]).toMatchObject({ resumeSessionId: 'src-1', forkSession: true });
    // the CLI reported the source id (no fork happened) → the next launch forks again
    expect(r.store.latestSessionFor(r.pid, res.taskId, { role: 'implementer' })!.forkSource).toBe('src-1');
    await r.orch.sendMessage(r.pid, res.taskId, 'again');
    await waitFor(() => runner.started.length === 2, 'launch 2');
    expect(runner.started[1]).toMatchObject({ resumeSessionId: 'src-1', forkSession: true });
    await waitFor(() => r.svc.getTask(res.taskId).frontmatter.status === 'review', 'review 2', 20_000);
    await r.orch.idle(20_000);
    // now forked: later launches resume the fork, never the source
    expect(r.store.latestSessionFor(r.pid, res.taskId, { role: 'implementer' })).toMatchObject({ forkSource: null, claudeSessionId: 'forked-2' });
    await r.orch.sendMessage(r.pid, res.taskId, 'third');
    await waitFor(() => runner.started.length === 3, 'launch 3');
    expect(runner.started[2]!.resumeSessionId).toBe('forked-2');
    expect(runner.started[2]!.forkSession).toBeUndefined();
  });

  it('with runner.fork: the new id is stored on the session row before the launch and reused on retry', async () => {
    const runner = writer(() => ({}));
    const { r } = setup(runner);
    const src: SessionSource = { list: async () => [{ sessionId: 'src-9', summary: 'S', lastModified: Date.now() - 30_000, cwd: 'C:/b' }], messages: async () => [] };
    const out = new OutsideSessions({ registry: r.registry, store: r.store, orchestrator: r.orch, home: r.home, source: src });
    const c = await out.continue(r.pid, 'src-9', { text: 'hi', fork: true });
    await waitFor(() => runner.started.length === 1, 'launch');
    const newId = runner.forks[0]!.newId;
    expect(runner.forks[0]).toMatchObject({ sessionId: 'src-9', dir: 'C:/b' });
    expect(runner.started[0]).toMatchObject({ resumeSessionId: newId });
    await r.orch.idle(20_000);
    await r.orch.sendMessage(r.pid, c.entityId, 'more');
    await waitFor(() => runner.started.length === 2, 'launch 2');
    expect(runner.started[1]!.resumeSessionId).not.toBe('src-9');
    expect(runner.forks).toHaveLength(1);
  });
});

describe('#3 op lock everywhere', () => {
  it('a queued launch waits while a git action holds the task and runs after release; messages, restart and retry-setup get busy', async () => {
    const runner = writer(() => ({ 'f.txt': 'x\n' }));
    const { r } = setup(runner);
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'Held', plan_first: false }).frontmatter.id;
    let release!: () => void;
    const held = r.orch.ops.run(r.pid, tid, 'merge', () => new Promise<void>((res) => (release = res)));
    r.svc.taskEvent('user', tid, { type: 'start' });
    r.orch.enqueue(r.pid, tid, 'implementer');
    await sleep(100);
    expect(runner.started).toHaveLength(0);
    expect(r.store.queue().map((q) => q.entityId)).toEqual([tid]);
    await expect(r.orch.sendMessage(r.pid, tid, 'hi')).rejects.toMatchObject({ code: 'busy' });
    expect(() => r.orch.restartSession(r.pid, tid)).toThrow(/busy/);
    expect(() => r.orch.retrySetup(r.pid, tid)).toThrow(/busy/);
    release();
    await held;
    await waitFor(() => runner.started.length === 1, 'launched after release');
  });
});

describe('#4 Clean up never loses files silently', () => {
  it('dirty and non-worktree items are listed with their paths and need a per-item force', async () => {
    const { r, ops } = setup(writer(() => ({ 'a.txt': 'a\n' })));
    const tid = await reviewTask(r);
    await r.orch.abandonTask(r.pid, tid);
    const wt = r.store.getWorktree(r.pid, tid)!.path;
    fs.writeFileSync(path.join(wt, 'precious.txt'), 'keep');
    const orphan = path.join(r.home, 'worktrees', r.pid, 'TASK-777');
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, 'notes.txt'), 'n');
    const list = await ops.staleWorktrees();
    expect(list.find((s) => s.entityId === tid)!.dirty).toEqual(['precious.txt']);
    expect(list.find((s) => s.entityId === 'TASK-777')!.dirty[0]).toMatch(/not a git worktree/);
    const res = await ops.cleanStale([{ projectId: r.pid, entityId: tid }, { projectId: r.pid, entityId: 'TASK-777' }]);
    expect(res.removed).toEqual([]);
    expect(res.failed.map((f) => f.entityId).sort()).toEqual(['TASK-777', tid].sort());
    expect(fs.existsSync(path.join(wt, 'precious.txt'))).toBe(true);
    expect(fs.existsSync(path.join(orphan, 'notes.txt'))).toBe(true);
    const forced = await ops.cleanStale([{ projectId: r.pid, entityId: tid, force: true }, { projectId: r.pid, entityId: 'TASK-777', force: true }]);
    expect(forced.removed.sort()).toEqual(['TASK-777', tid].sort());
    expect(fs.existsSync(wt)).toBe(false);
    expect(fs.existsSync(orphan)).toBe(false);
  });
});

describe('#5 PR poll fallback', () => {
  it('a tracked PR missing from the batched listing is read with gh pr view', async () => {
    const { r, ops, root } = setup(writer(() => ({ 'a.txt': 'a\n' })));
    const bare = tmpDir('sb-bare-');
    gitIn(bare, 'init', '-q', '--bare');
    gitIn(root, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
    gitIn(root, 'config', `url.${bare.replace(/\\/g, '/')}.pushInsteadOf`, 'https://github.com/acme/app.git');
    const state = path.join(tmpDir('sb-gh-'), 'state.json');
    fs.writeFileSync(state, JSON.stringify({ auth: true, prs: [] }));
    r.store.patchSettings({ gh_command: [process.execPath, FAKE_GH, state] });
    const tid = await reviewTask(r);
    await ops.openPr(r.pid, tid);
    const s = JSON.parse(fs.readFileSync(state, 'utf8'));
    s.prs[0] = { ...s.prs[0], state: 'MERGED', headRefOid: gitIn(root, 'rev-parse', r.svc.getTask(tid).frontmatter.branch!) };
    s.listOmit = [1];
    fs.writeFileSync(state, JSON.stringify(s));
    await ops.pollPrs();
    expect(r.svc.getTask(tid).frontmatter.status).toBe('done');
    const calls = JSON.parse(fs.readFileSync(state, 'utf8')).calls as { args: string[] }[];
    expect(calls.some((c) => c.args[0] === 'pr' && c.args[1] === 'view' && c.args[2] === '1')).toBe(true);
  });
});

describe('#6 rebase after the board flush', () => {
  it('re-resolves the target tip inside the serialized unit: a commit landing during the flush does not break the fast-forward', async () => {
    const root = makeGitRepo({ init: true });
    const cfg = path.join(root, 'board', 'config.yml');
    fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace(/merge_strategy: \w+/, 'merge_strategy: rebase'));
    gitIn(root, 'commit', '-q', '-am', 'rebase strategy');
    const { r, ops } = setup(writer(() => ({ 'r.txt': 'r\n' })), root);
    const tid = await reviewTask(r);
    const flush = r.svc.committer.flush.bind(r.svc.committer);
    let once = false;
    r.svc.committer.flush = async () => {
      if (once) return flush();
      once = true;
      fs.writeFileSync(path.join(root, 'late.txt'), 'late\n');
      gitIn(root, 'add', 'late.txt');
      gitIn(root, 'commit', '-q', '-m', 'landed during the flush');
      return flush();
    };
    const res = await ops.merge(r.pid, tid);
    expect(res.strategy).toBe('rebase');
    expect(fs.existsSync(path.join(root, 'late.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(root, 'r.txt'), 'utf8')).toBe('r\n');
    const log = gitIn(root, 'log', '--format=%s', 'HEAD').split('\n');
    // the task commit was rebased on top of the commit that landed during the flush
    expect(log.indexOf('TASK-001: Implemented the requested change.')).toBeLessThan(log.indexOf('landed during the flush'));
    expect(gitIn(root, 'rev-list', '--merges', 'HEAD')).toBe('');
  });
});

describe('#7 / #9 process control and ssh', () => {
  it('runCommand resolves soon after a timeout even when a grandchild keeps the pipes open', async () => {
    const script = "require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}); setInterval(()=>{},1000)";
    const t0 = Date.now();
    const r = await runCommand([process.execPath, '-e', script], { cwd: process.cwd(), timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(r.code).toBe(124);
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it('core.sshCommand is respected with BatchMode appended; GIT_SSH_COMMAND only when nothing is configured', () => {
    expect(sshSettings(null, {})).toEqual({ args: [], env: { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' } });
    expect(sshSettings('ssh -i ~/.ssh/work', {})).toEqual({ args: ['-c', 'core.sshCommand=ssh -i ~/.ssh/work -o BatchMode=yes'], env: {} });
    expect(sshSettings('ssh -o BatchMode=yes -i k', {}).args).toEqual(['-c', 'core.sshCommand=ssh -o BatchMode=yes -i k']);
    expect(sshSettings('ssh -i k', { GIT_SSH_COMMAND: 'plink -batch' })).toEqual({ args: [], env: { GIT_SSH_COMMAND: 'plink -batch' } });
  });
});

describe('#10 revert --3way uses the index line', () => {
  it('a hunk whose context changed since still reverts through the 3-way fallback', async () => {
    const root = makeGitRepo();
    const lines = (o: Record<number, string> = {}) => Array.from({ length: 10 }, (_, i) => o[i] ?? `l${i}`).join('\n') + '\n';
    fs.writeFileSync(path.join(root, 'f.txt'), lines());
    gitIn(root, 'add', 'f.txt');
    gitIn(root, 'commit', '-q', '-m', 'base');
    const base = gitIn(root, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(root, 'f.txt'), lines({ 2: 'CHANGED' }));
    gitIn(root, 'commit', '-q', '-am', 'c1');
    const c1 = gitIn(root, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(root, 'f.txt'), lines({ 2: 'CHANGED', 5: 'ALSO' }));
    gitIn(root, 'commit', '-q', '-am', 'c2');
    const [f] = await diffFiles(root, base, c1);
    expect(hunkPatch(f!, 0)).toMatch(/^diff --git a\/f\.txt b\/f\.txt\nindex [0-9a-f]+\.\.[0-9a-f]+ 100644\n/);
    const res = await applyRevert(root, f!, base, 0);
    expect(res).toEqual({ ok: true });
    const text = fs.readFileSync(path.join(root, 'f.txt'), 'utf8');
    expect(text).toContain('l2\n');
    expect(text).toContain('ALSO\n');
  });
});

describe('#13 Continue guard', () => {
  it('two concurrent Continue calls for one session create one adopted session', async () => {
    const runner = writer(() => ({}));
    const { r } = setup(runner);
    const src: SessionSource = {
      list: async () => (await sleep(30), [{ sessionId: 'dup', summary: 'S', lastModified: Date.now() - 3_600_000 }]),
      messages: async () => [],
    };
    const out = new OutsideSessions({ registry: r.registry, store: r.store, orchestrator: r.orch, home: r.home, source: src });
    const [a, b] = await Promise.allSettled([out.continue(r.pid, 'dup', { text: 'one' }), out.continue(r.pid, 'dup', { text: 'two' })]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    const rej = (a.status === 'rejected' ? a : b) as PromiseRejectedResult;
    expect(rej.reason).toMatchObject({ code: 'busy' });
    expect(new Set(r.store.adoptedSessions(r.pid).map((s) => s.entityId)).size).toBe(1);
  });
});
