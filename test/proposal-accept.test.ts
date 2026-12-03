// Accepting proposals (m3-contracts §2, §6; R3-1, R3-2, R3-4, R3-6, R3-7, R3-8, R3-9, R3-12).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BusyError, ServiceError, isDeferrable, dirtySpecPaths } from '../src/core/project-service.js';
import { contentHash } from '../src/core/spec-files.js';
import { proposalDetail } from '../src/core/spec-reads.js';
import { cleanupDirs, gitIn, makeService, proposedRequest, specBase, tmpDir, waitFor } from './helpers.js';

type Svc = ReturnType<typeof makeService>;
let ctx: Svc | null = null;
afterEach(async () => {
  if (ctx) await ctx.close();
  ctx = null;
  cleanupDirs();
});
const setup = (opts: Parameters<typeof makeService>[0] = {}) => (ctx = makeService(opts));

const API_NEW = '# API\n\n<!-- Interfaces other code or people rely on. -->\n\n## Profile\n\n- `GET /me/profile`\n';
const PROFILE = '# Feature: user profile\n\nUsers edit their own display name.\n\n## Rules\n\n- Only the user.\n';

const read = (root: string, rel: string) => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
const exists = (root: string, rel: string) => fs.existsSync(path.join(root, ...rel.split('/')));
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof ServiceError ? e.code : String(e);
  }
};
const headSubject = (root: string) => gitIn(root, 'log', '-1', '--format=%s');
const commitCount = (root: string) => Number(gitIn(root, 'rev-list', '--count', 'HEAD'));

