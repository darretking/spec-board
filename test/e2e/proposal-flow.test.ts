// End-to-end over HTTP (m3-contracts §6): demo seed → review PROP-007 → accept → board + git.
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { startServer, type RunningServer } from '../../src/server/start.js';
import { FakeAgentRunner } from '../../src/agent/fake.js';
import { seedDemo } from '../../src/cli/seed.js';
import { cleanupDirs, gitIn, tmpDir, tmpHome } from '../helpers.js';

let srv: RunningServer | null = null;
afterEach(async () => {
  if (srv) await srv.close();
  srv = null;
  cleanupDirs();
});

describe('proposal flow over HTTP', () => {
  it('seed → GET PROP-007 → accept → REQ-013 active with TASK-036..040 planned; one spec: commit', async () => {
    const home = tmpHome();
    const root = path.join(tmpDir('sb-e2e-'), 'dream');
    const seed = seedDemo(root);
    srv = await startServer({ home, port: 0, runner: new FakeAgentRunner({ stepDelayMs: 0 }), commitDelayMs: 0, webRoot: path.join(home, 'no-web') });
    const s = srv;
    const call = async <T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; data: T }> => {
      const r = await fetch(`${s.url}${url}`, {
        method,
        headers: { authorization: `Bearer ${s.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, data: (await r.json()) as T };
    };

    const proj = await call('POST', '/api/projects', { path: root });
    expect(proj.status).toBe(200);
    const pid = proj.data.id as string;
    for (const n of seed.needsYou) s.store.raiseNeedsYou(pid, n.entityId, n.reason, n.detail, n.key);

    const before = (await call('GET', `/api/projects/${pid}/board`)).data;
    expect(before.requests.find((r: { id: string }) => r.id === 'REQ-013').status).toBe('proposed');
    expect(before.needsYou.find((n: { entityId: string }) => n.entityId === 'REQ-013')).toMatchObject({ reason: 'approve', detail: 'PROP-007: add profile page' });

    const detail = await call('GET', `/api/projects/${pid}/proposals/PROP-007`);
    expect(detail.status).toBe(200);
    expect(detail.data.files.map((f: any) => `${f.path}:${f.change}:+${f.additions}-${f.deletions}`)).toEqual([
      'data-model.md:modified:+4-1',
      'features/profile.md:new:+9-0',
      'api.md:modified:+9-0',
    ]);
    expect(detail.data.commitMessage).toBe('spec: PROP-007 add profile page (REQ-013)');
    const headBefore = gitIn(root, 'rev-parse', 'HEAD');

    const acc = await call('POST', `/api/projects/${pid}/proposals/PROP-007/accept`, {});
    expect(acc.status).toBe(200);
    expect(acc.data).toMatchObject({ ok: true });

    const board = (await call('GET', `/api/projects/${pid}/board`)).data;
    const req = board.requests.find((r: { id: string }) => r.id === 'REQ-013');
    expect(req.status).toBe('active');
    const tasks = board.tasks.filter((t: { parent: string }) => t.parent === 'REQ-013');
    expect(tasks.map((t: { id: string; status: string }) => [t.id, t.status])).toEqual(
      ['TASK-036', 'TASK-037', 'TASK-038', 'TASK-039', 'TASK-040'].map((id) => [id, 'planned']),
    );
    expect(board.needsYou.some((n: { entityId: string }) => n.entityId === 'REQ-013')).toBe(false);
    expect(board.proposals.find((p: { id: string }) => p.id === 'PROP-007').status).toBe('accepted');

    // exactly one new commit: the spec commit, touching spec/ and board/ only
    expect(gitIn(root, 'rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
    expect(gitIn(root, 'rev-parse', 'HEAD')).toBe(acc.data.commit);
    expect(gitIn(root, 'log', '-1', '--format=%s')).toBe('spec: PROP-007 add profile page (REQ-013)');
    const files = gitIn(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();
    expect(files.every((f) => f.startsWith('spec/') || f.startsWith('board/'))).toBe(true);
    expect(files).toEqual(
      expect.arrayContaining([
        'spec/api.md',
        'spec/changelog.md',
        'spec/data-model.md',
        'spec/features/profile.md',
        'spec/index.md',
        'spec/_proposals/PROP-007-add-profile-page.md',
        'board/requests/REQ-013-user-profile-page.md',
      ]),
    );
    expect(files.filter((f) => f.startsWith('board/tasks/'))).toHaveLength(5);
    expect(gitIn(root, 'status', '--porcelain')).toBe('');

    const log = (await call('GET', `/api/projects/${pid}/changelog`)).data.entries;
    expect(log[0].title).toBe('PROP-007: add profile page');
    const tree = (await call('GET', `/api/projects/${pid}/spec/tree`)).data.files;
    expect(tree.find((f: { path: string }) => f.path === 'features/profile.md')).toMatchObject({ pending: null, title: 'Feature: user profile' });
  });
});
