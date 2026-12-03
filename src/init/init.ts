import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { initTemplates } from './templates.js';

export interface InitOptions {
  /** project name; defaults to the folder name */
  name?: string;
  /** base branch; defaults to the current git branch, else "main" */
  baseBranch?: string;
  /** clock for date stamps in templates (tests) */
  now?: () => Date;
}

export interface InitResult {
  /** repo-relative, forward-slash paths that were written */
  created: string[];
  /** repo-relative, forward-slash paths that already existed and were left untouched */
  skipped: string[];
}

function git(cwd: string, args: string[]): string | null {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const s = out.trim();
    return s || null;
  } catch {
    return null;
  }
}

/**
 * Current git branch of `root`, or null when not a git repo / detached / git unavailable.
 * Uses `git rev-parse --abbrev-ref HEAD`; falls back to `git symbolic-ref --short HEAD` for a
 * freshly initialised repo with no commits yet.
 */
export function detectGitBranch(root: string): string | null {
  const b = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? git(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (b && b !== 'HEAD') return b;
  // git can refuse to run (e.g. "dubious ownership" when the folder belongs to another Windows
  // user); read .git/HEAD directly so the base branch isn't silently defaulted to "main"
  try {
    const head = fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8').trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

/** Scaffold Specboard files in `root`. Never overwrites; idempotent. */
export function initProject(root: string, opts: InitOptions = {}): InitResult {
  const abs = path.resolve(root);
  fs.mkdirSync(abs, { recursive: true });
  const name = opts.name?.trim() || path.basename(abs) || 'project';
  const baseBranch = opts.baseBranch?.trim() || detectGitBranch(abs) || 'main';
  const date = (opts.now ?? (() => new Date()))().toISOString().slice(0, 10);

  const result: InitResult = { created: [], skipped: [] };
  for (const file of initTemplates({ name, baseBranch, date })) {
    const target = path.join(abs, ...file.path.split('/'));
    if (fs.existsSync(target)) {
      result.skipped.push(file.path);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      // 'wx' fails if the file appeared meanwhile, so we can never overwrite.
      fs.writeFileSync(target, file.content.replace(/\r\n?/g, '\n'), { encoding: 'utf8', flag: 'wx' });
      result.created.push(file.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') result.skipped.push(file.path);
      else throw e;
    }
  }
  return result;
}
