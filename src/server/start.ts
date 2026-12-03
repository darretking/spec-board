// Server bootstrap with single-instance discovery (architecture.md D-26).
import fs from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { ensureHome, dbPath, loadOrCreateToken, serverJsonPath, specboardHome } from '../config/paths.js';
import { openDb } from '../db/db.js';
import { Store } from '../db/store.js';
import { EventBus } from '../core/bus.js';
import { ProjectRegistry } from '../core/registry.js';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { Scheduler } from '../orchestrator/scheduler.js';
import type { AgentRunner } from '../agent/types.js';
import { WorktreeManager } from '../git/worktree.js';
import { buildApp, VERSION } from './app.js';
import { TaskGitOps } from '../core/git-ops.js';
import type { FastifyInstance } from 'fastify';

export interface ServerInfo {
  pid: number;
  port: number;
  instanceId: string;
  startedAt: string;
  version: string;
}

export interface RunningServer {
  url: string;
  port: number;
  token: string;
  instanceId: string;
  app: FastifyInstance;
  store: Store;
  registry: ProjectRegistry;
  orchestrator: Orchestrator;
  bus: EventBus;
  /** M9: git & PR actions (PR poller) */
  gitOps: TaskGitOps;
  close(): Promise<void>;
}

export function readServerInfo(home = specboardHome()): ServerInfo | null {
  try {
    return JSON.parse(fs.readFileSync(serverJsonPath(home), 'utf8')) as ServerInfo;
  } catch {
    return null;
  }
}

