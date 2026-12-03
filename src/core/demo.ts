// M13: the bundled demo project (m13-demo-project-contracts.md §1–§2, R13-1…R13-4, R13-9).
// The demo ships inside Specboard as a pinned git bundle; installing it clones that local file
// (no network call, brief §1), verifies sha256 and the pinned commit, validates the result and
// registers it as a demo (is_demo, install record, .git/specboard-demo-id marker).
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from '../db/store.js';
import { canonicalRoot } from '../config/paths.js';
import type { DemoStage } from '../server/events.js';
import { validateProject } from '../validate/validate.js';
import type { EventBus } from './bus.js';
import { ServiceError } from './project-service.js';
import type { ProjectRegistry } from './registry.js';
import { removeTree } from './removal.js';

export const DEMO_BUNDLE_NAME = 'spec-board-demoproject.bundle';
/** written into the clone's git dir; must match demo_installs.install_id (R13-4, R13-5) */
export const DEMO_MARKER = 'specboard-demo-id';
/** R13-2: the bundle may not be larger than this */
export const DEMO_SIZE_CAP = 20 * 1024 * 1024;
export const DEMO_DIR_NAME = 'specboard-demo';
const CLONE_TIMEOUT_MS = 120_000;

export interface DemoMeta {
  repo: string;
  commit: string;
  bytes: number;
  sha256: string;
}

export interface DemoInstallResult {
  projectId: string;
  dir: string;
  source: 'bundled';
  existing: boolean;
}

/** `<package>/assets/demo` — from dist/core/demo.js and from src/core/demo.ts (tsx/vitest) alike. */
export function demoAssetsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'assets', 'demo');
}

export function readDemoMeta(dir = demoAssetsDir()): DemoMeta {
  const file = path.join(dir, 'demo.json');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new ServiceError(`The bundled demo is missing or unreadable (${file}): ${(e as Error).message}`, 'demo_unavailable', 500);
  }
  const m = raw as Partial<DemoMeta>;
  if (typeof m.commit !== 'string' || !/^[0-9a-f]{40}$/.test(m.commit) || typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256) || typeof m.bytes !== 'number') {
    throw new ServiceError(`The bundled demo's demo.json is invalid (${file}).`, 'demo_unavailable', 500);
  }
  return { repo: String(m.repo ?? ''), commit: m.commit, bytes: m.bytes, sha256: m.sha256 };
}

/**
 * R13-1: SPECBOARD_DEMO_BUNDLE overrides the bundle — a local file path only (no URL, no UNC
 * share, no relative path), so the install can never reach the network.
 */
export function demoBundlePath(env: NodeJS.ProcessEnv = process.env): string {
  const o = env.SPECBOARD_DEMO_BUNDLE?.trim();
  if (!o) return path.join(demoAssetsDir(), DEMO_BUNDLE_NAME);
  const isUrl = /^[a-z][a-z0-9+.-]+:/i.test(o) && !/^[a-z]:[\\/]/i.test(o);
  if (isUrl || o.startsWith('\\\\') || o.startsWith('//') || !path.isAbsolute(o) || /^[^\\/]*@[^\\/]*:/.test(o)) {
    throw new ServiceError(`SPECBOARD_DEMO_BUNDLE must be an absolute local file path, not "${o}".`, 'demo_unavailable', 500);
  }
  return o;
}

interface GitOut {
  code: number;
  stdout: string;
  stderr: string;
}

/** git without prompts, credential helpers, LFS smudging or hooks; killed after `timeoutMs`. */
function runGit(cwd: string, args: string[], timeoutMs = 60_000): Promise<GitOut> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never', GIT_LFS_SKIP_SMUDGE: '1', GIT_OPTIONAL_LOCKS: '0' },
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

const fail = (msg: string, code = 'demo_failed', status = 500): never => {
  throw new ServiceError(msg, code, status);
};

export interface DemoServiceOptions {
  registry: ProjectRegistry;
  store: Store;
  bus?: EventBus;
  /** tests: the bundle file (default: SPECBOARD_DEMO_BUNDLE, else assets/demo) */
  bundlePath?: string;
  /** tests: the pinned metadata (default: assets/demo/demo.json) */
  meta?: DemoMeta;
  /** the parent of the default folder (default: the user's home directory) */
  defaultParent?: string;
}

