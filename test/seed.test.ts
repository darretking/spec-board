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
    expect(st['TASK-033']).toBe('in_progress');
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