/** Is the server described by server.json alive (same instanceId answering /api/health)? */
export async function liveServer(home = specboardHome()): Promise<ServerInfo | null> {
  const info = readServerInfo(home);
  if (!info) return null;
  const token = loadOrCreateToken(home);
  try {
    const ctl = AbortSignal.timeout(1500);
    const r = await fetch(`http://127.0.0.1:${info.port}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctl,
    });
    if (!r.ok) return null;
    const body = (await r.json()) as { instanceId?: string };
    return body.instanceId === info.instanceId ? info : null;
  } catch {
    return null;
  }
}

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

/** Is a process with this pid alive? (EPERM means it exists but belongs to someone else.) */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class LockHeld extends Error {
  constructor(readonly info: ServerInfo) {
    super(
      `Another Specboard process (pid ${info.pid}) holds ${'server.json'} but does not answer on port ${info.port}. ` +
        `Stop it, or delete server.json in SPECBOARD_HOME if that process is not Specboard.`,
    );
  }
}

/**
 * Called when no live server answered: remove server.json only if its owner is dead (D-26).
 * Throws LockHeld when the owning process is still alive (e.g. a CLI command holding the lock).
 */
export function clearStaleLock(home = specboardHome()): void {
  const info = readServerInfo(home);
  if (info && pidAlive(info.pid)) throw new LockHeld(info);
  fs.rmSync(serverJsonPath(home), { force: true });
}

export class AlreadyRunning extends Error {
  constructor(readonly info: ServerInfo) {
    super(`Specboard is already running on port ${info.port}.`);
  }
}

export interface StartOptions {
  home?: string;
  port?: number;
  /** the agent runner, or a factory that gets the runtime store and home (ClaudeAgentRunner reads settings) */
  runner: AgentRunner | ((ctx: { store: Store; home: string }) => AgentRunner);
  commitDelayMs?: number;
  webRoot?: string;
  /** skip the server.json lock (tests that run several servers) */
  noLock?: boolean;
  /** tests: do not run the schedule ticker */
  noScheduler?: boolean;
  /** false: scratch dirs instead of git worktrees (tests) */
  worktrees?: boolean;
}

export async function startServer(opts: StartOptions): Promise<RunningServer> {
  const home = ensureHome(opts.home ?? specboardHome());
  const token = loadOrCreateToken(home);
  const lockPath = serverJsonPath(home);

  if (!opts.noLock) {
    const live = await liveServer(home);
    if (live) throw new AlreadyRunning(live);
    clearStaleLock(home);
  }

  const db = openDb(dbPath(home));
  const store = new Store(db);
  const bus = new EventBus();
  const registry = new ProjectRegistry(store, bus, { commitDelayMs: opts.commitDelayMs });
  // M4: real worktrees for git projects (scratch dirs for non-git projects, as in M2).
  const worktrees = opts.worktrees === false ? undefined : new WorktreeManager({ store, home, setupTimeoutS: () => store.getSettings().setup_timeout_s });
  const runner = typeof opts.runner === 'function' ? opts.runner({ store, home }) : opts.runner;
  const orchestrator = new Orchestrator({ registry, store, runner, bus, home, worktrees });
  const instanceId = randomUUID();
  // M8 (C2): schedules; the ticker starts after recovery
  const scheduler = new Scheduler({ store, registry, orchestrator, bus });

  const wanted = opts.port ?? store.getSettings().port;
  let bound = wanted;
  // M9: git & PR actions (Changes, Merge, PRs, cleanup, PR-merged poller)
  const gitOps = new TaskGitOps({ registry, store, orchestrator, worktrees, bus, home });
  const app = await buildApp({ store, bus, registry, orchestrator, token, port: () => bound, webRoot: opts.webRoot, instanceId, scheduler, worktrees, home, gitOps });

  if (wanted !== 0 && !(await portFree(wanted))) {
    registry.close();
    db.close();
    throw new Error(`Port ${wanted} is in use by another program. Use --port <n> or run \`specboard doctor\`.`);
  }
  // R3-2: roll back proposal accepts that were interrupted before their commit landed.
  for (const p of store.listProjects()) {
    try {
      await registry.get(p.id).recoverPendingOps();
    } catch (e) {
      process.stderr.write(`specboard: recovery for ${p.id} failed: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  // R9-3: interrupted merges are reconciled via the Specboard-Task trailer before serving.
  await gitOps.reconcile().catch((e) => process.stderr.write(`specboard: merge reconciliation failed: ${e instanceof Error ? e.message : String(e)}\n`));
  // D-31: recover before serving (the first request sees the rebuilt queue).
  orchestrator.recover();
  // review #13: intake requests filed while no server ran start clarifying (auto_clarify)
  orchestrator.autoClarifyPending();
  // C2 / R6-4: catch-up tick now (missed slots run once), then every 30 s
  if (!opts.noScheduler) scheduler.start();
  // A3: PR-merged detection on start, then every 60 s while some PR is open
  if (!opts.noScheduler) gitOps.startPoller();
  await app.listen({ host: '127.0.0.1', port: wanted });
  const addr = app.server.address();
  bound = typeof addr === 'object' && addr ? addr.port : wanted;

  const info: ServerInfo = { pid: process.pid, port: bound, instanceId, startedAt: new Date().toISOString(), version: VERSION };
  if (!opts.noLock) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify(info, null, 2), { flag: 'wx', mode: 0o600 });
    } catch {
      // Another instance won the race.
      scheduler.stop();
      await orchestrator.shutdown();
      registry.close();
      await app.close();
      db.close();
      const other = readServerInfo(home);
      if (other) throw new AlreadyRunning(other);
      throw new Error('Could not create server.json');
    }
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    scheduler.stop();
    gitOps.stopPoller();
    await orchestrator.shutdown();
    registry.close();
    for (const s of registry.all()) await s.committer.flush().catch(() => undefined);
    await app.close();
    // Writes that arrived while requests drained must not start a debounced commit after close
    // (it would race the next server on the same repo for .git/index.lock). The files stay on
    // disk and the next board commit picks them up.
    for (const s of registry.all()) await s.committer.dispose();
    db.close();
    if (!opts.noLock) {
      const cur = readServerInfo(home);
      if (cur?.instanceId === instanceId) fs.rmSync(lockPath, { force: true });
    }
  };

  return { url: `http://127.0.0.1:${bound}`, port: bound, token, instanceId, app, store, registry, orchestrator, bus, gitOps, close };
}
