// Spec and proposal read APIs over HTTP on the demo seed (m3-contracts §3, §6; R3-11, R3-13).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { seedDemo } from '../src/cli/seed.js';
import { validateProject } from '../src/validate/validate.js';
import { cleanupDirs, gitIn, makeRuntime, tmpDir, type Runtime } from './helpers.js';

const PORT = 4997;
const TOKEN = 'd'.repeat(64);
const headers = { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${TOKEN}` };

let rt: Runtime | null = null;
let app: FastifyInstance | null = null;
let root = '';
let base = '';

beforeEach(async () => {
  root = path.join(tmpDir('sb-spec-'), 'dream');
  seedDemo(root);
  rt = makeRuntime(new FakeAgentRunner({ stepDelayMs: 0 }), { root });
  base = `/api/projects/${rt.pid}`;
  app = await buildApp({ store: rt.store, bus: rt.bus, registry: rt.registry, orchestrator: rt.orch, token: TOKEN, port: () => PORT, webRoot: path.join(rt.home, 'no-web') });
});
afterEach(async () => {
  if (app) await app.close();
  if (rt) await rt.close();
  app = null;
  rt = null;
  cleanupDirs();
});

const get = async (url: string) => {
  const r = await app!.inject({ method: 'GET', url: `${base}${url}`, headers });
  return { status: r.statusCode, data: r.json() as any };
};
const post = async (url: string, payload: unknown) => {
  const r = await app!.inject({ method: 'POST', url: `${base}${url}`, headers: { ...headers, 'content-type': 'application/json' }, payload: payload as object });
  return { status: r.statusCode, data: r.json() as any };
};

describe('seed', () => {
  it('PROP-007 has a title, base_commit = the initial commit and per-file bases; validates', () => {
    const p = rt!.svc.getProposal('PROP-007');
    expect(p.frontmatter.title).toBe('add profile page');
    expect(p.frontmatter.base_commit).toBe(gitIn(root, 'rev-parse', 'HEAD~1'));
    expect(p.files.map((f) => f.base === 'absent' || /^sha256:/.test(f.base ?? ''))).toEqual([true, true, true]);
    expect(rt!.svc.staleFiles(p)).toEqual([]);
    expect(validateProject(root).filter((i) => i.severity === 'error')).toEqual([]);
  });
});

describe('GET spec/tree', () => {
  it('orders files and flags pending changes (files only in a proposal are "new")', async () => {
    const { status, data } = await get('/spec/tree');
    expect(status).toBe(200);
    expect(data.files.map((f: { path: string }) => f.path)).toEqual([
      'index.md',
      'overview.md',
      'architecture.md',
      'data-model.md',
      'api.md',
      'glossary.md',
      'decisions/ADR-001-use-specboard.md',
      'features/auth.md',
      'features/profile.md',
      'changelog.md',
    ]);
    const by = Object.fromEntries(data.files.map((f: { path: string }) => [f.path, f]));
    expect(by['data-model.md']).toMatchObject({ pending: 'modified', proposals: ['PROP-007'], title: 'Data model' });
    expect(by['api.md']).toMatchObject({ pending: 'modified' });
    expect(by['features/profile.md']).toMatchObject({ pending: 'new', proposals: ['PROP-007'], title: 'Feature: user profile' });
    expect(by['features/auth.md']).toMatchObject({ pending: null, proposals: [] });
  });
});

describe('GET spec/file', () => {
  it('rejects bad paths with 400', async () => {
    for (const p of ['../board/config.yml', 'a/../api.md', 'features\\auth.md', '_proposals/PROP-007-add-profile-page.md', '', 'api.txt', '/api.md']) {
      const r = await get(`/spec/file?path=${encodeURIComponent(p)}`);
      expect(r.status, p).toBe(400);
    }
    expect((await get('/spec/file')).status).toBe(400);
  });

  it('returns content, section slugs and task refs (file-level and #section)', async () => {
    const t = rt!.svc.repo.readTask('TASK-034')!;
    t.frontmatter.spec_refs = ['features/auth.md#rules'];
    rt!.svc.repo.writeTask(t);
    const { status, data } = await get('/spec/file?path=features/auth.md');
    expect(status).toBe(200);
    expect(data.exists).toBe(true);
    expect(data.content).toContain('Passwords are hashed with argon2id.');
    expect(data.sections).toEqual([
      { slug: 'feature-authentication', heading: 'Feature: authentication', level: 1 },
      { slug: 'rules', heading: 'Rules', level: 2 },
    ]);
    const refs = data.refs.map((r: { taskId: string; section: string | null }) => [r.taskId, r.section]);
    expect(refs).toEqual(expect.arrayContaining([['TASK-031', null], ['TASK-034', 'rules'], ['TASK-035', null]]));
    expect(data.refs.find((r: { taskId: string }) => r.taskId === 'TASK-034').status).toBe('planned');
    expect(data.pending).toEqual([]);

    const prof = await get('/spec/file?path=features/profile.md');
    expect(prof.data).toMatchObject({ exists: false, content: '', pending: [{ proposal: 'PROP-007', change: 'new' }] });
    expect(prof.data.refs.map((r: { taskId: string }) => r.taskId)).toEqual(['TASK-038', 'TASK-039', 'TASK-040']);
    expect((await get('/spec/file?path=index.md')).status).toBe(200);
  });

  it('validate: spec_refs fragments must be slugs; a missing heading is a warning', async () => {
    const t = rt!.svc.repo.readTask('TASK-034')!;
    t.frontmatter.spec_refs = ['features/auth.md#rules', 'features/auth.md#nope', 'api.md#Bad Slug'];
    rt!.svc.repo.writeTask(t);
    const issues = validateProject(root).filter((i) => i.path.includes('TASK-034'));
    expect(issues.map((i) => [i.severity, i.message.includes('#nope') || i.message.includes('#Bad Slug')]).sort()).toEqual([
      ['error', true],
      ['warning', true],
    ]);
  });
});

describe('proposals', () => {
  it('GET /proposals?status=… lists summaries (pending by default; superseded and all accepted)', async () => {
    const pending = await get('/proposals');
    expect(pending.data).toEqual([
      expect.objectContaining({
        id: 'PROP-007',
        request: 'REQ-013',
        requestTitle: 'User profile page',
        originTask: null,
        title: 'add profile page',
        status: 'pending',
        summary: 'Add the profile page: editable display name, avatar and time zone',
        files: ['data-model.md', 'features/profile.md', 'api.md'],
        stale: false,
      }),
    ]);
    expect((await get('/proposals?status=accepted')).data).toEqual([]);
    expect((await get('/proposals?status=superseded')).status).toBe(200);
    expect((await get('/proposals?status=all')).data).toHaveLength(1);
    expect((await get('/proposals?status=bogus')).status).toBe(400);
  });

  it('GET /proposals/PROP-007 reproduces the mockup diffs (+4 −1 / new / +9) and the commit message', async () => {
    const { status, data } = await get('/proposals/PROP-007');
    expect(status).toBe(200);
    expect(data.commitMessage).toBe('spec: PROP-007 add profile page (REQ-013)');
    expect(data.requestTitle).toBe('User profile page');
    expect(data.draftTasks).toBe(5);
    expect(data.stale).toEqual([]);
    expect(data.files.map((f: any) => [f.path, f.change, f.additions, f.deletions])).toEqual([
      ['data-model.md', 'modified', 4, 1],
      ['features/profile.md', 'new', 9, 0],
      ['api.md', 'modified', 9, 0],
    ]);
    const dm = data.files[0].hunks;
    expect(dm).toHaveLength(1);
    const lines = dm[0].lines.map((l: { kind: string; text: string }) => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`);
    expect(lines).toEqual([
      ' | field        | type      |',
      ' |--------------|-----------|',
      ' | id           | uuid      |',
      '-| name         | text      |',
      '+| display_name | text 1–50 |',
      '+| avatar_url   | text, opt |',
      '+| time_zone    | IANA, UTC |',
      '+| updated_at   | timestamp |',
      ' | email        | unique    |',
      ' ',
      ' ## Session',
    ]);
    expect(data.files[1].hunks[0].lines.every((l: { kind: string }) => l.kind === 'add')).toBe(true);
    expect((await get('/proposals/PROP-999')).status).toBe(404);
  });

  it('stale banner data: a changed file makes the summary and detail stale; accept needs force', async () => {
    fs.writeFileSync(path.join(root, 'spec', 'api.md'), '# API\n\nRewritten.\n');
    gitIn(root, 'commit', '-qam', 'rewrite api');
    expect((await get('/proposals')).data[0].stale).toBe(true);
    expect((await get('/proposals/PROP-007')).data.stale).toEqual(['api.md']);
    const r = await post('/proposals/PROP-007/accept', {});
    expect(r.status).toBe(409);
    expect(r.data).toMatchObject({ code: 'proposal_stale', paths: ['api.md'] });
    expect((await post('/proposals/PROP-007/accept', { force: true })).status).toBe(400);
    expect((await post('/proposals/PROP-007/accept', { force: ['data-model.md'] })).data.code).toBe('proposal_stale');
    const ok = await post('/proposals/PROP-007/accept', { force: ['api.md'] });
    expect(ok.status).toBe(200);
  });

  it('non-pending detail diffs base_commit → proposed, never stale (R3-11)', async () => {
    const before = (await get('/proposals/PROP-007')).data;
    const acc = await post('/proposals/PROP-007/accept', {});
    expect(acc.status).toBe(200);
    expect(acc.data.commit).toMatch(/^[0-9a-f]{40}$/);
    const after = await get('/proposals/PROP-007');
    expect(after.data.frontmatter.status).toBe('accepted');
    expect(after.data.stale).toEqual([]);
    expect(after.data.files.map((f: any) => [f.path, f.change, f.additions, f.deletions])).toEqual(
      before.files.map((f: any) => [f.path, f.change, f.additions, f.deletions]),
    );
    expect((await get('/proposals?status=accepted')).data.map((p: { id: string }) => p.id)).toEqual(['PROP-007']);
    expect((await get('/proposals')).data).toEqual([]);
    // the tree no longer shows pending changes
    const tree = (await get('/spec/tree')).data.files;
    expect(tree.every((f: { pending: string | null }) => f.pending === null)).toBe(true);
  });
});

describe('GET changelog', () => {
  it('parses H2 entries, newest first; an accept adds an entry on top', async () => {
    const first = (await get('/changelog')).data.entries;
    expect(first.map((e: { date: string; title: string }) => [e.date, e.title])).toEqual([
      ['2026-11-27', 'PROP-006: add user login'],
      ['2026-11-20', 'Initial spec'],
    ]);
    expect(first[0].body).toBe('Request: REQ-012 User login\n\n- added spec/features/auth.md\n- changed spec/api.md');
    await post('/proposals/PROP-007/accept', {});
    const after = (await get('/changelog')).data.entries;
    expect(after[0].title).toBe('PROP-007: add profile page');
    expect(after[0].body).toBe('Request: REQ-013 User profile page\n\n- changed spec/data-model.md\n- added spec/features/profile.md\n- changed spec/api.md');
  });
});
