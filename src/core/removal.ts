// M13: removing a project (m13 §3, R13-5…R13-8). Specboard never deletes a user's repository:
// folder deletion is offered only for the demo, and only after the R13-5 checks; normal projects
// keep their folder, worktrees and branches (R13-6). Every removal quiesces the project first
// (R13-7) and deletes all of its runtime rows (R13-8).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalRoot, specboardHome } from '../config/paths.js';
import type { ProjectRow, Store } from '../db/store.js';
import { git } from '../git/git.js';
import { WorktreeManager } from '../git/worktree.js';
import type { TaskGitOps } from './git-ops.js';
import { ServiceError } from './project-service.js';
import type { ProjectRegistry } from './registry.js';

const DEMO_MARKER = 'specboard-demo-id';

function runGit(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Case-folded (Windows/macOS), forward-slash, realpath'd form for comparisons. */
const keyOf = (p: string) => canonicalRoot(p).key;
/** no realpath: compares the stored canonical path with what the folder resolves to now */
const plain = (p: string) => {
  let n = path.resolve(p).replace(/\\/g, '/');
  if (n.length > 3 && n.endsWith('/')) n = n.slice(0, -1);
  return process.platform === 'win32' || process.platform === 'darwin' ? n.toLowerCase() : n;
};
const isWithin = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);

// ------------------------------------------------------------------ deletion walker (R13-5)

function unlinkLink(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p); // a Windows directory junction / dir symlink: removes the link, not the target
  }
}

/** Delete one tree; links and junctions are removed as links and never followed. */
function walkRemove(p: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (st.isSymbolicLink()) return unlinkLink(p);
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(p)) walkRemove(path.join(p, name));
    fs.rmdirSync(p);
    return;
  }
  try {
    fs.unlinkSync(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EACCES') throw e;
    fs.chmodSync(p, 0o666); // git object files are read-only on Windows
    fs.unlinkSync(p);
  }
}

/** Remove a tree with retries (Windows: virus scanners, indexers, just-closed handles). */
export async function removeTree(p: string, tries = 6): Promise<void> {
  let delay = 100;
  for (let i = 0; ; i++) {
    try {
      walkRemove(p);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= tries - 1 || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(code ?? '')) throw e;
      await sleep(delay);
      delay = Math.min(delay * 2, 3000);
    }
  }
}

// ------------------------------------------------------------------ types

export interface RemovalWorktree {
  entityId: string;
  path: string;
  branch: string | null;
  exists: boolean;
  dirty: boolean;
}

export interface FolderChecks {
  /** every check passed: "Also delete the folder" starts ticked */
  safe: boolean;
  /** checks that make deletion impossible (not our folder, a link, a protected path) */
  blocked: string[];
  /** user work that deletion would destroy: needs an explicit second confirmation */
  warnings: string[];
}

/** GET /api/projects/:pid/removal — what the confirm dialog shows. */
export interface RemovalPlan {
  projectId: string;
  name: string;
  root: string;
  isDemo: boolean;
  worktrees: RemovalWorktree[];
  /** null for normal projects (the folder is never offered) */
  folder: FolderChecks | null;
}

export interface RemovalSummary {
  projectId: string;
  root: string;
  isDemo: boolean;
  removed: { worktrees: string[]; branches: string[]; folder: boolean };
  kept: { worktrees: { path: string; branch: string | null; reason: string }[]; branches: string[]; folder: string | null; folderReasons: string[] };
  /** paths that could not be deleted (reported, never hidden) */
  leftovers: string[];
}

export interface ProjectRemoverOptions {
  registry: ProjectRegistry;
  store: Store;
  home?: string;
  worktrees?: WorktreeManager;
  gitOps?: TaskGitOps;
}

export class ProjectRemover {
  private removing = new Set<string>();
  private readonly wm: WorktreeManager;
  private readonly home: string;

  constructor(private readonly o: ProjectRemoverOptions) {
    this.home = o.home ?? specboardHome();
    this.wm = o.worktrees ?? new WorktreeManager({ store: o.store, home: this.home, setupTimeoutS: () => 60 });
  }

