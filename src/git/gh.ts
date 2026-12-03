// M9 GitHub CLI (A3, R9-8 … R9-12): availability, repo resolution, push, PR create/edit/list and
// the PR body. `gh` is an argv prefix from the setting `gh_command` (default ["gh"]), launched
// through spawnTool's resolver (no shell; .cmd shims via cmd.exe on Windows), so tests point it at
// `[process.execPath, fake-gh.mjs]` without touching PATH.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { resolveSpawn } from '../util/spawn.js';
import { killTree } from '../util/proc.js';
import { git } from './git.js';

/**
 * Review #7: pushes are serialized per repository with their own lock — never inside the root
 * git.serial queue (a slow push must not block board commits and merges).
 */
const pushLocks = new Map<string, Promise<unknown>>();
export function withPushLock<T>(repoTop: string, fn: () => Promise<T>): Promise<T> {
  const k = path.resolve(repoTop).replace(/\\/g, '/').toLowerCase();
  const prev = pushLocks.get(k) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  pushLocks.set(k, next);
  return next;
}

/**
 * Review #9: SSH never prompts. A configured `core.sshCommand` is respected (with
 * `-o BatchMode=yes` appended); GIT_SSH_COMMAND is set only when neither the user's environment nor
 * the repository configures one.
 */
export function sshSettings(coreSshCommand: string | null, env: NodeJS.ProcessEnv): { args: string[]; env: NodeJS.ProcessEnv } {
  const out = { ...env };
  if (env.GIT_SSH_COMMAND) return { args: [], env: out }; // the user's own env override wins (as in git)
  const cfg = coreSshCommand?.trim();
  if (cfg) {
    delete out.GIT_SSH_COMMAND;
    return { args: ['-c', `core.sshCommand=${/BatchMode/i.test(cfg) ? cfg : `${cfg} -o BatchMode=yes`}`], env: out };
  }
  out.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return { args: [], env: out };
}

/** R9-8: never prompt (credentials, SSH host keys, gh questions). */
export function nonInteractiveEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of Object.keys(env)) if (k.startsWith('SPECBOARD_')) delete env[k];
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_SPINNER_DISABLED: '1',
    NO_COLOR: '1',
    GIT_ASKPASS: env.GIT_ASKPASS ?? '',
  };
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Run argv with stdin closed, a non-interactive env and a hard timeout (process killed). */
export function runCommand(argv: readonly string[], opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<RunResult> {
  return new Promise((resolve) => {
    let r: ReturnType<typeof resolveSpawn>;
    try {
      r = resolveSpawn(argv);
    } catch (e) {
      resolve({ code: 127, stdout: '', stderr: e instanceof Error ? e.message : String(e), timedOut: false });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(r.file, r.args, {
        cwd: opts.cwd,
        env: opts.env ?? nonInteractiveEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: r.windowsVerbatimArguments,
      });
    } catch (e) {
      resolve({ code: 127, stdout: '', stderr: e instanceof Error ? e.message : String(e), timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    let grace: NodeJS.Timeout | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      // review #7: kill the whole tree (a credential helper / ssh child may hold the pipes open),
      // then resolve on `exit` or after a 2 s grace period, whichever comes first
      void killTree(child.pid).finally(() => {
        grace ??= setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          done(124);
        }, 2000);
      });
    }, opts.timeoutMs);
    child.on('exit', () => {
      if (!timedOut) return;
      child.stdout?.destroy();
      child.stderr?.destroy();
      done(124);
    });
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      resolve({ code: timedOut ? 124 : code, stdout, stderr: timedOut ? `${stderr}\ntimed out after ${Math.round(opts.timeoutMs / 1000)} s` : stderr, timedOut });
    };
    child.on('error', (e) => {
      stderr += String(e);
      done(127);
    });
    child.on('close', (code) => done(code ?? 1));
  });
}

export interface RemoteInfo {
  url: string;
  host: string;
  owner: string;
  repo: string;
}

