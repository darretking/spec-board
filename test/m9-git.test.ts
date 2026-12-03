// M9 (A1, A2, A4, A5; R9-2 … R9-7, R9-11) with real git and the fake runner: the Changes diff
// (rename/binary/delete), hunk and whole-file Revert as recorded turns, stale/dirty/busy refusals,
// Merge with squash / merge / rebase, merge-block, the dirty-checkout rule, conflicts that abort
// cleanly, Resolve with agent, the user merging a subtask into its lead, the op lock, undo after a
// moved HEAD, startup reconciliation, open in editor/terminal and cleanup.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAgentRunner, type FakeStep, type FakeTurnContext } from '../src/agent/fake.js';
import { TaskGitOps } from '../src/core/git-ops.js';
import { parseDiff, quoteGitPath, unquoteGitPath, blockedPaths } from '../src/git/changes.js';
import { activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';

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

type Work = Record<string, (cwd: string, ctx: FakeTurnContext) => void>;

function workRunner(work: Work) {
  return new FakeAgentRunner({
    stepDelayMs: 1,
    script: (ctx): FakeStep[] => {
      const m = /You are working on (TASK-\d+): (.*)\./.exec(ctx.opts.appendSystemPrompt);
      const fn = work[m?.[2] ?? ''];
      return [{ type: 'exec', fn: () => fn?.(ctx.opts.cwd, ctx) }, { type: 'text', text: 'Done.' }];
    },
  });
}

const BIG = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

function baseRepo(extra: (root: string) => void = () => undefined): string {
  const root = makeGitRepo({ init: true });
  fs.writeFileSync(path.join(root, 'big.txt'), BIG);
  fs.writeFileSync(path.join(root, 'old-name.txt'), 'keep me\nsame content\nthree\n');
  fs.writeFileSync(path.join(root, 'gone.txt'), 'bye\n');
  fs.writeFileSync(path.join(root, 'img.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
  extra(root);
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-q', '-m', 'fixtures');
  return root;
}

function setup(work: Work, root = baseRepo()) {
  rt = makeRuntime(workRunner(work), { root, worktrees: true, maxAgents: 3 });
  const spawned: { argv: string[]; cwd: string }[] = [];
  const ops = new TaskGitOps({ registry: rt.registry, store: rt.store, orchestrator: rt.orch, worktrees: rt.worktrees, bus: rt.bus, home: rt.home, spawn: async (argv, o) => void spawned.push({ argv, cwd: o.cwd }) });
  return { r: rt, ops, root, spawned };
}

async function reviewTask(r: Runtime, title: string, extra: Record<string, unknown> = {}): Promise<string> {
  const rid = activeRequest(r.svc);
  const tid = r.svc.createTask('user', { request: rid, title, plan_first: false, ...extra }).frontmatter.id;
  expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
  r.orch.enqueue(r.pid, tid, 'implementer');
  await waitFor(() => r.svc.getTask(tid).frontmatter.status === 'review', `${tid} in review`, 20_000);
  await r.orch.idle(20_000);
  await r.svc.committer.flush();
  return tid;
}

const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;
const wtOf = (r: Runtime, id: string) => r.store.getWorktree(r.pid, id)!.path;

describe('A1 Changes', () => {
  it('diff shape: modified, added, deleted, renamed and binary files; large files collapsed; spec/board flagged', async () => {
    const { r, ops } = setup({
      'Many changes': (cwd) => {
        fs.writeFileSync(path.join(cwd, 'big.txt'), BIG.replace('line 2\n', 'line two\n'));
        fs.writeFileSync(path.join(cwd, 'new.txt'), 'hello\r\nworld\r\n');
        fs.rmSync(path.join(cwd, 'gone.txt'));
        fs.renameSync(path.join(cwd, 'old-name.txt'), path.join(cwd, 'new-name.txt'));
        fs.writeFileSync(path.join(cwd, 'img.bin'), Buffer.from([0, 9, 9, 9, 0, 1]));
        fs.writeFileSync(path.join(cwd, 'huge.txt'), Array.from({ length: 5200 }, (_, i) => `x${i}`).join('\n') + '\n');
      },
    });
    const tid = await reviewTask(r, 'Many changes');
    const v = await ops.changes(r.pid, tid);
    expect(v).toMatchObject({ base: 'main', source: 'worktree', worktree: true });
    expect(v.head).toBe(gitIn(r.svc.root, 'rev-parse', r.svc.getTask(tid).frontmatter.branch!));
    const by = Object.fromEntries(v.files.map((f) => [f.path, f]));
    expect(by['big.txt']).toMatchObject({ change: 'modified', additions: 1, deletions: 1, binary: false, blocked: false });
    expect(by['big.txt']!.hunks[0]!.lines.filter((l) => l.t !== ' ').map((l) => `${l.t}${l.text}`)).toEqual(['-line 2', '+line two']);
    expect(by['new.txt']).toMatchObject({ change: 'added', additions: 2 });
    expect(by['new.txt']!.hunks[0]!.lines.map((l) => l.text)).toEqual(['hello', 'world']); // LF-normalized for display
    expect(by['gone.txt']).toMatchObject({ change: 'deleted', deletions: 1 });
    expect(by['new-name.txt']).toMatchObject({ change: 'renamed', oldPath: 'old-name.txt' });
    expect(by['img.bin']).toMatchObject({ change: 'modified', binary: true, wholeFileOnly: true, hunks: [] });
    expect(by['huge.txt']).toMatchObject({ large: true, hunks: [] });
    const expanded = await ops.changes(r.pid, tid, { expand: ['huge.txt'] });
    expect(expanded.files.find((f) => f.path === 'huge.txt')!.hunks.length).toBeGreaterThan(0);
  });

  it('parser helpers: quoted paths and the merge-block prefix', () => {
    expect(unquoteGitPath('"a\\tb\\"c"')).toBe('a\tb"c');
    expect(quoteGitPath('a\tb')).toBe('"a\\tb"');
    expect(quoteGitPath('plain name.txt')).toBe('plain name.txt');
    expect(blockedPaths(['Spec/x.md', 'sub/spec/y.md', 'src/a.ts', 'sub/BOARD/t.md'], 'sub/')).toEqual(['sub/spec/y.md', 'sub/BOARD/t.md']);
    const raw = 'diff --git a/x y.txt b/x y.txt\nindex 1..2 100644\n--- a/x y.txt\n+++ b/x y.txt\n@@ -1 +1 @@\n-a\n+b\n';
    expect(parseDiff(raw)[0]!.view).toMatchObject({ path: 'x y.txt', change: 'modified', additions: 1, deletions: 1 });
  });
});

describe('A1 Revert (R9-6)', () => {
  it('reverting one hunk makes a reversing commit recorded as a turn; Undo turn takes it back; whole-file revert of a binary', async () => {
    const { r, ops } = setup({
      'Two hunks': (cwd) => {
        fs.writeFileSync(path.join(cwd, 'big.txt'), BIG.replace('line 1\n', 'LINE ONE\n').replace('line 50\n', 'LINE FIFTY\n'));
        fs.writeFileSync(path.join(cwd, 'img.bin'), Buffer.from([0, 7, 7]));
      },
    });
    const tid = await reviewTask(r, 'Two hunks');
    const wt = wtOf(r, tid);
    let v = await ops.changes(r.pid, tid);
    const big = v.files.find((f) => f.path === 'big.txt')!;
    expect(big.hunks).toHaveLength(2);
    const res = await ops.revert(r.pid, tid, { path: 'big.txt', hunkIndex: 0, headSha: v.head! });
    expect(gitIn(wt, 'log', '-1', '--format=%s')).toBe(`${tid}: revert big.txt hunk 1`);
    const text = fs.readFileSync(path.join(wt, 'big.txt'), 'utf8');
    expect(text).toContain('line 1\n');
    expect(text).toContain('LINE FIFTY\n');
    const turn = r.store.getTurn(res.turnId)!;
    expect(turn).toMatchObject({ kind: 'revert', status: 'done', commitAfter: res.commit, commitBefore: v.head });
    // stale headSha → 409
    await expect(ops.revert(r.pid, tid, { path: 'big.txt', hunkIndex: 0, headSha: v.head! })).rejects.toMatchObject({ code: 'stale' });
    // binary: hunks refused, whole file reverts it to the merge base
    v = await ops.changes(r.pid, tid);
    await expect(ops.revert(r.pid, tid, { path: 'img.bin', hunkIndex: 0, headSha: v.head! })).rejects.toMatchObject({ code: 'invalid' });
    await ops.revert(r.pid, tid, { path: 'img.bin', hunkIndex: null, headSha: v.head! });
    expect([...fs.readFileSync(path.join(wt, 'img.bin'))]).toEqual([0, 1, 2, 3, 0, 255]);
    // Undo turn undoes the last revert (the binary one) without touching the conversation
    const u = await r.orch.undoTurn(r.pid, tid);
    expect(u.rewind).toBe('none');
    expect([...fs.readFileSync(path.join(wt, 'img.bin'))]).toEqual([0, 7, 7]);
    expect(r.store.getTurn(u.turnId)!.status).toBe('undone');
  });

  it('refuses while the worktree is dirty, while the agent runs, and when the worktree is gone', async () => {
    const { r, ops } = setup({ 'Edit big': (cwd) => fs.writeFileSync(path.join(cwd, 'big.txt'), BIG.replace('line 3\n', 'three\n')) });
    const tid = await reviewTask(r, 'Edit big');
    const v = await ops.changes(r.pid, tid);
    fs.writeFileSync(path.join(wtOf(r, tid), 'scratch.txt'), 'x');
    await expect(ops.revert(r.pid, tid, { path: 'big.txt', hunkIndex: 0, headSha: v.head! })).rejects.toMatchObject({ code: 'dirty_worktree' });
    fs.rmSync(path.join(wtOf(r, tid), 'scratch.txt'));
    r.store.enqueue(r.pid, tid, 'implementer', 'resume');
    await expect(ops.revert(r.pid, tid, { path: 'big.txt', hunkIndex: 0, headSha: v.head! })).rejects.toMatchObject({ code: 'busy' });
    r.store.dequeue(r.pid, tid);
    // The queued entry may already have been launched (the git-ref watch re-pumps the queue):
    // stop whatever it started before removing the worktree, or the fake agent races the removal.
    await r.orch.stop(r.pid, tid);
    await r.orch.idle(15_000);
    await r.worktrees!.removeWorktree(r.svc, tid);
    await expect(ops.revert(r.pid, tid, { path: 'big.txt', hunkIndex: 0, headSha: v.head! })).rejects.toMatchObject({ code: 'no_worktree' });
    // the diff still comes from the branch
    expect((await ops.changes(r.pid, tid)).source).toBe('branch');
  });
});

describe('A2 Merge', () => {
  it('squash: one commit with the Specboard-Task trailer, task done, request done, worktree removed, merged branch deleted', async () => {
    const { r, ops, root } = setup({ 'Squash me': (cwd) => fs.writeFileSync(path.join(cwd, 'feature.txt'), 'feature\n') });
    const tid = await reviewTask(r, 'Squash me');
    const branch = r.svc.getTask(tid).frontmatter.branch!;
    const res = await ops.merge(r.pid, tid);
    expect(res).toMatchObject({ ok: true, strategy: 'squash', target: 'main' });
    expect(gitIn(root, 'log', '-1', '--format=%B', res.commit)).toMatch(new RegExp(`^${tid}: Squash me[\\s\\S]*Specboard-Task: ${tid}`));
    expect(gitIn(root, 'rev-list', '--parents', '-n', '1', res.commit).split(' ')).toHaveLength(2); // not a merge commit
    expect(fs.readFileSync(path.join(root, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(status(r, tid)).toBe('done');
    expect(r.svc.getRequest(r.svc.getTask(tid).frontmatter.parent).frontmatter.status).toBe('done');
    expect(r.store.getWorktree(r.pid, tid)).toBeUndefined();
    expect(gitIn(root, 'branch', '--list', branch)).toBe('');
    expect(fs.existsSync(path.join(r.svc.gitDir!, 'SQUASH_MSG'))).toBe(false);
    expect(r.store.pendingOps(r.pid)).toEqual([]);
  });

  it('a task that changed no files: Merge finishes it as done without a commit (no "nothing to commit" failure)', async () => {
    const { r, ops, root } = setup({ 'Check only': () => undefined });
    const tid = await reviewTask(r, 'Check only');
    const before = gitIn(root, 'rev-parse', 'HEAD');
    const res = await ops.merge(r.pid, tid);
    expect(res).toMatchObject({ ok: true, strategy: 'squash', target: 'main' });
    expect(status(r, tid)).toBe('done');
    await r.svc.committer.flush();
    // no squash commit: only board commits may follow the old HEAD
    expect(gitIn(root, 'log', '--format=%s', `${before}..HEAD`).split('\n').filter((s) => s && !s.startsWith('board:'))).toEqual([]);
    expect(fs.existsSync(path.join(r.svc.gitDir!, 'SQUASH_MSG'))).toBe(false);
    expect(r.store.pendingOps(r.pid)).toEqual([]);
  });

  it('merge strategy: a --no-ff merge commit; rebase: linear history and the task branch is never rewritten', async () => {
    const root = baseRepo((rt0) => fs.writeFileSync(path.join(rt0, 'board', 'config.yml'), fs.readFileSync(path.join(rt0, 'board', 'config.yml'), 'utf8').replace(/merge_strategy: \w+/, 'merge_strategy: merge')));
    const { r, ops } = setup({ 'Merge me': (cwd) => fs.writeFileSync(path.join(cwd, 'm.txt'), 'm\n') }, root);
    const tid = await reviewTask(r, 'Merge me');
    const res = await ops.merge(r.pid, tid);
    expect(res.strategy).toBe('merge');
    expect(gitIn(root, 'rev-list', '--parents', '-n', '1', res.commit).split(' ')).toHaveLength(3);
    expect(gitIn(root, 'log', '-1', '--format=%B', res.commit)).toContain(`Specboard-Task: ${tid}`);
    expect(status(r, tid)).toBe('done');
  });

  it('rebase: rebases a detached copy, fast-forwards the checkout; refuses a branch with merge commits', async () => {
    const root = baseRepo((rt0) => fs.writeFileSync(path.join(rt0, 'board', 'config.yml'), fs.readFileSync(path.join(rt0, 'board', 'config.yml'), 'utf8').replace(/merge_strategy: \w+/, 'merge_strategy: rebase')));
    const { r, ops } = setup({ 'Rebase me': (cwd) => fs.writeFileSync(path.join(cwd, 'r.txt'), 'r\n') }, root);
    const tid = await reviewTask(r, 'Rebase me');
    const branch = r.svc.getTask(tid).frontmatter.branch!;
    const tipBefore = gitIn(root, 'rev-parse', branch);
    // main moves on so the rebase is not a no-op
    fs.writeFileSync(path.join(root, 'other.txt'), 'o\n');
    gitIn(root, 'add', 'other.txt');
    gitIn(root, 'commit', '-q', '-m', 'main moves');
    const res = await ops.merge(r.pid, tid);
    expect(res.strategy).toBe('rebase');
    expect(gitIn(root, 'rev-list', '--merges', '-n', '1', 'HEAD')).toBe('');
    expect(gitIn(root, 'log', '-1', '--format=%s', res.commit)).toMatch(new RegExp(`^${tid}:`));
    expect(res.commit).not.toBe(tipBefore);
    // R9-4: the task branch was not rewritten: main got rebased copies, the original tip is not on main
    expect(() => gitIn(root, 'merge-base', '--is-ancestor', tipBefore, 'main')).toThrow();
    expect(gitIn(root, 'branch', '--list', branch)).toBe(''); // its tip was the merged sha → deleted
    expect(status(r, tid)).toBe('done');
    // a branch with merge commits is refused for rebase
    const t2 = await reviewTask(r, 'Rebase me');
    const wt2 = wtOf(r, t2);
    gitIn(wt2, 'merge', '--no-ff', '-q', '-m', 'merge main', 'main');
    await expect(ops.merge(r.pid, t2)).rejects.toMatchObject({ code: 'rebase_has_merges' });
  });

  it('merge-block: a branch that changes spec/ is refused with the paths (409 merge_blocked)', async () => {
    const { r, ops } = setup({ 'Touch spec': (cwd) => fs.writeFileSync(path.join(cwd, 'spec', 'overview.md'), '# hacked\n') });
    const tid = await reviewTask(r, 'Touch spec');
    await expect(ops.merge(r.pid, tid)).rejects.toMatchObject({ code: 'merge_blocked', extra: { paths: ['spec/overview.md'] } });
    expect(status(r, tid)).toBe('review');
    expect((await ops.changes(r.pid, tid)).files.find((f) => f.path === 'spec/overview.md')!.blocked).toBe(true);
  });

  it('dirty-checkout rule: overlapping local edits, untracked files at merged paths and staged changes are refused; unrelated dirty files are allowed', async () => {
    const { r, ops, root } = setup({ 'Edit readme': (cwd) => {
      fs.writeFileSync(path.join(cwd, 'README.md'), '# changed\n');
      fs.writeFileSync(path.join(cwd, 'created.txt'), 'new\n');
    } });
    const tid = await reviewTask(r, 'Edit readme');
    fs.writeFileSync(path.join(root, 'README.md'), '# my local edit\n');
    const e1 = await ops.merge(r.pid, tid).catch((e) => e);
    expect(e1).toMatchObject({ code: 'checkout_conflict' });
    expect((e1.extra.paths as { path: string; why: string }[]).map((p) => p.path)).toEqual(['README.md']);
    gitIn(root, 'checkout', '--', 'README.md');
    fs.writeFileSync(path.join(root, 'created.txt'), 'mine\n');
    const e2 = await ops.merge(r.pid, tid).catch((e) => e);
    expect(e2).toMatchObject({ code: 'checkout_conflict' });
    expect(e2.extra.paths[0]).toMatchObject({ path: 'created.txt', why: 'untracked file in your checkout' });
    fs.rmSync(path.join(root, 'created.txt'));
    fs.writeFileSync(path.join(root, 'unrelated.txt'), 'scratch\n');
    gitIn(root, 'add', 'unrelated.txt');
    await expect(ops.merge(r.pid, tid)).rejects.toMatchObject({ code: 'index_dirty' });
    gitIn(root, 'reset', '-q', '--', 'unrelated.txt');
    const res = await ops.merge(r.pid, tid);
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(path.join(root, 'unrelated.txt'), 'utf8')).toBe('scratch\n'); // preserved
    expect(gitIn(root, 'status', '--porcelain', '--', 'unrelated.txt')).toBe('?? unrelated.txt');
  });

  it('a conflict aborts cleanly; Resolve with agent merges main into the branch, the agent resolves it, then Merge succeeds', async () => {
    const { r, ops, root } = setup({
      Conflicting: (cwd, ctx) => {
        if (ctx.inputs.join('\n').includes('resolve the conflicts')) fs.writeFileSync(path.join(cwd, 'README.md'), '# both\n');
        else fs.writeFileSync(path.join(cwd, 'README.md'), '# branch\n');
      },
    });
    const tid = await reviewTask(r, 'Conflicting');
    fs.writeFileSync(path.join(root, 'README.md'), '# main\n');
    gitIn(root, 'commit', '-q', '-am', 'main edits README');
    const head = gitIn(root, 'rev-parse', 'HEAD');
    const e = await ops.merge(r.pid, tid).catch((x) => x);
    expect(e).toMatchObject({ code: 'merge_conflict', extra: { files: ['README.md'] } });
    expect(gitIn(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(gitIn(root, 'status', '--porcelain', '--', 'README.md')).toBe('');
    expect(fs.existsSync(path.join(r.svc.gitDir!, 'SQUASH_MSG'))).toBe(false);
    expect(r.svc.repoState().state).toBe('ok');
    const rs = await ops.resolveWithAgent(r.pid, tid);
    expect(rs).toMatchObject({ conflicts: ['README.md'], started: true });
    await waitFor(() => status(r, tid) === 'review', 'resolved turn back in review', 20_000);
    await r.orch.idle(20_000);
    const wt = wtOf(r, tid);
    expect(gitIn(wt, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3); // the merge was concluded
    expect(r.store.subtaskMerges(r.pid, tid).find((m) => m.kind === 'base')!.mergeSha).toBeTruthy();
    await r.svc.committer.flush();
    const res = await ops.merge(r.pid, tid);
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(path.join(root, 'README.md'), 'utf8')).toBe('# both\n');
  });
});

describe('A2 subtask merge by the user (R2-15b)', () => {
  it('the user merges a finished subtask into its lead branch in the lead worktree', async () => {
    const root = baseRepo();
    const runner = new FakeAgentRunner({
      stepDelayMs: 1,
      script: (ctx): FakeStep[] => {
        const sys = ctx.opts.appendSystemPrompt;
        if (sys.includes('Lead mode')) {
          if (ctx.turn === 1 && !ctx.inputs.join().includes('Subtask')) return [{ type: 'call_tool', name: 'create_subtask', args: { title: 'Sub part', description: 'do it' } }];
          return [{ type: 'text', text: 'ok' }];
        }
        return [{ type: 'exec', fn: () => fs.writeFileSync(path.join(ctx.opts.cwd, 'sub.txt'), 'sub\n') }];
      },
    });
    rt = makeRuntime(runner, { root, worktrees: true, maxAgents: 3 });
    const r = rt;
    const ops = new TaskGitOps({ registry: r.registry, store: r.store, orchestrator: r.orch, worktrees: r.worktrees, bus: r.bus, home: r.home });
    const rid = activeRequest(r.svc);
    const lead = r.svc.createTask('user', { request: rid, title: 'Lead', plan_first: false, lead: true }).frontmatter.id;
    r.svc.taskEvent('user', lead, { type: 'start' });
    r.orch.enqueue(r.pid, lead, 'implementer');
    const sub = await waitFor(() => r.svc.repo.listTasks().find((t) => t.frontmatter.parent_task === lead)?.frontmatter.id, 'subtask');
    await waitFor(() => status(r, sub) === 'review', 'subtask in review', 20_000);
    // the lead is woken, does not merge, and stops with the unmerged subtask (R6-6)
    await waitFor(() => r.store.openNeedsYou(r.pid).some((n) => n.entityId === lead && n.reason === 'error'), 'lead waits for the merge', 20_000);
    await r.orch.idle(20_000);
    const leadBranch = r.svc.getTask(lead).frontmatter.branch!;
    const res = await ops.merge(r.pid, sub);
    expect(res).toMatchObject({ ok: true, target: leadBranch });
    expect(status(r, sub)).toBe('done');
    expect(gitIn(root, 'show', `${leadBranch}:sub.txt`)).toBe('sub');
    expect(fs.existsSync(path.join(r.home, 'worktrees', r.pid, sub))).toBe(false);
    expect(gitIn(root, 'branch', '--list', r.svc.getTask(sub).frontmatter.branch!)).not.toBe(''); // subtask branch kept
  });
});

describe('R9-3 op lock, R9-6 undo after a moved HEAD, reconciliation', () => {
  it('while an operation holds a task, undo / reply / start / merge get 409 busy', async () => {
    const { r, ops } = setup({ 'Locked': (cwd) => fs.writeFileSync(path.join(cwd, 'l.txt'), 'l\n') });
    const tid = await reviewTask(r, 'Locked');
    let release!: () => void;
    const held = r.orch.ops.run(r.pid, tid, 'merge', () => new Promise<void>((res) => (release = res)));
    await expect(r.orch.undoTurn(r.pid, tid)).rejects.toMatchObject({ code: 'busy' });
    await expect(r.orch.sendMessage(r.pid, tid, 'more')).rejects.toMatchObject({ code: 'busy' });
    await expect(ops.merge(r.pid, tid)).rejects.toMatchObject({ code: 'busy' });
    expect(() => r.orch.ops.assertFree(r.pid, tid)).toThrow(/busy/);
    release();
    await held;
    r.orch.ops.assertFree(r.pid, tid);
  });

  it('Undo turn refuses when HEAD moved past the last turn (409 head_moved)', async () => {
    const { r } = setup({ 'Moved': (cwd) => fs.writeFileSync(path.join(cwd, 'mv.txt'), 'x\n') });
    const tid = await reviewTask(r, 'Moved');
    const wt = wtOf(r, tid);
    fs.writeFileSync(path.join(wt, 'manual.txt'), 'by hand\n');
    gitIn(wt, 'add', 'manual.txt');
    gitIn(wt, 'commit', '-q', '-m', 'manual');
    await expect(r.orch.undoTurn(r.pid, tid)).rejects.toMatchObject({ code: 'head_moved' });
  });

  it('startup reconciliation: a merge whose trailer commit landed is marked merged; one that did not is dropped', async () => {
    const { r, ops, root } = setup({ 'Landed': (cwd) => fs.writeFileSync(path.join(cwd, 'landed.txt'), 'x\n'), 'Lost': (cwd) => fs.writeFileSync(path.join(cwd, 'lost.txt'), 'y\n') });
    const t1 = await reviewTask(r, 'Landed');
    const t2 = await reviewTask(r, 'Lost');
    const b1 = r.svc.getTask(t1).frontmatter.branch!;
    const headBefore = gitIn(root, 'rev-parse', 'HEAD');
    // simulate a crash right after the squash commit of t1 (before the board write)
    r.store.addPendingOp(r.pid, 'merge', t1, { strategy: 'squash', branchSha: gitIn(root, 'rev-parse', b1), target: 'main', headBefore });
    r.store.addPendingOp(r.pid, 'merge', t2, { strategy: 'squash', branchSha: 'x', target: 'main', headBefore });
    gitIn(root, 'merge', '--squash', b1);
    gitIn(root, 'commit', '-q', '-m', `${t1}: Landed`, '-m', `Specboard-Task: ${t1}`);
    const res = await ops.reconcile();
    expect(res).toEqual({ merged: [t1], dropped: [t2] });
    expect(status(r, t1)).toBe('done');
    expect(status(r, t2)).toBe('review');
    expect(r.store.pendingOps(r.pid)).toEqual([]);
  });
});

describe('A4 open in editor / terminal, A5 cleanup', () => {
  it('spawns the configured editor/terminal argv with {path} = the worktree; 409 without a worktree', async () => {
    const { r, ops, spawned } = setup({ 'Open me': (cwd) => fs.writeFileSync(path.join(cwd, 'o.txt'), 'o\n') });
    const tid = await reviewTask(r, 'Open me');
    r.store.patchSettings({ editor_command: ['code', '--new-window', '{path}'], terminal_command: ['wt', '-d', '{path}'] });
    const wt = wtOf(r, tid);
    await ops.open(r.pid, tid, 'editor');
    await ops.open(r.pid, tid, 'terminal');
    expect(spawned).toEqual([
      { argv: ['code', '--new-window', wt], cwd: wt },
      { argv: ['wt', '-d', wt], cwd: wt },
    ]);
    await r.worktrees!.removeWorktree(r.svc, tid);
    await expect(ops.open(r.pid, tid, 'editor')).rejects.toMatchObject({ code: 'no_worktree' });
  });

  it('abandoned task cleanup (dirty refused unless forced, branch deleted on request); Settings list of stale worktrees excludes .stale-* dirs', async () => {
    const { r, ops, root } = setup({ 'Abandon me': (cwd) => fs.writeFileSync(path.join(cwd, 'a.txt'), 'a\n'), 'Keep me': (cwd) => fs.writeFileSync(path.join(cwd, 'k.txt'), 'k\n') });
    const tid = await reviewTask(r, 'Abandon me');
    const keep = await reviewTask(r, 'Keep me');
    const branch = r.svc.getTask(tid).frontmatter.branch!;
    await expect(ops.cleanupTask(r.pid, tid, {})).rejects.toMatchObject({ code: 'invalid_transition' });
    await r.orch.abandonTask(r.pid, tid);
    fs.mkdirSync(path.join(r.home, 'worktrees', r.pid, 'TASK-999.stale-1'), { recursive: true });
    const stale = await ops.staleWorktrees();
    expect(stale.map((s) => s.entityId)).toContain(tid);
    expect(stale.map((s) => s.entityId)).not.toContain(keep);
    expect(stale.some((s) => s.entityId.includes('.stale-'))).toBe(false);
    expect(stale.find((s) => s.entityId === tid)!.size).toBeGreaterThan(0);
    fs.writeFileSync(path.join(wtOf(r, tid), 'dirty.txt'), 'd');
    await expect(ops.cleanupTask(r.pid, tid, { deleteBranch: true })).rejects.toMatchObject({ code: 'dirty_worktree' });
    const c = await ops.cleanupTask(r.pid, tid, { deleteBranch: true, force: true });
    expect(c).toEqual({ removedWorktree: true, deletedBranch: true });
    expect(gitIn(root, 'branch', '--list', branch)).toBe('');
    expect((await ops.staleWorktrees()).map((s) => s.entityId)).not.toContain(tid);
  });
});
