// User reports from a real project: (1) Add project with init never committed the spec/ scaffold,
// so Accept refused "spec/ has uncommitted changes"; (2) Specboard's bookkeeping commits ran the
// repository's git hooks (a post-commit hook deployed on every board commit).
// Init commits board/ and spec/ once; Accept self-heals a pristine untracked scaffold and refuses
// anything else with a clearer message; bookkeeping commits run with hooks off; Merge keeps them.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { EventBus } from '../src/core/bus.js';
import { ProjectRegistry } from '../src/core/registry.js';
import { ServiceError } from '../src/core/project-service.js';
import { TaskGitOps } from '../src/core/git-ops.js';
import { FakeAgentRunner, type FakeStep } from '../src/agent/fake.js';
import { INIT_COMMIT_MESSAGE, SCAFFOLD_COMMIT_MESSAGE, isPristineScaffold } from '../src/init/scaffold.js';
import { noHooksArgs } from '../src/git/git.js';
import { activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, makeService, proposedRequest, sleep, tmpDir, tmpHome, waitFor, type Runtime } from './helpers.js';

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c().catch(() => undefined);
  cleanupDirs();
});

/** A post-commit hook that appends the hook's cwd to `marker` (an absolute path). */
function installHook(root: string): string {
  const marker = path.join(tmpDir('sb-hook-'), 'marker.log');
  const hooks = path.join(root, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  const file = path.join(hooks, 'post-commit');
  fs.writeFileSync(file, `#!/bin/sh\npwd >> "${marker.replace(/\\/g, '/')}"\n`);
  fs.chmodSync(file, 0o755);
  return marker;
}
const hookRuns = (marker: string) => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).length : 0);