  private row(pid: string): ProjectRow {
    const row = this.o.store.getProject(pid);
    if (!row) throw new ServiceError(`Project ${pid} is not registered.`, 'not_found', 404);
    return row;
  }

  private async worktrees(pid: string): Promise<RemovalWorktree[]> {
    const out: RemovalWorktree[] = [];
    for (const w of this.o.store.worktreesOf(pid)) {
      const exists = fs.existsSync(path.join(w.path, '.git'));
      let dirty = false;
      if (exists) {
        const st = await runGit(w.path, ['status', '--porcelain']);
        dirty = st.code !== 0 || st.stdout.trim().length > 0;
      }
      out.push({ entityId: w.entityId, path: w.path, branch: w.branch, exists, dirty });
    }
    return out;
  }

  async plan(pid: string): Promise<RemovalPlan> {
    const row = this.row(pid);
    const worktrees = await this.worktrees(pid);
    return {
      projectId: row.id,
      name: row.name,
      root: row.rootPath,
      isDemo: row.isDemo,
      worktrees,
      folder: row.isDemo ? await this.folderChecks(row) : null,
    };
  }

  /**
   * R13-5: may the demo's folder be deleted? Worktrees are not part of this: the demo's agent work
   * lives on specboard/* branches; dirty worktrees are listed and kept (R13-6).
   */
  async folderChecks(row: ProjectRow): Promise<FolderChecks> {
    const blocked: string[] = [];
    const warnings: string[] = [];
    const root = row.rootPath;
    const rec = this.o.store.getDemoInstall(row.id);
    const done = (): FolderChecks => ({ safe: blocked.length === 0 && warnings.length === 0, blocked, warnings });
    if (!row.isDemo) {
      blocked.push('Only the demo project’s folder can be deleted; Specboard never deletes your repositories.');
      return done();
    }
    if (!rec) blocked.push('There is no install record for this demo, so Specboard cannot tell the folder is the one it created.');
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(root);
    } catch {
      blocked.push(`The folder ${root} does not exist.`);
      return done();
    }
    if (st.isSymbolicLink()) blocked.push('The project folder is a symbolic link or junction.');
    else if (!st.isDirectory()) blocked.push('The project path is not a folder.');
    let real = root;
    try {
      real = fs.realpathSync.native(root);
    } catch {
      /* keep */
    }
    if (rec && plain(real) !== plain(rec.pathCreated)) {
      blocked.push(`The folder resolves to ${real.replace(/\\/g, '/')}, not the folder Specboard created (${rec.pathCreated}).`);
    }
    // protected locations
    const k = keyOf(root);
    const protectedPaths: [string, string][] = [
      [os.homedir(), 'your home folder'],
      [this.home, 'the Specboard home (SPECBOARD_HOME)'],
    ];
    if (plain(path.parse(path.resolve(root)).root) === plain(root)) blocked.push('The folder is a drive root.');
    for (const [p, what] of protectedPaths) {
      const pk = keyOf(p);
      if (isWithin(pk, k)) blocked.push(`The folder is ${pk === k ? '' : 'a parent of '}${what}.`);
    }
    for (const other of this.o.store.listProjects()) {
      if (other.id === row.id) continue;
      if (isWithin(other.rootKey, k) || isWithin(k, other.rootKey)) blocked.push(`The folder contains or is inside another registered project (${other.name}).`);
    }
    // the clone's own git dir and marker
    const dotGit = path.join(root, '.git');
    let gitOk = false;
    try {
      const g = fs.lstatSync(dotGit);
      gitOk = g.isDirectory() && !g.isSymbolicLink();
    } catch {
      gitOk = false;
    }
    if (!gitOk) blocked.push('.git is not a real directory in the folder.');
    else if (rec) {
      let marker = '';
      try {
        marker = fs.readFileSync(path.join(dotGit, DEMO_MARKER), 'utf8').trim();
      } catch {
        marker = '';
      }
      if (marker !== rec.installId) blocked.push('The demo marker in .git does not match this install (the folder may have been replaced).');
    }
    if (blocked.length || !gitOk) return done();

