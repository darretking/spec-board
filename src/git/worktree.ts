// Worktrees (m4-contracts §3, §4, R4-7, R4-9…R4-12): task and request worktrees, prep (copy set +
// setup hook), commit per turn, reset for undo, removal. Implements the orchestrator's workdir /
// commitTurn seams.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, GitError, noHooksArgs, type GitResult } from './git.js';
import type { Store } from '../db/store.js';
import type { ProjectService } from '../core/project-service.js';
import { ServiceError } from '../core/project-service.js';
import { resolveSpawn, which } from '../util/spawn.js';
import { killTree } from '../util/proc.js';
import { scrubEnv } from '../util/env.js';

const LP = ['-c', 'core.longpaths=true'];
/** plans directory name inside a worktree (git-ignored via info/exclude) */
export const PLAN_DIR_NAME = '.specboard-plans';

/** git with core.longpaths on every call in/for a worktree (R4-11). Not queued: callers serialize. */
async function g(cwd: string, args: string[]): Promise<GitResult> {
  return git.read(cwd, [...LP, ...args]);
}
async function gOk(cwd: string, args: string[]): Promise<string> {
  const r = await g(cwd, args);
  if (r.code !== 0) throw new GitError([...LP, ...args], r);
  return r.stdout;
}

const tmpFile = (prefix: string, ext: string) => path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
/**
 * Canonical form for comparing worktree paths with `git worktree list` output. Resolves the
 * nearest existing ancestor with realpath.native so Windows 8.3 short names (C:\Users\CHRIST~1)
 * and symlinked homes compare equal to the long paths git reports.
 */
export const norm = (p: string) => {
  let abs = path.resolve(p);
  let rest = '';
  for (;;) {
    try {
      abs = path.join(fs.realpathSync.native(abs), rest);
      break;
    } catch {
      const parent = path.dirname(abs);
      if (parent === abs) break;
      rest = rest ? path.join(path.basename(abs), rest) : path.basename(abs);
      abs = parent;
    }
  }
  const r = abs.replace(/\\/g, '/');
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `specboard/<TASK-id>-<slug>` with an ASCII slug of at most 30 characters (§3). */
export function branchName(taskId: string, title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/, '');
  return `specboard/${taskId}${slug ? `-${slug}` : ''}`;
}

/** R4-12: redact common secret patterns in setup output. */
export function redactLine(line: string): string {
  return line
    .replace(/(authorization\s*:\s*)(bearer|basic|token)\s+\S+/gi, '$1$2 ***')
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
    .replace(/(_authToken|_auth|_password)\s*=\s*\S+/gi, '$1=***')
    .replace(/((?:[A-Za-z0-9_.-]*)(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1***')
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, '$1***@')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '***');
}

export class SetupError extends ServiceError {
  constructor(
    message: string,
    readonly tail: string,
  ) {
    super(message, 'setup_failed', 409);
  }
}

export interface RepoInfo {
  /** repository top-level (forward slashes as git prints them) */
  top: string;
  /** project root relative to top ('' or 'sub/dir/') */
  prefix: string;
}

export interface CommitResult {
  commit: string | null;
  warnings: string[];
}

export interface WorktreeManagerOptions {
  store: Store;
  home: string;
  setupTimeoutS?: () => number;
  /** test hook: force the platform's setup-script choice */
  platform?: NodeJS.Platform;
}

interface WtEntry {
  path: string;
  head?: string;
  branch?: string;
  detached?: boolean;
  prunable?: boolean;
}

function parseWorktreeList(out: string): WtEntry[] {
  const list: WtEntry[] = [];
  let cur: WtEntry | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9) };
      list.push(cur);
    } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7);
    else if (cur && line === 'detached') cur.detached = true;
    else if (cur && line.startsWith('prunable')) cur.prunable = true;
  }
  return list;
}

/** Git for Windows bash (never System32\bash.exe, which is WSL — D-34). */
export async function gitBashPath(): Promise<string | null> {
  const fixed = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'];
  for (const f of fixed) if (fs.existsSync(f)) return f;
  try {
    const exec = (await git.out(process.cwd(), ['--exec-path'])).trim();
    for (const rel of ['../../bin/bash.exe', '../../../bin/bash.exe']) {
      const p = path.resolve(exec, rel);
      if (fs.existsSync(p) && !/system32/i.test(p)) return p;
    }
  } catch {
    /* no git */
  }
  return null;
}

export class WorktreeManager {
  private repoCache = new Map<string, RepoInfo | null>();
  /** setup processes per worktree path (killed on removal, R4-11) */
  private procs = new Map<string, Set<number>>();

  constructor(private readonly o: WorktreeManagerOptions) {}

  private get store(): Store {
    return this.o.store;
  }

  async repoInfo(root: string): Promise<RepoInfo | null> {
    const k = norm(root);
    if (this.repoCache.has(k)) return this.repoCache.get(k)!;
    const top = await git.read(root, ['rev-parse', '--show-toplevel']);
    if (top.code !== 0) {
      this.repoCache.set(k, null);
      return null;
    }
    const prefix = (await git.read(root, ['rev-parse', '--show-prefix'])).stdout.trim();
    const info = { top: top.stdout.trim(), prefix };
    this.repoCache.set(k, info);
    return info;
  }