describe('acceptProposal', () => {
  it('writes files, index and changelog, makes one spec: commit of spec/ + board/ only, activates the request', async () => {
    const { svc, root, store } = setup();
    // user work outside spec/: a staged change and an untracked file must stay as they are
    fs.writeFileSync(path.join(root, 'README.md'), '# changed by the user\n');
    gitIn(root, 'add', 'README.md');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'scratch\n');
    const { rid, pid, drafts } = await proposedRequest(svc, [
      { path: 'api.md', content: API_NEW },
      { path: 'features/profile.md', content: PROFILE },
    ]);
    expect(store.openNeedsYou('p').map((n) => [n.entityId, n.reason, n.detail])).toEqual([[rid, 'approve', `${pid}: add profile page`]]);
    const before = commitCount(root);

    const r = await svc.acceptProposal('user', pid);
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(gitIn(root, 'rev-parse', 'HEAD')).toBe(r.commit);
    expect(commitCount(root)).toBe(before + 1);
    expect(headSubject(root)).toBe(`spec: ${pid} add profile page (${rid})`);
    const changed = gitIn(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
    expect(changed.every((f) => f.startsWith('spec/') || f.startsWith('board/'))).toBe(true);
    expect(changed).toEqual(expect.arrayContaining(['spec/api.md', 'spec/features/profile.md', 'spec/index.md', 'spec/changelog.md']));
    expect(changed.some((f) => f.startsWith('spec/_proposals/'))).toBe(true);
    expect(changed.some((f) => f.startsWith('board/requests/'))).toBe(true);

    expect(read(root, 'spec/api.md')).toBe(API_NEW);
    expect(read(root, 'spec/features/profile.md')).toBe(PROFILE);
    expect(read(root, 'spec/index.md')).toContain('- [`features/profile.md`](features/profile.md) — Users edit their own display name.');
    const log = read(root, 'spec/changelog.md');
    const today = new Date();
    const d = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    expect(log).toContain(`## ${d} — ${pid}: add profile page\n\nRequest: ${rid} User profile page\n\n- changed spec/api.md\n- added spec/features/profile.md\n`);
    expect(log.indexOf(`— ${pid}:`)).toBeLessThan(log.indexOf('— Initial spec'));

    expect(svc.getRequest(rid).frontmatter.status).toBe('active');
    for (const t of drafts) expect(svc.getTask(t).frontmatter.status).toBe('planned');
    expect(svc.getProposal(pid).frontmatter.status).toBe('accepted');
    expect(store.openNeedsYou('p')).toEqual([]);
    expect(store.pendingOps('p')).toEqual([]);

    // user files untouched: README still staged with the user's content, notes.txt untracked
    const st = gitIn(root, 'status', '--porcelain');
    expect(st).toContain('M  README.md');
    expect(st).toContain('?? notes.txt');
    expect(gitIn(root, 'status', '--porcelain', '--', 'spec/', 'board/')).toBe('');
  });

  it('compound atomicity: a reject between pre-check and apply → accept fails and writes nothing (R3-1)', async () => {
    const { svc, root } = setup();
    const { rid, pid } = await proposedRequest(svc, [{ path: 'features/profile.md', content: PROFILE }]);
    const index = read(root, 'spec/index.md');
    const accepting = svc.acceptProposal('user', pid);
    // The accept is waiting for the board commit flush: the user rejects in that window.
    svc.rejectProposal('user', pid, 'Not now');
    expect(await codeOf(accepting)).toBe('invalid_transition');
    expect(exists(root, 'spec/features/profile.md')).toBe(false);
    expect(read(root, 'spec/index.md')).toBe(index);
    expect(svc.getProposal(pid).frontmatter.status).toBe('rejected');
    expect(svc.getRequest(rid).frontmatter.status).toBe('clarifying');
    expect(headSubject(root)).not.toMatch(/^spec:/);
  });

  it('compound atomicity: request cancelled meanwhile → accept fails and writes nothing', async () => {
    const { svc, root } = setup();
    const { rid, pid, drafts } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const api = read(root, 'spec/api.md');
    const accepting = svc.acceptProposal('user', pid);
    expect(svc.requestEvent('user', rid, { type: 'cancel' }).ok).toBe(true);
    expect(await codeOf(accepting)).not.toBeNull();
    expect(read(root, 'spec/api.md')).toBe(api);
    expect(svc.getProposal(pid).frontmatter.status).toBe('superseded');
    expect(svc.repo.readTask(drafts[0]!)).toBeNull();
    // and once cancelled, a fresh accept fails in the pre-check
    expect(await codeOf(svc.acceptProposal('user', pid))).toBe('invalid_transition');
  });

  it('spec_dirty: uncommitted changes under spec/ (outside _proposals/) refuse the accept', async () => {
    const { svc, root } = setup();
    const { pid } = await proposedRequest(svc, [{ path: 'features/profile.md', content: PROFILE }]);
    fs.writeFileSync(path.join(root, 'spec', 'glossary.md'), '# Glossary\n\nedited by hand\n');
    expect(await codeOf(svc.acceptProposal('user', pid))).toBe('spec_dirty');
    expect(exists(root, 'spec/features/profile.md')).toBe(false);
    expect(svc.getProposal(pid).frontmatter.status).toBe('pending');
    expect(dirtySpecPaths(' M spec/a.md\0?? spec/_proposals/x.md\0R  spec/new.md\0spec/old.md\0 M board/x.md\0', '')).toEqual(['spec/a.md', 'spec/new.md', 'spec/old.md']);
    expect(dirtySpecPaths(' M sub/spec/a.md\0', 'sub/')).toEqual(['spec/a.md']);
  });

  it('proposal_stale by content (R3-4) lists the paths; force accepts anyway', async () => {
    const { svc, root } = setup();
    const { pid } = await proposedRequest(svc, [
      { path: 'api.md', content: API_NEW },
      { path: 'features/profile.md', content: PROFILE },
    ]);
    fs.writeFileSync(path.join(root, 'spec', 'api.md'), '# API\n\nSomeone else changed this.\n');
    gitIn(root, 'commit', '-qam', 'edit api');
    let err: unknown;
    try {
      await svc.acceptProposal('user', pid);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).code).toBe('proposal_stale');
    expect((err as ServiceError).extra).toEqual({ paths: ['api.md'] });
    expect(svc.staleFiles(svc.getProposal(pid))).toEqual(['api.md']);
    // R7: force must cover every currently stale path
    expect(await codeOf(svc.acceptProposal('user', pid, { force: ['features/profile.md'] }))).toBe('proposal_stale');
    const r = await svc.acceptProposal('user', pid, { force: ['api.md'] });
    expect(r.commit).toBeTruthy();
    expect(read(root, 'spec/api.md')).toBe(API_NEW);
  });

  it('a proposed file without a base (older files) counts as stale unless forced', async () => {
    const { svc } = setup();
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const p = svc.getProposal(pid);
    delete p.files[0]!.base;
    svc.repo.writeProposal(p);
    await svc.committer.flush();
    expect(await codeOf(svc.acceptProposal('user', pid))).toBe('proposal_stale');
    expect((await svc.acceptProposal('user', pid, { force: ['api.md'] })).commit).toBeTruthy();
  });

  it('a deletion removes the file and its generated index line', async () => {
    const { svc, root } = setup();
    const { pid } = await proposedRequest(svc, [{ path: 'glossary.md', content: null }]);
    expect(read(root, 'spec/index.md')).toContain('(glossary.md)');
    await svc.acceptProposal('user', pid);
    expect(exists(root, 'spec/glossary.md')).toBe(false);
    expect(read(root, 'spec/index.md')).not.toContain('glossary.md');
    expect(read(root, 'spec/changelog.md')).toContain('- deleted spec/glossary.md');
    expect(gitIn(root, 'ls-files', 'spec/glossary.md')).toBe('');
  });

  it('rolls back on a forced git failure (index.lock) and succeeds after it is gone (R3-2)', async () => {
    const { svc, root, store } = setup();
    const { rid, pid } = await proposedRequest(svc, [
      { path: 'api.md', content: API_NEW },
      { path: 'extra/deep/new.md', content: '# New\n\nNew file.\n' },
    ]);
    const before = {
      api: read(root, 'spec/api.md'),
      index: read(root, 'spec/index.md'),
      log: read(root, 'spec/changelog.md'),
      prop: fs.readFileSync(svc.repo.findFile(pid)!.absPath, 'utf8'),
      req: fs.readFileSync(svc.repo.findFile(rid)!.absPath, 'utf8'),
      head: gitIn(root, 'rev-parse', 'HEAD'),
    };
    const lock = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    const err = await svc.acceptProposal('user', pid).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).code).toBe('git_failed');
    expect(read(root, 'spec/api.md')).toBe(before.api);
    expect(read(root, 'spec/index.md')).toBe(before.index);
    expect(read(root, 'spec/changelog.md')).toBe(before.log);
    expect(fs.readFileSync(svc.repo.findFile(pid)!.absPath, 'utf8')).toBe(before.prop);
    expect(fs.readFileSync(svc.repo.findFile(rid)!.absPath, 'utf8')).toBe(before.req);
    expect(exists(root, 'spec/extra')).toBe(false);
    expect(gitIn(root, 'rev-parse', 'HEAD')).toBe(before.head);
    expect(store.pendingOps('p')).toEqual([]);
    expect(store.openNeedsYou('p').map((n) => n.reason)).toEqual(['approve']);
    fs.rmSync(lock);
    expect(gitIn(root, 'status', '--porcelain', '--', 'spec/', 'board/')).toBe('');
    const ok = await svc.acceptProposal('user', pid);
    expect(ok.commit).toBeTruthy();
    expect(read(root, 'spec/extra/deep/new.md')).toBe('# New\n\nNew file.\n');
  });

  it('startup recovery restores the snapshot of an accept whose commit never landed (R3-2)', async () => {
    const { svc, root, store } = setup();
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const api = read(root, 'spec/api.md');
    // Simulate a crash between the writes and the commit: run the apply, skip the commit.
    const applied = (svc as unknown as { applyAcceptedProposal: (a: string, id: string, f: boolean, h: string | null) => unknown }).applyAcceptedProposal(
      'user',
      pid,
      false,
      gitIn(root, 'rev-parse', 'HEAD'),
    );
    expect(applied).toBeTruthy();
    expect(read(root, 'spec/api.md')).toBe(API_NEW);
    expect(store.pendingOps('p')).toHaveLength(1);
    expect(await svc.recoverPendingOps()).toBe(1);
    expect(read(root, 'spec/api.md')).toBe(api);
    expect(svc.getProposal(pid).frontmatter.status).toBe('pending');
    expect(store.pendingOps('p')).toEqual([]);
    expect(gitIn(root, 'status', '--porcelain', '--', 'spec/', 'board/')).toBe('');
  });

  it('busy latch: a second accept and other board mutators get 409 busy while an accept is in flight (R3-1)', async () => {
    const { svc } = setup();
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const first = svc.acceptProposal('user', pid);
    expect(await codeOf(svc.acceptProposal('user', pid))).toBe('busy');
    await waitFor(() => (svc as unknown as { acceptInFlight: boolean }).acceptInFlight, 'accept in flight', 10_000);
    let err: unknown;
    try {
      svc.createRequest('user', { text: 'during accept' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BusyError);
    expect(isDeferrable(err)).toBe(true);
    expect((await first).commit).toBeTruthy();
    expect(svc.createRequest('user', { text: 'after accept' }).frontmatter.id).toBeTruthy();
  });

  it('deadlock regression: accept completes while board commits are pending (R3-1 b)', async () => {
    const { svc, root } = setup({ commitDelayMs: 60_000 });
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const extra = svc.createRequest('user', { text: 'pending board change' }).frontmatter.id; // debounced, not committed yet
    void svc.committer.flush(); // and a flush already in progress
    const r = await svc.acceptProposal('user', pid);
    expect(r.commit).toBeTruthy();
    const subjects = gitIn(root, 'log', '-3', '--format=%s').split('\n');
    expect(subjects[0]).toMatch(/^spec: /);
    expect(subjects.some((s) => s.includes(extra))).toBe(true);
  }, 20_000);

  it('board_autocommit: false → the spec commit has spec/ only (no _proposals/, no board/)', async () => {
    const { svc, root } = setup();
    const cfg = svc.repo.readConfig();
    cfg.board_autocommit = false;
    svc.repo.writeConfig(cfg);
    gitIn(root, 'commit', '-qam', 'autocommit off');
    svc.reloadConfig();
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-qm', 'user commits board by hand');
    await svc.acceptProposal('user', pid);
    const changed = gitIn(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
    expect(changed.sort()).toEqual(['spec/api.md', 'spec/changelog.md']);
    expect(gitIn(root, 'status', '--porcelain', '--', 'board/', 'spec/_proposals/')).not.toBe('');
  });

  it('core.autocrlf=true: diff counts are exact, not stale, written with LF (R3-7)', async () => {
    const { svc, root } = setup();
    gitIn(root, 'config', 'core.autocrlf', 'true');
    // the checkout has CRLF files (what Windows users get with autocrlf=true)
    const crlf = '# API\r\n\r\nline one\r\nline two\r\n';
    fs.writeFileSync(path.join(root, 'spec', 'api.md'), crlf);
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-qm', 'crlf api');
    expect(gitIn(root, 'status', '--porcelain')).toBe('');
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: '# API\n\nline one\nline two\nline three\n' }]);
    expect(svc.getProposal(pid).files[0]!.base).toBe(contentHash('# API\nline\n'.replace('line\n', '\nline one\nline two\n')));
    const d = await proposalDetail(svc, pid);
    expect(d.files.map((f) => [f.change, f.additions, f.deletions])).toEqual([['modified', 1, 0]]);
    expect(d.stale).toEqual([]);
    await svc.acceptProposal('user', pid);
    expect(read(root, 'spec/api.md')).toBe('# API\n\nline one\nline two\nline three\n');
  });

  it('non-git project: accept writes everything and returns commit null', async () => {
    const plain = tmpDir('sb-plain-');
    const { initProject } = await import('../src/init/init.js');
    initProject(plain, { name: 'Plain', baseBranch: 'main' });
    const { svc } = setup({ root: plain });
    const { rid, pid } = await proposedRequest(svc, [{ path: 'features/profile.md', content: PROFILE }]);
    expect(await svc.acceptProposal('user', pid)).toEqual({ commit: null });
    expect(read(plain, 'spec/features/profile.md')).toBe(PROFILE);
    expect(svc.getRequest(rid).frontmatter.status).toBe('active');
  });

  it('drift proposal: accept leaves the request status and clears only its own flag (R3-9)', async () => {
    const { svc, store } = setup();
    const rid = svc.createRequest('user', { text: 'Work' }).frontmatter.id;
    svc.requestEvent('user', rid, { type: 'activate_direct', reason: 'x' });
    const tid = svc.createTask('user', { request: rid, title: 'T' }).frontmatter.id;
    const a = svc.createProposal({ actor: 'agent', callerTaskId: tid }, { title: 'fix api', summary: 'Fix api', rationale: 'r', files: [{ path: 'api.md', content: API_NEW, base: specBase(svc, 'api.md') }] });
    const b = svc.createProposal(
      { actor: 'agent', callerTaskId: tid },
      { title: 'add glossary term', summary: 'Glossary', rationale: 'r', files: [{ path: 'glossary.md', content: '# Glossary\n\n**X** — y\n', base: specBase(svc, 'glossary.md') }] },
    );
    expect(a.frontmatter.origin_task).toBe(tid);
    expect(store.openNeedsYou('p').map((n) => n.detail)).toEqual([`${a.frontmatter.id}: fix api`, `${b.frontmatter.id}: add glossary term`]);
    await svc.committer.flush();
    await svc.acceptProposal('user', a.frontmatter.id);
    expect(svc.getRequest(rid).frontmatter.status).toBe('active');
    expect(store.openNeedsYou('p').map((n) => n.detail)).toEqual([`${b.frontmatter.id}: add glossary term`]);
  });
});

