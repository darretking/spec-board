// M13: the bundled demo project (R13-1…R13-4, R13-9) and safe project removal (R13-5…R13-8),
// plus the R13-10 fixes (identity fallback, missing base_commit diff, branch not in checkout).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, type Db } from '../src/db/db.js';
import { PROJECT_TABLES, Store } from '../src/db/store.js';
import { EventBus } from '../src/core/bus.js';
import { ProjectRegistry } from '../src/core/registry.js';
import { Orchestrator } from '../src/orchestrator/orchestrator.js';
import { WorktreeManager } from '../src/git/worktree.js';
import { DemoService, demoAssetsDir, demoBundlePath, readDemoMeta, DEMO_MARKER, type DemoMeta } from '../src/core/demo.js';
import { ProjectRemover } from '../src/core/removal.js';
import { TaskGitOps } from '../src/core/git-ops.js';
import { proposalDetail } from '../src/core/spec-reads.js';
import { validateProject } from '../src/validate/validate.js';
import { buildApp } from '../src/server/app.js';
import { startServer } from '../src/server/start.js';
import { runCli } from '../src/cli/index.js';
import { FakeAgentRunner } from '../src/agent/fake.js';
import type { AgentRunner } from '../src/agent/types.js';
import type { SeqEvent } from '../src/server/events.js';
import { GateRunner, cleanupDirs, gitIn, makeGitRepo, sleep, tmpDir, tmpHome, waitFor } from './helpers.js';

const META = readDemoMeta();
const BUNDLE = path.join(demoAssetsDir(), 'spec-board-demoproject.bundle');

interface DemoRt {
  home: string;
  db: Db;
  store: Store;
  bus: EventBus;
  events: SeqEvent[];
  registry: ProjectRegistry;
  worktrees: WorktreeManager;
  orch: Orchestrator;
  parent: string;
  demo: DemoService;
  remover: ProjectRemover;
  close(): Promise<void>;
}

const open: DemoRt[] = [];

function demoRuntime(opts: { runner?: AgentRunner; bundlePath?: string; meta?: DemoMeta; setupTimeoutS?: number } = {}): DemoRt {
  const home = tmpHome();
  const db = openDb(path.join(home, 'specboard.db'));
  const store = new Store(db);
  const bus = new EventBus();
  const events: SeqEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const registry = new ProjectRegistry(store, bus, { commitDelayMs: 0 });
  const worktrees = new WorktreeManager({ store, home, setupTimeoutS: () => opts.setupTimeoutS ?? 60 });
  const orch = new Orchestrator({ registry, store, runner: opts.runner ?? new GateRunner(), bus, home, worktrees });
  const parent = tmpDir('sb-demo-parent-');
  const demo = new DemoService({ registry, store, bus, defaultParent: parent, bundlePath: opts.bundlePath, meta: opts.meta });
  const remover = new ProjectRemover({ registry, store, home, worktrees });
  const rt: DemoRt = {
    home,
    db,
    store,
    bus,
    events,
    registry,
    worktrees,
    orch,
    parent,
    demo,
    remover,
    async close() {
      await orch.shutdown();
      registry.close();
      for (const s of registry.all()) await s.committer.flush().catch(() => undefined);
      db.close();
    },
  };
  open.push(rt);
  return rt;
}

afterEach(async () => {
  for (const r of open.splice(0)) await r.close().catch(() => undefined);
  delete process.env.SPECBOARD_DEMO_BUNDLE;
  await sleep(20);
  cleanupDirs();
});