/** Parse a git remote URL into host/owner/repo (https, ssh scp-style, ssh://, git://). */
export function parseRemote(url: string): RemoteInfo | null {
  const u = url.trim();
  let m = /^(?:https?|git|ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)\/([^/]+?)(?:\.git)?\/?$/.exec(u);
  if (!m) m = /^(?:[^@\s]+@)?([^:/\s]+):(?!\/)(.+?)\/([^/]+?)(?:\.git)?\/?$/.exec(u);
  if (!m) return null;
  return { url: u, host: m[1]!.toLowerCase(), owner: m[2]!, repo: m[3]! };
}

export interface GhStatus {
  available: boolean;
  reason?: string;
  host?: string;
  remote?: RemoteInfo;
}

export interface GhRepo {
  /** owner/name the PR is opened in */
  repo: string;
  host: string;
  /** owner of the pushed branch (differs from the repo owner for forks) */
  headOwner: string;
  fork: boolean;
}

export interface PrListEntry {
  number: number;
  state: string;
  mergedAt: string | null;
  mergeCommit: { oid: string } | null;
  headRefOid: string;
  baseRefName: string;
}

export class GhError extends Error {
  constructor(
    message: string,
    readonly result?: RunResult,
  ) {
    super(message);
  }
}

export class GhService {
  private cache = new Map<string, { at: number; status: GhStatus }>();
  private repoCache = new Map<string, GhRepo>();

  constructor(
    private readonly o: {
      command: () => string[];
      pushTimeoutS?: () => number;
      /** test hook: clock for the 60 s cache */
      now?: () => number;
      timeoutMs?: number;
    },
  ) {}

  private env(host?: string): NodeJS.ProcessEnv {
    const env = nonInteractiveEnv();
    if (host) env.GH_HOST = host;
    return env;
  }

  /** Run gh with args (cwd = the checkout). */
  gh(args: string[], opts: { cwd: string; host?: string; timeoutMs?: number }): Promise<RunResult> {
    return runCommand([...this.o.command(), ...args], { cwd: opts.cwd, env: this.env(opts.host), timeoutMs: opts.timeoutMs ?? this.o.timeoutMs ?? 60_000 });
  }

  async remote(cwd: string): Promise<RemoteInfo | null> {
    const r = await git.read(cwd, ['remote', 'get-url', 'origin']);
    if (r.code !== 0) return null;
    return parseRemote(r.stdout.trim()) ?? { url: r.stdout.trim(), host: 'github.com', owner: '', repo: '' };
  }

  invalidate(): void {
    this.cache.clear();
  }

  /** A3: `gh --version` + `gh auth status --hostname <host>` (host from the remote), cached 60 s. */
  async status(cwd: string): Promise<GhStatus> {
    const remote = await this.remote(cwd);
    if (!remote) return { available: false, reason: 'This repository has no "origin" remote to push to.' };
    if (!remote.owner) return { available: false, reason: `The "origin" remote (${remote.url}) is not a GitHub-style URL.`, remote };
    const now = (this.o.now ?? Date.now)();
    const key = remote.host;
    const hit = this.cache.get(key);
    if (hit && now - hit.at < 60_000) return { ...hit.status, remote };
    let status: GhStatus;
    const v = await this.gh(['--version'], { cwd, timeoutMs: 15_000 });
    if (v.code !== 0) status = { available: false, reason: 'The GitHub CLI (gh) is not installed or could not run. Install it from https://cli.github.com and run `gh auth login`.', host: key };
    else {
      const a = await this.gh(['auth', 'status', '--hostname', key], { cwd, host: key, timeoutMs: 15_000 });
      status = a.code === 0 ? { available: true, host: key } : { available: false, reason: `gh is not logged in to ${key}. Run \`gh auth login --hostname ${key}\` in a terminal.`, host: key };
    }
    this.cache.set(key, { at: now, status });
    return { ...status, remote };
  }

  /** `--repo` value: owner/name on github.com, host/owner/name elsewhere (Enterprise-safe). */
  static repoArg(repo: string, host: string): string {
    return host === 'github.com' ? repo : `${host}/${repo}`;
  }

