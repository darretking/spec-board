// GitService: system git via execFile (no shell), one promise queue per repository root (D-28).
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly result: GitResult,
  ) {
    super(`git ${args.join(' ')} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
  }
}

export type RepoState = { state: 'ok' | 'off_base' | 'mid_op' | 'not_repo'; branch: string | null };

const queues = new Map<string, Promise<unknown>>();

/** A hung git (credential prompt, lock wait…) must not block a repo's write queue forever. */
export const GIT_TIMEOUT_MS = 60_000;

function key(root: string): string {
  const r = path.resolve(root).replace(/\\/g, '/');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/**
 * GIT_OPTIONAL_LOCKS=0: read commands (status, diff) must not take .git/index.lock to refresh the
 * index — they run unserialized, and a refresh holding the lock makes a concurrent board commit,
 * accept or merge fail with "index.lock: File exists". Writers still take the lock as usual.
 */
function exec(root: string, args: string[], env?: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: root, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...env }, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/**
 * One git command with stdin closed, no terminal prompts and a hard timeout (the process is
 * killed when it expires). Used for the proposal-accept commit (R10).
 */
function runWithTimeout(root: string, args: string[], timeoutMs: number): Promise<GitResult & { timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd: root,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : code, stdout, stderr: timedOut ? `${stderr}\ngit timed out after ${timeoutMs} ms` : stderr, timedOut });
    };
    child.on('error', (e) => {
      stderr += String(e);
      done(1);
    });
    // After a timeout, git's own exit is enough: a hook it started may keep the pipes open.
    child.on('exit', () => {
      if (!timedOut) return;
      child.stdout.destroy();
      child.stderr.destroy();
      done(124);
    });
    child.on('close', (code) => done(code ?? 1));
  });
}

export const git = {
  run: runWithTimeout,

  /** Read-only command; not queued. */
  async read(root: string, args: string[]): Promise<GitResult> {
    return exec(root, args);
  },

  /** Read-only command that must succeed; returns trimmed stdout. */
  async out(root: string, args: string[]): Promise<string> {
    const r = await exec(root, args);
    if (r.code !== 0) throw new GitError(args, r);
    return r.stdout.trim();
  },

  /** Writing command, serialized per repository root. Throws GitError on failure unless allowFail. */
  write(root: string, args: string[], opts: { allowFail?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<GitResult> {
    const k = key(root);
    const prev = queues.get(k) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const r = await exec(root, args, opts.env);
        if (r.code !== 0 && !opts.allowFail) throw new GitError(args, r);
        return r;
      });
    queues.set(k, next);
    return next;
  },

  /** Run several commands as one queued unit. */
  serial<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const k = key(root);
    const prev = queues.get(k) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    queues.set(k, next);
    return next;
  },

  isRepoSync(root: string): boolean {
    try {
      execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      return true;
    } catch {
      return false;
    }
  },

  /** Absolute path of the git dir for a checkout (handles worktrees' .git files). */
  gitDirSync(root: string): string | null {
    try {
      const out = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      return String(out).trim();
    } catch {
      return null;
    }
  },

  /** Current branch name, or null when detached / not a repo. Synchronous (used inside sync mutators). */
  currentBranchSync(root: string): string | null {
    try {
      const out = execFileSync('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      return String(out).trim() || null;
    } catch {
      return null;
    }
  },

  /**
   * The sha a local branch points at, read from the ref files (loose ref, then packed-refs) so it
   * is cheap enough for sync mutators and snapshots; falls back to `git rev-parse`. Null if absent.
   */
  branchTipSync(root: string, branch: string, cachedGitDir?: string | null): string | null {
    const gitDir = cachedGitDir ?? resolveGitDir(root);
    if (!gitDir) return null;
    let common = gitDir;
    try {
      common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
    } catch {
      /* not a linked worktree */
    }
    const ref = `refs/heads/${branch}`;
    try {
      const v = fs.readFileSync(path.join(common, ...ref.split('/')), 'utf8').trim();
      if (/^[0-9a-f]{40,64}$/.test(v)) return v;
    } catch {
      /* packed or missing */
    }
    try {
      for (const line of fs.readFileSync(path.join(common, 'packed-refs'), 'utf8').split('\n')) {
        const m = /^([0-9a-f]{40,64}) (.+)$/.exec(line.trim());
        if (m && m[2] === ref) return m[1]!;
      }
    } catch {
      /* no packed-refs */
    }
    try {
      const out = execFileSync('git', ['rev-parse', '-q', '--verify', `${ref}^{commit}`], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      return String(out).trim() || null;
    } catch {
      return null;
    }
  },

  /**
   * `git merge-base --is-ancestor <sha> <of>` (synchronous, fetch-free). A commit the local repo
   * does not have (not fetched yet) is not an ancestor.
   */
  isAncestorSync(root: string, sha: string, of: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', sha, of], { cwd: root, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true, timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Checkout guard (architecture.md, D-27, R2-6). Reads files only — no git process — so
   * ProjectService mutators stay synchronous and cheap. Non-git folders report 'not_repo'
   * (which callers treat as writable).
   */
  repoStateSync(root: string, base: string, cachedGitDir?: string | null): RepoState {
    // Callers that resolved the git dir once (ProjectService, also for repo subfolders) pass it in.
    const gitDir = cachedGitDir ?? resolveGitDir(root);
    if (!gitDir) return { state: 'not_repo', branch: null };
    let head = '';
    try {
      head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    } catch {
      return { state: 'not_repo', branch: null };
    }
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    const branch = m ? m[1]! : null;
    // R9-2: a pending `merge --squash` (SQUASH_MSG) is mid-op too
    const midOp = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'SQUASH_MSG'].some((f) =>
      fs.existsSync(path.join(gitDir, f)),
    );
    if (midOp) return { state: 'mid_op', branch };
    if (branch !== base) return { state: 'off_base', branch };
    return { state: 'ok', branch };
  },
};

/**
 * R4-7 / R13-10: `-c user.name=… -c user.email=…` only for what git has no value for (a fresh
 * machine, the demo project). Nothing is written into the repository's config.
 */
/**
 * Specboard's own bookkeeping commits (board/, accepted proposals, init and scaffold, revert hunks,
 * commit-after-turn, merges inside task worktrees) run with the repository's git hooks disabled:
 * `-c core.hooksPath=<an empty directory under the Specboard home>`. `--no-verify` alone still
 * runs post-commit (a user's deploy hook fired on every board commit). The user's Merge of a task
 * into the base branch keeps the repository's hooks: that is real code landing at their click.
 * The directory exists (git on Windows needs a real path) and stays empty; forward slashes.
 */
export function noHooksArgs(): string[] {
  const home = process.env.SPECBOARD_HOME ?? path.join(os.homedir(), '.specboard');
  const dir = path.join(home, 'no-hooks');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* fall through: git treats a missing hooks dir as "no hooks" too */
  }
  return ['-c', `core.hooksPath=${dir.replace(/\\/g, '/')}`];
}

/** identityArgs plus the hooks-off flag: the prefix of every bookkeeping commit. */
export async function bookkeepingArgs(root: string): Promise<string[]> {
  return [...noHooksArgs(), ...(await identityArgs(root))];
}

export async function identityArgs(root: string): Promise<string[]> {
  const ident: string[] = [];
  if ((await exec(root, ['config', 'user.name'])).code !== 0) ident.push('-c', 'user.name=Specboard');
  if ((await exec(root, ['config', 'user.email'])).code !== 0) ident.push('-c', 'user.email=specboard@localhost');
  return ident;
}

/** Find the git dir for a checkout root: `.git` directory, or the target of a `.git` "gitdir:" file. */
export function resolveGitDir(root: string): string | null {
  const dotGit = path.join(root, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (m) return path.resolve(root, m[1]!.trim());
    }
  } catch {
    /* not a repo root */
  }
  return null;
}
