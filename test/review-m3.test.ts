// Regression tests for the independent review of M3 (findings 1–13).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { RepoStateError, ServiceError } from '../src/core/project-service.js';
import { addIndexEntry, insertChangelogEntry, removeIndexEntry } from '../src/core/spec-files.js';
import { proposalDetail } from '../src/core/spec-reads.js';
import { parseProposal } from '../src/model/proposal.js';
import { specPathProblem } from '../src/model/specpath.js';
import { validateProject } from '../src/validate/validate.js';
import { GateRunner, cleanupDirs, gitIn, makeGitRepo, makeRuntime, makeService, proposedRequest, sleep, tmpDir, waitFor, type Runtime } from './helpers.js';

let ctx: ReturnType<typeof makeService> | null = null;
let rt: Runtime | null = null;
afterEach(async () => {
  if (rt) {
    await rt.orch.idle().catch(() => undefined);
    await rt.close();
  }
  if (ctx) await ctx.close();
  ctx = null;
  rt = null;
  cleanupDirs();
});

const API_NEW = '# API\n\nv2\n';
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof ServiceError || e instanceof RepoStateError ? e.code : String(e);
  }
};
type Internals = {
  acceptInFlight: boolean;
  applyAcceptedProposal: (a: string, id: string, f: string[], h: string | null) => { opId: number };
};

