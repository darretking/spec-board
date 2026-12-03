import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { DEFAULT_CONFIG } from '../src/model/config.js';
import { ModelError } from '../src/model/errors.js';
import { newProposal } from '../src/model/proposal.js';
import { BoardRepo } from '../src/model/repo.js';
import { newRequest } from '../src/model/request.js';
import { newTask } from '../src/model/task.js';

const now = () => new Date('2026-03-04T05:06:07.000Z');
let root: string;
let repo: BoardRepo;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'specboard-repo-'));
  repo = new BoardRepo(root);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('BoardRepo', () => {
  it('lists nothing in an empty folder and starts ids at 001', () => {
    expect(repo.listRequests()).toEqual([]);
    expect(repo.listTasks()).toEqual([]);
    expect(repo.listProposals()).toEqual([]);
    expect(repo.nextId('REQ')).toBe('REQ-001');
    expect(repo.readRequest('REQ-001')).toBeNull();
  });

  it('nextId looks across existing files', () => {
    fs.mkdirSync(repo.paths.requests, { recursive: true });
    fs.writeFileSync(path.join(repo.paths.requests, 'REQ-003-old.md'), 'x');
    fs.writeFileSync(path.join(repo.paths.requests, 'REQ-010-newer.md'), 'x');
    fs.writeFileSync(path.join(repo.paths.requests, 'TASK-050-misplaced.md'), 'x');
    expect(repo.nextId('REQ')).toBe('REQ-011');
    expect(repo.nextId('TASK')).toBe('TASK-001');
  });

  it('writes, reads and lists requests; a title change rewrites the same file', () => {
    const r = newRequest({ id: repo.nextId('REQ'), title: 'Add user login', text: 'please', now });
    const rel = repo.writeRequest(r);
    expect(rel).toBe('board/requests/REQ-001-add-user-login.md');
    expect(repo.readRequest('REQ-001')).toEqual(r);

    r.frontmatter.title = 'Completely different title';
    expect(repo.writeRequest(r)).toBe(rel);
    expect(fs.readdirSync(repo.paths.requests)).toEqual(['REQ-001-add-user-login.md']);
    expect(repo.readRequest('REQ-001')?.frontmatter.title).toBe('Completely different title');
    expect(repo.nextId('REQ')).toBe('REQ-002');
  });

  it('writes LF without BOM', () => {
    repo.writeRequest(newRequest({ id: 'REQ-001', title: 'T', text: 'a\r\nb', now }));
    const buf = fs.readFileSync(path.join(repo.paths.requests, 'REQ-001-t.md'));
    expect(buf[0]).toBe('-'.charCodeAt(0));
    expect(buf.includes('\r')).toBe(false);
  });

  it('listing ignores .gitkeep and non-matching files, sorted by id', () => {
    fs.mkdirSync(repo.paths.tasks, { recursive: true });
    fs.writeFileSync(path.join(repo.paths.tasks, '.gitkeep'), '');
    fs.writeFileSync(path.join(repo.paths.tasks, 'README.md'), '# hi');
    fs.writeFileSync(path.join(repo.paths.tasks, 'TASK-001-notes.txt'), 'x');
    fs.mkdirSync(path.join(repo.paths.tasks, 'TASK-099-dir.md'));
    repo.writeTask(newTask({ id: 'TASK-010', parent: 'REQ-001', title: 'Ten', now }));
    repo.writeTask(newTask({ id: 'TASK-002', parent: 'REQ-001', title: 'Two', now }));
    expect(repo.listTasks().map((t) => t.frontmatter.id)).toEqual(['TASK-002', 'TASK-010']);
    expect(repo.listFiles('TASK').map((f) => f.relPath)).toEqual(['board/tasks/TASK-002-two.md', 'board/tasks/TASK-010-ten.md']);
  });

  it('round-trips proposals through disk', () => {
    const p = newProposal({
      id: 'PROP-001',
      request: 'REQ-001',
      summary: 'Profile page',
      rationale: 'r',
      files: [{ path: 'features/profile.md', content: '```\n## x\n```' }],
      now,
    });
    expect(repo.writeProposal(p)).toBe('spec/_proposals/PROP-001-profile-page.md');
    expect(repo.readProposal('PROP-001')).toEqual(p);
    expect(repo.listProposals()).toEqual([p]);
  });

  it('reports parse errors with repo-relative paths', () => {
    fs.mkdirSync(repo.paths.requests, { recursive: true });
    fs.writeFileSync(path.join(repo.paths.requests, 'REQ-001-bad.md'), 'no frontmatter');
    try {
      repo.listRequests();
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ModelError);
      expect((e as ModelError).path).toBe('board/requests/REQ-001-bad.md');
    }
  });

  it('reads and writes config', () => {
    expect(() => repo.readConfig()).toThrow(ModelError);
    repo.writeConfig(DEFAULT_CONFIG('Dream'));
    expect(repo.readConfig()).toEqual(DEFAULT_CONFIG('Dream'));
    fs.writeFileSync(repo.paths.config, 'base_branch: dev\n');
    expect(repo.readConfig().name).toBe(path.basename(root));
  });

  it('nextId also counts ids from oddly named files and from frontmatter', () => {
    fs.mkdirSync(repo.paths.requests, { recursive: true });
    fs.writeFileSync(path.join(repo.paths.requests, 'REQ-001-r.md'), 'x');
    fs.writeFileSync(path.join(repo.paths.requests, 'REQ-002_bad.md'), '---\nid: REQ-002\n---\n');
    expect(repo.nextId('REQ')).toBe('REQ-003');
    fs.writeFileSync(path.join(repo.paths.requests, 'req-003-x.MD'), 'x');
    expect(repo.nextId('REQ')).toBe('REQ-004');
    fs.writeFileSync(path.join(repo.paths.requests, 'renamed.md'), '---\nid: REQ-007\ntitle: t\n---\n');
    fs.writeFileSync(path.join(repo.paths.requests, 'junk.md'), 'no frontmatter');
    expect(repo.nextId('REQ')).toBe('REQ-008');
  });
});