  worktreePath(projectId: string, entityId: string): string {
    return path.join(this.o.home, 'worktrees', projectId, entityId);
  }

  // ---------------------------------------------------------------- task worktrees

  /**
   * Create or reuse the task worktree (§3, R4-9) and prepare it if it is not prepared yet (R4-10).
   * Returns the session cwd (the project folder inside the worktree).
   */
  async ensureTask(svc: ProjectService, taskId: string, opts: { recut?: boolean } = {}): Promise<{ path: string; cwd: string; branch: string }> {
    const info = await this.repoInfo(svc.root);
    if (!info) throw new ServiceError(`${svc.root} is not a git repository.`, 'not_repo');
    const task = svc.getTask(taskId).frontmatter;
    const base = svc.config().base_branch;
    let start = base;
    if (task.parent_task) {
      const lead = svc.getTask(task.parent_task).frontmatter;
      if (!lead.branch) throw new ServiceError(`${taskId} is a subtask of ${lead.id}, which has no branch yet. Start ${lead.id} first.`, 'lead_has_no_branch', 409);
      start = lead.branch;
    }
    const branch = task.branch ?? branchName(taskId, task.title); // R4-9: reuse once set
    const wt = this.worktreePath(svc.id, taskId);
    fs.mkdirSync(path.dirname(wt), { recursive: true });

    let added = false;
    let recut: string | null = null;
    /**
     * A branch with no commits of its own (its tip is an ancestor of the base) is re-cut from the
     * current base tip when the base has moved — e.g. the user pulled a dependency merged on
     * GitHub after the branch was first cut. Only with a clean worktree; otherwise left alone.
     */
    const recutFromBase = async (dir: string | null): Promise<void> => {
      if (!opts.recut || task.parent_task) return; // only on a (re)start; subtasks fork from a lead checkpoint on purpose (R6-10)
      const tip = (await g(info.top, ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`])).stdout.trim();
      const baseTip = (await g(info.top, ['rev-parse', '-q', '--verify', `refs/heads/${base}^{commit}`])).stdout.trim();
      if (!tip || !baseTip || tip === baseTip) return;
      if ((await g(info.top, ['merge-base', '--is-ancestor', tip, baseTip])).code !== 0) return; // has own commits
      if (dir) {
        const st = await g(dir, ['status', '--porcelain']);
        if (st.code !== 0 || st.stdout.trim()) return;
        if ((await g(dir, ['reset', '-q', '--hard', baseTip])).code !== 0) return;
      } else if ((await g(info.top, ['branch', '-f', branch, baseTip])).code !== 0) return;
      recut = baseTip;
    };
    await git.serial(info.top, async () => {
      await g(info.top, ['worktree', 'prune']);
      const list = parseWorktreeList((await g(info.top, ['worktree', 'list', '--porcelain'])).stdout);
      const mine = list.find((e) => norm(e.path) === norm(wt));
      if (mine && mine.branch === `refs/heads/${branch}` && fs.existsSync(path.join(wt, '.git'))) {
        await recutFromBase(wt);
        return; // reuse
      }
      added = true;
      if (mine) await g(info.top, ['worktree', 'remove', '--force', wt]);
      if (fs.existsSync(wt)) fs.renameSync(wt, `${wt}.stale-${Date.now()}`);
      const exists = (await g(info.top, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
      // not checked out anywhere else (the add below fails cleanly if it is)
      if (exists && !list.some((e) => e.branch === `refs/heads/${branch}`)) await recutFromBase(null);
      const args = exists ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '-b', branch, wt, start];
      const r = await g(info.top, args);
      if (r.code !== 0) {
        const m = /already (?:checked out|used by worktree) at '?([^'\n]+)'?/i.exec(r.stderr);
        if (m) throw new ServiceError(`Branch ${branch} is already checked out at ${m[1]!.trim()}. Switch that checkout to another branch, then retry.`, 'branch_checked_out');
        throw new GitError([...LP, ...args], r);
      }
    });
    const row = this.store.getWorktree(svc.id, taskId);
    if (!row || norm(row.path) !== norm(wt) || row.branch !== branch) {
      this.store.upsertWorktree({ projectId: svc.id, entityId: taskId, path: wt, branch });
    }
    if (added) {
      // review #9: a (re-)created worktree has none of the copies or setup output → prepare again
      this.store.setWorktreeSetup(svc.id, taskId, 'pending');
      this.store.setWorktreeCopies(svc.id, taskId, []);
    }
    if (!task.branch) svc.setTaskBranch(taskId, branch);
    if (recut) {
      svc.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: `${base} moved since ${branch} was cut and the branch had no commits yet, so it was re-cut from ${base} (${String(recut).slice(0, 7)}).` } });
    }
    if (this.store.getWorktree(svc.id, taskId)?.setupStatus !== 'ok') await this.prepare(svc, taskId, info, wt, base);
    return { path: wt, cwd: info.prefix ? path.join(wt, info.prefix) : wt, branch };
  }

  /** Mark a task worktree for re-preparation (Retry setup). */
  resetSetup(projectId: string, taskId: string): void {
    if (this.store.getWorktree(projectId, taskId)) this.store.setWorktreeSetup(projectId, taskId, 'pending');
  }

  // ---------------------------------------------------------------- request worktrees (D-21)

  async ensureRequest(svc: ProjectService, requestId: string): Promise<{ path: string; cwd: string }> {
    const info = await this.repoInfo(svc.root);
    if (!info) throw new ServiceError(`${svc.root} is not a git repository.`, 'not_repo');
    const base = svc.config().base_branch;
    const wt = this.worktreePath(svc.id, requestId);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    await git.serial(info.top, async () => {
      await g(info.top, ['worktree', 'prune']);
      const list = parseWorktreeList((await g(info.top, ['worktree', 'list', '--porcelain'])).stdout);
      const mine = list.find((e) => norm(e.path) === norm(wt));
      if (mine && fs.existsSync(path.join(wt, '.git'))) return;
      if (mine) await g(info.top, ['worktree', 'remove', '--force', wt]);
      if (fs.existsSync(wt)) fs.renameSync(wt, `${wt}.stale-${Date.now()}`);
      await gOk(info.top, ['worktree', 'add', '--detach', wt, base]);
    });
    // refreshed to the base tip before each launch
    await git.serial(wt, () => gOk(wt, ['checkout', '-q', '--detach', base]));
    this.store.upsertWorktree({ projectId: svc.id, entityId: requestId, path: wt, branch: null });
    this.store.setWorktreeSetup(svc.id, requestId, 'ok');
    return { path: wt, cwd: info.prefix ? path.join(wt, info.prefix) : wt };
  }

  // ---------------------------------------------------------------- prep (D-35, R4-12)

  async prepare(svc: ProjectService, taskId: string, info: RepoInfo, wt: string, base: string): Promise<void> {
    this.store.setWorktreeSetup(svc.id, taskId, 'pending');
    try {
      const { copied, warnings } = await this.copySet(info.top, wt, base);
      this.store.setWorktreeCopies(svc.id, taskId, copied);
      for (const w of warnings) svc.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: w } });
      if (copied.length)
        svc.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: `Copied ${copied.length} ignored path(s) into the worktree: ${copied.slice(0, 8).join(', ')}${copied.length > 8 ? ', …' : ''}` } });
      await this.runSetup(svc, taskId, info, wt, base);
      this.store.setWorktreeSetup(svc.id, taskId, 'ok');
    } catch (e) {
      this.store.setWorktreeSetup(svc.id, taskId, 'failed');
      throw e;
    }
  }

  /** Untracked+ignored paths in the user checkout to copy: `.env*` at any depth + `.worktreeinclude` (from base). */
  async listCopySet(top: string, base: string): Promise<string[]> {
    const ls = async (extra: string[]) =>
      (await gOk(top, ['ls-files', '--others', '--ignored', ...extra, '--directory', '-z'])).split('\0').filter(Boolean);
    const ignored = await ls(['--exclude-standard']);
    const baseName = (p: string) => p.replace(/\/$/, '').split('/').pop() ?? '';
    const out = new Set(ignored.filter((p) => baseName(p).toLowerCase().startsWith('.env')));
    const inc = await g(top, ['show', `${base}:.worktreeinclude`]);
    if (inc.code === 0 && inc.stdout.trim()) {
      const tf = tmpFile('sb-wtinclude', '.txt');
      fs.writeFileSync(tf, inc.stdout);
      try {
        const matched = await ls([`--exclude-from=${tf}`]);
        const ignoredSet = new Set(ignored);
        const underIgnoredDir = (p: string) => ignored.some((d) => d.endsWith('/') && p.startsWith(d));
        for (const m of matched) {
          if (ignoredSet.has(m) || underIgnoredDir(m)) out.add(m);
          else if (m.endsWith('/')) for (const a of ignored) if (a.startsWith(m)) out.add(a);
        }
      } finally {
        fs.rmSync(tf, { force: true });
      }
    }
    // drop entries inside another (directory) entry
    const all = [...out].sort();
    return all.filter((p) => !all.some((d) => d !== p && d.endsWith('/') && p.startsWith(d)));
  }

  private async copySet(top: string, wt: string, base: string): Promise<{ copied: string[]; warnings: string[] }> {
    const entries = await this.listCopySet(top, base);
    const copied: string[] = [];
    const warnings: string[] = [];
    const topReal = fs.realpathSync.native(top);
    for (const rel of entries) {
      const src = path.join(top, rel);
      const dst = path.join(wt, rel);
      try {
        if (copyEntry(src, dst, topReal, wt, warnings)) copied.push(rel);
      } catch (e) {
        warnings.push(`Could not copy ${rel}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { copied, warnings };
  }

  /** The setup script from the base branch, by platform preference (D-34). */
  async setupScript(top: string, base: string): Promise<{ kind: 'ps1' | 'sh'; content: string } | null> {
    const win = (this.o.platform ?? process.platform) === 'win32';
    const order: ('ps1' | 'sh')[] = win ? ['ps1', 'sh'] : ['sh'];
    for (const kind of order) {
      const r = await g(top, ['show', `${base}:.specboard/setup.${kind}`]);
      if (r.code === 0) return { kind, content: r.stdout };
    }
    return null;
  }

  private async runSetup(svc: ProjectService, taskId: string, info: RepoInfo, wt: string, base: string): Promise<void> {
    const script = await this.setupScript(info.top, base);
    if (!script) return;
    const tf = tmpFile('sb-setup', `.${script.kind}`);
    if (script.kind === 'sh') fs.writeFileSync(tf, script.content.replace(/\r/g, ''), { mode: 0o700 });
    else fs.writeFileSync(tf, '\uFEFF' + script.content, 'utf8'); // UTF-8 BOM so Windows PowerShell reads UTF-8
    let argv: string[];
    if (script.kind === 'ps1') {
      const ps = which('pwsh') ?? which('powershell.exe') ?? 'powershell.exe';
      argv = [ps, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tf];
    } else {
      const bash = process.platform === 'win32' ? await gitBashPath() : 'bash';
      if (!bash) {
        fs.rmSync(tf, { force: true });
        throw new SetupError('.specboard/setup.sh needs Git for Windows bash, which was not found.', '');
      }
      argv = [bash, tf];
    }
    const cwd = info.prefix ? path.join(wt, info.prefix) : wt;
    const timeoutS = this.o.setupTimeoutS?.() ?? 600;
    svc.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: `Running .specboard/setup.${script.kind}…` } });
    try {
      const r = await this.spawnLogged(svc, taskId, wt, argv, cwd, timeoutS, {
        SPECBOARD_SOURCE: svc.root,
        SPECBOARD_TASK: taskId,
        SPECBOARD_WORKTREE: cwd,
      });
      if (r.timedOut) throw new SetupError(`Setup timed out after ${timeoutS} s.`, r.tail);
      if (r.code !== 0) throw new SetupError(`Setup failed (exit ${r.code}).`, r.tail);
      svc.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: 'Setup finished.' } });
    } finally {
      fs.rmSync(tf, { force: true });
    }
  }

  private spawnLogged(
    svc: ProjectService,
    taskId: string,
    wt: string,
    argv: string[],
    cwd: string,
    timeoutS: number,
    env: Record<string, string>,
  ): Promise<{ code: number; timedOut: boolean; tail: string }> {
    return new Promise((resolve) => {
      const baseEnv = scrubEnv(process.env); // review #7: same scrub as agent sessions
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env: { ...baseEnv, ...env } as NodeJS.ProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
      const key = norm(wt);
      if (child.pid) {
        if (!this.procs.has(key)) this.procs.set(key, new Set());
        this.procs.get(key)!.add(child.pid);
      }
      const MAX = 2000;
      let total = 0;
      let truncated = false;
      const all: string[] = [];
      let pending: string[] = [];
      const partial = { out: '', err: '' };
      const flush = () => {
        if (!pending.length) return;
        svc.appendMessage({ entityId: taskId, role: 'system', kind: 'setup_log', content: { text: pending.join('\n') } });
        pending = [];
      };
      const addLine = (l: string) => {
        const red = redactLine(l);
        all.push(red);
        if (all.length > 60) all.shift();
        if (total < MAX) {
          pending.push(red);
          total++;
        } else if (!truncated) {
          truncated = true;
          pending.push(`… output truncated after ${MAX} lines`);
        }
      };
      const onData = (which: 'out' | 'err') => (d: Buffer) => {
        const s = partial[which] + d.toString('utf8');
        const lines = s.split(/\r?\n/);
        partial[which] = lines.pop() ?? '';
        for (const l of lines) addLine(l);
      };
      child.stdout?.on('data', onData('out'));
      child.stderr?.on('data', onData('err'));
      const tick = setInterval(flush, 500);
      let timedOut = false;
      let grace: NodeJS.Timeout | null = null;
      const timer = setTimeout(() => {
        timedOut = true;
        // review #10: always resolve, even if the kill fails or a grandchild keeps the pipes open
        void killTree(child.pid).finally(() => {
          grace ??= setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            done(124);
          }, 2000);
        });
      }, timeoutS * 1000);
      let settled = false;
      const done = (code: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (grace) clearTimeout(grace);
        clearInterval(tick);
        if (partial.out) addLine(partial.out);
        if (partial.err) addLine(partial.err);
        flush();
        if (child.pid) this.procs.get(key)?.delete(child.pid);
        resolve({ code: timedOut ? 124 : code, timedOut, tail: all.slice(-20).join('\n') });
      };
      child.on('error', (e) => {
        addLine(String(e));
        done(127);
      });
      child.on('exit', (code) => {
        // review #10: a grandchild may inherit stdout and keep it open; give the pipes 2 s to
        // drain after the script itself exits, then stop reading and resolve.
        if (grace) return;
        grace = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          done(timedOut ? 124 : (code ?? 1));
        }, 2000);
      });
      child.on('close', (code) => done(code ?? 1));
    });
  }

  // ---------------------------------------------------------------- plans directory (R4-1, review #14)

  /**
   * The session's plans directory inside its worktree (`<cwd>/.specboard-plans`), git-ignored via
   * the repository's `info/exclude` so plan files are never committed. The CLI documents
   * `plansDirectory` as relative to the project root, and ignored an absolute one in the live run.
   */
  async ensurePlanDir(cwd: string): Promise<string> {
    const dir = path.join(cwd, PLAN_DIR_NAME);
    fs.mkdirSync(dir, { recursive: true });
    const r = await g(cwd, ['rev-parse', '--git-path', 'info/exclude']);
    if (r.code === 0) {
      const f = path.resolve(cwd, r.stdout.trim());
      let cur = '';
      try {
        cur = fs.readFileSync(f, 'utf8');
      } catch {
        /* none yet */
      }
      if (!cur.split(/\r?\n/).includes(`${PLAN_DIR_NAME}/`)) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.appendFileSync(f, `${cur && !cur.endsWith('\n') ? '\n' : ''}${PLAN_DIR_NAME}/\n`);
      }
    }
    return dir;
  }

  // ---------------------------------------------------------------- commit per turn (§4, R4-7)

  async head(dir: string): Promise<string | null> {
    const r = await g(dir, ['rev-parse', 'HEAD']);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** Commit everything in the task worktree (copied paths force-unstaged). */
  async commitTurn(svc: ProjectService, taskId: string, dir: string, summary: string, opts: { suffix?: string; turnIdx?: number } = {}): Promise<CommitResult> {
    const wtInfo = await this.repoInfo(dir);
    const top = wtInfo?.top ?? dir;
    const projInfo = await this.repoInfo(svc.root);
    const prefix = projInfo?.prefix ?? '';
    const copies = this.store.worktreeCopies(svc.id, taskId);
    return git.serial(top, async () => {
      const warnings: string[] = [];
      // R6-8: a merge left in progress by merge_subtask is concluded here — but never while a
      // conflicted path still has conflict markers.
      const merging = (await g(top, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
      if (merging) {
        // review fix #1: the paths merge_subtask recorded as conflicted are checked whatever the
        // index says (an agent may `git add` a file that still has markers), plus any still-unmerged path.
        const unmerged = (await gOk(top, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
        const recorded = this.store
          .subtaskMerges(svc.id, taskId)
          .filter((m) => (m.kind === 'merge' || m.kind === 'base') && !m.mergeSha)
          .flatMap((m) => m.conflictPaths);
        const paths = [...new Set([...recorded, ...unmerged])];
        const marked = paths.filter((f) => !isBinaryFile(path.join(top, f)) && hasConflictMarkers(path.join(top, f)));
        if (marked.length) {
          throw new Error(`the merge is not resolved: ${marked.slice(0, 5).join(', ')}${marked.length > 5 ? ', …' : ''} still contain conflict markers. Resolve them, then end your turn again.`);
        }
        // binary conflicts: the result must differ from both sides (no side was silently kept)
        for (const f of paths) {
          const abs = path.join(top, f);
          if (!fs.existsSync(abs) || !isBinaryFile(abs)) continue;
          const mine = (await gOk(top, ['hash-object', '--', f])).trim();
          const ours = (await g(top, ['rev-parse', '-q', '--verify', `HEAD:${f}`])).stdout.trim();
          const theirs = (await g(top, ['rev-parse', '-q', '--verify', `MERGE_HEAD:${f}`])).stdout.trim();
          if (mine === ours || mine === theirs) {
            throw new Error(`the merge is not resolved: ${f} is a binary file in conflict and still equals one side. Produce a merged version (or ask the user which side to keep).`);
          }
        }
      }
      await gOk(top, ['add', '-A']);
      const staged = async () => (await gOk(top, ['diff', '--cached', '--name-only', '--no-renames', '-z'])).split('\0').filter(Boolean);
      let files = await staged();
      const bad = files.filter((f) => copies.some((c) => (c.endsWith('/') ? f.startsWith(c) : f === c)));
      if (bad.length) {
        const tf = tmpFile('sb-unstage', '.txt');
        fs.writeFileSync(tf, bad.join('\0'));
        try {
          await gOk(top, ['reset', '-q', `--pathspec-from-file=${tf}`, '--pathspec-file-nul']);
        } finally {
          fs.rmSync(tf, { force: true });
        }
        warnings.push(`Copied file(s) were not committed: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ', …' : ''}`);
        files = await staged();
      }
      if (!files.length && !merging) return { commit: null, warnings };
      const lower = (s: string) => s.toLowerCase();
      const specTouched = files.filter((f) => lower(f).startsWith(lower(`${prefix}spec/`)) || lower(f).startsWith(lower(`${prefix}board/`)));
      if (specTouched.length) {
        const which = lower(specTouched[0]!).startsWith(lower(`${prefix}spec/`)) ? 'spec/' : 'board/';
        warnings.push(`Merge will be blocked: this branch changes ${which}… (${specTouched.slice(0, 3).join(', ')})`);
      }
      const ident: string[] = [...noHooksArgs()]; // M15: bookkeeping in a task worktree, hooks off
      if ((await g(top, ['config', 'user.name'])).code !== 0) ident.push('-c', 'user.name=Specboard');
      if ((await g(top, ['config', 'user.email'])).code !== 0) ident.push('-c', 'user.email=specboard@localhost');
      const first = (summary.split(/\r?\n/).find((l) => l.trim()) ?? '').trim();
      const text = (first || `turn ${opts.turnIdx ?? 1}`).slice(0, 72);
      const msg = `${taskId}: ${text}${opts.suffix ?? ''}`;
      await gOk(top, [...ident, '-c', 'gc.auto=0', '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', msg]);
      return { commit: (await gOk(top, ['rev-parse', 'HEAD'])).trim(), warnings };
    });
  }

  // ---------------------------------------------------------------- subtasks (M7, R6-8, R6-10)

  /** The repository top of a worktree dir (its own git queue key). */
  async topOf(dir: string): Promise<string> {
    return (await this.repoInfo(dir))?.top ?? dir;
  }

  async revParse(dir: string, ref: string): Promise<string | null> {
    const r = await g(dir, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** R6-10: create `branch` at `sha` (inside the project's git queue). Existing at the same sha is fine. */
  async createBranchAt(svc: ProjectService, branch: string, sha: string): Promise<void> {
    const info = await this.repoInfo(svc.root);
    if (!info) throw new ServiceError(`${svc.root} is not a git repository.`, 'not_repo');
    await git.serial(info.top, async () => {
      const cur = await g(info.top, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]);
      if (cur.code === 0) {
        if (cur.stdout.trim() !== sha) throw new ServiceError(`Branch ${branch} already exists at another commit.`, 'branch_exists');
        return;
      }
      await gOk(info.top, ['branch', branch, sha]);
    });
  }

  /** Paths changed on `range` (e.g. "lead...subtask", three-dot = since the merge base). */
  async diffNames(dir: string, range: string): Promise<string[]> {
    return (await gOk(dir, ['diff', '--name-only', '--no-renames', '-z', range])).split('\0').filter(Boolean);
  }

  /** `git diff --stat` of `range` (≤ 60 lines) for prompts and tool results. */
  async diffStat(dir: string, range: string): Promise<string> {
    const r = await g(dir, ['diff', '--stat=120', '--no-color', range]);
    if (r.code !== 0) return '';
    const lines = r.stdout.trimEnd().split('\n');
    return lines.length > 60 ? [...lines.slice(0, 59), `… (${lines.length - 60} more)`, lines[lines.length - 1]!].join('\n') : lines.join('\n');
  }

  async mergeInProgress(dir: string): Promise<boolean> {
    return (await g(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
  }

  async isAncestor(dir: string, ancestor: string, of: string): Promise<boolean> {
    return (await g(dir, ['merge-base', '--is-ancestor', ancestor, of])).code === 0;
  }

  /**
   * R6-8: `git merge --no-ff` of `branch` in the worktree `dir`. On a conflict the merge is left in
   * progress (MERGE_HEAD) and the conflicted paths are returned.
   */
  async mergeBranch(dir: string, branch: string, message: string): Promise<{ ok: true; head: string } | { ok: false; conflicts: string[]; error?: string }> {
    const top = await this.topOf(dir);
    return git.serial(top, async () => {
      const ident: string[] = [...noHooksArgs()]; // M15: bookkeeping in a task worktree, hooks off
      if ((await g(top, ['config', 'user.name'])).code !== 0) ident.push('-c', 'user.name=Specboard');
      if ((await g(top, ['config', 'user.email'])).code !== 0) ident.push('-c', 'user.email=specboard@localhost');
      const r = await g(top, [...ident, '-c', 'gc.auto=0', '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', '--no-verify', '-m', message, branch]);
      if (r.code === 0) return { ok: true as const, head: (await gOk(top, ['rev-parse', 'HEAD'])).trim() };
      const conflicts = (await g(top, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean);
      if (!conflicts.length && (await g(top, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code !== 0) {
        return { ok: false as const, conflicts: [], error: (r.stderr || r.stdout).trim().split('\n').slice(0, 3).join(' ') };
      }
      return { ok: false as const, conflicts };
    });
  }

  // ---------------------------------------------------------------- undo (§6)

  async isDirty(dir: string): Promise<boolean> {
    const r = await g(dir, ['status', '--porcelain']);
    return r.code !== 0 || r.stdout.trim().length > 0;
  }

  async resetHard(dir: string, sha: string): Promise<void> {
    const top = (await this.repoInfo(dir))?.top ?? dir;
    await git.serial(top, () => gOk(top, ['reset', '-q', '--hard', sha]));
  }

  // ---------------------------------------------------------------- removal (M9 uses it; R4-11)

  /** R13-7: kill the setup processes of every worktree of a project (it is being removed). */
  async killSetup(projectId: string): Promise<void> {
    const prefix = norm(path.join(this.o.home, 'worktrees', projectId)) + '/';
    for (const [k, pids] of [...this.procs]) {
      if (!k.startsWith(prefix)) continue;
      for (const pid of pids) await killTree(pid);
      this.procs.delete(k);
    }
  }

  // ---------------------------------------------------------------- M14 verification worktrees (§5.2, R14-3)

  /** R14-3: `<home>/worktrees/<project>/<REQ>-verify-<run>-<attempt>` — a fresh path per attempt. */
  verifyPath(projectId: string, requestId: string, run: number, attempt: number): string {
    return path.join(this.o.home, 'worktrees', projectId, `${requestId}-verify-${run}-${attempt}`);
  }

  /**
   * §5.2 step 1: a detached worktree at the base tip (or at `at`), prepared like a task worktree
   * (copy set + setup script). Its own store key, so the request's `worktrees` row is untouched.
   * Never reuses or force-removes an existing path (R14-3): an existing path is an error.
   */
  async addVerifyWorktree(svc: ProjectService, requestId: string, run: number, attempt: number, at?: string | null): Promise<{ path: string; cwd: string; baseCommit: string }> {
    const info = await this.repoInfo(svc.root);
    if (!info) throw new ServiceError(`${svc.root} is not a git repository.`, 'not_repo');
    const base = svc.config().base_branch;
    const wt = this.verifyPath(svc.id, requestId, run, attempt);
    if (fs.existsSync(wt)) throw new ServiceError(`The verification worktree ${wt} already exists.`, 'verify_path_exists', 409);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    let sha = '';
    await git.serial(info.top, async () => {
      sha = at ?? (await gOk(info.top, ['rev-parse', '--verify', `refs/heads/${base}^{commit}`])).trim();
      await gOk(info.top, ['worktree', 'add', '--detach', wt, sha]);
    });
    const key = `${requestId}-verify-${run}-${attempt}`;
    await this.prepare(svc, key, info, wt, base);
    return { path: wt, cwd: info.prefix ? path.join(wt, info.prefix) : wt, baseCommit: sha };
  }

  /** HEAD of a verification worktree, or null when it is missing (recovery, §16). */
  async verifyHead(wt: string): Promise<string | null> {
    if (!fs.existsSync(path.join(wt, '.git'))) return null;
    const r = await g(wt, ['rev-parse', 'HEAD']);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /**
   * R14-3: run one verify command (no shell; .cmd shims through resolveSpawn) with piped output,
   * registered in the per-worktree PID registry, killTree on timeout or on `signal`.
   */
  runVerifyCommand(wt: string, cwd: string, argv: string[], timeoutS: number, env: Record<string, string | undefined>, signal?: AbortSignal): Promise<{ exit: number | null; timedOut: boolean; durationMs: number; outputTail: string }> {
    const TAIL = 64 * 1024;
    const started = Date.now();
    return new Promise((resolve) => {
      let r: { file: string; args: string[]; windowsVerbatimArguments?: boolean };
      try {
        r = resolveSpawn(argv);
      } catch (e) {
        resolve({ exit: 127, timedOut: false, durationMs: 0, outputTail: String(e) });
        return;
      }
      let out = '';
      const add = (d: Buffer | string) => {
        out += d.toString();
        if (out.length > TAIL * 2) out = out.slice(-TAIL);
      };
      const child = spawn(r.file, r.args, {
        cwd,
        env: env as NodeJS.ProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: r.windowsVerbatimArguments,
        detached: process.platform !== 'win32',
      });
      const key = norm(wt);
      if (child.pid) {
        if (!this.procs.has(key)) this.procs.set(key, new Set());
        this.procs.get(key)!.add(child.pid);
      }
      child.stdout?.on('data', add);
      child.stderr?.on('data', add);
      let timedOut = false;
      let settled = false;
      let grace: NodeJS.Timeout | null = null;
      const done = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (grace) clearTimeout(grace);
        signal?.removeEventListener('abort', onAbort);
        if (child.pid) this.procs.get(key)?.delete(child.pid);
        resolve({ exit: timedOut ? null : code, timedOut, durationMs: Date.now() - started, outputTail: redactTail(out.slice(-TAIL)) });
      };
      const kill = () =>
        void killTree(child.pid).finally(() => {
          grace ??= setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            done(null);
          }, 2000);
        });
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutS * 1000);
      const onAbort = () => kill();
      signal?.addEventListener('abort', onAbort);
      child.on('error', (e) => {
        add(String(e));
        done(127);
      });
      child.on('close', (code) => done(code ?? 1));
    });
  }

  /** R14-3: kill every process started for one worktree path (verification, setup). */
  async killWorktreeProcs(wt: string): Promise<void> {
    const k = norm(wt);
    for (const pid of this.procs.get(k) ?? []) await killTree(pid);
    this.procs.delete(k);
  }

  /** R14-3: shutdown — kill every registered process of this run (never a PID from before a restart). */
  async shutdown(): Promise<void> {
    for (const [, pids] of [...this.procs]) for (const pid of pids) await killTree(pid);
    this.procs.clear();
  }

  /**
   * Remove a verification worktree (processes killed first; R4-11 retries). Throws when the path
   * is still there afterwards (a Windows lock): the caller raises needs-you naming it (§16).
   */
  async removeVerifyWorktree(svc: ProjectService, wt: string): Promise<void> {
    await this.killWorktreeProcs(wt);
    const info = await this.repoInfo(svc.root);
    if (info) {
      await git.serial(info.top, async () => {
        let delay = 300;
        for (let i = 0; i < 5 && fs.existsSync(wt); i++) {
          const r = await g(info.top, ['worktree', 'remove', '--force', wt]);
          if (r.code === 0 || !fs.existsSync(wt)) break;
          await sleep(delay);
          delay = Math.min(delay * 2, 4000);
        }
        if (fs.existsSync(wt)) {
          try {
            fs.rmSync(wt, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
          } catch {
            /* reported below */
          }
        }
        await g(info.top, ['worktree', 'prune']);
      });
    } else fs.rmSync(wt, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    if (fs.existsSync(wt)) throw new ServiceError(`Could not remove the verification worktree ${wt} (a process may still hold a file there).`, 'worktree_locked', 409);
  }

  async removeWorktree(svc: ProjectService, entityId: string, opts: { deleteBranch?: boolean } = {}): Promise<void> {
    const row = this.store.getWorktree(svc.id, entityId);
    const wt = row?.path ?? this.worktreePath(svc.id, entityId);
    const info = await this.repoInfo(svc.root);
    for (const pid of this.procs.get(norm(wt)) ?? []) await killTree(pid);
    this.procs.delete(norm(wt));
    if (info) {
      await git.serial(info.top, async () => {
        let ok = false;
        let delay = 500;
        for (let i = 0; i < 5 && !ok; i++) {
          const r = await g(info.top, ['worktree', 'remove', '--force', wt]);
          ok = r.code === 0 || !fs.existsSync(wt);
          if (!ok) {
            await sleep(delay);
            delay = Math.min(delay * 2, 8000);
          }
        }
        if (!ok) fs.rmSync(wt, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        await g(info.top, ['worktree', 'prune']);
        if (opts.deleteBranch && row?.branch) await g(info.top, ['branch', '-D', row.branch]);
      });
    } else {
      fs.rmSync(wt, { recursive: true, force: true });
    }
    this.store.deleteWorktree(svc.id, entityId);
  }
}

/**
 * Copy one entry; symlinks only when their target stays inside the repo (D-35, R4-12). Absolute
 * in-repo targets are rewritten to the same place inside the worktree (review #8). Returns false
 * when the entry itself was skipped (so it is not recorded as copied).
 */
function copyEntry(src: string, dst: string, topReal: string, wtRoot: string, warnings: string[]): boolean {
  const st = fs.lstatSync(src);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (st.isSymbolicLink()) {
    const target = fs.readlinkSync(src);
    let resolved: string;
    try {
      resolved = fs.realpathSync.native(src);
    } catch {
      resolved = path.resolve(path.dirname(src), target);
    }
    const inRepo = norm(resolved) === norm(topReal) || norm(resolved).startsWith(norm(topReal) + '/');
    if (!inRepo) {
      warnings.push(`Skipped symlink ${src} (its target is outside the repository).`);
      return false;
    }
    const inWorktree = path.join(wtRoot, path.relative(topReal, resolved));
    const linkTarget = path.isAbsolute(target) ? inWorktree : target;
    let isDir = false;
    try {
      isDir = fs.statSync(src).isDirectory();
    } catch {
      /* dangling */
    }
    try {
      fs.symlinkSync(linkTarget, dst, isDir ? 'dir' : 'file');
      return true;
    } catch {
      if (isDir) {
        try {
          // junctions need an absolute target: the same repo-relative path inside the worktree
          fs.symlinkSync(inWorktree, dst, 'junction');
          return true;
        } catch {
          /* fall through */
        }
      }
      warnings.push(`Skipped symlink ${src} (symlinks are not permitted here).`);
      return false;
    }
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) copyEntry(path.join(src, name), path.join(dst, name), topReal, wtRoot, warnings);
    return true;
  }
  if (st.isFile()) {
    fs.copyFileSync(src, dst);
    return true;
  }
  return false;
}

/** Exposed for tests. */
export const _copyEntry = copyEntry;

/** A file whose first 8 KB contain a NUL byte (git's binary heuristic). */
export function isBinaryFile(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).includes(0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** R6-8: whether a file still has git conflict markers. */
export function hasConflictMarkers(file: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false; // deleted: resolved by deletion
  }
  return /^(<{7}|>{7})(?: |$)|^={7}$/m.test(text.replace(/\r\n/g, '\n'));
}
/** M14: redact secrets in a verify output tail (line by line, like setup output). */
function redactTail(s: string): string {
  return s.split(/\r?\n/).map(redactLine).join('\n');
}
