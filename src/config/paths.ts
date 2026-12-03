// Runtime home layout (architecture.md "Runtime home").
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function specboardHome(): string {
  return process.env.SPECBOARD_HOME ?? path.join(os.homedir(), '.specboard');
}

export function ensureHome(home = specboardHome()): string {
  fs.mkdirSync(path.join(home, 'secret'), { recursive: true });
  fs.mkdirSync(path.join(home, 'worktrees'), { recursive: true });
  fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
  return home;
}

export const dbPath = (home = specboardHome()) => path.join(home, 'specboard.db');
export const secretDir = (home = specboardHome()) => path.join(home, 'secret');
export const tokenPath = (home = specboardHome()) => path.join(secretDir(home), 'token');
export const serverJsonPath = (home = specboardHome()) => path.join(home, 'server.json');
export const worktreesDir = (projectId: string, home = specboardHome()) => path.join(home, 'worktrees', projectId);
export const entityWorkdir = (projectId: string, entityId: string, home = specboardHome()) =>
  path.join(worktreesDir(projectId, home), entityId);

/** Read the user API token, creating it (32 random bytes, hex) on first use. */
export function loadOrCreateToken(home = specboardHome()): string {
  ensureHome(home);
  const p = tokenPath(home);
  try {
    const t = fs.readFileSync(p, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(t)) return t;
  } catch {
    /* create below */
  }
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(p, token + '\n', { mode: 0o600 });
  return token;
}

/**
 * Canonical form of a project root for storage and comparison (D-33): realpath, forward slashes,
 * no trailing slash. `key` is additionally case-folded on Windows.
 */
export function canonicalRoot(p: string): { path: string; key: string } {
  let real = path.resolve(p);
  try {
    real = fs.realpathSync.native(real);
  } catch {
    /* keep resolved */
  }
  let norm = real.replace(/\\/g, '/');
  if (norm.length > 1 && norm.endsWith('/') && !/^[A-Za-z]:\/$/.test(norm)) norm = norm.slice(0, -1);
  if (/^[a-z]:/.test(norm)) norm = norm[0]!.toUpperCase() + norm.slice(1);
  const key = process.platform === 'win32' || process.platform === 'darwin' ? norm.toLowerCase() : norm;
  return { path: norm, key };
}