  /** R9-10: resolve the PR's repository once (forks open the PR in the parent). */
  async resolveRepo(cwd: string, remote: RemoteInfo): Promise<GhRepo> {
    const key = `${remote.host}/${remote.owner}/${remote.repo}`;
    const hit = this.repoCache.get(key);
    if (hit) return hit;
    const r = await this.gh(['repo', 'view', GhService.repoArg(`${remote.owner}/${remote.repo}`, remote.host), '--json', 'nameWithOwner,isFork,parent'], { cwd, host: remote.host });
    if (r.code !== 0) throw new GhError(`gh could not read the repository: ${firstLines(r.stderr || r.stdout)}`, r);
    let j: { nameWithOwner?: string; isFork?: boolean; parent?: { name?: string; owner?: { login?: string } } | null };
    try {
      j = JSON.parse(r.stdout) as typeof j;
    } catch {
      throw new GhError('gh repo view returned something that is not JSON.', r);
    }
    const own = j.nameWithOwner ?? `${remote.owner}/${remote.repo}`;
    const parent = j.isFork && j.parent?.owner?.login && j.parent.name ? `${j.parent.owner.login}/${j.parent.name}` : null;
    const out: GhRepo = { repo: parent ?? own, host: remote.host, headOwner: own.split('/')[0]!, fork: !!parent };
    this.repoCache.set(key, out);
    return out;
  }

  /**
   * R9-8/R9-9: push the branch to origin. With `lease` (the sha the remote had at the last push)
   * the push is `--force-with-lease`, so a rewritten branch (after Undo) updates the PR while a
   * remote that moved since is refused.
   */
  async push(cwd: string, branch: string, opts: { lease?: string | null; setUpstream?: boolean }): Promise<RunResult> {
    const cfg = await git.read(cwd, ['config', '--get', 'core.sshCommand']);
    const ssh = sshSettings(cfg.code === 0 ? cfg.stdout.trim() : null, nonInteractiveEnv());
    const args = ['-c', 'core.longpaths=true', ...ssh.args, 'push', '--porcelain'];
    if (opts.setUpstream) args.push('-u');
    if (opts.lease) args.push(`--force-with-lease=refs/heads/${branch}:${opts.lease}`);
    args.push('origin', `refs/heads/${branch}:refs/heads/${branch}`);
    return runCommand(['git', ...args], { cwd, env: ssh.env, timeoutMs: (this.o.pushTimeoutS?.() ?? 600) * 1000 });
  }

  async createPr(cwd: string, r: GhRepo, a: { head: string; base: string; title: string; bodyFile: string }): Promise<{ number: number; url: string }> {
    const res = await this.gh(['pr', 'create', '--repo', GhService.repoArg(r.repo, r.host), '--head', a.head, '--base', a.base, '--title', a.title, '--body-file', a.bodyFile], {
      cwd,
      host: r.host,
    });
    if (res.code !== 0) throw new GhError(`gh pr create failed: ${firstLines(res.stderr || res.stdout)}`, res);
    const url = [...res.stdout.matchAll(/https?:\/\/\S+\/pull\/(\d+)/g)].pop();
    if (!url) throw new GhError(`gh pr create did not print the PR URL: ${firstLines(res.stdout)}`, res);
    return { number: Number(url[1]), url: url[0] };
  }

  async editPrBody(cwd: string, r: { repo: string; host: string }, number: number, bodyFile: string): Promise<void> {
    const res = await this.gh(['pr', 'edit', String(number), '--repo', GhService.repoArg(r.repo, r.host), '--body-file', bodyFile], { cwd, host: r.host });
    if (res.code !== 0) throw new GhError(`gh pr edit failed: ${firstLines(res.stderr || res.stdout)}`, res);
  }