    // user work (R13-5): status, branches, commits after the pinned commit
    const base = (() => {
      try {
        return this.o.registry.get(row.id).config().base_branch;
      } catch {
        return 'main';
      }
    })();
    // ignored files too (a .env is user data); node_modules/ is reinstallable and does not count
    const status = await runGit(root, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching']);
    const list = (xs: string[]) => `${xs.slice(0, 5).join(', ')}${xs.length > 5 ? `, … (${xs.length})` : ''}`;
    if (status.code !== 0) warnings.push(`git status failed: ${status.stderr.trim()}`);
    else {
      const lines = status.stdout.split(/\r?\n/).filter(Boolean);
      const changed = lines.filter((l) => !l.startsWith('!! ')).map((l) => l.slice(3));
      const ignored = lines
        .filter((l) => l.startsWith('!! '))
        .map((l) => l.slice(3).replace(/^"|"$/g, ''))
        .filter((f) => !/(^|\/)node_modules(\/|$)/.test(f));
      if (changed.length) warnings.push(`Uncommitted or untracked changes: ${list(changed)}`);
      if (ignored.length) warnings.push(`Ignored files that would be deleted: ${list(ignored)}`);
    }
    if ((await runGit(root, ['rev-parse', '-q', '--verify', 'refs/stash'])).code === 0) warnings.push('There are stashed changes (git stash list).');
    const refs = await runGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']);
    const own = refs.stdout.split(/\r?\n/).filter((b) => b && b !== base && !b.startsWith('specboard/'));
    if (own.length) warnings.push(`Branches that are not the demo's: ${own.join(', ')}`);
    if (rec) {
      if ((await runGit(root, ['cat-file', '-e', `${rec.commit}^{commit}`])).code !== 0) warnings.push('The pinned demo commit is no longer in the history (it was rewritten).');
      else {
        const log = await runGit(root, ['log', '--format=%h%x1f%s%x1f%B%x1e', `refs/heads/${base}`, `^${rec.commit}`]);
        const foreign = log.stdout
          .split('\x1e')
          .map((e) => e.trim())
          .filter(Boolean)
          .map((e) => e.split('\x1f'))
          .filter(([, subject = '', body = '']) => !/^(board|spec):/.test(subject) && !/^Specboard-(Task|Proposal):/m.test(body));
        if (foreign.length) warnings.push(`Commits that Specboard did not make: ${foreign.slice(0, 3).map(([h, s]) => `${h} ${s}`).join('; ')}${foreign.length > 3 ? ` (+${foreign.length - 3} more)` : ''}`);
      }
    }
    return done();
  }