describe('1: the queue does not spin while an accept is in flight', () => {
  it('a queued task waits for the accept, then launches; the event loop keeps running', async () => {
    const root = makeGitRepo({ init: true });
    const runner = new GateRunner();
    rt = makeRuntime(runner, { root });
    const svc = rt.svc;
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const other = svc.createRequest('user', { text: 'Other work' }).frontmatter.id;
    svc.requestEvent('user', other, { type: 'activate_direct', reason: 'x' });
    const tid = svc.createTask('user', { request: other, title: 'T', plan_first: false }).frontmatter.id;
    expect(svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
    await svc.committer.flush();

    const accepting = svc.acceptProposal('user', pid);
    await waitFor(() => (svc as unknown as Internals).acceptInFlight, 'accept in flight', 10_000);
    rt.orch.enqueue(rt.pid, tid, 'implementer', 'start');
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    try {
      const r = await accepting; // with the spin, git's exit callbacks never run and this hangs
      expect(r.commit).toBeTruthy();
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(0);
    await waitFor(() => runner.started.length === 1, 'task launched after the accept');
    expect(svc.getTask(tid).frontmatter.status).toBe('in_progress');
    runner.sessions[0]!.endTurn();
    await waitFor(() => svc.getTask(tid).frontmatter.status === 'review', 'turn finished');
  }, 30_000);
});

describe('2: deferred work and the queue are retried after any accept outcome', () => {
  it('a failed accept (spec_dirty) still replays deferred writes and re-pumps', async () => {
    ctx = makeService();
    const { svc, root } = ctx;
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    let replayed = 0;
    let pumped = 0;
    svc.defer('test op', () => replayed++);
    svc.hooks = { ...svc.hooks, onBackOnBase: () => pumped++ };
    fs.writeFileSync(path.join(root, 'spec', 'glossary.md'), '# dirty\n');
    expect(await codeOf(svc.acceptProposal('user', pid))).toBe('spec_dirty');
    expect(replayed).toBe(1);
    expect(pumped).toBe(1);
    expect(svc.deferredCount).toBe(0);
    // a pre-check failure too
    svc.defer('again', () => replayed++);
    expect(await codeOf(svc.acceptProposal('user', 'PROP-999'))).toBe('not_found');
    expect(replayed).toBe(2);
  });
});

describe('3: index.md / changelog.md are written only through the safe-path checks', () => {
  it('a symlinked spec/index.md refuses the accept and the link target is untouched', async () => {
    ctx = makeService();
    const { svc, root } = ctx;
    const { pid } = await proposedRequest(svc, [{ path: 'features/new.md', content: '# New\n\nNew.\n' }]);
    const outside = path.join(tmpDir('sb-out-'), 'index.md');
    fs.writeFileSync(outside, '# outside\n');
    const idx = path.join(root, 'spec', 'index.md');
    const saved = fs.readFileSync(idx, 'utf8');
    fs.rmSync(idx);
    try {
      fs.symlinkSync(outside, idx, 'file');
    } catch {
      fs.writeFileSync(idx, saved); // no symlink privilege on this account: nothing to test
      return;
    }
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-qm', 'link index');
    expect(await codeOf(svc.acceptProposal('user', pid))).toBe('unsafe_path');
    expect(fs.readFileSync(outside, 'utf8')).toBe('# outside\n');
    expect(fs.existsSync(path.join(root, 'spec', 'features', 'new.md'))).toBe(false);
  });
});

describe('5: pending_ops recovery', () => {
  const crashAfterWrites = (svc: ReturnType<typeof makeService>['svc'], root: string, pid: string) =>
    (svc as unknown as Internals).applyAcceptedProposal('user', pid, [], gitIn(root, 'rev-parse', 'HEAD'));

  it('keeps the op while the checkout is off base; recovers once back on base', async () => {
    ctx = makeService();
    const { svc, root, store } = ctx;
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const api = read(root, 'spec/api.md');
    crashAfterWrites(svc, root, pid);
    gitIn(root, 'checkout', '-q', '-b', 'elsewhere');
    expect(await svc.recoverPendingOps()).toBe(0);
    expect(store.pendingOps('p')).toHaveLength(1);
    gitIn(root, 'checkout', '-q', 'main');
    expect(await svc.recoverPendingOps()).toBe(1);
    expect(read(root, 'spec/api.md')).toBe(api);
    expect(store.pendingOps('p')).toEqual([]);
  });

  it('restores a file only if it still holds what the accept wrote', async () => {
    ctx = makeService();
    const { svc, root } = ctx;
    const { pid } = await proposedRequest(svc, [
      { path: 'api.md', content: API_NEW },
      { path: 'glossary.md', content: '# Glossary\n\nnew\n' },
    ]);
    const glossary = read(root, 'spec/glossary.md');
    crashAfterWrites(svc, root, pid);
    fs.writeFileSync(path.join(root, 'spec', 'api.md'), '# API\n\nedited by the user after the crash\n');
    expect(await svc.recoverPendingOps()).toBe(1);
    expect(read(root, 'spec/api.md')).toBe('# API\n\nedited by the user after the crash\n');
    expect(read(root, 'spec/glossary.md')).toBe(glossary);
  });

  it('a commit that landed (found by its trailer) is not rolled back', async () => {
    ctx = makeService();
    const { svc, root, store } = ctx;
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    crashAfterWrites(svc, root, pid);
    const op = store.pendingOps('p')[0]!;
    const snap = op.snapshot as { message: string; paths: string[] };
    gitIn(root, 'add', '-A', '--', ...snap.paths);
    gitIn(root, 'commit', '-q', '-m', snap.message, '-m', `Specboard-Proposal: ${pid}`, '--', ...snap.paths);
    expect(await svc.recoverPendingOps()).toBe(0);
    expect(read(root, 'spec/api.md')).toBe(API_NEW);
    expect(svc.getProposal(pid).frontmatter.status).toBe('accepted');
    expect(store.pendingOps('p')).toEqual([]);
  });

  it('keeps the op when git cannot tell whether the commit landed', async () => {
    ctx = makeService();
    const { svc, root, store } = ctx;
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const { opId } = crashAfterWrites(svc, root, pid);
    const op = store.pendingOps('p')[0]!;
    store.updatePendingOp(opId, { ...(op.snapshot as object), headBefore: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' });
    expect(await svc.recoverPendingOps()).toBe(0);
    expect(store.pendingOps('p')).toHaveLength(1);
    expect(read(root, 'spec/api.md')).toBe(API_NEW);
  });
});

describe('6: Windows short names and _proposals aliases', () => {
  it('rejects ~digit segments and targets that resolve into spec/_proposals', async () => {
    expect(specPathProblem('PROGRA~1/x.md')).toMatch(/short/);
    expect(specPathProblem('features/SPEC~2.md')).toMatch(/short/);
    expect(specPathProblem('features/tilde~x.md')).toBeNull();
    ctx = makeService();
    const { svc, root } = ctx;
    fs.symlinkSync(path.join(root, 'spec', '_proposals'), path.join(root, 'spec', 'props'), 'junction');
    const rid = svc.createRequest('user', { text: 'R' }).frontmatter.id;
    svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'x' });
    let code = '';
    try {
      svc.createProposal({ actor: 'system' }, { request: rid, title: 't', summary: 's', rationale: 'r', files: [{ path: 'props/x.md', content: 'x' }] });
    } catch (e) {
      code = (e as ServiceError).code;
    }
    expect(code).toBe('unsafe_path');
  });
});

describe('8: HEAD moving before the commit rolls the accept back', () => {
  it('re-checks the checkout right before git commit', async () => {
    ctx = makeService();
    const { svc, root } = ctx;
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const api = read(root, 'spec/api.md');
    const head = gitIn(root, 'rev-parse', 'HEAD');
    gitIn(root, 'branch', 'other');
    const internals = svc as unknown as Internals;
    const orig = internals.applyAcceptedProposal.bind(svc);
    internals.applyAcceptedProposal = (...a) => {
      const r = orig(...a);
      fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/other\n'); // the user switched branches
      return r;
    };
    expect(await codeOf(svc.acceptProposal('user', pid))).toBe('repo_not_on_base');
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    expect(read(root, 'spec/api.md')).toBe(api);
    expect(gitIn(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(gitIn(root, 'rev-parse', 'other')).toBe(head);
    expect(svc.getProposal(pid).frontmatter.status).toBe('pending');
    expect(ctx.store.pendingOps('p')).toEqual([]);
  });
});

describe('9: base_commit is never passed to git unless it is a commit id', () => {
  it('invalid values parse as null and validate warns', async () => {
    ctx = makeService();
    const { svc, root } = ctx;
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const file = svc.repo.findFile(pid)!.absPath;
    const text = fs.readFileSync(file, 'utf8').replace('title: add profile page\n', 'title: add profile page\nbase_commit: --output=pwned.txt\n');
    fs.writeFileSync(file, text);
    expect(parseProposal(text).frontmatter.base_commit).toBeNull();
    const issues = validateProject(root).filter((i) => i.path.endsWith(path.basename(file)));
    expect(issues.map((i) => [i.severity, /base_commit/.test(i.message)])).toEqual([['warning', true]]);
    await proposalDetail(svc, pid);
    expect(fs.existsSync(path.join(root, 'pwned.txt'))).toBe(false);
  });
});

describe('10: accept commit trailer and timeout', () => {
  it('the commit carries Specboard-Proposal; a hung git is killed and rolled back', async () => {
    ctx = makeService();
    const { svc, root, store } = ctx;
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const api = read(root, 'spec/api.md');
    const head = gitIn(root, 'rev-parse', 'HEAD');
    // Accept commits run with hooks off (M15), so a hook cannot make git hang. A slow clean
    // filter can: hooksPath does not disable filters, so `git add` of the spec file hangs.
    const attrs = path.join(root, '.git', 'info', 'attributes');
    fs.mkdirSync(path.dirname(attrs), { recursive: true });
    fs.writeFileSync(attrs, '*.md filter=slow\n');
    gitIn(root, 'config', 'filter.slow.clean', 'sleep 6; cat');
    store.patchSettings({ accept_commit_timeout_s: 1 });
    const t0 = Date.now();
    expect(await codeOf(svc.acceptProposal('user', pid))).toBe('git_failed');
    expect(Date.now() - t0).toBeLessThan(5_500);
    expect(gitIn(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(read(root, 'spec/api.md')).toBe(api);
    expect(fs.existsSync(path.join(root, '.git', 'index.lock'))).toBe(false);
    expect(store.pendingOps('p')).toEqual([]);
    fs.rmSync(attrs);
    gitIn(root, 'config', '--unset', 'filter.slow.clean');
    await sleep(100);
    store.patchSettings({ accept_commit_timeout_s: 60 });
    const r = await svc.acceptProposal('user', pid);
    expect(gitIn(root, 'log', '-1', '--format=%B')).toContain(`Specboard-Proposal: ${pid}`);
    expect(gitIn(root, 'log', '-1', '--format=%s')).toBe(`spec: ${pid} add profile page (REQ-001)`);
    expect(r.commit).toBe(gitIn(root, 'rev-parse', 'HEAD'));
  }, 30_000);
});

describe('11: opening a card does not clear proposal flags', () => {
  it('the unkeyed clear leaves "PROP-nnn:" flags; the keyed clear removes only that one', async () => {
    ctx = makeService();
    const { svc, store } = ctx;
    const { rid, pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    svc.raiseNeedsYou(rid, 'error', 'something broke');
    svc.clearNeedsYouUnkeyed(rid);
    expect(store.openNeedsYou('p').map((n) => n.detail)).toEqual([`${pid}: add profile page`]);
    svc.clearNeedsYouKeyed(rid, pid);
    expect(store.openNeedsYou('p')).toEqual([]);
  });
});

describe('12: non-pending detail without base_commit', () => {
  it('diffs against the parent of the accept commit (trailer); otherwise reports the diff unavailable', async () => {
    ctx = makeService();
    const { svc } = ctx;
    const { pid } = await proposedRequest(svc, [{ path: 'api.md', content: API_NEW }]);
    const pending = await proposalDetail(svc, pid);
    await svc.acceptProposal('user', pid);
    const d = await proposalDetail(svc, pid);
    expect(d.frontmatter.base_commit).toBeUndefined();
    expect(d.diffUnavailable).toBe(false);
    expect(d.files.map((f) => [f.change, f.additions, f.deletions])).toEqual(pending.files.map((f) => [f.change, f.additions, f.deletions]));

    // an accepted proposal nobody can trace
    const p = svc.getProposal(pid);
    p.frontmatter.id = 'PROP-050';
    svc.repo.writeProposal({ ...p, frontmatter: { ...p.frontmatter, id: 'PROP-050' } });
    const u = await proposalDetail(svc, 'PROP-050');
    expect(u.diffUnavailable).toBe(true);
    expect(u.files.map((f) => f.change)).toEqual(['unknown']);
  });
});

describe('13: index/changelog edits keep a UTF-8 BOM', () => {
  it('add/remove index lines and changelog inserts preserve the BOM', () => {
    const idx = '﻿# Index\n\n- [`a.md`](a.md) — A\n';
    const added = addIndexEntry(idx, 'b.md', 'B');
    expect(added.startsWith('﻿# Index')).toBe(true);
    expect(added.match(/﻿/g)).toHaveLength(1);
    expect(removeIndexEntry(added, 'b.md').text).toBe(idx);
    const log = insertChangelogEntry('﻿# Log\r\n\r\n## 2026-01-01 — Initial\r\n', {
      date: '2026-02-02',
      proposalId: 'PROP-001',
      title: 't',
      requestId: 'REQ-001',
      requestTitle: 'r',
      files: [{ path: 'a.md', change: 'changed' }],
    });
    expect(log.startsWith('﻿# Log\r\n')).toBe(true);
    expect(log.match(/﻿/g)).toHaveLength(1);
  });
});
