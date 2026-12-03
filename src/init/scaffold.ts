// The init commit and the spec-scaffold self-heal (user report, PLM_WEBSITE): the board committer
// manages only board/ and spec/_proposals/, so an init that did not commit left spec/*.md untracked
// and proposal Accept refused ("spec/ has uncommitted changes"). Both commits are Specboard
// bookkeeping: identity fallback, the repo's hooks off, only the named files, only on the base
// branch.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { git, noHooksArgs } from '../git/git.js';
import { initTemplates } from './templates.js';

export const INIT_COMMIT_MESSAGE = 'specboard: add board/ and spec/';
export const SCAFFOLD_COMMIT_MESSAGE = 'specboard: add the spec scaffold';

function gitSync(cwd: string, args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string };
    return { code: err.status ?? 1, out: String(err.stdout ?? '') };
  }
}

function identitySync(cwd: string): string[] {
  const ident: string[] = [];
  if (gitSync(cwd, ['config', 'user.name']).code !== 0) ident.push('-c', 'user.name=Specboard');
  if (gitSync(cwd, ['config', 'user.email']).code !== 0) ident.push('-c', 'user.email=specboard@localhost');
  return ident;
}

/**
 * After `initProject` in a git repo: one commit "specboard: add board/ and spec/" with exactly the
 * files init created (minus ignored ones). Skipped (null) outside git, off the base branch, mid
 * merge/rebase, or when nothing was created. Other staged changes stay staged and uncommitted.
 */
export function commitInitScaffold(root: string, created: readonly string[], baseBranch: string): string | null {
  if (!created.length) return null;
  const top = gitSync(root, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return null;
  const gd = gitSync(root, ['rev-parse', '--absolute-git-dir']);
  if (gd.code !== 0) return null;
  if (git.repoStateSync(root, baseBranch, gd.out.trim()).state !== 'ok') return null;
  // never stage a file the repo ignores
  const ignored = new Set(
    gitSync(root, ['check-ignore', '--no-index', '--', ...created])
      .out.split(/\r?\n/)
      .map((l) => l.trim().replace(/\\/g, '/'))
      .filter(Boolean),
  );
  const paths = created.filter((p) => !ignored.has(p) && fs.existsSync(path.join(root, ...p.split('/'))));
  if (!paths.length) return null;
  if (gitSync(root, ['--literal-pathspecs', 'add', '--', ...paths]).code !== 0) return null;
  const c = gitSync(root, [...noHooksArgs(), ...identitySync(root), '-c', 'commit.gpgsign=false', '--literal-pathspecs', 'commit', '--no-verify', '-q', '-m', INIT_COMMIT_MESSAGE, '--only', '--', ...paths]);
  if (c.code !== 0) return null;
  return gitSync(root, ['rev-parse', 'HEAD']).out.trim() || null;
}

/**
 * Is `content` byte-identical (line endings aside) to the init template of `rel` (a repo-relative
 * spec path) for this project? Dates in the templates are matched against the dates the file
 * itself carries (and today), so a scaffold from any day is recognised.
 */
export function isPristineScaffold(rel: string, content: string, ctx: { name: string; baseBranch: string }): boolean {
  const text = content.replace(/\r\n?/g, '\n');
  const dates = new Set([...text.matchAll(/\d{4}-\d{2}-\d{2}/g)].map((m) => m[0]));
  dates.add(new Date().toISOString().slice(0, 10));
  for (const date of dates) {
    const t = initTemplates({ name: ctx.name, baseBranch: ctx.baseBranch, date }).find((f) => f.path === rel);
    if (!t) return false;
    if (t.content.replace(/\r\n?/g, '\n') === text) return true;
  }
  return false;
}

/** Untracked ("??") entries of `git status --porcelain=v1 -z`, repo-relative to `prefix`. */
export function untrackedPaths(z: string, prefix: string): Set<string> {
  const out = new Set<string>();
  const parts = z.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (e.length < 4) continue;
    if (e[0] === 'R' || e[0] === 'C') {
      i++;
      continue;
    }
    if (e.slice(0, 2) !== '??') continue;
    const q = e.slice(3);
    out.add(prefix && q.startsWith(prefix) ? q.slice(prefix.length) : q);
  }
  return out;
}
