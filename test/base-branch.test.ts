// A repo whose default branch is "master" must work just like one on "main".
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, type Db } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { EventBus } from '../src/core/bus.js';
import { ProjectRegistry } from '../src/core/registry.js';
import { detectGitBranch, initProject } from '../src/init/init.js';
import { cleanupDirs, gitIn, makeGitRepo, tmpDir } from './helpers.js';

let db: Db | null = null;
afterEach(() => {
  db?.close();
  db = null;
  cleanupDirs();
});

function registry(): ProjectRegistry {
  db = openDb(':memory:');
  return new ProjectRegistry(new Store(db), new EventBus(), { commitDelayMs: 0, watch: false });
}

const baseIn = (root: string) => /base_branch:\s*(\S+)/.exec(fs.readFileSync(path.join(root, 'board', 'config.yml'), 'utf8'))![1];

describe('base branch: main or master', () => {
  it('adopts "master" when config says "main" but the repo has no main branch', async () => {
    const root = makeGitRepo({ init: true }); // config base_branch: main
    gitIn(root, 'branch', '-m', 'main', 'master');
    const reg = registry();
    const svc = reg.get(reg.add(root).id);
    expect(svc.config().base_branch).toBe('master');
    expect(svc.repoState().state).toBe('ok');
    expect(baseIn(root)).toBe('master');
    // the board is writable: creating a request works and is committed on master
    svc.createRequest('user', { text: 'works on master' });
    await svc.committer.flush();
    expect(gitIn(root, 'log', '-1', '--format=%s', 'master')).toMatch(/^board:/);
  });

  it('adopts "main" when config says "master" but the repo has no master branch', () => {
    const root = makeGitRepo();
    initProject(root, { name: 'M', baseBranch: 'master' });
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-q', '-m', 'init');
    const reg = registry();
    expect(reg.get(reg.add(root).id).config().base_branch).toBe('main');
  });

  it('never changes a configured base that exists, and never adopts a feature branch', () => {
    const root = makeGitRepo({ init: true });
    gitIn(root, 'checkout', '-q', '-b', 'master'); // both exist; on master, base main exists
    const reg = registry();
    const svc = reg.get(reg.add(root).id);
    expect(svc.config().base_branch).toBe('main');
    expect(svc.repoState().state).toBe('off_base');

    const root2 = makeGitRepo({ init: true });
    gitIn(root2, 'branch', '-m', 'main', 'feature-x');
    const svc2 = reg.get(reg.add(root2).id);
    expect(svc2.config().base_branch).toBe('main');
    expect(svc2.repoState().state).toBe('off_base');
  });

  it('init detects "master" as the base branch', () => {
    const root = tmpDir('sb-master-');
    gitIn(root, 'init', '-q', '-b', 'master');
    expect(detectGitBranch(root)).toBe('master');
    initProject(root, { name: 'X' });
    expect(baseIn(root)).toBe('master');
  });
});
