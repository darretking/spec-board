import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { git, resolveGitDir } from '../src/git/git.js';
import { cleanupDirs, gitIn, makeGitRepo, sleep, tmpDir } from './helpers.js';

afterEach(() => cleanupDirs());

describe('repoStateSync', () => {
  it('reports ok on the base branch', () => {
    const root = makeGitRepo();
    expect(git.repoStateSync(root, 'main')).toEqual({ state: 'ok', branch: 'main' });
  });

  it('reports off_base on another branch and on a detached HEAD', () => {
    const root = makeGitRepo();
    gitIn(root, 'checkout', '-q', '-b', 'feature/x');
    expect(git.repoStateSync(root, 'main')).toEqual({ state: 'off_base', branch: 'feature/x' });
    gitIn(root, 'checkout', '-q', '--detach');
    expect(git.repoStateSync(root, 'main')).toEqual({ state: 'off_base', branch: null });
  });

  it('reports mid_op when a merge/rebase/cherry-pick/revert marker exists', () => {
    const root = makeGitRepo();
    const gd = path.join(root, '.git');
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
      fs.writeFileSync(path.join(gd, marker), '0000000000000000000000000000000000000000\n');
      expect(git.repoStateSync(root, 'main')).toEqual({ state: 'mid_op', branch: 'main' });
      fs.rmSync(path.join(gd, marker));
    }
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      fs.mkdirSync(path.join(gd, dir));
      expect(git.repoStateSync(root, 'main').state).toBe('mid_op');
      fs.rmSync(path.join(gd, dir), { recursive: true });
    }
    expect(git.repoStateSync(root, 'main').state).toBe('ok');
  });

  it('reports not_repo for a plain folder', () => {
    const root = tmpDir();
    expect(git.repoStateSync(root, 'main')).toEqual({ state: 'not_repo', branch: null });
    expect(resolveGitDir(root)).toBeNull();
  });

  it('resolves a worktree .git file to its git dir', () => {
    const root = makeGitRepo();
    const wt = path.join(tmpDir('sb-wt-'), 'wt');
    gitIn(root, 'worktree', 'add', '-q', '-b', 'specboard/TASK-001', wt);
    expect(fs.statSync(path.join(wt, '.git')).isFile()).toBe(true);
    const gd = resolveGitDir(wt)!;
    expect(gd).not.toBeNull();
    expect(fs.existsSync(path.join(gd, 'HEAD'))).toBe(true);
    expect(path.resolve(gd).toLowerCase()).toBe(path.resolve(git.gitDirSync(wt)!).toLowerCase());
    expect(git.repoStateSync(wt, 'specboard/TASK-001')).toEqual({ state: 'ok', branch: 'specboard/TASK-001' });
    expect(git.repoStateSync(wt, 'main')).toEqual({ state: 'off_base', branch: 'specboard/TASK-001' });
    fs.writeFileSync(path.join(gd, 'MERGE_HEAD'), 'x\n');
    expect(git.repoStateSync(wt, 'specboard/TASK-001').state).toBe('mid_op');
    // the main checkout is unaffected
    expect(git.repoStateSync(root, 'main').state).toBe('ok');
    fs.rmSync(path.join(gd, 'MERGE_HEAD'));
    gitIn(root, 'worktree', 'remove', '--force', wt);
  });
});

describe('write queue', () => {
  it('serializes queued units per repository root', async () => {
    const root = makeGitRepo();
    const log: string[] = [];
    const unit = (name: string, ms: number) => async () => {
      log.push(`${name}:start`);
      await sleep(ms);
      log.push(`${name}:end`);
      return name;
    };
    const results = await Promise.all([git.serial(root, unit('a', 40)), git.serial(root, unit('b', 5)), git.serial(root, unit('c', 0))]);
    expect(results).toEqual(['a', 'b', 'c']);
    expect(log).toEqual(['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
  });

  it('keeps going after a failed command and runs concurrent writes without index.lock clashes', async () => {
    const root = makeGitRepo();
    const bad = git.write(root, ['checkout', 'no-such-branch']);
    const writes = Array.from({ length: 6 }, (_, i) => git.write(root, ['commit', '-q', '--allow-empty', '-m', `c${i}`]));
    await expect(bad).rejects.toThrow(/git checkout/);
    await Promise.all(writes);
    const subjects = gitIn(root, 'log', '--format=%s').split('\n');
    expect(subjects.slice(0, 6)).toEqual(['c5', 'c4', 'c3', 'c2', 'c1', 'c0']);
    const soft = await git.write(root, ['checkout', 'nope'], { allowFail: true });
    expect(soft.code).not.toBe(0);
  });

  it('currentBranchSync and isRepoSync', () => {
    const root = makeGitRepo();
    expect(git.isRepoSync(root)).toBe(true);
    expect(git.currentBranchSync(root)).toBe('main');
    expect(git.isRepoSync(tmpDir())).toBe(false);
  });
});