  /**
   * DELETE /api/projects/:pid. `deleteFolder` only for the demo (400 otherwise); a folder with
   * warnings needs `forceFolder` (the second confirmation), blocked ones are refused. Dirty demo
   * worktrees are kept unless `discardDirtyWorktrees` (its own confirmation, R13-6). Resolves when
   * everything is stopped and removed (R13-7).
   */
  async remove(pid: string, opts: { deleteFolder?: boolean; forceFolder?: boolean; discardDirtyWorktrees?: boolean } = {}): Promise<RemovalSummary> {
    const row = this.row(pid);
    const deleteFolder = opts.deleteFolder === true;
    const force = opts.forceFolder === true;
    const discardDirty = opts.discardDirtyWorktrees === true;
    if (deleteFolder && !row.isDemo) throw new ServiceError('Only the demo project’s folder can be deleted; Specboard never deletes your repositories.', 'not_demo', 400);
    if (deleteFolder) {
      const c = await this.folderChecks(row);
      if (c.blocked.length) throw new ServiceError(`The folder cannot be deleted: ${c.blocked.join(' ')}`, 'folder_blocked', 409, { reasons: c.blocked });
      if (c.warnings.length && !force) throw new ServiceError(`Deleting the folder would lose work: ${c.warnings.join(' ')}`, 'folder_unsafe', 409, { reasons: c.warnings });
    }
    if (this.removing.has(pid)) throw new ServiceError(`${row.name} is already being removed.`, 'busy', 409);
    this.removing.add(pid);
    const summary: RemovalSummary = {
      projectId: pid,
      root: row.rootPath,
      isDemo: row.isDemo,
      removed: { worktrees: [], branches: [], folder: false },
      kept: { worktrees: [], branches: [], folder: row.rootPath, folderReasons: [] },
      leftovers: [],
    };
    const reg = this.o.registry;
    let unregistered = false;
    try {
      const svc = reg.get(pid);
      // ---- R13-7: quiesce
      await reg.quiesce(pid);
      await this.wm.killSetup(pid);
      await this.o.gitOps?.quiesce();
      const top = (await runGit(svc.root, ['rev-parse', '--show-toplevel'])).stdout.trim() || svc.root;
      await git.serial(top, async () => undefined); // the root's write queue is drained

      // ---- worktrees (R13-6)
      const wts = await this.worktrees(pid);
      for (const w of wts) {
        if (!row.isDemo) {
          if (w.exists) summary.kept.worktrees.push({ path: w.path, branch: w.branch, reason: 'normal projects keep their worktrees' });
          continue;
        }
        if (w.dirty && !discardDirty) {
          summary.kept.worktrees.push({ path: w.path, branch: w.branch, reason: 'uncommitted changes' });
          continue;
        }
        try {
          await this.wm.removeWorktree(svc, w.entityId, { deleteBranch: false });
          if (w.exists) summary.removed.worktrees.push(w.path);
          if (fs.existsSync(w.path)) summary.leftovers.push(w.path);
        } catch (e) {
          summary.kept.worktrees.push({ path: w.path, branch: w.branch, reason: `removal failed: ${(e as Error).message}` });
        }
      }
      // ---- the demo's specboard/* branches (normal projects keep theirs: they may hold unmerged work)
      if (row.isDemo) {
        const keep = new Set(summary.kept.worktrees.map((w) => w.branch).filter((b): b is string => !!b));
        const refs = await runGit(top, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/specboard/']);
        await git.serial(top, async () => {
          for (const b of refs.stdout.split(/\r?\n/).filter(Boolean)) {
            if (keep.has(b)) {
              summary.kept.branches.push(b);
              continue;
            }
            const d = await runGit(top, ['branch', '-D', '--', b]);
            if (d.code === 0) summary.removed.branches.push(b);
            else summary.kept.branches.push(b);
          }
          await runGit(top, ['worktree', 'prune']);
        });
      }

      // ---- the demo folder (R13-5): re-checked now that everything has stopped
      let folderOk = false;
      if (deleteFolder) {
        const c = await this.folderChecks(row);
        if (c.blocked.length || (c.warnings.length && !force)) summary.kept.folderReasons = [...c.blocked, ...c.warnings];
        else folderOk = true;
      }

      // ---- unregister: project row + every runtime row (R13-8)
      reg.unregister(pid);
      unregistered = true;

      if (folderOk) {
        const left = await deleteFolder_(row.rootPath);
        if (left) summary.leftovers.push(left);
        else {
          summary.removed.folder = true;
          summary.kept.folder = null;
        }
      }
      return summary;
    } catch (e) {
      // the project stays registered: give it a fresh service (committer, watcher) — the quiesced
      // one drops board commits
      if (!unregistered) reg.forget(pid);
      throw e;
    } finally {
      reg.release(pid);
      this.removing.delete(pid);
    }
  }
}

/**
 * R13-5: rename the folder to `<name>.deleting-<n>` first (so a half-deleted tree never looks like
 * the project), then delete it without following links. Returns a leftover path, or null.
 */
async function deleteFolder_(root: string): Promise<string | null> {
  const parent = path.dirname(root);
  const name = path.basename(root);
  let target = root;
  for (let n = 1; n < 100; n++) {
    const cand = path.join(parent, `${name}.deleting-${n}`);
    if (fs.existsSync(cand)) continue;
    let delay = 100;
    for (let i = 0; i < 6; i++) {
      try {
        fs.renameSync(root, cand);
        target = cand;
        break;
      } catch {
        await sleep(delay);
        delay = Math.min(delay * 2, 2000);
      }
    }
    break; // renamed, or delete in place
  }
  try {
    await removeTree(target);
  } catch {
    /* reported below */
  }
  return fs.existsSync(target) ? target.replace(/\\/g, '/') : null;
}
