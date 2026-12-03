// Shared test helpers (not a test file). Temp dirs, git repos, polling, in-process runtime.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, type Db } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { EventBus } from '../src/core/bus.js';
import { ProjectRegistry } from '../src/core/registry.js';
import { ProjectService as ProjectServiceCtor, type ProjectService } from '../src/core/project-service.js';
import { Orchestrator , type VerifyCommandRunner } from '../src/orchestrator/orchestrator.js';
import { EventChannel, type AgentEvent, type AgentRunner, type AgentSessionHandle, type StartSessionOptions } from '../src/agent/types.js';
import { initProject } from '../src/init/init.js';
import { WorktreeManager } from '../src/git/worktree.js';
import { baseMarker } from '../src/core/spec-files.js';
import type { SeqEvent } from '../src/server/events.js';
import { parseConfig, serializeConfig } from '../src/model/config.js';

/**
 * M12: plan review is on by default (R12-9). Tests written before M12 exercise the older flows, so
 * test projects default to plan_review {rounds: 0, tasks: false}; M12 tests pass `planReview`.
 */
export type PlanReviewOpt = boolean | { rounds?: number; tasks?: boolean };
/**
 * M14: the confidence bar, escalation and request verification are on by default (D14-25). Tests
 * written before M14 run with them off; M14 tests pass `m14` (true = the init defaults).
 */
export type M14Opt = boolean | { minConfidence?: number; verify?: boolean; afterChangesRequested?: number; onError?: boolean; verifyCommands?: string[]; maxTier?: 'haiku' | 'sonnet' | 'opus'; perTask?: boolean };
/**
 * M15: structured plans are on by default (D15-9). Tests written before M15 run with them off
 * (they call set_plan with a minimal header); M15 tests pass `m15: true`.
 */
export function setPlanReview(root: string, pr: PlanReviewOpt, m14: M14Opt = false, m15 = false): void {
  const file = path.join(root, 'board', 'config.yml');
  const cfg = parseConfig(fs.readFileSync(file, 'utf8'), file);
  const v = pr === true ? cfg.plan_review : pr === false ? { ...cfg.plan_review, rounds: 0, tasks: false } : { ...cfg.plan_review, rounds: pr.rounds ?? cfg.plan_review.rounds, tasks: pr.tasks ?? cfg.plan_review.tasks };
  const o = m14 === true ? {} : m14 === false ? { minConfidence: 0, verify: false, afterChangesRequested: 0, onError: false, perTask: false } : m14;
  const next = {
    ...cfg,
    plan_review: { ...v, min_confidence: o.minConfidence ?? cfg.plan_review.min_confidence },
    models: { ...cfg.models, per_task: o.perTask ?? cfg.models.per_task, max_tier: o.maxTier ?? cfg.models.max_tier },
    escalation: { on_error: o.onError ?? cfg.escalation.on_error, after_changes_requested: o.afterChangesRequested ?? cfg.escalation.after_changes_requested },
    verify: { ...cfg.verify, enabled: o.verify ?? cfg.verify.enabled, commands: o.verifyCommands ?? cfg.verify.commands },
    plans: { structured: m15 },
  };
  fs.writeFileSync(file, serializeConfig(next));
}

const dirs: string[] = [];

export function tmpDir(prefix = 'sb-test-'): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

export function cleanupDirs(): void {
  for (const d of dirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows may still hold a handle; the OS temp cleaner gets it */
    }
  }
}

/** Point SPECBOARD_HOME at a fresh temp dir (never the real ~/.specboard). */
export function tmpHome(): string {
  const h = tmpDir('sb-home-');
  process.env.SPECBOARD_HOME = h;
  return h;
}

export function gitIn(root: string, ...args: string[]): string {
  return String(execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })).trim();
}

/** A git repo on `main` with one commit (README.md). Optionally Specboard-initialised and committed. */
export function makeGitRepo(opts: { init?: boolean; name?: string; planReview?: PlanReviewOpt; m14?: M14Opt; m15?: boolean } = {}): string {
  const root = tmpDir('sb-repo-');
  gitIn(root, 'init', '-q', '-b', 'main');
  gitIn(root, 'config', 'user.name', 'Specboard Test');
  gitIn(root, 'config', 'user.email', 'test@specboard.invalid');
  gitIn(root, 'config', 'commit.gpgsign', 'false');
  gitIn(root, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'README.md'), '# test\n');
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-q', '-m', 'initial');
  if (opts.init) {
    initProject(root, { name: opts.name ?? 'Test Project', baseBranch: 'main' });
    setPlanReview(root, opts.planReview ?? false, opts.m14 ?? false, opts.m15 ?? false);
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-q', '-m', 'specboard init');
  }
  return root;
}

/** A Specboard-initialised folder that is not a git repo. */
export function makePlainProject(name = 'Plain Project', planReview: PlanReviewOpt = false, m14: M14Opt = false, m15 = false): string {
  const root = tmpDir('sb-plain-');
  initProject(root, { name, baseBranch: 'main' });
  setPlanReview(root, planReview, m14, m15);
  return root;
}