describe('createProposal validation (R3-3, R3-8)', () => {
  it('rejects index/changelog, duplicates, case collisions, missing deletes; agents only for their own session', async () => {
    const { svc } = setup();
    const rid = svc.createRequest('user', { text: 'R' }).frontmatter.id;
    svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'x' });
    const mk = (files: { path: string; content: string | null; base?: string }[], caller: Parameters<typeof svc.createProposal>[0] = { actor: 'system' }, request: string | null = rid) => {
      try {
        svc.createProposal(caller, { request, title: 't', summary: 's', rationale: 'r', files });
        return 'ok';
      } catch (e) {
        return (e as ServiceError).code;
      }
    };
    expect(mk([{ path: 'index.md', content: 'x' }])).toBe('invalid_path');
    expect(mk([{ path: 'Changelog.md', content: 'x' }])).toBe('invalid_path');
    expect(mk([{ path: '../x.md', content: 'x' }])).toBe('invalid_path');
    expect(mk([{ path: 'a*.md', content: 'x' }])).toBe('invalid_path');
    expect(mk([{ path: 'API.md', content: 'x' }])).toBe('case_collision');
    expect(mk([{ path: 'Features/new.md', content: 'x' }])).toBe('case_collision');
    expect(mk([{ path: 'new.md', content: 'x' }, { path: 'NEW.md', content: 'y' }])).toBe('invalid');
    expect(mk([{ path: 'missing.md', content: null }])).toBe('invalid');
    // R5-6: an empty file list is only for planning proposals (checked in m5 tests); drift needs files
    expect(mk([{ path: 'new.md', content: 'x' }], { actor: 'agent', callerEntityId: 'REQ-999' })).toBe('forbidden');
    expect(mk([{ path: 'new.md', content: 'x' }], { actor: 'agent' })).toBe('forbidden');
    // R4: agents must send the base they read; user/system callers may omit it (stays unknown)
    expect(mk([{ path: 'new.md', content: 'x' }], { actor: 'agent', callerEntityId: rid }, null)).toBe('invalid');
    expect(mk([{ path: 'new.md', content: 'x', base: 'nope' }], { actor: 'agent', callerEntityId: rid }, null)).toBe('invalid');
    expect(mk([{ path: 'new.md', content: 'x', base: 'absent' }], { actor: 'agent', callerEntityId: rid }, null)).toBe('ok');
    expect(svc.getRequest(rid).frontmatter.status).toBe('proposed');
  });

  it('refuses symlinked or junctioned targets (R3-8)', async () => {
    const { svc, root } = setup();
    const outside = tmpDir('sb-outside-');
    fs.writeFileSync(path.join(outside, 'x.md'), '# outside\n');
    fs.symlinkSync(outside, path.join(root, 'spec', 'linked'), 'junction');
    const rid = svc.createRequest('user', { text: 'R' }).frontmatter.id;
    svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'x' });
    const code = (p: string) => {
      try {
        svc.createProposal({ actor: 'system' }, { request: rid, title: 't', summary: 's', rationale: 'r', files: [{ path: p, content: 'x' }] });
        return 'ok';
      } catch (e) {
        return (e as ServiceError).code;
      }
    };
    expect(code('linked/x.md')).toBe('unsafe_path');
    expect(code('linked/new.md')).toBe('unsafe_path');
    let fileLink = false;
    try {
      fs.symlinkSync(path.join(outside, 'x.md'), path.join(root, 'spec', 'file-link.md'), 'file');
      fileLink = true;
    } catch {
      /* no symlink privilege on this Windows account */
    }
    if (fileLink) expect(code('file-link.md')).toBe('unsafe_path');
  });
});
