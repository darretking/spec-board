import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { seedDemo } from '../src/cli/seed.js';
import { validateProject } from '../src/validate/validate.js';
import { BoardRepo } from '../src/model/repo.js';
import { cleanupDirs, gitIn, tmpDir } from './helpers.js';

afterEach(() => cleanupDirs());

describe('seedDemo', () => {
  it('creates a committed repo that validates with zero errors and matches the mockup data', () => {
    const root = path.join(tmpDir('sb-seed-'), 'dream-app');
    const res = seedDemo(root);
    expect(validateProject(root).filter((i) => i.severity === 'error')).toEqual([]);
    expect(gitIn(root, 'status', '--porcelain')).toBe('');
    expect(gitIn(root, 'branch', '--show-current')).toBe('main');

    const repo = new BoardRepo(root);
    expect(repo.readConfig().name).toBe('Dream App');
    expect(repo.listRequests().map((r) => r.frontmatter.id).sort()).toEqual(['REQ-011', 'REQ-012', 'REQ-013', 'REQ-014', 'REQ-015']);
    const tasks = repo.listTasks();
    const ids = tasks.map((t) => t.frontmatter.id).sort();
    expect(ids).toEqual(Array.from({ length: 13 }, (_, i) => `TASK-0${28 + i}`));
    const st = Object.fromEntries(tasks.map((t) => [t.frontmatter.id, t.frontmatter.status]));
    for (const id of ['TASK-036', 'TASK-037', 'TASK-038', 'TASK-039', 'TASK-040']) expect(st[id]).toBe('draft');
    expect(st['TASK-030']).toBe('review');
    expect(st['TASK-033']).toBe('planned');
    // the board starts as seeded: no auto-clarify on REQ-015
    expect(repo.readConfig().auto_clarify).toBe(false);
    const props = repo.listProposals();
    expect(props.map((p) => [p.frontmatter.id, p.frontmatter.status, p.frontmatter.request])).toEqual([['PROP-007', 'pending', 'REQ-013']]);
    expect(props[0]!.files).toHaveLength(3);
    expect(repo.readRequest('REQ-013')!.frontmatter.status).toBe('proposed');
    expect(res.needsYou.map((n) => n.entityId)).toEqual(['TASK-030', 'REQ-013', 'REQ-014']);
  });

  it('refuses a non-empty folder', () => {
    const root = tmpDir('sb-seed-');
    seedDemo(path.join(root, 'a'));
    expect(() => seedDemo(path.join(root, 'a'))).toThrow(/not empty/);
  });
});

describe('seedDemo on server start (dry-run fix #8)', () => {
  it('recovery and auto-clarify leave the board as seeded: exactly the mockup needs-you flags, no clarifier on REQ-015', async () => {
    const { FakeAgentRunner } = await import('../src/agent/fake.js');
    const { makeRuntime, sleep } = await import('./helpers.js');
    const root = path.join(tmpDir('sb-seed-'), 'dream-app');
    const seed = seedDemo(root);
    const runner = new FakeAgentRunner({ stepDelayMs: 1 });
    const rt = makeRuntime(runner, { root });
    try {
      for (const n of seed.needsYou) rt.store.raiseNeedsYou(rt.pid, n.entityId, n.reason, n.detail, n.key);
      for (const s of seed.statusLines) rt.store.setStatusLine(rt.pid, s.entityId, s.text);
      // what `specboard start` does before serving
      rt.orch.recover();
      rt.orch.autoClarifyPending();
      await sleep(100);
      await rt.orch.idle();
      const flags = rt.store.openNeedsYou(rt.pid).map((n) => `${n.entityId}:${n.reason}`);
      expect(flags.sort()).toEqual(['REQ-013:approve', 'REQ-014:question', 'TASK-030:review']);
      expect(rt.svc.getRequest('REQ-015').frontmatter.status).toBe('intake');
      expect(rt.store.latestSessionFor(rt.pid, 'REQ-015')).toBeFalsy();
      expect(rt.store.statusLines(rt.pid).get('TASK-033')).toMatch(/Next up/);
    } finally {
      await rt.close();
    }
  });
});