  /** Review #5: one PR that the batched listing did not include (older than its limit). */
  async viewPr(cwd: string, r: { repo: string; host: string }, number: number): Promise<PrListEntry | null> {
    const res = await this.gh(['pr', 'view', String(number), '--repo', GhService.repoArg(r.repo, r.host), '--json', 'number,state,mergedAt,mergeCommit,headRefOid,baseRefName'], { cwd, host: r.host });
    if (res.code !== 0) return null;
    try {
      const j = JSON.parse(res.stdout) as PrListEntry;
      return { ...j, number: j.number ?? number };
    } catch {
      return null;
    }
  }

  /** R9-10: one batched listing per repository. */
  async listPrs(cwd: string, r: { repo: string; host: string }): Promise<PrListEntry[]> {
    const res = await this.gh(
      ['pr', 'list', '--repo', GhService.repoArg(r.repo, r.host), '--state', 'all', '--limit', '200', '--json', 'number,state,mergedAt,mergeCommit,headRefOid,baseRefName'],
      { cwd, host: r.host },
    );
    if (res.code !== 0) throw new GhError(`gh pr list failed: ${firstLines(res.stderr || res.stdout)}`, res);
    try {
      return JSON.parse(res.stdout) as PrListEntry[];
    } catch {
      throw new GhError('gh pr list returned something that is not JSON.', res);
    }
  }
}

export function firstLines(s: string, n = 3): string {
  return s.trim().split(/\r?\n/).slice(0, n).join(' ').slice(0, 500);
}

// ---------------------------------------------------------------- PR body (R9-12)

export const PR_BODY_MAX = 60_000;
export const TASK_TRAILER = 'Specboard-Task';

/** R9-12: @mentions and closing keywords in agent-derived text cannot ping people or close issues. */
export function neutralize(text: string): string {
  return text
    .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, '$1@​')
    .replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b(?=\s*:?\s*(?:[\w.-]+\/[\w.-]+)?#\d|\s+https?:\/\/)/gi, '$1​');
}

export interface PrBodyInput {
  taskId: string;
  title: string;
  asked: string;
  plan: string;
  summary: string;
  commits: string[];
  specLinks: { path: string; url: string }[];
  updates?: string[];
}

function section(title: string, body: string): string {
  return `## ${title}\n\n${body.trim() || '_(none)_'}\n`;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The PR description (user text as is; agent text neutralized), capped at PR_BODY_MAX. */
export function buildPrBody(i: PrBodyInput): string {
  const footer = `\n---\n_Opened from Specboard._\n\n${TASK_TRAILER}: ${i.taskId}\n`;
  const fixed = [
    section('What was asked', neutralize(clip(i.asked, 4000))), // review #11: always neutralized
    section('Plan', neutralize(clip(i.plan, 12_000))),
    section('What the agent did', `${neutralize(clip(i.summary, 8000))}\n\n${i.commits.length ? i.commits.map((c) => `- ${neutralize(c)}`).join('\n') : ''}`),
    section('Spec', i.specLinks.length ? i.specLinks.map((l) => `- [spec/${l.path}](${l.url})`).join('\n') : '_No spec files referenced._'),
  ];
  let updates = [...(i.updates ?? [])];
  const assemble = (u: string[], truncated: boolean) =>
    [`# ${i.taskId}: ${i.title}`, '', ...fixed, ...(truncated ? ['_(older updates truncated)_\n'] : []), ...u].join('\n') + footer;
  let body = assemble(updates, false);
  let dropped = false;
  while (body.length > PR_BODY_MAX && updates.length > 0) {
    updates = updates.slice(1);
    dropped = true;
    body = assemble(updates, dropped);
  }
  if (body.length > PR_BODY_MAX) body = body.slice(0, PR_BODY_MAX - footer.length - 20) + '\n\n_(truncated)_\n' + footer;
  return body;
}

/** One "## Update" section (R9-12: agent text neutralized). */
export function updateSection(date: string, commits: string[], summary: string): string {
  return section(`Update ${date}`, `${commits.length ? commits.map((c) => `- ${neutralize(c)}`).join('\n') : '_No new commits._'}\n\n${neutralize(clip(summary, 4000))}`);
}