describe('init commits the scaffold', () => {
  it('registry.add with init makes one commit with exactly the created board/ and spec/ files; other staged work stays staged', async () => {
    const root = makeGitRepo(); // a plain repo on main with one commit
    fs.writeFileSync(path.join(root, 'mine.txt'), 'staged by the user\n');
    gitIn(root, 'add', 'mine.txt');
    const home = tmpHome();
    const db = openDb(path.join(home, 'specboard.db'));
    const registry = new ProjectRegistry(new Store(db), new EventBus(), { commitDelayMs: 0, watch: false });
    closers.push(async () => {
      registry.close();
      db.close();
    });
    registry.add(root, { init: true });
    expect(gitIn(root, 'log', '-1', '--format=%s')).toBe(INIT_COMMIT_MESSAGE);
    expect(gitIn(root, 'rev-list', '--count', 'HEAD')).toBe('2');
    const files = gitIn(root, 'show', '--name-only', '--format=', 'HEAD').split('\n');
    expect(files).toEqual(expect.arrayContaining(['board/config.yml', 'spec/index.md', 'spec/glossary.md', 'spec/changelog.md']));
    expect(files.every((f) => f.startsWith('board/') || f.startsWith('spec/') || f.startsWith('.specboard/') || f === '.worktreeinclude.example')).toBe(true);
    expect(files).not.toContain('mine.txt');
    expect(gitIn(root, 'status', '--porcelain', '--', 'spec', 'board')).toBe('');
    expect(gitIn(root, 'diff', '--cached', '--name-only')).toBe('mine.txt');
  });

  it('noHooksArgs points at an existing empty directory with forward slashes', () => {
    tmpHome();
    const [flag, value] = noHooksArgs();
    expect(flag).toBe('-c');
    const dir = value!.replace(/^core\.hooksPath=/, '');
    expect(dir).not.toContain('\\');
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('Accept and untracked spec files', () => {
  it('self-heals pristine untracked scaffold files: commits them, then accepts', async () => {
    const e = makeService();
    closers.push(() => e.close());
    // an older init that never committed its scaffold: glossary.md is untracked and pristine
    gitIn(e.root, 'rm', '-q', '--cached', 'spec/glossary.md');
    gitIn(e.root, 'commit', '-q', '-m', 'untrack');
    expect(gitIn(e.root, 'status', '--porcelain', '--', 'spec/glossary.md')).toBe('?? spec/glossary.md');
    expect(isPristineScaffold('spec/glossary.md', fs.readFileSync(path.join(e.root, 'spec', 'glossary.md'), 'utf8'), { name: e.svc.config().name, baseBranch: 'main' })).toBe(true);
    const { pid } = await proposedRequest(e.svc, [{ path: 'features/x.md', content: '# X\n' }]);
    const r = await e.svc.acceptProposal('user', pid);
    expect(r.commit).toBeTruthy();
    const log = gitIn(e.root, 'log', '-3', '--format=%s').split('\n');
    expect(log).toContain(SCAFFOLD_COMMIT_MESSAGE);
    expect(gitIn(e.root, 'status', '--porcelain', '--', 'spec')).toBe('');
    expect(e.svc.getProposal(pid).frontmatter.status).toBe('accepted');
  });

  it('a non-pristine untracked spec file still refuses, naming it and saying it looks like your own edit', async () => {
    const e = makeService();
    closers.push(() => e.close());
    fs.writeFileSync(path.join(e.root, 'spec', 'notes.md'), '# My notes\n');
    const { pid } = await proposedRequest(e.svc, [{ path: 'features/x.md', content: '# X\n' }]);
    let err: unknown;
    try {
      await e.svc.acceptProposal('user', pid);
    } catch (x) {
      err = x;
    }
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).code).toBe('spec_dirty');
    expect((err as ServiceError).message).toMatch(/spec\/notes\.md.*commit them in your repo \(they look like your own edits\)/is);
    expect(gitIn(e.root, 'log', '-1', '--format=%s')).not.toBe(SCAFFOLD_COMMIT_MESSAGE);
  });
});

describe('bookkeeping commits run without the repository hooks; Merge keeps them', () => {
  it('board commits, accept and commit-after-turn do not run post-commit; Merge does', async () => {
    const root = makeGitRepo({ init: true });
    const marker = installHook(root);
    // sanity: the hook works for a normal commit
    fs.writeFileSync(path.join(root, 'probe.txt'), 'x\n');
    gitIn(root, 'add', 'probe.txt');
    gitIn(root, 'commit', '-q', '-m', 'probe');
    expect(hookRuns(marker)).toBe(1);

    const runner = new FakeAgentRunner({
      stepDelayMs: 1,
      script: (ctx): FakeStep[] => [{ type: 'exec', fn: () => fs.writeFileSync(path.join(ctx.opts.cwd, 'feature.txt'), 'feature\n') }, { type: 'text', text: 'Done.' }],
    });
    const rt: Runtime = makeRuntime(runner, { root, worktrees: true });
    closers.push(async () => {
      await rt.orch.idle(20_000).catch(() => undefined);
      await rt.close();
      await sleep(20);
    });
    // board commit
    const rid = activeRequest(rt.svc);
    await rt.svc.committer.flush();
    expect(gitIn(root, 'log', '-1', '--format=%s')).toMatch(/^board:/);
    // accept (the spec commit)
    const { pid } = await proposedRequest(rt.svc, [{ path: 'features/y.md', content: '# Y\n' }]);
    await rt.svc.acceptProposal('user', pid);
    // commit-after-turn in the task worktree
    const tid = rt.svc.createTask('user', { request: rid, title: 'Feature', plan_first: false }).frontmatter.id;
    expect(rt.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
    rt.orch.enqueue(rt.pid, tid, 'implementer');
    await waitFor(() => rt.svc.getTask(tid).frontmatter.status === 'review', 'review', 20_000);
    await rt.orch.idle(20_000);
    await rt.svc.committer.flush();
    expect(hookRuns(marker)).toBe(1); // none of the bookkeeping commits ran it
    // the user's Merge keeps the repository's hooks
    const ops = new TaskGitOps({ registry: rt.registry, store: rt.store, orchestrator: rt.orch, worktrees: rt.worktrees!, bus: rt.bus, home: rt.home, spawn: async () => undefined });
    const res = await ops.merge(rt.pid, tid);
    expect(res).toMatchObject({ ok: true });
    expect(hookRuns(marker)).toBe(2);
  });
});