export async function waitFor<T>(fn: () => T | Promise<T>, what = 'condition', timeoutMs = 20_000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      last = e;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Runtime {
  home: string;
  db: Db;
  store: Store;
  bus: EventBus;
  registry: ProjectRegistry;
  orch: Orchestrator;
  pid: string;
  svc: ProjectService;
  events: SeqEvent[];
  /** M4: the worktree manager (when worktrees: true) */
  worktrees?: WorktreeManager;
  close(): Promise<void>;
}

/** In-process runtime around one project (no HTTP). */
export function makeRuntime(
  runner: AgentRunner,
  opts: {
    root?: string;
    maxAgents?: number;
    workdir?: (svc: ProjectService, entityId: string) => Promise<string>;
    /** M4: real git worktrees (needs a git root) */
    worktrees?: boolean;
    setupTimeoutS?: number;
    /** M14: the verify command runner seam */
    verifyCommand?: VerifyCommandRunner;
    /** M14 Addendum A: the orchestrator clock */
    now?: () => number;
  } = {},
): Runtime {
  const home = tmpHome();
  const db = openDb(path.join(home, 'specboard.db'));
  const store = new Store(db);
  if (opts.maxAgents) store.patchSettings({ max_agents: opts.maxAgents });
  const bus = new EventBus();
  const events: SeqEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const registry = new ProjectRegistry(store, bus, { commitDelayMs: 0 });
  const worktrees = opts.worktrees ? new WorktreeManager({ store, home, setupTimeoutS: () => opts.setupTimeoutS ?? 60 }) : undefined;
  const orch = new Orchestrator({ registry, store, runner, bus, home, workdir: opts.workdir, worktrees, verifyCommand: opts.verifyCommand, now: opts.now });
  const root = opts.root ?? makePlainProject();
  const pid = registry.add(root).id;
  const svc = registry.get(pid);
  return {
    home,
    db,
    store,
    bus,
    registry,
    orch,
    pid,
    svc,
    events,
    worktrees,
    async close() {
      await orch.shutdown();
      registry.close();
      for (const s of registry.all()) await s.committer.flush().catch(() => undefined);
      db.close();
    },
  };
}

/** Create an active request and return its id. */
export function activeRequest(svc: ProjectService, text = 'Do the thing'): string {
  const r = svc.createRequest('user', { text });
  const res = svc.requestEvent('user', r.frontmatter.id, { type: 'activate_direct', reason: 'test' });
  if (!res.ok) throw new Error(res.reason);
  return r.frontmatter.id;
}

/** A runner whose turns end only when the test says so (deterministic mid-turn windows). */
export class GateRunner implements AgentRunner {
  readonly name = 'gate';
  readonly started: StartSessionOptions[] = [];
  readonly sessions: { opts: StartSessionOptions; endTurn: (ev?: Partial<Extract<AgentEvent, { type: 'turn_end' }>>) => void; push: (e: AgentEvent) => void }[] = [];
  start(opts: StartSessionOptions): AgentSessionHandle {
    this.started.push(opts);
    const ch = new EventChannel<AgentEvent>();
    const n = this.started.length;
    queueMicrotask(() => ch.push({ type: 'session', sessionId: opts.resumeSessionId ?? `gate-${n}` }));
    this.sessions.push({
      opts,
      push: (e) => ch.push(e),
      endTurn: (ev = {}) =>
        ch.push({
          type: 'turn_end',
          summary: 'done',
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0,
          isError: false,
          ...ev,
        }),
    });
    return {
      events: ch,
        send: async () => 'delivered' as const,
      setMode: async () => undefined,
      interrupt: async () => undefined,
      close: async () => {
        ch.push({ type: 'exit' });
        ch.end();
      },
    };
  }
}

/** A ProjectService on a fresh Specboard-initialised git repo, without an orchestrator. */
export function makeService(opts: { commitDelayMs?: number; root?: string } = {}): {
  root: string;
  home: string;
  db: Db;
  store: Store;
  bus: EventBus;
  events: SeqEvent[];
  svc: ProjectService;
  close(): Promise<void>;
} {
  const root = opts.root ?? makeGitRepo({ init: true });
  const home = tmpHome();
  const db = openDb(path.join(home, 'specboard.db'));
  const store = new Store(db);
  const bus = new EventBus();
  const events: SeqEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const svc = new ProjectServiceCtor('p', root, store, bus, { commitDelayMs: opts.commitDelayMs ?? 0 });
  return {
    root,
    home,
    db,
    store,
    bus,
    events,
    svc,
    async close() {
      svc.unwatch();
      await svc.committer.flush().catch(() => undefined);
      db.close();
    },
  };
}

/**
 * A request in `proposed` with draft tasks and a planning proposal from the planner ('system').
 * Returns the ids; board commits are flushed.
 */
export async function proposedRequest(
  svc: ProjectService,
  files: { path: string; content: string | null; base?: string }[],
  opts: { drafts?: number; title?: string; text?: string } = {},
): Promise<{ rid: string; pid: string; drafts: string[] }> {
  const rid = svc.createRequest('user', { text: opts.text ?? 'User profile page' }).frontmatter.id;
  const sk = svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'clear enough' });
  if (!sk.ok) throw new Error(sk.reason);
  const drafts: string[] = [];
  for (let i = 0; i < (opts.drafts ?? 2); i++) {
    drafts.push(svc.createTask('agent', { request: rid, title: `Draft ${i + 1}`, createdVia: 'planner', spec_refs: ['api.md'] }).frontmatter.id);
  }
  // Like the planner: each file carries the base it read (read_spec), unless the test says otherwise.
  const withBase = files.map((f) => ('base' in f ? f : { ...f, base: specBase(svc, f.path) }));
  const p = svc.createProposal(
    { actor: 'system' },
    { request: rid, title: opts.title ?? 'add profile page', summary: 'Add the profile page', rationale: 'Because users asked.', files: withBase },
  );
  await svc.committer.flush();
  return { rid, pid: p.frontmatter.id, drafts };
}

/** The R3-4 base marker of spec/<rel> as the checkout has it now (what read_spec would return). */
export function specBase(svc: ProjectService, rel: string): string {
  const abs = path.join(svc.repo.paths.spec, ...rel.split('/'));
  return fs.existsSync(abs) ? baseMarker(fs.readFileSync(abs, 'utf8')) : 'absent';
}