export class DemoService {
  private inflight: Promise<DemoInstallResult> | null = null;

  constructor(private readonly o: DemoServiceOptions) {}

  /** The registered demo (one at a time, §1), or null. */
  existing(): DemoInstallResult | null {
    const row = this.o.store.demoProject();
    return row ? { projectId: row.id, dir: row.rootPath, source: 'bundled', existing: true } : null;
  }

  /**
   * Install the demo (or return the registered one). R13-9: one install at a time — a second call
   * while one runs awaits the same promise.
   */
  install(opts: { dir?: string } = {}): Promise<DemoInstallResult> {
    const ex = this.existing();
    if (ex) return Promise.resolve(ex);
    if (this.inflight) return this.inflight;
    this.inflight = this.run(opts).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private progress(stage: DemoStage, dir: string | null, extra: { message?: string; projectId?: string } = {}): void {
    this.o.bus?.emit({ type: 'demo_progress', stage, dir, ...extra });
  }

  /** R13-1: size cap, byte count and sha256 of the bundle file. */
  verifyBundleFile(bundle: string, meta: DemoMeta): void {
    let st: fs.Stats;
    try {
      st = fs.statSync(bundle);
    } catch {
      return fail(`The bundled demo is missing: ${bundle}. Reinstall Specboard (or run npm run demo:bundle in a checkout).`, 'demo_unavailable');
    }
    if (!st.isFile()) fail(`The demo bundle is not a file: ${bundle}.`, 'demo_unavailable');
    if (st.size > DEMO_SIZE_CAP) fail(`The demo bundle is larger than ${DEMO_SIZE_CAP / 1024 / 1024} MB; refusing it.`, 'demo_unavailable');
    const buf = fs.readFileSync(bundle);
    const sha = createHash('sha256').update(buf).digest('hex');
    if (sha !== meta.sha256 || buf.length !== meta.bytes) {
      fail(`The demo bundle failed verification: sha256 ${sha.slice(0, 12)}… (${buf.length} bytes) does not match the pinned ${meta.sha256.slice(0, 12)}… (${meta.bytes} bytes).`, 'demo_unavailable');
    }
  }

  private async run(opts: { dir?: string }): Promise<DemoInstallResult> {
    let res: { dir: string; partial: string; moved: boolean } | null = null;
    const installId = randomUUID();
    try {
      // ---- verifying (R13-1)
      this.progress('verifying', null);
      const meta = this.o.meta ?? readDemoMeta();
      const bundle = this.o.bundlePath ?? demoBundlePath();
      this.verifyBundleFile(bundle, meta);
      const heads = await runGit(os.tmpdir(), ['bundle', 'list-heads', bundle]);
      if (heads.code !== 0) fail(`The demo bundle is not a valid git bundle: ${heads.stderr.trim()}`, 'demo_unavailable');
      const headSha = /^([0-9a-f]{40,64}) HEAD$/m.exec(heads.stdout)?.[1];
      if (headSha !== meta.commit) fail(`The demo bundle's HEAD is ${headSha ?? 'missing'}, not the pinned commit ${meta.commit}.`, 'demo_unavailable');

      // ---- reserve the folder (R13-9)
      const target = this.targetDir(opts.dir);
      // a stale registration (its folder deleted by hand) must not make every install fail
      res = reserve(target, (d) => !!this.o.store.getProjectByKey(canonicalRoot(d).key));
      const { dir, partial } = res;

      // ---- cloning (R13-1, R13-2)
      this.progress('cloning', dir);
      const hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-nohooks-'));
      try {
        const c = await runGit(
          path.dirname(partial),
          [
            '-c', 'protocol.allow=never',
            '-c', 'protocol.file.allow=always',
            '-c', 'core.symlinks=false',
            '-c', 'core.autocrlf=false',
            '-c', `core.hooksPath=${hooks}`,
            '-c', 'init.templateDir=',
            'clone', '--quiet', '--no-recurse-submodules', '--', bundle, partial,
          ],
          CLONE_TIMEOUT_MS,
        );
        if (c.code !== 0) fail(`Cloning the demo failed: ${c.stderr.trim() || c.stdout.trim() || `git exited with ${c.code}`}`);
      } finally {
        fs.rmSync(hooks, { recursive: true, force: true });
      }
      const head = (await runGit(partial, ['rev-parse', 'HEAD'])).stdout.trim();
      if (head !== meta.commit) fail(`The cloned demo is at ${head || 'no commit'}, not the pinned commit ${meta.commit}.`, 'demo_unavailable');
      // the bundle is not a remote the user can push to; Open PR explains "no origin remote"
      await runGit(partial, ['remote', 'remove', 'origin']);
      await runGit(partial, ['config', 'core.autocrlf', 'false']);
      fs.writeFileSync(path.join(partial, '.git', DEMO_MARKER), `${installId}\n`);

      // ---- validating (§1.3)
      this.progress('validating', dir);
      const errors = validateProject(partial).filter((i) => i.severity === 'error');
      if (errors.length) fail(`The demo project failed validation: ${errors.slice(0, 3).map((e) => `${e.path}: ${e.message}`).join('; ')}`, 'demo_invalid');

      // ---- into place: the reserved (empty) folder is replaced by the clone
      fs.rmdirSync(dir);
      await renameWithRetries(partial, dir);
      res.moved = true;

      // ---- registering (R13-3, R13-4)
      this.progress('registering', dir);
      const row = this.o.registry.addDemo(dir, { installId, commit: meta.commit });
      res = null;
      this.progress('done', row.rootPath, { projectId: row.id });
      return { projectId: row.id, dir: row.rootPath, source: 'bundled', existing: false };
    } catch (e) {
      if (res) {
        // never leave a half-made demo behind (only folders this install created)
        if (res.moved) await removeTree(res.dir).catch(() => undefined);
        else {
          await removeTree(res.partial).catch(() => undefined);
          try {
            fs.rmdirSync(res.dir);
          } catch {
            /* already gone */
          }
        }
      }
      this.progress('error', res?.dir ?? null, { message: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  private targetDir(dir: string | undefined): string {
    if (dir !== undefined) {
      if (!isLocalAbsolute(dir)) fail(`The demo folder must be an absolute local path (no network share): ${dir}`, 'invalid', 400);
      return path.resolve(dir);
    }
    return path.join(this.o.defaultParent ?? os.homedir(), DEMO_DIR_NAME);
  }
}

/** An absolute path on a local drive: C:\… on Windows (not \\server\share, not root-relative \x), /… elsewhere (not //host). */
export function isLocalAbsolute(p: string): boolean {
  if (/^[\\/]{2}/.test(p)) return false;
  return process.platform === 'win32' ? /^[a-zA-Z]:[\\/]/.test(p) : p.startsWith('/');
}

/**
 * R13-9: reserve `<target>` (or `-2`, `-3`, …) atomically — mkdir without `recursive` on the final
 * segment — together with its `.partial` sibling the clone goes into. Never reuses a folder.
 */
function reserve(target: string, registered: (dir: string) => boolean): { dir: string; partial: string; moved: boolean } {
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const base = path.basename(target);
  for (let n = 1; n < 1000; n++) {
    const dir = path.join(parent, n === 1 ? base : `${base}-${n}`);
    if (registered(dir)) continue;
    try {
      fs.mkdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw e;
    }
    const partial = `${dir}.partial`;
    try {
      fs.mkdirSync(partial);
    } catch (e) {
      fs.rmdirSync(dir);
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw e;
    }
    return { dir, partial, moved: false };
  }
  return fail(`No free folder name next to ${target}.`, 'invalid', 400);
}

/** Windows: a virus scanner or indexer may briefly hold a fresh clone open. */
export async function renameWithRetries(from: string, to: string, tries = 8): Promise<void> {
  let delay = 100;
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= tries - 1 || !(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) throw e;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 2000);
    }
  }
}