/** A bundle built from the pinned demo plus `change` (committed), with matching metadata. */
function customBundle(change: (dir: string) => void, msg = 'change'): { bundle: string; meta: DemoMeta } {
  const work = tmpDir('sb-bundle-');
  const clone = path.join(work, 'repo');
  gitIn(work, '-c', 'core.autocrlf=false', 'clone', '-q', BUNDLE, clone);
  gitIn(clone, 'config', 'user.name', 'Test');
  gitIn(clone, 'config', 'user.email', 'test@specboard.invalid');
  change(clone);
  gitIn(clone, 'add', '-A');
  gitIn(clone, 'commit', '-q', '-m', msg);
  const bundle = path.join(work, 'demo.bundle');
  gitIn(clone, 'bundle', 'create', bundle, '--all');
  const buf = fs.readFileSync(bundle);
  return { bundle, meta: { repo: 'test', commit: gitIn(clone, 'rev-parse', 'HEAD'), bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') } };
}

/** Every row of every project-scoped table for `pid` (R13-8). */
function rowsOf(store: Store, pid: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of [...PROJECT_TABLES, 'sessions', 'projects'] as string[]) {
    const col = t === 'projects' ? 'id' : 'project_id';
    const n = store.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?`, pid)!.n;
    if (n) out[t] = n;
  }
  return out;
}

describe('the bundled demo (R13-1)', () => {
  it('ships a bundle whose sha256, size and HEAD match demo.json', () => {
    const buf = fs.readFileSync(BUNDLE);
    expect(buf.length).toBe(META.bytes);
    expect(createHash('sha256').update(buf).digest('hex')).toBe(META.sha256);
    expect(META.commit).toBe('451c96bedacce8d43fd33bc6e9e8fe25d91191cf');
    const heads = gitIn(os.tmpdir(), 'bundle', 'list-heads', BUNDLE);
    expect(heads).toContain(`${META.commit} refs/heads/main`);
    expect(heads).toContain(`${META.commit} HEAD`);
  });

  it('SPECBOARD_DEMO_BUNDLE must be an absolute local file path', () => {
    expect(() => demoBundlePath({ SPECBOARD_DEMO_BUNDLE: 'https://example.com/x.bundle' })).toThrow(/absolute local file path/);
    expect(() => demoBundlePath({ SPECBOARD_DEMO_BUNDLE: 'git@github.com:x/y.git' })).toThrow(/absolute local file path/);
    expect(() => demoBundlePath({ SPECBOARD_DEMO_BUNDLE: 'relative/x.bundle' })).toThrow(/absolute local file path/);
    expect(() => demoBundlePath({ SPECBOARD_DEMO_BUNDLE: '\\\\server\\share\\x.bundle' })).toThrow(/absolute local file path/);
    const abs = path.join(os.tmpdir(), 'x.bundle');
    expect(demoBundlePath({ SPECBOARD_DEMO_BUNDLE: abs })).toBe(abs);
    expect(demoBundlePath({})).toBe(BUNDLE);
  });
});

describe('DemoService.install', () => {
  it('clones the pinned bundle, removes the remote, marks and registers it as a demo with auto pickup off', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    expect(r.existing).toBe(false);
    expect(r.source).toBe('bundled');
    const dir = r.dir;
    expect(path.basename(dir)).toBe('specboard-demo');
    expect(gitIn(dir, 'rev-parse', 'HEAD')).toBe(META.commit);
    expect(gitIn(dir, 'remote')).toBe('');
    expect(gitIn(dir, 'config', 'core.autocrlf')).toBe('false');
    expect(gitIn(dir, 'status', '--porcelain')).toBe('');
    expect(fs.existsSync(`${dir}.partial`)).toBe(false);
    // R13-10: nothing is written into the demo's identity config
    expect(() => gitIn(dir, 'config', '--local', 'user.name')).toThrow();
    expect(validateProject(dir).filter((i) => i.severity === 'error')).toEqual([]);
    // R13-4: is_demo + install record + marker
    const row = rt.store.getProject(r.projectId)!;
    expect(row.isDemo).toBe(true);
    expect(row.autoPickup).toBe(false);
    const rec = rt.store.getDemoInstall(r.projectId)!;
    expect(rec.commit).toBe(META.commit);
    expect(rec.pathCreated).toBe(dir);
    expect(fs.readFileSync(path.join(dir, '.git', DEMO_MARKER), 'utf8').trim()).toBe(rec.installId);
    // R13-9: progress events
    const stages = rt.events.filter((e) => e.type === 'demo_progress').map((e) => (e as { stage: string }).stage);
    expect(stages).toEqual(['verifying', 'cloning', 'validating', 'registering', 'done']);
    // the board: REQ-001 with TASK-001/002 done and TASK-003 planned; summary marks the demo
    const snap = rt.registry.get(r.projectId).snapshot();
    expect(snap.requests.map((x) => x.id)).toEqual(['REQ-001']);
    expect(Object.fromEntries(snap.tasks.map((t) => [t.id, t.status]))).toEqual({ 'TASK-001': 'done', 'TASK-002': 'done', 'TASK-003': 'planned' });
    expect(snap.project.demo?.installedAt).toBe(rec.createdAt);
    // R13-10: the done tasks' branches are not in this checkout
    expect(snap.tasks.find((t) => t.id === 'TASK-001')!.branchMissing).toBe(true);
    expect(snap.tasks.find((t) => t.id === 'TASK-003')!.branchMissing).toBe(false);
    // R13-3: nothing auto-started
    await sleep(50);
    expect(rt.store.queue()).toEqual([]);
    expect(rt.orch.runningCount()).toBe(0);
  });

  it('never reuses a folder: -2 when the default exists, also for an explicit dir', async () => {
    const rt = demoRuntime();
    fs.mkdirSync(path.join(rt.parent, 'specboard-demo'));
    const r = await rt.demo.install();
    expect(path.basename(r.dir)).toBe('specboard-demo-2');
    const rt2 = demoRuntime();
    const target = path.join(tmpDir('sb-demo-explicit-'), 'mine');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'mine');
    const r2 = await rt2.demo.install({ dir: target });
    expect(r2.dir).toBe(`${target.replace(/\\/g, '/')}-2`);
    expect(fs.readdirSync(target)).toEqual(['keep.txt']);
  });

  it('refuses a relative dir', async () => {
    const rt = demoRuntime();
    await expect(rt.demo.install({ dir: 'relative/demo' })).rejects.toMatchObject({ status: 400 });
  });

  it('a second install returns the existing demo', async () => {
    const rt = demoRuntime();
    const a = await rt.demo.install();
    const b = await rt.demo.install({ dir: path.join(tmpDir(), 'other') });
    expect(b).toEqual({ projectId: a.projectId, dir: a.dir, source: 'bundled', existing: true });
    expect(rt.store.listProjects()).toHaveLength(1);
  });

  it('double-click race: concurrent installs share one clone (R13-9)', async () => {
    const rt = demoRuntime();
    const [a, b] = await Promise.all([rt.demo.install(), rt.demo.install()]);
    expect(a.projectId).toBe(b.projectId);
    expect(rt.store.listProjects()).toHaveLength(1);
    expect(fs.readdirSync(rt.parent)).toEqual(['specboard-demo']);
  });

  it('a bundle whose sha256 does not match is refused; nothing is registered or left behind', async () => {
    const bad = path.join(tmpDir('sb-badbundle-'), 'x.bundle');
    const buf = fs.readFileSync(BUNDLE);
    buf[buf.length - 1] = buf[buf.length - 1]! ^ 0xff;
    fs.writeFileSync(bad, buf);
    process.env.SPECBOARD_DEMO_BUNDLE = bad;
    const rt = demoRuntime();
    await expect(rt.demo.install()).rejects.toThrow(/failed verification: sha256/);
    expect(rt.store.listProjects()).toEqual([]);
    expect(fs.readdirSync(rt.parent)).toEqual([]);
    const errs = rt.events.filter((e) => e.type === 'demo_progress' && e.stage === 'error');
    expect(errs).toHaveLength(1);
  });

  it('a missing bundle is reported as an error (no other fallback)', async () => {
    process.env.SPECBOARD_DEMO_BUNDLE = path.join(tmpDir(), 'missing.bundle');
    const rt = demoRuntime();
    await expect(rt.demo.install()).rejects.toThrow(/bundled demo is missing/);
  });

  it('a bundle whose HEAD is not the pinned commit is refused', async () => {
    const { bundle, meta } = customBundle((d) => fs.writeFileSync(path.join(d, 'extra.txt'), 'x\n'));
    const rt = demoRuntime({ bundlePath: bundle, meta: { ...meta, commit: META.commit } });
    await expect(rt.demo.install()).rejects.toThrow(/not the pinned commit/);
    expect(rt.store.listProjects()).toEqual([]);
    expect(fs.readdirSync(rt.parent)).toEqual([]);
  });

  it('registers with auto pickup off even when the repo config turns it on (R13-3)', async () => {
    const { bundle, meta } = customBundle((d) => {
      const f = path.join(d, 'board', 'config.yml');
      fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('auto_pickup: false', 'auto_pickup: true'));
    });
    const rt = demoRuntime({ bundlePath: bundle, meta });
    const r = await rt.demo.install();
    expect(rt.registry.get(r.projectId).config().defaults.auto_pickup).toBe(true);
    expect(rt.store.getProject(r.projectId)!.autoPickup).toBe(false);
    void rt.orch.pump();
    await sleep(100);
    expect(rt.orch.runningCount()).toBe(0);
    expect(rt.store.queue()).toEqual([]);
  });

  it('a demo that fails validation is not registered and its clone is deleted', async () => {
    const { bundle, meta } = customBundle((d) => fs.writeFileSync(path.join(d, 'board', 'tasks', 'TASK-009-broken.md'), '---\nid: TASK-009\nstatus: nonsense\n---\n'));
    const rt = demoRuntime({ bundlePath: bundle, meta });
    await expect(rt.demo.install()).rejects.toThrow(/failed validation/);
    expect(rt.store.listProjects()).toEqual([]);
    expect(fs.readdirSync(rt.parent)).toEqual([]);
  });
});

describe('R13-10 on the demo', () => {
  it('the accepted proposal whose base_commit is not in the repo shows "Diff unavailable"', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    const d = await proposalDetail(rt.registry.get(r.projectId), 'PROP-001');
    expect(d.frontmatter.base_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(d.diffUnavailable).toBe(true);
    expect(d.files.every((f) => f.change === 'unknown')).toBe(true);
  });

  it('Changes of a done task whose branch is missing: notice, or the merge commit found by its trailer', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    const ops = new TaskGitOps({ registry: rt.registry, store: rt.store, orchestrator: rt.orch, worktrees: rt.worktrees, bus: rt.bus, home: rt.home });
    const missing = await ops.changes(r.projectId, 'TASK-002');
    expect(missing.source).toBe('missing');
    expect(missing.files).toEqual([]);
    // a merge commit carrying the Specboard-Task trailer on main
    fs.writeFileSync(path.join(r.dir, 'src', 'merged.js'), 'export const x = 1;\n');
    gitIn(r.dir, 'add', 'src/merged.js');
    gitIn(r.dir, '-c', 'user.name=T', '-c', 'user.email=t@x.invalid', 'commit', '-q', '-m', 'TASK-001: Auth core', '-m', 'Specboard-Task: TASK-001');
    const merged = await ops.changes(r.projectId, 'TASK-001');
    expect(merged.source).toBe('merged');
    expect(merged.mergedCommit).toBe(gitIn(r.dir, 'rev-parse', 'HEAD'));
    expect(merged.files.map((f) => f.path)).toEqual(['src/merged.js']);
  });

  it('board commits and the accept commit work without any git identity (no config written)', async () => {
    const empty = path.join(tmpDir('sb-noident-'), 'gitconfig');
    fs.writeFileSync(empty, '');
    const saved = { g: process.env.GIT_CONFIG_GLOBAL, n: process.env.GIT_CONFIG_NOSYSTEM };
    process.env.GIT_CONFIG_GLOBAL = empty;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      const rt = demoRuntime();
      const r = await rt.demo.install();
      const svc = rt.registry.get(r.projectId);
      const before = gitIn(r.dir, 'rev-parse', 'HEAD');
      // a board change (new request) → `board:` commit
      const rid = svc.createRequest('user', { text: 'Add a logout button' }).frontmatter.id;
      await svc.committer.flush();
      expect(gitIn(r.dir, 'rev-parse', 'HEAD')).not.toBe(before);
      expect(gitIn(r.dir, 'log', '-1', '--format=%an <%ae>|%s')).toMatch(/^Specboard <specboard@localhost>\|board: /);
      // a planning proposal accepted → the accept commit
      expect(svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'clear' }).ok).toBe(true);
      svc.createTask('agent', { request: rid, title: 'Logout button', createdVia: 'planner', spec_refs: [] });
      const p = svc.createProposal({ actor: 'system' }, { request: rid, title: 'logout', summary: 'Logout', rationale: 'Asked.', files: [{ path: 'features/logout.md', content: '# Logout\n', base: 'absent' }] });
      await svc.committer.flush();
      const acc = await svc.acceptProposal('user', p.frontmatter.id);
      expect(acc.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(gitIn(r.dir, 'log', '-1', '--format=%an|%s')).toMatch(/^Specboard\|spec: /);
      expect(fs.readFileSync(path.join(r.dir, '.git', 'config'), 'utf8')).not.toMatch(/\[user\]/);
    } finally {
      for (const [k, v] of [['GIT_CONFIG_GLOBAL', saved.g], ['GIT_CONFIG_NOSYSTEM', saved.n]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('removing the demo (R13-5…R13-8)', () => {
  it('a clean demo: the folder checks pass and the box starts ticked', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    // Specboard's own board commits are not user work
    rt.registry.get(r.projectId).createRequest('user', { text: 'Another request' });
    await rt.registry.get(r.projectId).committer.flush();
    const plan = await rt.remover.plan(r.projectId);
    expect(plan.isDemo).toBe(true);
    expect(plan.folder).toEqual({ safe: true, blocked: [], warnings: [] });
  });

  it('removal during a live session quiesces it, removes worktrees, branches, rows and the folder', async () => {
    const runner = new GateRunner();
    const rt = demoRuntime({ runner });
    const r = await rt.demo.install();
    const pid = r.projectId;
    const svc = rt.registry.get(pid);
    expect(svc.taskEvent('user', 'TASK-003', { type: 'start' }).ok).toBe(true);
    rt.orch.enqueue(pid, 'TASK-003', 'implementer');
    await waitFor(() => rt.orch.runningCount() === 1 && runner.sessions.length === 1, 'live session', 30_000);
    const wt = rt.store.getWorktree(pid, 'TASK-003')!.path;
    expect(fs.existsSync(path.join(wt, '.git'))).toBe(true);
    fs.writeFileSync(path.join(wt, 'agent-work.txt'), 'in progress\n'); // uncommitted agent work
    svc.appendMessage({ entityId: 'TASK-003', role: 'assistant', kind: 'text', content: { text: 'working' } });
    expect(Object.keys(rowsOf(rt.store, pid)).length).toBeGreaterThan(2);

    const s = await rt.remover.remove(pid, { deleteFolder: true });
    expect(rt.orch.runningCount()).toBe(0);
    expect(s.removed.folder).toBe(true);
    expect(s.leftovers).toEqual([]);
    expect(s.removed.worktrees.map((p) => p.replace(/\\/g, '/').toLowerCase())).toEqual([wt.replace(/\\/g, '/').toLowerCase()]);
    expect(s.removed.branches).toEqual(['specboard/TASK-003-tests-for-auth-and-login-endpo']);
    expect(fs.existsSync(wt)).toBe(false);
    expect(fs.existsSync(r.dir)).toBe(false);
    expect(fs.readdirSync(rt.parent)).toEqual([]);
    expect(rowsOf(rt.store, pid)).toEqual({});
    expect(rt.store.queue()).toEqual([]);
  });

  it('reinstall after remove reuses the id with no stale rows', async () => {
    const rt = demoRuntime();
    const a = await rt.demo.install();
    rt.registry.get(a.projectId).appendMessage({ entityId: 'REQ-001', role: 'user', kind: 'text', content: { text: 'hello' } });
    rt.store.raiseNeedsYou(a.projectId, 'REQ-001', 'question', 'q?');
    await rt.remover.remove(a.projectId, { deleteFolder: true });
    expect(rt.store.listProjects()).toEqual([]);
    const b = await rt.demo.install();
    expect(b.projectId).toBe(a.projectId);
    expect(b.dir).toBe(a.dir);
    expect(rt.store.messagesFor(b.projectId, 'REQ-001')).toEqual([]);
    expect(rt.store.openNeedsYou(b.projectId)).toEqual([]);
    expect(rowsOf(rt.store, b.projectId)).toEqual({ demo_installs: 1, projects: 1 });
    expect(rt.store.getDemoInstall(b.projectId)!.installId).toBe(fs.readFileSync(path.join(b.dir, '.git', DEMO_MARKER), 'utf8').trim());
  });

  it('a junction (or symlink) root blocks folder deletion', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    const moved = path.join(tmpDir('sb-moved-'), 'real');
    fs.renameSync(r.dir, moved);
    fs.symlinkSync(moved, r.dir, process.platform === 'win32' ? 'junction' : 'dir');
    const plan = await rt.remover.plan(r.projectId);
    expect(plan.folder!.safe).toBe(false);
    expect(plan.folder!.blocked.join(' ')).toMatch(/symbolic link or junction/);
    await expect(rt.remover.remove(r.projectId, { deleteFolder: true, forceFolder: true })).rejects.toMatchObject({ code: 'folder_blocked', status: 409 });
    expect(fs.existsSync(path.join(moved, 'board', 'config.yml'))).toBe(true);
    expect(rt.store.getProject(r.projectId)).toBeDefined(); // nothing happened
    try {
      fs.unlinkSync(r.dir); // the link only
    } catch {
      fs.rmdirSync(r.dir);
    }
    fs.renameSync(moved, r.dir); // back in place for the runtime's shutdown
  });

  it('a marker that does not match the install record blocks folder deletion', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    fs.writeFileSync(path.join(r.dir, '.git', DEMO_MARKER), 'someone-else\n');
    const plan = await rt.remover.plan(r.projectId);
    expect(plan.folder!.blocked.join(' ')).toMatch(/marker/);
    await expect(rt.remover.remove(r.projectId, { deleteFolder: true, forceFolder: true })).rejects.toMatchObject({ code: 'folder_blocked' });
    expect(fs.existsSync(r.dir)).toBe(true);
  });

  it('user work (changes, branches, own commits) unticks the box and needs a second confirmation', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    fs.writeFileSync(path.join(r.dir, 'notes.txt'), 'mine\n');
    let plan = await rt.remover.plan(r.projectId);
    expect(plan.folder!.safe).toBe(false);
    expect(plan.folder!.blocked).toEqual([]);
    expect(plan.folder!.warnings.join(' ')).toMatch(/Uncommitted or untracked changes: notes.txt/);
    gitIn(r.dir, 'add', 'notes.txt');
    gitIn(r.dir, '-c', 'user.name=Me', '-c', 'user.email=me@x.invalid', 'commit', '-q', '-m', 'my own work');
    gitIn(r.dir, 'branch', 'experiment');
    plan = await rt.remover.plan(r.projectId);
    expect(plan.folder!.warnings.join(' ')).toMatch(/Commits that Specboard did not make: [0-9a-f]+ my own work/);
    expect(plan.folder!.warnings.join(' ')).toMatch(/Branches that are not the demo's: experiment/);
    await expect(rt.remover.remove(r.projectId, { deleteFolder: true })).rejects.toMatchObject({ code: 'folder_unsafe', status: 409 });
    expect(rt.store.getProject(r.projectId)).toBeDefined();
    // the explicit second confirmation
    const s = await rt.remover.remove(r.projectId, { deleteFolder: true, forceFolder: true });
    expect(s.removed.folder).toBe(true);
    expect(fs.existsSync(r.dir)).toBe(false);
  });

  it('deletion never follows a junction inside the folder', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    const outside = tmpDir('sb-outside-');
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'keep me');
    fs.symlinkSync(outside, path.join(r.dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const s = await rt.remover.remove(r.projectId, { deleteFolder: true, forceFolder: true });
    expect(s.removed.folder).toBe(true);
    expect(fs.existsSync(r.dir)).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8')).toBe('keep me');
  });

  it('removing the demo without deleting the folder keeps it but drops worktrees, branches and rows', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    const svc = rt.registry.get(r.projectId);
    const wt = await rt.worktrees.ensureTask(svc, 'TASK-003');
    const s = await rt.remover.remove(r.projectId, { deleteFolder: false });
    expect(s.removed.folder).toBe(false);
    expect(fs.existsSync(path.join(r.dir, 'board', 'config.yml'))).toBe(true);
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(gitIn(r.dir, 'branch', '--list', 'specboard/*')).toBe('');
    expect(rowsOf(rt.store, r.projectId)).toEqual({});
  });

  it('a dirty demo worktree is kept unless confirmed', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    const svc = rt.registry.get(r.projectId);
    const wt = await rt.worktrees.ensureTask(svc, 'TASK-003');
    fs.writeFileSync(path.join(wt.path, 'wip.txt'), 'wip\n');
    const plan = await rt.remover.plan(r.projectId);
    expect(plan.worktrees).toMatchObject([{ entityId: 'TASK-003', dirty: true, exists: true }]);
    const s = await rt.remover.remove(r.projectId, {});
    expect(s.kept.worktrees).toMatchObject([{ reason: 'uncommitted changes' }]);
    expect(s.kept.branches).toEqual([wt.branch]);
    expect(fs.readFileSync(path.join(wt.path, 'wip.txt'), 'utf8')).toBe('wip\n');
  });
});

describe('removing a normal project (R13-6, R13-8)', () => {
  it('keeps the folder, its dirty worktree and branches; deletes the runtime rows; refuses deleteFolder', async () => {
    const rt = demoRuntime();
    const root = makeGitRepo({ init: true });
    const pid = rt.registry.add(root).id;
    const svc = rt.registry.get(pid);
    const rid = svc.createRequest('user', { text: 'x' }).frontmatter.id;
    expect(svc.requestEvent('user', rid, { type: 'activate_direct', reason: 't' }).ok).toBe(true);
    const tid = svc.createTask('user', { request: rid, title: 'Work', plan_first: false }).frontmatter.id;
    const wt = await rt.worktrees.ensureTask(svc, tid);
    fs.writeFileSync(path.join(wt.path, 'dirty.txt'), 'unsaved\n');
    rt.store.raiseNeedsYou(pid, tid, 'question', 'q');
    rt.store.createSession({ projectId: pid, entityId: tid, requestId: null, role: 'implementer', cwd: wt.path, mode: 'edit' });

    await expect(rt.remover.remove(pid, { deleteFolder: true })).rejects.toMatchObject({ status: 400, code: 'not_demo' });
    const plan = await rt.remover.plan(pid);
    expect(plan.folder).toBeNull();
    const s = await rt.remover.remove(pid, {});
    expect(s.removed).toEqual({ worktrees: [], branches: [], folder: false });
    expect(s.kept.worktrees).toHaveLength(1);
    expect(fs.readFileSync(path.join(wt.path, 'dirty.txt'), 'utf8')).toBe('unsaved\n');
    expect(gitIn(root, 'branch', '--list', wt.branch)).toContain(wt.branch);
    expect(fs.existsSync(path.join(root, 'board', 'config.yml'))).toBe(true);
    expect(rowsOf(rt.store, pid)).toEqual({});
  });

  it('every table with a project_id column is cleaned on removal (R13-8)', () => {
    const rt = demoRuntime();
    const tables = rt.store.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
    const scoped = tables.filter((t) => rt.store.db.all<{ name: string }>(`PRAGMA table_info(${t})`).some((c) => c.name === 'project_id'));
    const handled = new Set<string>([...PROJECT_TABLES, 'sessions', 'terminal_tokens']);
    expect(scoped.filter((t) => !handled.has(t))).toEqual([]);
  });
});

describe('HTTP routes', () => {
  const HOST = '127.0.0.1:4999';
  const TOKEN = 'm13-token';
  const headers = { host: HOST, authorization: `Bearer ${TOKEN}` };
  const json = { ...headers, 'content-type': 'application/json' };

  it('POST /api/projects/demo installs; GET …/removal plans; DELETE {deleteFolder} removes (400 for normal projects)', async () => {
    const rt = demoRuntime();
    const app = await buildApp({ store: rt.store, bus: rt.bus, registry: rt.registry, orchestrator: rt.orch, token: TOKEN, port: () => 4999, webRoot: path.join(rt.home, 'none'), home: rt.home, worktrees: rt.worktrees, demo: rt.demo, remover: rt.remover });
    try {
      const bad = await app.inject({ method: 'POST', url: '/api/projects/demo', headers: json, payload: { dir: 42 } });
      expect(bad.statusCode).toBe(400);
      const res = await app.inject({ method: 'POST', url: '/api/projects/demo', headers: json, payload: {} });
      expect(res.statusCode).toBe(200);
      const r = res.json() as { projectId: string; dir: string; existing: boolean };
      expect(r.existing).toBe(false);
      const list = (await app.inject({ method: 'GET', url: '/api/projects', headers })).json() as { id: string; demo: unknown }[];
      expect(list[0]!.demo).toBeTruthy();
      const plan = (await app.inject({ method: 'GET', url: `/api/projects/${r.projectId}/removal`, headers })).json() as { folder: { safe: boolean } };
      expect(plan.folder.safe).toBe(true);

      const root = makeGitRepo({ init: true });
      const normal = rt.registry.add(root).id;
      const refused = await app.inject({ method: 'DELETE', url: `/api/projects/${normal}`, headers: json, payload: { deleteFolder: true } });
      expect(refused.statusCode).toBe(400);
      expect(rt.store.getProject(normal)).toBeDefined();
      const plain = await app.inject({ method: 'DELETE', url: `/api/projects/${normal}`, headers });
      expect(plain.statusCode).toBe(200);
      expect(rt.store.getProject(normal)).toBeUndefined();

      const del = await app.inject({ method: 'DELETE', url: `/api/projects/${r.projectId}`, headers: json, payload: { deleteFolder: true } });
      expect(del.statusCode).toBe(200);
      expect((del.json() as { removed: { folder: boolean } }).removed.folder).toBe(true);
      expect(fs.existsSync(r.dir)).toBe(false);
    } finally {
      await app.close();
    }
  });
});

describe('specboard demo (CLI)', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.SPECBOARD_HOME;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.SPECBOARD_HOME;
    else process.env.SPECBOARD_HOME = saved;
  });

  async function cli(args: string[], cwd: string) {
    let out = '';
    let err = '';
    const code = await runCli(args, { out: (t) => (out += t), err: (t) => (err += t), cwd });
    return { code, out, err };
  }

  it('installs in-process without a server (relative dir resolved against the cwd), then reports the existing one', async () => {
    const home = tmpHome();
    const cwd = tmpDir('sb-cli-cwd-');
    const r = await cli(['demo', 'my-demo'], cwd);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const dir = path.join(cwd, 'my-demo');
    expect(r.out).toContain('Demo project ready at');
    expect(fs.existsSync(path.join(dir, 'board', 'config.yml'))).toBe(true);
    expect(fs.existsSync(path.join(home, 'server.json'))).toBe(false); // the lock was released
    const again = await cli(['demo', 'elsewhere'], cwd);
    expect(again.out).toContain('already installed');
    expect(fs.existsSync(path.join(cwd, 'elsewhere'))).toBe(false);
  });

  it('uses the running server when there is one (absolute dir)', async () => {
    const home = tmpHome();
    const srv = await startServer({ home, port: 0, runner: new FakeAgentRunner({ stepDelayMs: 0 }), webRoot: path.join(home, 'no-web'), commitDelayMs: 0, noScheduler: true, worktrees: false });
    try {
      const cwd = tmpDir('sb-cli-cwd-');
      const r = await cli(['demo', 'via-api'], cwd);
      expect(r.code).toBe(0);
      expect(r.out).toContain('via the running server');
      const row = srv.store.demoProject()!;
      expect(row.rootPath).toBe(path.join(cwd, 'via-api').replace(/\\/g, '/'));
    } finally {
      await srv.close();
    }
  });

  it('start prints the first-run hint when no project is registered', async () => {
    const { FIRST_RUN_HINT } = await import('../src/cli/commands.js');
    expect(FIRST_RUN_HINT).toBe('No projects yet — open the board and click Try the demo project, or run `specboard demo`.');
  });
});


// ------------------------------------------------------------------ review fixes (M13 code review)

/** A Specboard repo whose worktree setup script hangs (setup.ps1 on Windows, setup.sh elsewhere). */
function hangingSetupRepo(): string {
  const root = makeGitRepo({ init: true });
  fs.mkdirSync(path.join(root, '.specboard'), { recursive: true });
  fs.writeFileSync(path.join(root, '.specboard', 'setup.ps1'), 'Start-Sleep -Seconds 600\n');
  fs.writeFileSync(path.join(root, '.specboard', 'setup.sh'), 'sleep 600\n');
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-q', '-m', 'hanging setup');
  return root;
}

function startTask(rt: DemoRt, pid: string): string {
  const svc = rt.registry.get(pid);
  const rid = svc.createRequest('user', { text: 'x' }).frontmatter.id;
  expect(svc.requestEvent('user', rid, { type: 'activate_direct', reason: 't' }).ok).toBe(true);
  const tid = svc.createTask('user', { request: rid, title: 'Work', plan_first: false }).frontmatter.id;
  expect(svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
  rt.orch.enqueue(pid, tid, 'implementer');
  return tid;
}

describe('M13 review fixes', () => {
  it('#1 confirming the folder warnings does not discard dirty demo worktrees; discarding is its own flag', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    const svc = rt.registry.get(r.projectId);
    const wt = await rt.worktrees.ensureTask(svc, 'TASK-003');
    fs.writeFileSync(path.join(wt.path, 'wip.txt'), 'wip\n');
    fs.writeFileSync(path.join(r.dir, 'notes.txt'), 'folder warning\n');
    const s = await rt.remover.remove(r.projectId, { deleteFolder: true, forceFolder: true });
    expect(s.removed.folder).toBe(true);
    expect(s.kept.worktrees).toMatchObject([{ reason: 'uncommitted changes' }]);
    expect(fs.readFileSync(path.join(wt.path, 'wip.txt'), 'utf8')).toBe('wip\n');

    const rt2 = demoRuntime();
    const r2 = await rt2.demo.install();
    const wt2 = await rt2.worktrees.ensureTask(rt2.registry.get(r2.projectId), 'TASK-003');
    fs.writeFileSync(path.join(wt2.path, 'wip.txt'), 'wip\n');
    const s2 = await rt2.remover.remove(r2.projectId, { discardDirtyWorktrees: true });
    expect(s2.kept.worktrees).toEqual([]);
    expect(fs.existsSync(wt2.path)).toBe(false);
  });

  it('#2 removal kills the project’s hanging worktree setup and does not wait for other projects’ launches', async () => {
    const rt = demoRuntime({ setupTimeoutS: 600 });
    const a = rt.registry.add(hangingSetupRepo()).id;
    const b = rt.registry.add(hangingSetupRepo()).id;
    startTask(rt, a);
    startTask(rt, b);
    const inSetup = (pid: string) => rt.store.db.all<{ entity_id: string }>("SELECT entity_id FROM messages WHERE project_id = ? AND content LIKE '%Running .specboard/setup%'", pid).length > 0;
    await waitFor(() => inSetup(a) && inSetup(b), 'both setups running', 30_000);
    await sleep(300); // the scripts are really running
    const t0 = Date.now();
    await rt.remover.remove(a, {});
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(rt.store.getProject(a)).toBeUndefined();
    // b's launch is still in its setup (not awaited, not killed)
    expect(rt.store.getProject(b)).toBeDefined();
    expect(rt.store.getWorktree(b, rt.store.worktreesOf(b)[0]!.entityId)!.setupStatus).toBe('pending');
    const t1 = Date.now();
    await rt.remover.remove(b, {});
    expect(Date.now() - t1).toBeLessThan(20_000);
  });

  it('#3 ignored files (but not node_modules/) and stashes make the folder unsafe', async () => {
    const rt = demoRuntime();
    const r = await rt.demo.install();
    fs.mkdirSync(path.join(r.dir, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(r.dir, 'node_modules', 'x', 'index.js'), '');
    expect((await rt.remover.plan(r.projectId)).folder).toEqual({ safe: true, blocked: [], warnings: [] });
    fs.writeFileSync(path.join(r.dir, '.env'), 'SECRET=1\n');
    let plan = await rt.remover.plan(r.projectId);
    expect(plan.folder!.safe).toBe(false);
    expect(plan.folder!.warnings).toEqual(['Ignored files that would be deleted: .env']);
    fs.rmSync(path.join(r.dir, '.env'));
    fs.appendFileSync(path.join(r.dir, 'README.md'), 'local edit\n');
    gitIn(r.dir, '-c', 'user.name=Me', '-c', 'user.email=me@x.invalid', 'stash', '-q');
    plan = await rt.remover.plan(r.projectId);
    expect(plan.folder!.warnings).toEqual(['There are stashed changes (git stash list).']);
  });

  it('#4 a removal that fails after quiesce leaves a working project (board commits still land)', async () => {
    const rt = demoRuntime();
    const root = makeGitRepo({ init: true });
    const pid = rt.registry.add(root).id;
    const before = rt.registry.get(pid);
    const orig = rt.store.deleteProject.bind(rt.store);
    rt.store.deleteProject = () => {
      throw new Error('disk full');
    };
    await expect(rt.remover.remove(pid, {})).rejects.toThrow(/disk full/);
    rt.store.deleteProject = orig;
    expect(rt.store.getProject(pid)).toBeDefined();
    const svc = rt.registry.get(pid);
    expect(svc).not.toBe(before);
    const head = gitIn(root, 'rev-parse', 'HEAD');
    svc.createRequest('user', { text: 'after the failed removal' });
    await svc.committer.flush();
    expect(gitIn(root, 'rev-parse', 'HEAD')).not.toBe(head);
    expect(gitIn(root, 'log', '-1', '--format=%s')).toMatch(/^board: /);
  });

  it('#5 a stale registration at the default path is skipped (no 409)', async () => {
    const rt = demoRuntime();
    const stale = path.join(rt.parent, 'specboard-demo');
    fs.mkdirSync(stale);
    const { initProject } = await import('../src/init/init.js');
    initProject(stale, { name: 'Old demo', baseBranch: 'main' });
    rt.registry.add(stale);
    fs.rmSync(stale, { recursive: true, force: true }); // deleted by hand; still registered
    const r = await rt.demo.install();
    expect(path.basename(r.dir)).toBe('specboard-demo-2');
  });

  it('minor: UNC and root-relative target dirs are refused', async () => {
    const rt = demoRuntime();
    for (const dir of ['\\\\server\\share\\demo', '//server/share/demo', ...(process.platform === 'win32' ? ['\\demo', '/demo'] : [])]) {
      await expect(rt.demo.install({ dir })).rejects.toMatchObject({ status: 400 });
    }
    expect(rt.store.listProjects()).toEqual([]);
  });
});

describe('flaky-gate fix: index.lock', () => {
  it('git reads run with GIT_OPTIONAL_LOCKS=0 (no opportunistic index.lock)', async () => {
    const { git } = await import('../src/git/git.js');
    const root = makeGitRepo();
    const r = await git.read(root, ['-c', 'alias.ol=!echo "$GIT_OPTIONAL_LOCKS"', 'ol']);
    expect(r.stdout.trim()).toBe('0');
  });

  it('a board commit waits out a briefly held index.lock instead of failing', async () => {
    const { BoardCommitter } = await import('../src/core/committer.js');
    const root = makeGitRepo({ init: true });
    const errors: unknown[] = [];
    const c = new BoardCommitter({ root, baseBranch: () => 'main', enabled: () => true, delayMs: 0, onError: (e) => errors.push(e) });
    fs.writeFileSync(path.join(root, 'board', 'note.md'), 'x\n');
    const lock = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    setTimeout(() => fs.rmSync(lock, { force: true }), 250);
    c.touch('note');
    await c.flush();
    expect(errors).toEqual([]);
    expect(gitIn(root, 'log', '-1', '--format=%s')).toBe('board: note');
  });
});
