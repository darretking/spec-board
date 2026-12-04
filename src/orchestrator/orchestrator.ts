// Orchestrator: queue, agent slots, session lifecycle, turn-end rules, startup recovery.
// architecture.md "Orchestrator rules"; m2-contracts §4; R2-1, R2-2, R2-3, R2-10, R2-11.
//
// Lifecycle: a session runs until a stop point (plan ready, review, question, error, stop). At a
// stop point the handle is closed and its slot freed. Continuing work (confirm, revise, reply,
// answer, restart, recovery) enqueues a non-start entry that resumes the same Claude session.
import fs from 'node:fs';
import path from 'node:path';
import type { AgentEvent, AgentMode, AgentRole, AgentRunner, AgentSessionHandle, StartSessionOptions, Usage } from '../agent/types.js';
import { messageUuid } from '../agent/types.js';
import type { WorktreeManager, CommitResult } from '../git/worktree.js';
import { SetupError, branchName } from '../git/worktree.js';
import { clarifierPrompt, plannerPrompt, planReviewerPrompt, reviewerPrompt, rolePrompt } from '../agent/roles.js';
import { contractText, createToolset, specIndexText, type LeadOps } from '../mcp/tools.js';
import { checkLine, planChecks } from '../core/plan-checks.js';
import { hasPlanHeader, parsePlanHeader, renderSteps } from '../model/plan.js';
import type { SessionCaller } from '../mcp/types.js';
import type { Store, SessionRow, QueueKind, QueueEntry, ReviewRow, NeedsYouReason } from '../db/store.js';
import type { TaskEvent } from '../model/types.js';
export type { QueueKind };
import type { EventBus } from '../core/bus.js';
import type { ProjectRegistry } from '../core/registry.js';
import type { ProjectService } from '../core/project-service.js';
import { isDeferrable, RepoStateError, ServiceError, WAIT_PULL_PREFIX } from '../core/project-service.js';
import type { Actor, EntityId, RequestDoc, RequestEvent, TaskDoc, TaskStatus } from '../model/types.js';
import { getSection } from '../model/markdown.js';
import { oneLine, PROPOSAL_TITLE_MAX } from '../model/proposal.js';
import { entityWorkdir } from '../config/paths.js';
import { OpLocks } from '../core/op-locks.js';
import { resumeModel, tierLabel, tierOf, type ResolvedModel } from '../agent/models.js';
import { declinePending, entityLevel, escalateOnFailure, resolveFor } from '../core/escalation.js';
import type { EscalationRow, VerificationRow, VerifyResult } from '../db/store.js';
import { commandArgv, parseCriteria, resolveVerifyCommands, verifierPrompt } from '../core/verify.js';
import { sessionEnv } from '../agent/claude.js';
import { git } from '../git/git.js';
import { saveShots } from '../core/shots.js';


interface Live {
  projectId: string;
  entityId: string;
  role: AgentRole;
  sessionId: string;
  handle: AgentSessionHandle;
  mode: AgentMode;
  turnId: number;
  statusAtTurnStart: TaskStatus | null;
  planSeen: boolean;
  stale: boolean;
  /** true while a turn is running (between start/user input and turn_end) */
  busy: boolean;
  /** ids of user messages the runner accepted as 'queued': it delivers them itself after the turn */
  held: Set<number>;
  /** the session's working directory */
  cwd: string;
  /** HEAD at the start of the current turn (R4-7) */
  commitBefore: string | null;
  /** user messages folded into the first prompt (re-queued if the resume fails) */
  promptMsgIds: number[];
  /** prompt messages not yet confirmed as received (review #12) */
  promptPending: Set<number>;
  /** a task worktree session: every turn end is committed (R4-7) */
  commits: boolean;
  /** M14 Addendum A: a rejected rate-limit event arrived in this turn */
  limitHit?: boolean;
  /** M14: the session's resolved tier (Opus-only limit windows, "Opus unavailable") */
  tier?: string | null;
}

/** M14 Addendum A (A-3): the prompt of a session resumed after a usage-limit pause. */
export const LIMIT_RESUME_PROMPT = 'The usage limit has reset — continue where you left off.';
/** A-1: the pause when the event reports no reset time (re-probed). */
const LIMIT_UNKNOWN_MS = 30 * 60_000;
/** A-3: resume this long after the reset. */
const LIMIT_GRACE_MS = 2 * 60_000;

/** A verification run's command runner (tests inject a fake; default: the worktree manager's). */
export type VerifyCommandRunner = (o: { wt: string; cwd: string; argv: string[]; timeoutS: number; env: Record<string, string | undefined>; signal: AbortSignal }) => Promise<{ exit: number | null; timedOut: boolean; durationMs: number; outputTail: string }>;

export type CommitTurnFn = (
  svc: ProjectService,
  taskId: EntityId,
  cwd: string,
  summary: string,
  opts: { suffix?: string; turnIdx?: number },
) => Promise<CommitResult | string | null>;

export interface OrchestratorOptions {
  registry: ProjectRegistry;
  store: Store;
  runner: AgentRunner;
  bus: EventBus;
  home: string;
  /** cwd for a session; default: an empty scratch dir under SPECBOARD_HOME (M4: worktrees) */
  workdir?: (svc: ProjectService, entityId: string) => Promise<string>;
  /** commit the turn's work (M4). Returns the commit sha (or CommitResult) or null when nothing changed. */
  commitTurn?: CommitTurnFn;
  /** HEAD of a session cwd (commit_before); default: the worktree manager's, else null */
  head?: (cwd: string) => Promise<string | null>;
  /** M4: real git worktrees (workdir, commit per turn, undo). Absent: scratch dirs (M2 behaviour). */
  worktrees?: WorktreeManager;
  /** M14 (§5.2): runs one verify command (test seam; default: WorktreeManager.runVerifyCommand) */
  verifyCommand?: VerifyCommandRunner;
  /** M14 Addendum A: clock (tests) */
  now?: () => number;
}

/** A per-session rewind instruction for the next launch (R4-8, §5). */
const NOTE_FRESH = 'fresh:';
const NOTE_PLAIN = 'plain:';
export const RESTART_PROMPT = 'Specboard restarted while you were working. Continue where you left off.';
export const UNDO_NOTE = 'The last turn was undone; its changes were removed.';
export const NOT_RESUMABLE_NOTE = 'Previous session could not be resumed; started a new one.';

const OPEN_RUNNING: TaskStatus[] = ['planning', 'in_progress', 'ai_review_plan', 'ai_review_changes'];
const key = (p: string, e: string) => `${p}\u0000${e}`;

export class Orchestrator {
  private live = new Map<string, Live>();
  private starting = new Set<string>();
  /** entities stopped while their launch was still in progress (workdir pending) */
  private cancelled = new Set<string>();
  private pumping = false;
  /** set by shutdown(): no new launches */
  private closed = false;
  /** launches in flight (shutdown waits for them) */
  private launching = new Map<Promise<void>, string>(); // launch → project id (R13-7: per-project quiesce)
  /** R9-3: per-task operation lock shared with the git actions (merge, revert, PR, undo, start, reply) */
  readonly ops = new OpLocks(() => queueMicrotask(() => void this.pump()));

  /** SPECBOARD_HOME this orchestrator writes under (sessions, plans, shots). */
  get home(): string {
    return this.o.home;
  }

  constructor(private readonly o: OrchestratorOptions) {
    o.registry.setHooks({
      isRunning: (p, e) => this.live.has(key(p, e)) || this.starting.has(key(p, e)),
      queuePosition: (p, e) => this.queuePosition(p, e),
      runningCount: () => this.runningCount(),
      maxAgents: () => this.maxAgents(),
      stopEntity: (p, e) => void this.stop(p, e),
      stopProject: (p) => this.stopProject(p),
      releaseProject: (p) => this.releaseProject(p),
      onBackOnBase: () => void this.pump(),
      onRequestEvent: (p, r, e, a) => this.onRequestEvent(p, r, e, a),
      onTaskEvent: (p, t, e, a, res) => this.onTaskEvent(p, t, e, a, res),
      onNeedsYou: (p, e, reason, detail) => this.onNeedsYou(p, e, reason, detail),
    });
  }

  /** M7: the lead tools' git and queue work (create_subtask, merge_subtask, …). */
  private readonly leadOps: LeadOps = {
    checkpoint: (c) => this.checkpointLead(c),
    forkBranch: (p, sub, sha) => this.forkBranch(p, sub, sha),
    start: (p, t) => {
      const svc = this.o.registry.get(p);
      const r = svc.taskEvent('system', t, { type: 'start' });
      if (!r.ok) throw new ServiceError(r.reason, r.code);
      this.enqueue(p, t, 'implementer', 'start');
    },
    message: async (p, sub, text, lead) => {
      const d = await this.sendMessage(p, sub, text, { lead });
      return d === 'delivered' ? `Delivered to ${sub}.` : `Queued for ${sub}; it gets the message with its next turn.`;
    },
    merge: (c, sub) => this.mergeSubtask(c, sub),
    report: (p, sub) => this.subtaskReport(p, sub),
    waitingForSlot: (p, t) => this.queuePosition(p, t) !== null && this.runningCount() >= this.maxAgents(),
  };

  /** The Specboard toolset of one session (R5-7): the caller identity lives in the closure. */
  private toolsFor(caller: SessionCaller) {
    return createToolset(
      {
        registry: this.o.registry,
        store: this.o.store,
        // review #4: only the entity's live, non-stale handle may act
        isLive: (p, e, sid) => {
          const l = this.live.get(key(p, e));
          if (l) return !l.stale && l.sessionId === sid;
          return this.starting.has(key(p, e));
        },
        head: async (cwd) => {
          try {
            if (this.o.head) return await this.o.head(cwd);
            if (this.o.worktrees) return await this.o.worktrees.head(cwd);
          } catch {
            /* not a repo */
          }
          return null;
        },
        lead: this.leadOps,
      },
      caller,
    );
  }

  // ------------------------------------------------------------------ queue & slots

  maxAgents(): number {
    return this.o.store.getSettings().max_agents;
  }

  runningCount(): number {
    return this.live.size + this.starting.size;
  }

  /** R9-3: a live, starting or queued session of the entity. */
  entityBusy(projectId: string, entityId: string): boolean {
    const k = key(projectId, entityId);
    return this.live.has(k) || this.starting.has(k) || this.o.store.queue().some((q) => q.projectId === projectId && q.entityId === entityId);
  }

  queuePosition(projectId: string, entityId: string): number | null {
    const q = this.o.store.queue();
    const i = q.findIndex((e) => e.projectId === projectId && e.entityId === entityId);
    return i < 0 ? null : i + 1;
  }

  enqueue(projectId: string, entityId: string, role: AgentRole, kind: QueueKind = 'start', recovery = false): void {
    this.o.store.enqueue(projectId, entityId, role, kind, recovery);
    this.emitBoard(projectId, [entityId]);
    void this.pump();
  }

  private emitAgents(): void {
    this.o.bus.emit({ type: 'agents', running: this.runningCount(), max: this.maxAgents() });
  }

  private emitBoard(projectId: string, entityIds: string[]): void {
    this.o.bus.emit({ type: 'board_changed', projectId, entityIds });
  }

  /**
   * A project whose checkout is off base, or that is committing an accepted proposal (R3-1),
   * cannot take board writes, so its entries wait (stay queued). The accept re-pumps when it
   * settles (hooks.onBackOnBase); launching meanwhile would fail with busy, requeue and spin.
   */
  private launchable(projectId: string): boolean {
    if (this.removing.has(projectId)) return false; // R13-7: being removed — never launch
    try {
      const svc = this.o.registry.get(projectId);
      if (svc.busy) return false;
      const st = svc.repoState().state;
      return st !== 'off_base' && st !== 'mid_op';
    } catch {
      return true; // unregistered: launch fails and drops the entry
    }
  }

  async pump(): Promise<void> {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      this.recheckWaitingBase();
      const blocked = new Map<string, boolean>();
      const ok = (pid: string) => {
        if (!blocked.has(pid)) blocked.set(pid, !this.launchable(pid));
        return !blocked.get(pid);
      };
      for (;;) {
        if (this.runningCount() >= this.maxAgents()) break;
        const pause = this.activePause();
        const next = this.o.store
          .queue()
          // review #3: an entry whose task is held by a git action (merge, revert, PR, undo…) stays queued
          .find((q) => !this.live.has(key(q.projectId, q.entityId)) && !this.starting.has(key(q.projectId, q.entityId)) && !this.ops.holder(q.projectId, q.entityId) && ok(q.projectId) && !this.limitBlocks(q, pause));
        if (!next) {
          // C1 / R6-12: free slots take planned tasks of auto-pickup projects (round-robin); A-2: not while paused
          if (!pause && this.autoPickup(ok)) continue;
          break;
        }
        this.o.store.dequeue(next.projectId, next.entityId);
        const k = key(next.projectId, next.entityId);
        this.starting.add(k);
        this.emitAgents();
        const run: Promise<void> = this.launch(next)
          .catch((e) => {
            if (this.closed) return;
            if (isDeferrable(e)) this.o.store.requeue(next); // wait for the checkout (HEAD watch re-pumps)
            else this.failLaunch(next.projectId, next.entityId, e);
          })
          .finally(() => {
            this.launching.delete(run);
            this.starting.delete(k);
            this.cancelled.delete(k);
            if (this.closed) return;
            try {
              this.emitAgents();
            } catch {
              /* DB closed during shutdown */
            }
            void this.pump();
          });
        this.launching.set(run, next.projectId);
      }
    } catch (e) {
      process.stderr.write(`specboard: queue pump failed: ${e instanceof Error ? e.message : String(e)}\n`);
    } finally {
      this.pumping = false;
    }
  }

  /** Round-robin position of auto pickup across projects (R6-12). */
  private rr = 0;

  /**
   * C1 / R6-12: when a slot is free (max_agents − running − queued entries), start planned tasks
   * of projects with Auto on: round-robin across projects; within a project the oldest request
   * first, then `order`. Skips: dependencies not done (start guard), subtasks, tasks the user
   * stopped, tasks with an open needs-you error, and projects that are off base / busy.
   * Agent-filed (todo) tasks are picked too — they always plan first. Returns whether it started one.
   */
  autoPickup(launchable: (pid: string) => boolean = (pid) => this.launchable(pid)): boolean {
    if (this.closed) return false;
    const { store } = this.o;
    let free = this.maxAgents() - this.runningCount() - store.queue().length;
    if (free <= 0) return false;
    const projects = this.o.registry.list().filter((p) => p.autoPickup);
    if (!projects.length) return false;
    const lists = new Map<string, string[]>();
    const candidates = (pid: string): string[] => {
      let l = lists.get(pid);
      if (l) return l;
      l = [];
      try {
        if (!launchable(pid)) return (lists.set(pid, l), l);
        const svc = this.o.registry.get(pid);
        const reqs = new Map(svc.repo.listRequests().map((r) => [r.frontmatter.id, r.frontmatter]));
        const errors = new Set(store.openNeedsYou(pid).filter((n) => n.reason === 'error').map((n) => n.entityId));
        l = svc.repo
          .listTasks()
          .map((t) => t.frontmatter)
          .filter((t) => t.status === 'planned' && !t.parent_task && reqs.get(t.parent)?.status === 'active' && !errors.has(t.id) && !store.stoppedByUser(pid, t.id))
          .sort((a, b) => {
            const ra = reqs.get(a.parent)!.created;
            const rb = reqs.get(b.parent)!.created;
            return ra !== rb ? (ra < rb ? -1 : 1) : a.parent !== b.parent ? (a.parent < b.parent ? -1 : 1) : a.order - b.order;
          })
          .map((t) => t.id);
      } catch {
        l = [];
      }
      lists.set(pid, l);
      return l;
    };
    let started = false;
    let idle = 0;
    while (free > 0 && idle < projects.length) {
      const p = projects[this.rr % projects.length]!;
      this.rr = (this.rr + 1) % Math.max(1, projects.length);
      const list = candidates(p.id);
      let took = false;
      while (list.length) {
        const tid = list.shift()!;
        try {
          const svc = this.o.registry.get(p.id);
          const r = svc.taskEvent('system', tid, { type: 'start' });
          if (!r.ok) {
            // a dependency merged on GitHub is missing from the local base: wait for the pull
            if (r.code === 'base_behind') this.notePull(svc, tid);
            continue; // e.g. dependencies not done
          }
          store.enqueue(p.id, tid, 'implementer', 'start');
          this.emitBoard(p.id, [tid]);
          took = true;
          break;
        } catch {
          list.length = 0; // off base / busy meanwhile
        }
      }
      if (took) {
        free--;
        started = true;
        idle = 0;
      } else idle++;
    }
    return started;
  }

  /** Card note of a task auto pickup skipped because the user's base lacks a PR-merged dependency. */
  private notePull(svc: ProjectService, tid: string): void {
    const missing = svc.depsMissingFromBase(svc.getTask(tid).frontmatter);
    if (!missing.length) return;
    const text = `${WAIT_PULL_PREFIX} ${missing[0]!.base} (${missing.map((m) => m.taskId).join(', ')} merged on GitHub)`;
    if (this.o.store.statusLines(svc.id).get(tid) !== text) svc.setStatusLine(tid, text);
  }

  private failLaunch(projectId: string, entityId: string, e: unknown): void {
    // S3: a probe that could not even launch does not hold the pause
    if (this.activePause()?.probeSession === key(projectId, entityId)) queueMicrotask(() => this.probeEnded(projectId, entityId));
    try {
      const svc = this.o.registry.get(projectId);
      // stopped while launching (cancel, activate_direct, stop): nobody waits for this launch
      if (this.cancelled.has(key(projectId, entityId))) return;
      // a request that moved on (no clarifier/planner can run) has nothing to retry
      if (entityId.startsWith('REQ-') && !this.requestRoleFor(svc, svc.getRequest(entityId))) return;
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof SetupError) {
        // §3: the session does not start; the entry is dropped; the task keeps its status.
        const text = `Worktree setup failed: ${msg}${e.tail ? `\n\n${e.tail}` : ''}`;
        svc.appendMessage({ entityId, role: 'system', kind: 'error', content: { text, retry: 'setup' } });
        svc.raiseNeedsYou(entityId, 'error', `${msg}${e.tail ? ` — ${e.tail.split('\n').slice(-3).join(' / ')}` : ''}`.slice(0, 500));
        return;
      }
      const status = entityId.startsWith('TASK-') ? svc.repo.readTask(entityId)?.frontmatter.status : undefined;
      const retry = entityId.startsWith('REQ-') ? this.requestRetryKind(svc, entityId) : status && OPEN_RUNNING.includes(status) ? 'session' : undefined;
      svc.appendMessage({ entityId, role: 'system', kind: 'error', content: { text: `Could not start the agent: ${msg}`, ...(retry ? { retry } : {}) } });
      if (!entityId.startsWith('OUT-')) svc.raiseNeedsYou(entityId, 'error', msg);
    } catch {
      /* project gone */
    }
  }

  /** The session cwd: test seam, else a task/request worktree, else a scratch dir (non-git projects). */
  private async workdirFor(svc: ProjectService, entityId: string, opts: { recut?: boolean } = {}): Promise<{ cwd: string; commits: boolean }> {
    if (this.o.workdir) return { cwd: await this.o.workdir(svc, entityId), commits: !!this.o.commitTurn && entityId.startsWith('TASK-') };
    const wm = this.o.worktrees;
    if (wm && (await wm.repoInfo(svc.root))) {
      if (entityId.startsWith('REQ-')) return { cwd: (await wm.ensureRequest(svc, entityId)).cwd, commits: false };
      return { cwd: (await wm.ensureTask(svc, entityId, opts)).cwd, commits: true };
    }
    return { cwd: this.scratchDir(svc.id, entityId), commits: !!this.o.commitTurn && entityId.startsWith('TASK-') };
  }

  private async headOf(cwd: string, commits: boolean): Promise<string | null> {
    if (!commits) return null;
    try {
      if (this.o.head) return await this.o.head(cwd);
      if (this.o.worktrees) return await this.o.worktrees.head(cwd);
    } catch {
      /* not a repo */
    }
    return null;
  }

  /** R4-7: commit the turn's work; returns commit_after (= commit_before when nothing changed). */
  private async commitTurnOf(l: Live, summary: string, suffix: string): Promise<string | null> {
    if (!l.commits) return null;
    const svc = this.o.registry.get(l.projectId);
    const turnIdx = this.o.store.getTurn(l.turnId)?.idx;
    let res: CommitResult | string | null;
    if (this.o.commitTurn) res = await this.o.commitTurn(svc, l.entityId, l.cwd, summary, { suffix, turnIdx });
    else if (this.o.worktrees) res = await this.o.worktrees.commitTurn(svc, l.entityId, l.cwd, summary, { suffix, turnIdx });
    else return null;
    const r: CommitResult = typeof res === 'object' && res !== null ? res : { commit: res, warnings: [] };
    for (const w of r.warnings) svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, turnId: l.turnId, role: 'system', kind: 'status', content: { text: w, warning: true } });
    return r.commit ?? l.commitBefore;
  }

  // ------------------------------------------------------------------ launch

  private async launch(entry: QueueEntry): Promise<void> {
    const { projectId, entityId, kind } = entry;
    // M14 (§11): a REQ `verify` entry runs the verifier (before the review/reviewer check)
    if (entityId.startsWith('REQ-') && (kind === 'verify' || entry.role === 'verifier')) return this.launchVerifier(entry);
    // M12 (R12-5): a REQ `review` entry runs the independent plan reviewer
    if (entityId.startsWith('REQ-')) return kind === 'review' || entry.role === 'reviewer' ? this.launchPlanReviewer(entry) : this.launchRequest(entry);
    if (entityId.startsWith('OUT-')) return this.launchAdopted(entry);
    if (kind === 'review') return this.launchReviewer(entry);
    const role: AgentRole = 'implementer'; // task sessions other than review rounds are implementer sessions
    const k = key(projectId, entityId);
    const svc = this.o.registry.get(projectId);
    let task = svc.getTask(entityId);
    if (kind === 'start') {
      const r = svc.taskEvent('system', entityId, { type: 'slot_acquired' });
      if (!r.ok) throw new ServiceError(r.reason, r.code);
      task = svc.getTask(entityId);
    }
    const status = task.frontmatter.status;
    if (!OPEN_RUNNING.includes(status) && status !== 'awaiting_plan_confirm' && status !== 'review') {
      return; // nothing to run any more (abandoned/done/stopped while queued)
    }
    const mode: AgentMode = status === 'planning' || status === 'awaiting_plan_confirm' || status === 'ai_review_plan' ? 'plan' : 'edit';
    // (no await on the plain scratch-dir path: the M2 launch stays synchronous up to runner.start)
    const { cwd, commits } =
      // a (re)start re-cuts a commitless branch from a moved base; resumes keep the branch as is
      this.o.workdir || this.o.worktrees ? await this.workdirFor(svc, entityId, { recut: kind === 'start' }) : { cwd: this.scratchDir(projectId, entityId), commits: !!this.o.commitTurn && entityId.startsWith('TASK-') };
    // Stopped/abandoned while the workdir was being prepared: bail out before anything starts.
    // R4-7: commit_before = HEAD captured before runner.start
    const commitBefore = commits ? await this.headOf(cwd, commits) : null;
    // R4-1 / review #14: in a git worktree the plans dir lives inside it (git-ignored), because the
    // CLI resolves plansDirectory relative to the project root; scratch dirs use SPECBOARD_HOME.
    const planDir =
      this.o.worktrees && (commits || entityId.startsWith('REQ-')) && !this.o.workdir
        ? await this.o.worktrees.ensurePlanDir(cwd)
        : path.join(this.o.home, 'plans', projectId, entityId);
    if (this.cancelled.has(k) || this.closed) return;
    const after = svc.repo.readTask(entityId)?.frontmatter.status;
    if (after !== status) return;

    // R6-1: resume only the implementer's own session (never a reviewer's)
    const prev = this.o.store.latestSessionFor(projectId, entityId, { role: 'implementer' });
    const queued = this.o.store.queuedMessages(projectId, entityId);
    // R4-8 / §5: a rewind or restart instruction left on the latest session row.
    const note = prev?.rewindNote ?? null;
    const fresh = note?.startsWith(NOTE_FRESH) ?? false;
    const noteText = note ? note.replace(/^(fresh|plain):/, '') : '';
    // R9-1 / review #2: "Continue as task" forks the outside session into this worktree; the source is never resumed
    const adoption = !prev ? this.o.store.adoptedTask(projectId, entityId) : undefined;
    let resumeId = fresh ? null : (prev?.claudeSessionId ?? null);
    let forkSource = fresh ? null : (prev?.forkSource ?? null);
    if (forkSource) resumeId = forkSource; // a fork that has not produced its own id yet: fork again
    if (adoption) ({ resumeId, forkSource } = await this.forkOf(adoption.sourceSessionId, adoption.sourceCwd ?? svc.root));
    if (this.cancelled.has(k) || this.closed || svc.repo.readTask(entityId)?.frontmatter.status !== status) return;
    const resumeAt = resumeId && !note && !adoption && !forkSource ? (prev?.resumeAt ?? null) : null;
    const dropTurn = resumeAt ? (prev?.dropTurnUuid ?? null) : null;
    const isFirst = !resumeId;
    const userTexts = queued.map((m) => (m.content as { text?: string }).text ?? '').filter(Boolean);
    // M15 (R15-12): executors see the parent request's context
    const parentReq = svc.repo.readRequest(task.frontmatter.parent);
    const head = isFirst ? [fresh ? recapPrompt(task, mode, this.lastSummary(projectId, entityId), parentReq) : taskPrompt(task, mode, parentReq)] : adoption ? [adoptedTaskPrompt(task, cwd)] : [];
    if (noteText) head.push(noteText);
    let prompt = [...head, ...userTexts].join('\n\n');
    if (!prompt) prompt = entry.recovery ? RESTART_PROMPT : 'Continue.';
    if (fresh && noteText) svc.appendMessage({ entityId, role: 'system', kind: 'status', content: { text: noteText } });
    // Review #12: the folded-in messages stay 'queued' until the agent shows it received them
    // (user_delivered or its first output); an error turn with no output leaves them queued.

    const m = this.launchModel(svc, entityId, role, { resume: !!resumeId, prev });
    const session = this.o.store.createSession({
      projectId,
      entityId,
      requestId: task.frontmatter.parent,
      role,
      cwd,
      mode,
      claudeSessionId: resumeId,
      ...this.sessionModelCols(m),
    });
    this.applyPending(svc, entityId, m, session.id);
    // carry the rewind target until the SDK reports the session (cleared on the `session` event)
    if (resumeAt) this.o.store.updateSession(session.id, { resumeAt, dropTurnUuid: dropTurn });
    if (forkSource) this.o.store.updateSession(session.id, { forkSource });
    const promptMessageId = queued.length ? queued[queued.length - 1]!.id : undefined;
    const tools = this.toolsFor({ kind: 'session', projectId, sessionId: session.id, entityId, role, taskId: entityId, requestId: task.frontmatter.parent, round: 0, cwd });
    const handle = this.o.runner.start({
      role,
      cwd,
      projectRoot: svc.root,
      prompt,
      appendSystemPrompt: rolePrompt(role, { taskId: entityId, title: task.frontmatter.title, lead: task.frontmatter.lead, parentTask: task.frontmatter.parent_task, style: this.agentStyle(), mode }),
      mode,
      // M15 (R15-3): the task plan lint (structured plans on; lead tasks skip it)
      planLint: mode === 'plan' && svc.config().plans.structured && !task.frontmatter.lead,
      tools,
      resumeSessionId: resumeId ?? undefined,
      resumeAtMessageId: resumeAt ?? undefined,
      resumeDropsTurn: dropTurn ?? undefined,
      ...(forkSource ? { forkSession: true } : {}),
      // review #14: stable per task across relaunches (a revision can Edit the same plan file)
      planDir,
      promptMessageId,
      priorCostUsd: resumeId ? this.o.store.priorCostFor(resumeId) : undefined,
      priorModelUsage: resumeId ? this.o.store.priorModelUsageFor(resumeId) : undefined,
      model: m.model,
    });
    const turn = this.o.store.startTurn(session.id, resumeId, commitBefore, promptMessageId !== undefined ? messageUuid(promptMessageId) : null);
    this.o.store.updateSession(session.id, { status: 'running' });
    const l: Live = {
      projectId,
      entityId,
      role,
      sessionId: session.id,
      handle,
      mode,
      turnId: turn.id,
      statusAtTurnStart: status,
      planSeen: false,
      stale: false,
      busy: true,
      held: new Set(),
      cwd,
      commitBefore,
      promptMsgIds: queued.map((x) => x.id),
      promptPending: new Set(queued.map((x) => x.id)),
      commits,
      tier: m.res.tier,
    };
    this.live.set(key(projectId, entityId), l);
    // Now counted as live; drop the 'starting' mark so runningCount() does not count it twice.
    this.starting.delete(key(projectId, entityId));
    svc.clearNeedsYou(entityId, 'error');
    svc.setStatusLine(entityId, mode === 'plan' ? 'Claude is planning…' : 'Claude is working…');
    this.emitBoard(projectId, [entityId]);
    void this.consume(l);
  }

  /**
   * R9-1 / R9-14: an adopted outside session (`OUT-…`): resumed read-only (clarifier policy, no
   * Specboard tools, no commits) in the folder it ran in. The first launch forks when the user
   * continued a session that was still active.
   */
  private async launchAdopted(entry: QueueEntry): Promise<void> {
    const { projectId, entityId } = entry;
    const svc = this.o.registry.get(projectId);
    const prev = this.o.store.latestSessionFor(projectId, entityId);
    if (!prev || prev.origin !== 'adopted' || !prev.claudeSessionId) return;
    const queued = this.o.store.queuedMessages(projectId, entityId);
    const texts = queued.map((m) => (m.content as { text?: string }).text ?? '').filter(Boolean);
    if (!texts.length) return; // nothing to say
    const k = key(projectId, entityId);
    if (this.cancelled.has(k) || this.closed) return;
    const meta = this.o.store.sessionMeta(prev.id);
    const first = this.o.store.turnsForEntity(projectId, entityId).length === 0;
    const fork = first && meta.fork;
    // review #2: "Continue as a fork" never resumes the source session
    let resumeId: string = prev.forkSource ?? prev.claudeSessionId;
    let forkSource: string | null = prev.forkSource;
    if (fork && !forkSource) ({ resumeId, forkSource } = (await this.forkOf(prev.claudeSessionId, prev.cwd)) as { resumeId: string; forkSource: string | null });
    if (this.cancelled.has(k) || this.closed) return;
    const session = this.o.store.createSession({ projectId, entityId, requestId: null, role: 'clarifier', cwd: prev.cwd, mode: 'edit', origin: 'adopted', claudeSessionId: resumeId });
    this.o.store.setSessionMeta(session.id, { title: meta.title, fork });
    if (forkSource) this.o.store.updateSession(session.id, { forkSource });
    const promptMessageId = queued[queued.length - 1]!.id;
    const handle = this.o.runner.start({
      role: 'clarifier',
      cwd: prev.cwd,
      projectRoot: svc.root,
      prompt: texts.join('\n\n'),
      appendSystemPrompt: ADOPTED_PROMPT,
      mode: 'edit',
      resumeSessionId: resumeId,
      ...(forkSource ? { forkSession: true } : {}),
      readOnlyInPlace: true,
      promptMessageId,
      priorCostUsd: forkSource ? undefined : this.o.store.priorCostFor(resumeId),
      // R14-2: resume on the model the session last ran on, when Specboard recorded it. An outside
      // session adopted from the terminal has no recorded model: it keeps Claude Code's own choice
      // (the user picked that model in their terminal; Specboard has no better one to pass).
      model: prev.model ?? this.lastTurnModel(prev.id) ?? undefined,
    });
    const turn = this.o.store.startTurn(session.id, resumeId, null, messageUuid(promptMessageId));
    this.o.store.updateSession(session.id, { status: 'running' });
    const l: Live = {
      projectId,
      entityId,
      role: 'clarifier',
      sessionId: session.id,
      handle,
      mode: 'edit',
      turnId: turn.id,
      statusAtTurnStart: null,
      planSeen: false,
      stale: false,
      busy: true,
      held: new Set(),
      cwd: prev.cwd,
      commitBefore: null,
      promptMsgIds: queued.map((m) => m.id),
      promptPending: new Set(queued.map((m) => m.id)),
      commits: false,
    };
    this.live.set(k, l);
    this.starting.delete(k);
    svc.setStatusLine(entityId, 'Claude is answering…');
    this.emitBoard(projectId, [entityId]);
    void this.consume(l);
  }

  /**
   * Review #2: fork source up front when the runner can (SDK forkSession → a new id we resume),
   * else resume with forkSession: true and keep the source as a pending fork until a new id appears.
   */
  private async forkOf(source: string, dir: string): Promise<{ resumeId: string; forkSource: string | null }> {
    if (this.o.runner.fork) return { resumeId: await this.o.runner.fork(source, dir), forkSource: null };
    return { resumeId: source, forkSource: source };
  }

  /** The model the SDK reported for a session's latest turn (S7), or null. */
  private lastTurnModel(sessionId: string): string | null {
    return [...this.o.store.turnsForSession(sessionId)].reverse().find((t) => t.model)?.model ?? null;
  }

  /** The last finished implementer turn's summary (reviewer turns excluded, R6-1). */
  private lastSummary(projectId: string, entityId: string): string | null {
    const roles = new Map<string, string>();
    const roleOf = (sid: string) => {
      if (!roles.has(sid)) roles.set(sid, this.o.store.getSession(sid)?.role ?? '');
      return roles.get(sid);
    };
    const t = [...this.o.store.turnsForEntity(projectId, entityId)].reverse().find((x) => x.status === 'done' && x.summary && roleOf(x.sessionId) === 'implementer');
    return t?.summary ?? null;
  }

  private scratchDir(projectId: string, entityId: string): string {
    const d = entityWorkdir(projectId, entityId, this.o.home);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  // ------------------------------------------------------------------ events

  private current(l: Live): boolean {
    return !l.stale && this.live.get(key(l.projectId, l.entityId)) === l;
  }

  private async consume(l: Live): Promise<void> {
    try {
      for await (const ev of l.handle.events) {
        if (!this.current(l)) {
          if (ev.type === 'exit') break;
          continue;
        }
        await this.onEvent(l, ev);
      }
    } catch (e) {
      try {
        if (this.current(l)) await this.onEvent(l, { type: 'error', message: e instanceof Error ? e.message : String(e) });
      } catch {
        /* project unregistered or DB closed during shutdown */
      }
    } finally {
      try {
        if (this.current(l)) {
          // The process ended without a stop point (crash): treat as an error.
          const t = this.o.store.runningTurn(l.sessionId);
          if (t) this.o.store.endTurn(t.id, { status: 'error', summary: 'The agent session ended unexpectedly.' });
          this.release(l, 'error');
          const svc = this.o.registry.get(l.projectId);
          const out = l.entityId.startsWith('OUT-');
          svc.appendMessage({ entityId: l.entityId, role: 'system', kind: 'error', content: { text: 'The agent session ended unexpectedly.', ...(out ? {} : { retry: l.entityId.startsWith('REQ-') ? this.requestRetryKind(svc, l.entityId) : 'session' }) } });
          if (!out) svc.raiseNeedsYou(l.entityId, 'error', 'The agent session ended unexpectedly.');
          if (t) await this.commitAfterStop(l, t.id, ' (error)');
        }
      } catch {
        /* project unregistered or DB closed during shutdown */
      }
    }
  }

  /** Review #12: the agent has the prompt — mark its folded-in user messages delivered. */
  private markPromptDelivered(l: Live): void {
    if (!l.promptPending.size) return;
    for (const id of l.promptPending) {
      const v = this.o.store.setDelivery(id, 'delivered');
      if (v) this.o.bus.emit({ type: 'message', projectId: l.projectId, entityId: l.entityId, message: v });
    }
    l.promptPending.clear();
  }

  private async onEvent(l: Live, ev: AgentEvent): Promise<void> {
    const svc = this.o.registry.get(l.projectId);
    const base = { entityId: l.entityId, sessionId: l.sessionId, turnId: l.turnId };
    if (ev.type === 'text' || ev.type === 'tool' || ev.type === 'tool_result' || ev.type === 'plan' || ev.type === 'user_delivered') this.markPromptDelivered(l);
    switch (ev.type) {
      case 'session': {
        // R4-8: the rewind target is consumed once the SDK reports the (resumed/forked) session.
        // review #2: a pending fork is complete once the SDK reports an id other than the source.
        const src = this.o.store.getSession(l.sessionId)?.forkSource ?? null;
        this.o.store.updateSession(l.sessionId, { claudeSessionId: ev.sessionId, resumeAt: null, dropTurnUuid: null, ...(src && ev.sessionId !== src ? { forkSource: null } : {}) });
        this.o.store.db.run('UPDATE turns SET claude_session_id = ? WHERE id = ?', ev.sessionId, l.turnId);
        // M12 §0: a reviewer that turns out to share (or fork) an author's Claude session is refused
        if (l.role === 'reviewer' && this.authorClaudeSessions(l.projectId, l.entityId).has(ev.sessionId)) this.refuseDependentReview(l);
        break;
      }
      case 'resume_failed':
        await this.onResumeFailed(l, ev);
        break;
      case 'text':
        svc.appendMessage({ ...base, role: 'assistant', kind: 'text', content: { text: ev.text } });
        svc.setStatusLine(l.entityId, firstLine(ev.text));
        break;
      case 'tool':
        svc.appendMessage({ ...base, role: 'tool', kind: 'tool', content: { name: ev.name, input: ev.input } });
        svc.setStatusLine(l.entityId, toolLine(ev.name, ev.input));
        break;
      case 'tool_result':
      {
        // images (e.g. screenshots) are saved under SPECBOARD_HOME/shots/; the message names the files
        const images = ev.images?.length ? saveShots(this.o.home, l.projectId, l.entityId, ev.images) : [];
        svc.appendMessage({ ...base, role: 'tool', kind: 'tool_result', content: { name: ev.name, ok: ev.ok, summary: ev.summary ?? null, ...(images.length ? { images } : {}) } });
      }
        break;
      case 'plan':
        l.planSeen = true;
        try {
          svc.setTaskPlan(l.entityId, ev.plan);
        } catch (e) {
          if (!isDeferrable(e)) throw e;
          const plan = ev.plan;
          svc.defer(`${l.entityId} plan`, () => svc.setTaskPlan(l.entityId, plan));
        }
        // M15 (§3): a plan accepted after two lint denials carries its lint
        svc.appendMessage({ ...base, role: 'assistant', kind: 'plan', content: { text: ev.plan, ...(ev.lint?.length ? { lint: ev.lint } : {}) } });
        break;
      case 'user_delivered': {
        const queued = this.o.store.queuedMessages(l.projectId, l.entityId);
        const q =
          (ev.messageId !== undefined ? queued.find((m) => m.id === ev.messageId) : undefined) ??
          queued.find((m) => (m.content as { text?: string }).text === ev.text) ??
          queued.find((m) => l.held.has(m.id));
        if (q) {
          l.held.delete(q.id);
          const v = this.o.store.setDelivery(q.id, 'delivered');
          if (v) this.o.bus.emit({ type: 'message', projectId: l.projectId, entityId: l.entityId, message: v });
        }
        l.busy = true;
        break;
      }
      case 'turn_end':
        await this.onTurnEnd(l, ev);
        break;
      case 'error':
        svc.appendMessage({ ...base, role: 'system', kind: 'error', content: { text: ev.message } });
        break;
      case 'rate_limit':
        this.o.store.addRateLimit(l.projectId, l.entityId, ev.info); // R4-15: M8 shows the latest
        // M14 Addendum A (A-1): a rejected window pauses Specboard
        if ((ev.info as { status?: string } | null)?.status === 'rejected') {
          l.limitHit = true;
          this.limitHit(ev.info as Record<string, unknown>, l);
        }
        break;
      case 'exit':
        break;
    }
  }

  private async onTurnEnd(l: Live, ev: Extract<AgentEvent, { type: 'turn_end' }>): Promise<void> {
    const svc = this.o.registry.get(l.projectId);
    const { store } = this.o;
    l.busy = false;
    const turnStatus = ev.isError ? 'error' : 'done';
    let commitAfter: string | null = null;
    if (!ev.isError) this.markPromptDelivered(l);

    // R2-10: commit the work first (implementer turns), then decide the exit.
    const isReq = l.entityId.startsWith('REQ-');
    const isOut = l.entityId.startsWith('OUT-');
    const statusNow: TaskStatus | null = isReq || isOut ? null : svc.getTask(l.entityId).frontmatter.status;
    // R4-7: every turn end in a task worktree is committed (errors too, with a suffix).
    try {
      if (l.commits) commitAfter = await this.commitTurnOf(l, ev.summary, ev.isError ? ' (error)' : '');
    } catch (e) {
      const msg = `Committing the turn failed: ${e instanceof Error ? e.message : String(e)}`;
      store.endTurn(l.turnId, { status: 'error', summary: ev.summary, usage: ev.usage, costUsd: ev.costUsd, lastMessageId: ev.lastMessageId ?? null, model: ev.model ?? null, modelUsage: ev.modelUsage ?? null });
      svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: msg } });
      svc.raiseNeedsYou(l.entityId, 'error', msg);
      this.release(l, 'error');
      return;
    }
    if (!this.current(l)) {
      // stopped while committing: the stop path owns the bookkeeping
      store.endTurn(l.turnId, { status: 'interrupted', summary: ev.summary, usage: ev.usage, costUsd: ev.costUsd, commitAfter, lastMessageId: ev.lastMessageId ?? null, model: ev.model ?? null, modelUsage: ev.modelUsage ?? null });
      return;
    }
    // R6-8: a subtask merge left in progress was concluded by this turn's commit
    if (l.commits && !isReq) await this.concludePendingMerges(l);
    store.endTurn(l.turnId, {
      status: turnStatus,
      summary: ev.summary,
      usage: ev.usage,
      costUsd: ev.costUsd,
      commitAfter,
      lastMessageId: ev.lastMessageId ?? null,
      model: ev.model ?? null,
      modelUsage: ev.modelUsage ?? null,
    });

    // M14 Addendum A (A-2): a turn stopped by the usage limit is not an error — the session waits
    if (ev.isError && (l.limitHit || ev.errorCode === 'rate_limit') && !isOut) {
      this.limitWait(l, svc, ev);
      return;
    }
    // A-4 / S3: any turn end of the probe that was not limited ends the pause (success or error)
    this.limitProbeSucceeded(l);

    // Review #1: the SDK already has more queued user turns (result.queued_turn_count > 0) — the
    // next turn of the same session follows on its own: like D-30, but nothing to send.
    if (ev.continues && !ev.isError) {
      const before = commitAfter ?? (l.commits ? await this.headOf(l.cwd, l.commits) : null);
      const turn = store.startTurn(l.sessionId, store.getSession(l.sessionId)?.claudeSessionId ?? null, before, null);
      l.turnId = turn.id;
      l.commitBefore = before;
      l.busy = true;
      l.statusAtTurnStart = statusNow;
      l.planSeen = false;
      return;
    }

    // M14 (§5.2): the verifier's turn ends the run — its recorded verdict decides
    if (l.role === 'verifier') {
      this.verifierTurnEnd(l, svc, ev);
      return;
    }
    // M6 (R6-1): a reviewer's turn ends the round — its verdict decides; held user messages wait.
    if (l.role === 'reviewer' && isReq) {
      this.planReviewTurnEnd(l, svc, ev);
      return;
    }
    if (l.role === 'reviewer') {
      // review fix #4: a verdict recorded before the turn failed still counts
      const recorded = store.reviewForSession(l.sessionId);
      if (ev.isError && recorded) {
        this.release(l, 'error');
        this.applyVerdictDeferred(svc, l.entityId, recorded);
        return;
      }
      if (ev.isError) {
        svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: `AI review failed: ${ev.summary}`, retry: 'session' } });
        svc.raiseNeedsYou(l.entityId, 'error', `AI review failed: ${ev.summary || 'the reviewer turn failed.'}`.slice(0, 500));
        this.release(l, 'error');
        return;
      }
      this.release(l, 'ended');
      const review = store.reviewForSession(l.sessionId);
      if (!review) {
        const msg = 'Reviewer ended without a verdict';
        svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: `${msg}.`, retry: 'session' } });
        svc.raiseNeedsYou(l.entityId, 'error', msg);
        svc.setStatusLine(l.entityId, msg);
        return;
      }
      this.applyVerdictDeferred(svc, l.entityId, review);
      return;
    }

    // D-30: still-queued user messages → deliver and keep going (no exit, no needs-you flicker).
    // review #5: messages held for a plan review never go to the planner's tail (they wait for the revision)
    const pending = store.queuedMessages(l.projectId, l.entityId).filter((m) => !l.promptPending.has(m.id) && !(isReq && (m.content as { held?: boolean } | null)?.held === true));
    if (pending.length && !ev.isError) {
      // R4-7: commit_before of the continuation turn = HEAD now (after this turn's commit).
      const before = commitAfter ?? (l.commits ? await this.headOf(l.cwd, l.commits) : null);
      const firstOwn = pending.find((m) => !l.held.has(m.id));
      const turn = store.startTurn(l.sessionId, store.getSession(l.sessionId)?.claudeSessionId ?? null, before, firstOwn ? messageUuid(firstOwn.id) : null);
      l.turnId = turn.id;
      l.commitBefore = before;
      l.busy = true;
      // A new turn of the same session: R2-1/R2-3 bookkeeping is per turn.
      l.statusAtTurnStart = statusNow;
      l.planSeen = false;
      for (const m of pending) {
        if (l.held.has(m.id)) continue; // the runner already holds it and delivers it itself
        const text = (m.content as { text?: string }).text ?? '';
        const delivery = await l.handle.send(text, { messageId: m.id, continueTurn: true });
        const v = store.setDelivery(m.id, delivery === 'queued' ? 'queued' : 'delivered');
        if (v) this.o.bus.emit({ type: 'message', projectId: l.projectId, entityId: l.entityId, message: v });
      }
      return;
    }

    // review #7: the planner's turn failed after finish_planning succeeded — the plan is submitted
    if (ev.isError && isReq && l.role === 'planner' && this.requestRoleFor(svc, svc.getRequest(l.entityId)) === 'reviewer') {
      this.release(l, 'error');
      this.startPlanReview(svc, l.entityId);
      return;
    }
    if (ev.isError) {
      // M14 (§3.1, R14-5): an agent failure of the implementer records a pending escalation step;
      // infrastructure never escalates. Opus unavailable on the account raises a clear needs-you.
      let extra: Record<string, unknown> = {};
      let text = ev.summary;
      if (!isReq && !isOut && l.role === 'implementer' && ev.errorKind === 'agent') {
        const step = escalateOnFailure(store, svc, { taskId: l.entityId, detail: 'after a failed turn', sessionId: l.sessionId });
        if (step?.row && step.row.state === 'pending') extra = { escalateTo: step.row.toTier, escalateFrom: step.row.fromTier };
        if (step?.message) svc.appendMessage({ entityId: l.entityId, role: 'system', kind: 'status', content: step.content });
      }
      if ((ev.errorCode === 'model_not_found' || ev.errorCode === 'invalid_request') && (l.tier === 'opus' || /opus/i.test(ev.model ?? ''))) {
        text = 'Opus unavailable on this account — set max_tier: sonnet';
        extra = { ...extra, opusUnavailable: true };
      }
      // R14-11: a plan-limit error on an Opus session offers "Retry on Sonnet"
      if (ev.errorKind === 'infra' && (l.tier === 'opus' || /opus/i.test(ev.model ?? '')) && (l.limitHit || ev.errorCode === 'rate_limit' || ev.errorCode === 'billing_error')) extra = { ...extra, retryOnSonnet: true };
      svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text, ...(isOut ? {} : { retry: isReq ? 'request' : 'session' }), ...extra } });
      if (!isOut) svc.raiseNeedsYou(l.entityId, 'error', text || 'The agent turn failed.');
      this.release(l, 'error');
      return;
    }

    // R9-1: an adopted (read-only) outside session just waits for the next reply.
    if (isOut) {
      svc.setStatusLine(l.entityId, firstLine(ev.summary) || 'Waiting for your reply');
      this.release(l, 'idle');
      return;
    }

    // R2-1: an open question means the agent is waiting for the user.
    const openQ = store.openQuestions(l.projectId, l.entityId);
    if (openQ.length) {
      const round = openQ[0]!.round;
      const n = openQ.filter((q) => q.round === round).length;
      const text = `${n} question${n === 1 ? '' : 's'} waiting for you`;
      svc.raiseNeedsYou(l.entityId, 'question', `${text} (round ${round}).`);
      svc.setStatusLine(l.entityId, `${text} · Round ${round}`);
      this.release(l, 'idle');
      return;
    }

    // R5-3: request sessions stop at a decision (handoff, proposal) or report an error.
    if (isReq) {
      this.requestExit(l, svc);
      return;
    }

    const exit = { entityId: l.entityId, statusAtTurnStart: l.statusAtTurnStart, planSeen: l.planSeen, summary: ev.summary };
    try {
      this.applyExit(svc, exit);
    } catch (e) {
      if (!isDeferrable(e)) throw e;
      // Off base: the exit is replayed when the checkout returns to the base branch (HEAD watch).
      svc.defer(`${l.entityId} turn exit`, () => this.applyExit(svc, exit));
      svc.setStatusLine(l.entityId, `Finished — waiting for your checkout to return to ${svc.config().base_branch}`);
    }
    this.release(l, 'idle');
  }

  /** Fire the exit event for a finished turn (R2-1, R2-3); throws RepoStateError when off base. */
  private applyExit(svc: ProjectService, x: { entityId: string; statusAtTurnStart: TaskStatus | null; planSeen: boolean; summary: string }): void {
    const statusNow = svc.getTask(x.entityId).frontmatter.status;
    // R2-3: the task moved on (stopped, abandoned…) while the turn ran → drop the exit.
    if (statusNow !== x.statusAtTurnStart) return;
    switch (statusNow) {
      case 'planning': {
        if (!x.planSeen) {
          // M14 (§3.1): a plan-first turn without a plan is a failed attempt
          const step = escalateOnFailure(this.o.store, svc, { taskId: x.entityId, detail: 'after a planning turn without a plan' });
          if (step?.message) svc.appendMessage({ entityId: x.entityId, role: 'system', kind: 'status', content: step.content });
          svc.appendMessage({ entityId: x.entityId, role: 'system', kind: 'error', content: { text: 'The planning turn ended without a plan.', retry: 'session', ...(step?.row?.state === 'pending' ? { escalateTo: step.row.toTier, escalateFrom: step.row.fromTier } : {}) } });
          svc.raiseNeedsYou(x.entityId, 'error', 'The planning turn ended without a plan.');
          return;
        }
        // A1: a review round is due → the reviewer runs (queue kind `review`)
        const viaReview = svc.taskEvent('system', x.entityId, { type: 'start_ai_review' });
        if (viaReview.ok) {
          this.startReviewRound(svc, x.entityId);
          break;
        }
        const r = svc.taskEvent('system', x.entityId, { type: 'plan_ready' });
        if (!r.ok) {
          svc.raiseNeedsYou(x.entityId, 'error', r.reason);
          return;
        }
        // M14 Addendum B (B-2): an unreviewed plan auto-confirms only with confirm_unreviewed_plans
        if (this.maybeAutoConfirm(svc, x.entityId, null)) break;
        svc.setStatusLine(x.entityId, 'Plan ready — needs your OK');
        svc.raiseNeedsYou(x.entityId, 'plan', 'A plan is ready for you to confirm.');
        break;
      }
      case 'in_progress': {
        // R6-5 / R6-6: a lead with open subtasks waits for them instead of finishing
        if (this.leadWaits(svc, x.entityId)) return;
        const viaReview = svc.taskEvent('system', x.entityId, { type: 'start_ai_review' });
        if (viaReview.ok) {
          this.startReviewRound(svc, x.entityId);
          break;
        }
        const r = svc.taskEvent('system', x.entityId, { type: 'turn_finished' });
        if (!r.ok) {
          svc.raiseNeedsYou(x.entityId, 'error', r.reason);
          return;
        }
        this.finishedFlag(svc, x.entityId, firstLine(x.summary) || 'Finished — ready for review', 'Finished work is ready for your review.');
        break;
      }
      case 'ai_review_plan':
        // R6-2: a plan revision must produce a new plan (R2-1); then the next round runs
        if (!x.planSeen) {
          svc.appendMessage({ entityId: x.entityId, role: 'system', kind: 'error', content: { text: 'The plan revision ended without a new plan.', retry: 'session' } });
          svc.raiseNeedsYou(x.entityId, 'error', 'The plan revision ended without a new plan.');
          return;
        }
        this.startReviewRound(svc, x.entityId);
        break;
      case 'ai_review_changes':
        // R6-2: with or without a commit, the next round runs (the reviewer gets the turn summary)
        this.startReviewRound(svc, x.entityId);
        break;
      case 'awaiting_plan_confirm':
        // R2-11: a question about the plan; stay.
        svc.setStatusLine(x.entityId, 'Plan ready — needs your OK');
        svc.raiseNeedsYou(x.entityId, 'plan', 'A plan is ready for you to confirm.');
        break;
      default:
        break;
    }
  }

  /** Close the handle and free the slot. */
  private release(l: Live, sessionStatus: SessionRow['status']): void {
    if (this.live.get(key(l.projectId, l.entityId)) === l) this.live.delete(key(l.projectId, l.entityId));
    l.stale = true;
    this.o.store.updateSession(l.sessionId, { status: sessionStatus });
    void l.handle.close();
    this.emitAgents();
    this.emitBoard(l.projectId, [l.entityId]);
    void this.pump();
  }

  // ------------------------------------------------------------------ user actions

  /** After a successful confirm_plan: continue the same session in edit mode. */
  async afterConfirmPlan(projectId: string, taskId: string): Promise<void> {
    const svc = this.o.registry.get(projectId);
    // An R2-11 plan-question turn must not swallow this; its synchronous part marks it stale now,
    // and the relaunch waits for the interrupt and its commit (review #11).
    const stopping = this.interruptLive(projectId, taskId);
    svc.clearNeedsYou(taskId, 'plan');
    svc.appendMessage({ entityId: taskId, role: 'user', kind: 'text', content: { text: 'Plan confirmed. Implement it.' }, delivery: 'queued' });
    await stopping.catch(() => undefined);
    this.enqueue(projectId, taskId, 'implementer', 'resume');
  }

  /** After a successful revise_plan: send the feedback in plan mode. */
  async afterRevisePlan(projectId: string, taskId: string, feedback: string): Promise<void> {
    const svc = this.o.registry.get(projectId);
    const stopping = this.interruptLive(projectId, taskId);
    svc.clearNeedsYou(taskId, 'plan');
    svc.appendMessage({ entityId: taskId, role: 'user', kind: 'text', content: { text: `Please revise the plan: ${feedback}` }, delivery: 'queued' });
    await stopping.catch(() => undefined);
    this.enqueue(projectId, taskId, 'implementer', 'resume');
  }

  /** R2-11: a message from the reply box, in any status. */
  async sendMessage(projectId: string, entityId: string, text: string, from: { lead?: string } = {}): Promise<'queued' | 'delivered'> {
    const raw = text.trim();
    if (!raw) throw new ServiceError('Message is empty.', 'invalid', 400);
    // R9-3 / review #3: no message (user, lead or terminal) while a git action holds the task
    this.ops.assertFree(projectId, entityId);
    const svc = this.o.registry.get(projectId);
    // R6-7: a lead's message to its subtask is system-attributed ("From lead TASK-x: …")
    const lead = from.lead ?? null;
    const t = lead ? `From lead ${lead}: ${raw}` : raw;
    const msgRole = lead ? 'system' : 'user';
    // review #5: a reply to a task supersedes its open round of questions
    if (!lead && entityId.startsWith('TASK-') && this.o.store.openQuestions(projectId, entityId).length) svc.closeQuestions(entityId);
    const l = this.live.get(key(projectId, entityId));
    // R6-1: while a review round runs, messages are held for the next revision (or after approval);
    // review #5: a REQ whose plan is under review holds them too (also during the planner's tail)
    if ((l && this.current(l) && l.role === 'reviewer') || (entityId.startsWith('REQ-') && this.requestRoleFor(svc, svc.getRequest(entityId)) === 'reviewer')) {
      svc.appendMessage({ entityId, role: msgRole, kind: 'text', content: { text: t, held: true }, delivery: 'queued' });
      return 'queued';
    }
    if (l && this.current(l)) {
      const msg = svc.appendMessage({ entityId, sessionId: l.sessionId, role: msgRole, kind: 'text', content: { text: t }, delivery: 'queued' });
      const delivery = await l.handle.send(t, { messageId: msg.id });
      if (delivery === 'delivered') {
        const v = this.o.store.setDelivery(msg.id, 'delivered');
        if (v) this.o.bus.emit({ type: 'message', projectId, entityId, message: v });
        l.busy = true;
      } else if (l.handle.holdsQueued) {
        l.held.add(msg.id);
      }
      // else (R4-6): between a result and the release — the turn-end path (D-30) delivers it, or,
      // if the session was released meanwhile, the message is routed like any other below.
      if (delivery === 'queued' && !l.handle.holdsQueued && !this.current(l)) await this.routeQueued(projectId, entityId);
      return delivery;
    }
    if (entityId.startsWith('REQ-')) {
      const role = this.requestRoleFor(svc, svc.getRequest(entityId));
      if (!role) throw new ServiceError(`${entityId} is ${svc.getRequest(entityId).frontmatter.status}; it can't take messages.`, 'not_messageable');
      if (role === 'reviewer') {
        // R12-4: held during the plan review; prepended to the revision prompt, or shown with the proposal
        svc.appendMessage({ entityId, role: 'user', kind: 'text', content: { text: t, held: true }, delivery: 'queued' });
        return 'queued';
      }
      svc.appendMessage({ entityId, role: 'user', kind: 'text', content: { text: t }, delivery: 'queued' });
      svc.clearNeedsYou(entityId, 'error');
      this.enqueue(projectId, entityId, role, 'resume');
      return 'queued';
    }
    if (entityId.startsWith('OUT-')) {
      // R9-1: a reply to an adopted outside session resumes it (read-only) in its folder
      if (!this.o.store.latestSessionFor(projectId, entityId)) throw new ServiceError(`${entityId} is not a session Specboard continued.`, 'not_found', 404);
      svc.appendMessage({ entityId, role: 'user', kind: 'text', content: { text: t }, delivery: 'queued' });
      this.enqueue(projectId, entityId, 'clarifier', 'resume');
      return 'queued';
    }
    const task: TaskDoc = svc.getTask(entityId);
    const status = task.frontmatter.status;
    switch (status) {
      case 'review': {
        // R6-7: an agent (lead) reply does not reset the subtask's changes-review count
        const r = lead ? svc.taskEvent('agent', entityId, { type: 'reply' }, lead) : svc.taskEvent('user', entityId, { type: 'reply' });
        if (!r.ok) throw new ServiceError(r.reason, r.code);
        svc.clearNeedsYou(entityId, 'review');
        svc.appendMessage({ entityId, role: msgRole, kind: 'text', content: { text: t }, delivery: 'queued' });
        this.enqueue(projectId, entityId, 'implementer', 'resume');
        return 'queued';
      }
      case 'planned':
      case 'queued':
        svc.appendMessage({ entityId, role: msgRole, kind: 'text', content: { text: t }, delivery: 'queued' });
        return 'queued';
      case 'ai_review_plan':
      case 'ai_review_changes': {
        // R6-1: held during the round; a paused round (no session, nothing queued) resumes
        svc.appendMessage({ entityId, role: msgRole, kind: 'text', content: { text: t, held: true }, delivery: 'queued' });
        const k = key(projectId, entityId);
        const queuedNow = this.o.store.queue().some((q) => q.projectId === projectId && q.entityId === entityId);
        if (!queuedNow && !this.starting.has(k) && !this.live.has(k)) this.resumeRound(projectId, entityId);
        return 'queued';
      }
      case 'awaiting_plan_confirm':
      case 'planning':
      case 'in_progress':
        svc.appendMessage({ entityId, role: msgRole, kind: 'text', content: { text: t }, delivery: 'queued' });
        this.enqueue(projectId, entityId, 'implementer', status === 'awaiting_plan_confirm' ? 'resume' : 'restart');
        return 'queued';
      default:
        throw new ServiceError(`Task ${entityId} is ${status}; it can't take messages.`, 'not_messageable');
    }
  }

  /** A user message left queued after its session was released: continue the task with it. */
  private async routeQueued(projectId: string, entityId: string): Promise<void> {
    const svc = this.o.registry.get(projectId);
    if (!this.o.store.queuedMessages(projectId, entityId).length) return;
    if (entityId.startsWith('REQ-')) {
      const role = this.requestRoleFor(svc, svc.getRequest(entityId));
      if (role && role !== 'reviewer') this.enqueue(projectId, entityId, role, 'resume'); // R12-4: held during a review
      return;
    }
    const status = svc.getTask(entityId).frontmatter.status;
    if (status === 'review') {
      const r = svc.taskEvent('user', entityId, { type: 'reply' });
      if (!r.ok) return;
      svc.clearNeedsYou(entityId, 'review');
      this.enqueue(projectId, entityId, 'implementer', 'resume');
    } else if (status === 'awaiting_plan_confirm') this.enqueue(projectId, entityId, 'implementer', 'resume');
    else if (status === 'ai_review_plan' || status === 'ai_review_changes') {
      const k = key(projectId, entityId);
      if (!this.live.has(k) && !this.starting.has(k) && !this.o.store.queue().some((q) => q.projectId === projectId && q.entityId === entityId)) this.resumeRound(projectId, entityId);
    } else if (OPEN_RUNNING.includes(status)) this.enqueue(projectId, entityId, 'implementer', 'restart');
  }

  /** §5: the resume target could not be loaded — relaunch plainly (refused rewind) or fresh with a recap. */
  private async onResumeFailed(l: Live, ev: Extract<AgentEvent, { type: 'resume_failed' }>): Promise<void> {
    const svc = this.o.registry.get(l.projectId);
    const { store } = this.o;
    const note = ev.rewindRejected ? `${NOTE_PLAIN}${UNDO_NOTE}` : `${NOTE_FRESH}${NOT_RESUMABLE_NOTE}`;
    store.updateSession(l.sessionId, { rewindNote: note, resumeAt: null, dropTurnUuid: null });
    store.endTurn(l.turnId, { status: 'error', summary: ev.message.slice(0, 500) });
    for (const id of l.promptMsgIds) {
      const v = store.setDelivery(id, 'queued');
      if (v) this.o.bus.emit({ type: 'message', projectId: l.projectId, entityId: l.entityId, message: v });
    }
    if (!ev.rewindRejected) svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'status', content: { text: `Could not resume the Claude session: ${ev.message.slice(0, 300)}` } });
    this.release(l, 'error');
    store.enqueue(l.projectId, l.entityId, l.role, 'restart', true);
    this.emitBoard(l.projectId, [l.entityId]);
    void this.pump();
  }

  // ------------------------------------------------------------------ undo (§6, R4-7, R4-8)

  /** Undo the last done turn of a task in review. Throws ServiceError (409 busy / dirty_worktree / nothing_to_undo). */
  async undoTurn(projectId: string, taskId: string): Promise<{ turnId: number; resetTo: string; rewind: 'resume_at' | 'recap' | 'none' }> {
    // R9-3: undo holds the task's operation lock
    return this.ops.run(projectId, taskId, 'undo', () => this.undoTurnLocked(projectId, taskId));
  }

  private async undoTurnLocked(projectId: string, taskId: string): Promise<{ turnId: number; resetTo: string; rewind: 'resume_at' | 'recap' | 'none' }> {
    const svc = this.o.registry.get(projectId);
    const k = key(projectId, taskId);
    if (this.live.has(k) || this.starting.has(k) || this.o.store.queue().some((q) => q.projectId === projectId && q.entityId === taskId))
      throw new ServiceError('The agent is running; stop it before undoing a turn.', 'busy', 409);
    const task = svc.getTask(taskId);
    if (task.frontmatter.status !== 'review') throw new ServiceError(`Undo is available only in review; ${taskId} is ${task.frontmatter.status}.`, 'invalid_transition', 409);
    const turns = this.o.store.turnsForEntity(projectId, taskId);
    const target = [...turns].reverse().find((t) => t.status === 'done' && t.commitBefore);
    if (!target) throw new ServiceError('There is no finished turn to undo.', 'nothing_to_undo', 409);
    const sess = this.o.store.getSession(target.sessionId)!;
    const isRevert = target.kind === 'revert'; // R9-6: a Revert commit is undone like a turn
    if (sess.role !== 'implementer' && !isRevert) throw new ServiceError('Only implementer turns can be undone.', 'nothing_to_undo', 409);
    // R6-9: a subtask was forked from or merged into this turn's work — resetting it would orphan that
    if (this.o.store.turnHasSubtaskMerge(target.id)) {
      throw new ServiceError('This turn created a subtask checkpoint or merged a subtask; it cannot be undone.', 'turn_has_subtask_merge', 409);
    }
    const dir = sess.cwd;
    const wm = this.o.worktrees;
    if (!wm) throw new ServiceError('Undo needs a git worktree.', 'not_repo', 409);
    if (await wm.isDirty(dir)) throw new ServiceError('The worktree has uncommitted changes; undo would discard them.', 'dirty_worktree', 409);
    // R9-6: something else moved the branch since that turn (a merge, a commit by hand…)
    if (target.commitAfter) {
      const head = await wm.head(dir);
      if (head && head !== target.commitAfter) {
        throw new ServiceError(`The branch moved since that turn (HEAD is ${head.slice(0, 10)}, the turn ended at ${target.commitAfter.slice(0, 10)}); undo would discard newer commits.`, 'head_moved', 409);
      }
    }
    const ev = svc.taskEvent('user', taskId, { type: 'undo_turn' });
    if (!ev.ok) throw new ServiceError(ev.reason, ev.code, 409);
    await wm.resetHard(dir, target.commitBefore!);
    this.o.store.setTurnStatus(target.id, 'undone');
    if (isRevert) {
      svc.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: `Revert undone: the worktree was reset to ${target.commitBefore!.slice(0, 10)}.`, undoneTurnId: target.id } });
      this.emitBoard(projectId, [taskId]);
      return { turnId: target.id, resetTo: target.commitBefore!, rewind: 'none' };
    }
    // R4-8: rewind the conversation to the end of the previous turn of the same Claude session.
    const prev = [...turns]
      .reverse()
      .find((t) => t.id < target.id && t.status === 'done' && t.claudeSessionId && t.claudeSessionId === target.claudeSessionId && t.lastMessageId);
    const latest = this.o.store.latestSessionFor(projectId, taskId, { role: 'implementer' })!; // R6-1
    let rewind: 'resume_at' | 'recap';
    if (prev && target.claudeSessionId && latest.claudeSessionId === target.claudeSessionId) {
      this.o.store.updateSession(latest.id, { resumeAt: prev.lastMessageId, dropTurnUuid: target.firstUserUuid, rewindNote: null });
      rewind = 'resume_at';
    } else {
      this.o.store.updateSession(latest.id, { resumeAt: null, dropTurnUuid: null, rewindNote: `${NOTE_FRESH}${UNDO_NOTE}` });
      rewind = 'recap';
    }
    svc.appendMessage({
      entityId: taskId,
      role: 'system',
      kind: 'status',
      content: { text: `Turn undone: the worktree was reset to ${target.commitBefore!.slice(0, 10)}.`, undoneTurnId: target.id },
    });
    this.emitBoard(projectId, [taskId]);
    return { turnId: target.id, resetTo: target.commitBefore!, rewind };
  }

  /** "Retry setup" (R4-10): re-prepare the worktree and restart the session. */
  retrySetup(projectId: string, taskId: string): void {
    this.ops.assertFree(projectId, taskId); // review #3
    this.o.worktrees?.resetSetup(projectId, taskId);
    this.restartSession(projectId, taskId);
  }

  /** "Restart session": enqueue a restart for a running-status task that has no live session. */
  restartSession(projectId: string, taskId: string, opts: { escalate?: boolean } = {}): void {
    this.ops.assertFree(projectId, taskId); // review #3
    const svc = this.o.registry.get(projectId);
    // M14 (§3.2): "Retry without escalating" declines the pending step
    if (opts.escalate === false) declinePending(this.o.store, svc, taskId, 'implementer');
    const status = svc.getTask(taskId).frontmatter.status;
    const k = key(projectId, taskId);
    if (this.live.has(k) || this.starting.has(k)) throw new ServiceError('The agent is already running.', 'busy', 409);
    if (!OPEN_RUNNING.includes(status)) throw new ServiceError(`${taskId} is ${status}; start it instead.`, 'invalid_transition', 409);
    svc.clearNeedsYou(taskId, 'error');
    if (status === 'ai_review_plan' || status === 'ai_review_changes') this.resumeRound(projectId, taskId);
    else this.enqueue(projectId, taskId, 'implementer', 'restart');
  }

  /** Stop and dequeue an entity (stop, abandon, cancel, pr_merged). */
  async stop(projectId: string, entityId: string): Promise<void> {
    this.o.store.dequeue(projectId, entityId);
    // S3: a stopped (or abandoned / cancelled) probe does not hold the pause
    if (this.activePause()?.probeSession === key(projectId, entityId)) queueMicrotask(() => this.probeEnded(projectId, entityId));
    const k = key(projectId, entityId);
    this.verifyAborts.get(k)?.abort(); // M14: a verification command phase stops too
    if (this.starting.has(k)) this.cancelled.add(k);
    try {
      await this.interruptLive(projectId, entityId);
    } finally {
      try {
        this.o.registry.get(projectId).setStatusLine(entityId, '');
      } catch {
        /* project unregistered */
      }
      this.emitBoard(projectId, [entityId]);
      void this.pump();
    }
  }

  /** projects being removed (R13-7): nothing of theirs is launched or picked up */
  private removing = new Set<string>();

  /**
   * Stop everything of a project (it is being unregistered). R13-7: resolves only when launches
   * in flight have settled and every live session was interrupted, closed and its interrupted
   * turn committed. The project stays blocked until `releaseProject` (after its rows are gone).
   */
  async stopProject(projectId: string): Promise<void> {
    this.removing.add(projectId);
    this.o.store.dequeueProject(projectId);
    for (const k of this.starting) if (k.startsWith(projectId + '\u0000')) this.cancelled.add(k);
    // This project's launches in flight finish first (a cancelled launch closes its own session).
    // A launch blocked in a worktree setup script only sees its cancel flag after setup ends, so
    // the project's setup processes are killed first — and again while we wait, in case a launch
    // was still copying files and starts its script later. Other projects' launches are not awaited.
    const launches = [...this.launching].filter(([, p]) => p === projectId).map(([run]) => run);
    let settled = false;
    const all = Promise.allSettled(launches).then(() => {
      settled = true;
    });
    while (!settled) {
      await this.o.worktrees?.killSetup(projectId);
      await Promise.race([all, new Promise((r) => setTimeout(r, 250))]);
    }
    const mine =[...this.live.values()].filter((l) => l.projectId === projectId);
    await Promise.allSettled(mine.map((l) => this.interruptLive(projectId, l.entityId)));
    this.o.store.dequeueProject(projectId); // anything a failed launch requeued meanwhile
    try {
      this.emitAgents();
    } catch {
      /* DB closed */
    }
  }

  /** R13-7: the project is gone (or its removal failed): its id may launch again. */
  releaseProject(projectId: string): void {
    this.removing.delete(projectId);
  }

  /** Interrupt and close a live session without any exit event (turn/session → interrupted). */
  private async interruptLive(projectId: string, entityId: string): Promise<void> {
    const l = this.live.get(key(projectId, entityId));
    if (l) {
      l.stale = true;
      this.live.delete(key(projectId, entityId));
      const t = this.o.store.runningTurn(l.sessionId);
      if (t) this.o.store.endTurn(t.id, { status: 'interrupted' });
      this.o.store.updateSession(l.sessionId, { status: 'interrupted' });
      try {
        await l.handle.interrupt();
      } finally {
        await l.handle.close();
      }
      this.emitAgents();
      if (t) await this.commitAfterStop(l, t.id, ' (interrupted)');
    }
  }

  /** R4-7: commit an interrupted/crashed turn's work (failures are reported, never thrown). */
  private async commitAfterStop(l: Live, turnId: number, suffix: string): Promise<void> {
    if (!l.commits) return;
    try {
      const saved = l.turnId;
      l.turnId = turnId;
      const after = await this.commitTurnOf(l, this.o.store.getTurn(turnId)?.summary ?? '', suffix);
      l.turnId = saved;
      if (after) this.o.store.db.run('UPDATE turns SET commit_after = ? WHERE id = ?', after, turnId);
    } catch (e) {
      try {
        this.o.registry
          .get(l.projectId)
          .appendMessage({ entityId: l.entityId, role: 'system', kind: 'error', content: { text: `Committing the interrupted turn failed: ${e instanceof Error ? e.message : String(e)}` } });
      } catch {
        /* project gone */
      }
    }
  }

  // ------------------------------------------------------------------ request sessions (M5, R5-3)

  /** Which request role should run now (null: none — not being clarified or planned). */
  requestRoleFor(svc: ProjectService, req: RequestDoc): 'clarifier' | 'planner' | 'reviewer' | null {
    const f = req.frontmatter;
    let planning: boolean;
    if (f.status === 'clarifying') {
      planning = !!f.clarification_skipped || (f.confidence ?? -1) >= svc.config().confidence_threshold;
      if (!planning) return 'clarifier';
    } else planning = f.status === 'intake' && !!f.clarification_skipped;
    if (!planning) return null;
    // R12-2: the role follows plan_state — the reviewer while reviewing, the planner while planning/revising
    return this.o.store.requestRound(svc.id, f.id).planState === 'reviewing' ? 'reviewer' : 'planner';
  }

  /** The retry a request error offers (R12-11): plan review, a revision, or the request role. */
  private requestRetryKind(svc: ProjectService, rid: string): string {
    try {
      const role = this.requestRoleFor(svc, svc.getRequest(rid));
      if (role === 'reviewer') return 'plan_review';
      if (role === 'planner' && this.o.store.requestRound(svc.id, rid).planState === 'revising') return 'plan_revision';
    } catch {
      /* gone */
    }
    return 'request';
  }

  /** Request events start and stop clarifier/planner sessions (R5-3, R5-11). */
  private onRequestEvent(projectId: string, requestId: string, event: RequestEvent, actor: Actor): void {
    queueMicrotask(() => {
      if (this.closed) return;
      try {
        switch (event.type) {
          case 'start_clarifying':
            this.enqueue(projectId, requestId, 'clarifier', 'request');
            break;
          case 'skip_clarification':
            // the clarifier's own skip hands over at its turn end; a user skip ends it now
            if (actor === 'agent') break;
            void this.stop(projectId, requestId).catch(() => undefined);
            this.enqueue(projectId, requestId, 'planner', 'request');
            break;
          case 'reject_proposal':
            // R5-4: a new round — the clarifier restarts fresh with the reason
            this.enqueue(projectId, requestId, 'clarifier', 'request');
            break;
          case 'cancel':
          case 'activate_direct':
            void this.stop(projectId, requestId).catch(() => undefined);
            // M14 (§5.3): a cancelled request's open verification run is superseded
            if (event.type === 'cancel') void this.supersedeVerification(this.o.registry.get(projectId), requestId).catch(() => undefined);
            break;
          case 'accept_proposal':
            this.deliverHeldOnAccept(projectId, requestId);
            break;
          case 'tasks_changed':
            // M14 (§5.3): a task added while verifying → active → the open run is superseded
            this.syncVerification(this.o.registry.get(projectId), requestId);
            break;
        }
        // R6-12: newly planned tasks may be picked up automatically
        void this.pump();
      } catch (e) {
        process.stderr.write(`specboard: request event follow-up failed: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    });
  }

  /** §3 / R5-13: a user-created request starts clarifying automatically when auto_clarify is on. */
  requestCreated(projectId: string, requestId: string): boolean {
    const svc = this.o.registry.get(projectId);
    const req = svc.getRequest(requestId);
    if (!svc.config().auto_clarify || req.frontmatter.created_by || req.frontmatter.status !== 'intake') return false;
    return svc.requestEvent('system', requestId, { type: 'start_clarifying' }).ok;
  }

  /** Review #11: messages held during a plan review of an accepted plan become a note in the request conversation. */
  private deliverHeldOnAccept(projectId: string, rid: string): void {
    const svc = this.o.registry.get(projectId);
    const held = this.o.store.queuedMessages(projectId, rid).filter((m) => (m.content as { held?: boolean } | null)?.held === true);
    if (!held.length) return;
    for (const m of held) {
      const v = this.o.store.setDelivery(m.id, 'delivered');
      if (v) this.o.bus.emit({ type: 'message', projectId, entityId: rid, message: v });
    }
    const list = held.map((m) => `- ${String((m.content as { text?: string }).text ?? '')}`).join('\n');
    svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: `The plan was accepted. Messages you sent during the plan review (no agent received them):\n${list}`, heldDelivered: held.map((m) => m.id) } });
  }

  /** "Retry" on a request (clarifier: resume; planner: fresh, R5-12 "Retry planning"). */
  retryRequest(projectId: string, requestId: string): 'clarifier' | 'planner' | 'reviewer' {
    const svc = this.o.registry.get(projectId);
    const k = key(projectId, requestId);
    if (this.live.has(k) || this.starting.has(k)) throw new ServiceError('The agent is already running.', 'busy', 409);
    const role = this.requestRoleFor(svc, svc.getRequest(requestId));
    if (!role) throw new ServiceError(`${requestId} is ${svc.getRequest(requestId).frontmatter.status}; there is nothing to retry.`, 'invalid_state', 409);
    svc.clearNeedsYou(requestId, 'error');
    // R12-2: Retry never resets planning unless plan_state = planning (Retry planning); a revision
    // resumes the round's planner, a review runs a fresh reviewer
    if (role === 'reviewer') this.enqueue(projectId, requestId, 'reviewer', 'review');
    else if (role === 'planner') this.enqueue(projectId, requestId, 'planner', this.o.store.requestRound(projectId, requestId).planState === 'revising' ? 'resume' : 'request');
    else this.enqueue(projectId, requestId, role, 'resume');
    return role;
  }

  /**
   * R5-5: answer every open question of the current round at once. One user message
   * ("Answers: …"), needs-you cleared, and the session continues (queue kind `answer`).
   */
  submitAnswers(projectId: string, entityId: string, answers: { id: number; answer: string }[]): { round: number } {
    const svc = this.o.registry.get(projectId);
    const { store } = this.o;
    const open = store.openQuestions(projectId, entityId);
    if (!open.length) throw new ServiceError('There are no open questions.', 'no_questions', 409);
    const k = key(projectId, entityId);
    if (this.live.has(k) || this.starting.has(k)) throw new ServiceError("The agent is still working; send the answers when its turn ends.", 'busy', 409);
    const round = open[0]!.round;
    const batch = open.filter((q) => q.round === round);
    const byId = new Map<number, string>();
    for (const a of answers) {
      if (!a || typeof a.id !== 'number' || typeof a.answer !== 'string') throw new ServiceError('answers must be {id, answer} items.', 'invalid', 400);
      if (!batch.some((q) => q.id === a.id)) throw new ServiceError(`Question ${a.id} is not open in round ${round}.`, 'invalid', 400);
      byId.set(a.id, a.answer.trim().slice(0, 4000));
    }
    if (entityId.startsWith('REQ-') && !this.requestRoleFor(svc, svc.getRequest(entityId))) {
      throw new ServiceError(`${entityId} is ${svc.getRequest(entityId).frontmatter.status}; nobody is waiting for these answers.`, 'invalid_state', 409);
    }
    const missing = batch.filter((q) => !byId.get(q.id));
    if (missing.length) throw new ServiceError(`Answer every question of round ${round} first (${missing.length} missing).`, 'incomplete', 400);
    for (const q of batch) store.answerQuestion(q.id, byId.get(q.id)!);
    const text = ['Answers:', ...batch.map((q, i) => `${i + 1}. ${q.text}\n   → ${byId.get(q.id)}`)].join('\n');
    svc.appendMessage({
      entityId,
      role: 'user',
      kind: 'answer',
      content: { text, round, answers: batch.map((q) => ({ id: q.id, question: q.text, answer: byId.get(q.id) })) },
      delivery: 'queued',
    });
    svc.clearNeedsYou(entityId, 'question');
    svc.setStatusLine(entityId, 'Answers sent');
    // review #6: a request continues with the role it needs now; a task with the session that asked
    let role: AgentRole;
    if (entityId.startsWith('REQ-')) {
      const r = this.requestRoleFor(svc, svc.getRequest(entityId)) ?? 'clarifier';
      role = r === 'reviewer' ? 'planner' : r;
    }
    else {
      const asker = batch[0]!.sessionId ? store.getSession(batch[0]!.sessionId) : undefined;
      role = (asker?.role as AgentRole | undefined) ?? 'implementer';
    }
    this.enqueue(projectId, entityId, role, 'answer');
    return { round };
  }

  /** R5-3: launch (or resume) a clarifier/planner session of a request. */
  private async launchRequest(entry: QueueEntry): Promise<void> {
    const { projectId, entityId: rid, kind } = entry;
    const role = entry.role as AgentRole;
    const k = key(projectId, rid);
    const svc = this.o.registry.get(projectId);
    const { store } = this.o;
    if (this.requestRoleFor(svc, svc.getRequest(rid)) !== role) return this.rerouteRequest(svc, rid, role);
    const { cwd } = await this.workdirFor(svc, rid);
    if (this.cancelled.has(k) || this.closed) return;
    let req = svc.getRequest(rid);
    if (this.requestRoleFor(svc, req) !== role) return this.rerouteRequest(svc, rid, role);
    const rr0 = store.requestRound(projectId, rid);
    const { round } = rr0;
    // R5-4: resume only the latest session with the same role and round.
    const prev = store.latestSessionFor(projectId, rid, { role, round });
    const note = prev?.rewindNote ?? null;
    const fresh = note?.startsWith(NOTE_FRESH) ?? false;
    const noteText = note ? note.replace(/^(fresh|plain):/, '') : '';
    // R12-3: a revision resumes the round's planner session (kind is ignored); never a reset
    const revising = role === 'planner' && rr0.planState === 'revising';
    // The planner starts fresh on every new launch (new round, Retry planning); answers,
    // messages and recovery resume it. The clarifier resumes its round's session.
    const resumeId = fresh || (role === 'planner' && kind === 'request' && !revising) ? null : (prev?.claudeSessionId ?? null);
    if (revising && !resumeId) {
      const msg = 'The planner session of this round could not be resumed for the revision';
      svc.appendMessage({ entityId: rid, role: 'system', kind: 'error', content: { text: `${msg}. Propose the current plan, or review it again.`, retry: 'plan_revision' } });
      svc.raiseNeedsYou(rid, 'error', msg);
      svc.setStatusLine(rid, 'Plan revision could not start');
      return;
    }
    if (role === 'planner' && !resumeId) {
      svc.resetPlanning(rid); // R5-12
      req = svc.getRequest(rid);
    }
    const threshold = svc.config().confidence_threshold;
    const queued = store.queuedMessages(projectId, rid);
    const userTexts = queued.map((m) => (m.content as { text?: string }).text ?? '').filter(Boolean);
    const head: string[] = [];
    if (!resumeId) {
      head.push(
        role === 'planner'
          ? plannerPrompt(req, { specIndex: specIndexText(svc, rid), taskDefaults: req.frontmatter.task_defaults ?? null, models: svc.config().models })
          : clarifierPrompt(req, { threshold, rejection: round > 0 ? lastRejection(svc, rid) : null, reviewFindings: round > 0 ? this.lastReviewFindings(projectId, rid, round - 1) : null }),
      );
    }
    if (noteText) head.push(noteText);
    let prompt = [...head, ...userTexts].join('\n\n');
    if (!prompt) prompt = entry.recovery ? RESTART_PROMPT : 'Continue.';
    if (!resumeId) {
      // round boundary in the conversation (R5-15)
      svc.appendMessage({
        entityId: rid,
        role: 'system',
        kind: 'status',
        content: { text: `${role === 'planner' ? 'Planner' : 'Clarifier'} started · round ${round + 1}`, boundary: { role, round } },
      });
    }
    const m = this.launchModel(svc, rid, role, { resume: !!resumeId, prev });
    const session = store.createSession({ projectId, entityId: rid, requestId: rid, role, cwd, mode: 'edit', claudeSessionId: resumeId, round, ...this.sessionModelCols(m) });
    this.applyPending(svc, rid, m, session.id);
    const promptMessageId = queued.length ? queued[queued.length - 1]!.id : undefined;
    const tools = this.toolsFor({ kind: 'session', projectId, sessionId: session.id, entityId: rid, role, taskId: null, requestId: rid, round, cwd });
    const handle = this.o.runner.start({
      role,
      cwd,
      projectRoot: svc.root,
      prompt,
      appendSystemPrompt: rolePrompt(role, { threshold, style: this.agentStyle() }),
      // R5-3: never plan mode; the read-only role policy applies
      mode: 'edit',
      resumeSessionId: resumeId ?? undefined,
      tools,
      promptMessageId,
      priorCostUsd: resumeId ? store.priorCostFor(resumeId) : undefined,
      priorModelUsage: resumeId ? store.priorModelUsageFor(resumeId) : undefined,
      model: m.model,
    });
    const turn = store.startTurn(session.id, resumeId, null, promptMessageId !== undefined ? messageUuid(promptMessageId) : null);
    store.updateSession(session.id, { status: 'running' });
    const l: Live = {
      projectId,
      entityId: rid,
      role,
      sessionId: session.id,
      handle,
      mode: 'edit',
      turnId: turn.id,
      statusAtTurnStart: null,
      planSeen: false,
      stale: false,
      busy: true,
      held: new Set(),
      cwd,
      commitBefore: null,
      promptMsgIds: queued.map((x) => x.id),
      promptPending: new Set(queued.map((x) => x.id)),
      commits: false,
      tier: m.res.tier,
    };
    this.live.set(k, l);
    this.starting.delete(k);
    svc.clearNeedsYou(rid, 'error');
    svc.setStatusLine(rid, role === 'planner' ? (revising ? `Revising the plan (review ${store.planReviewsUsed(projectId, rid, round, rr0.planEpoch)} requested changes)…` : 'Planning…') : 'Clarifying…');
    this.emitBoard(projectId, [rid]);
    void this.consume(l);
  }

  /**
   * Review #3: a queued request launch whose role no longer fits (the request moved on while it
   * waited) is never dropped silently: the role needed now gets the entry (its pending messages
   * are folded into that launch), or, when no role can run, pending messages raise needs-you.
   */
  private rerouteRequest(svc: ProjectService, rid: string, was: AgentRole): void {
    const req = svc.getRequest(rid);
    const now = this.requestRoleFor(svc, req);
    const pending = this.o.store.queuedMessages(svc.id, rid);
    if (now) {
      // started by the finally of this launch's pump cycle (the entity is still 'starting')
      if (now === 'reviewer') this.o.store.enqueue(svc.id, rid, 'reviewer', 'review');
      else if (now === 'planner' && this.o.store.requestRound(svc.id, rid).planState === 'revising') this.o.store.enqueue(svc.id, rid, 'planner', 'resume');
      else this.o.store.enqueue(svc.id, rid, now, now === 'planner' && was !== 'planner' ? 'request' : 'resume');
      return;
    }
    const st = req.frontmatter.status;
    if (pending.length && st !== 'cancelled' && st !== 'done') {
      const msg = `${pending.length} message${pending.length === 1 ? '' : 's'} could not be delivered: ${rid} is ${st} and no clarifier or planner can run.`;
      svc.appendMessage({ entityId: rid, role: 'system', kind: 'error', content: { text: msg, retry: 'request' } });
      svc.raiseNeedsYou(rid, 'error', msg);
    }
  }

  /**
   * §3 / review #13: at server start, user-created intake requests that never had a clarifier
   * start clarifying when auto_clarify is on (e.g. requests filed while no server was running).
   */
  autoClarifyPending(): string[] {
    const started: string[] = [];
    for (const p of this.o.registry.list()) {
      try {
        const svc = this.o.registry.get(p.id);
        if (!svc.config().auto_clarify) continue;
        for (const r of svc.repo.listRequests()) {
          const f = r.frontmatter;
          if (f.status !== 'intake' || f.created_by || f.clarification_skipped) continue;
          if (this.o.store.latestSessionFor(p.id, f.id)) continue;
          if (this.requestCreated(p.id, f.id)) started.push(f.id);
        }
      } catch {
        /* unreadable or off-base project: skipped */
      }
    }
    return started;
  }

  /** R5-3 stop points of a request session's turn (no error, no open question). */
  private requestExit(l: Live, svc: ProjectService): void {
    const rid = l.entityId;
    const req = svc.getRequest(rid);
    const st = req.frontmatter.status;
    const next = this.requestRoleFor(svc, req);
    if (l.role === 'clarifier') {
      if (next === 'planner') {
        // clarified or skipped: hand over to the planner
        this.release(l, 'ended');
        svc.closeQuestions(rid);
        svc.setStatusLine(rid, req.frontmatter.clarification_skipped ? 'Clarification skipped — planning next' : `Clarified · ${req.frontmatter.confidence}% sure — planning next`);
        this.enqueue(l.projectId, rid, 'planner', 'request');
        return;
      }
      if (next === 'clarifier') {
        const msg = 'Clarifier ended without a question or a decision';
        svc.appendMessage({ entityId: rid, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: `${msg}.`, retry: 'request' } });
        svc.raiseNeedsYou(rid, 'error', msg);
        svc.setStatusLine(rid, msg);
      }
      this.release(l, 'idle');
      return;
    }
    if (l.role === 'planner') {
      if (st === 'proposed') {
        const n = svc.repo.listTasks().filter((t) => t.frontmatter.parent === rid && t.frontmatter.status === 'draft').length;
        this.release(l, 'ended');
        svc.setStatusLine(rid, `Plan + ${n} task${n === 1 ? '' : 's'} drafted`);
        return;
      }
      if (next === 'reviewer') {
        // R12-2 / R12-4: finish_planning staged the plan; the independent review is enqueued now
        this.release(l, 'ended');
        this.startPlanReview(svc, rid);
        return;
      }
      if (next === 'planner' && this.o.store.requestRound(l.projectId, rid).planState === 'revising') {
        // R12-3: a revision turn that ends without finish_planning
        const msg = 'The plan revision ended without finish_planning';
        svc.appendMessage({ entityId: rid, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: `${msg}. Propose the current plan, or review it again.`, retry: 'plan_revision' } });
        svc.raiseNeedsYou(rid, 'error', msg);
        svc.setStatusLine(rid, 'Plan revision unfinished');
        this.release(l, 'idle');
        return;
      }
      if (next === 'planner') {
        const msg = 'Planning failed: the planner ended without finish_planning';
        svc.appendMessage({ entityId: rid, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: `${msg}.`, retry: 'planning' } });
        svc.raiseNeedsYou(rid, 'error', msg);
        svc.setStatusLine(rid, 'Planning failed');
      }
      this.release(l, 'idle');
      return;
    }
    this.release(l, 'idle');
  }

  // ------------------------------------------------------------------ M12: request plan review (§1, R12-1 … R12-12)

  /** Plan review rounds of the project (0 = off). */
  private planReviewRounds(svc: ProjectService): number {
    return svc.config().plan_review.rounds;
  }

  /** R12-4: after the planner's turn: run the next review, or propose when no review is left. */
  private startPlanReview(svc: ProjectService, rid: string): void {
    const rr = this.o.store.requestRound(svc.id, rid);
    const used = this.o.store.planReviewsUsed(svc.id, rid, rr.round, rr.planEpoch);
    const rounds = this.planReviewRounds(svc);
    if (rounds <= 0 || used >= rounds) {
      const last = this.o.store.currentPlanReviews(svc.id, rid).at(-1) ?? null;
      this.proposeDeferred(svc, rid, { review: last, exhausted: !!last && last.verdict !== 'approve' });
      return;
    }
    svc.setStatusLine(rid, `Reviewing the plan · round ${used + 1}/${rounds}`);
    this.enqueue(svc.id, rid, 'reviewer', 'review');
  }

  /** §0: Claude session ids (and pending fork sources) of the entity's authors (every non-reviewer session). */
  private authorClaudeSessions(projectId: string, entityId: string): Set<string> {
    const ids = new Set<string>();
    for (const r of this.o.store.db.all<{ c: string | null; f: string | null }>(
      "SELECT claude_session_id AS c, fork_source AS f FROM sessions WHERE project_id = ? AND entity_id = ? AND role != 'reviewer'",
      projectId,
      entityId,
    )) {
      if (r.c) ids.add(r.c);
      if (r.f) ids.add(r.f);
    }
    return ids;
  }

  /**
   * §0 ("independent means another agent"): a review runs in a fresh session of its own — never
   * resumed or forked, and never on a Claude session id an author of the entity used. Throws.
   */
  assertIndependentReview(projectId: string, entityId: string, opts: Pick<StartSessionOptions, 'role' | 'resumeSessionId' | 'forkSession'>): void {
    const refuse = (why: string) => new ServiceError(`Refused to start the review of ${entityId}: ${why} (the author never reviews its own work).`, 'not_independent', 409);
    if (opts.role !== 'reviewer') throw refuse('the session is not a reviewer');
    if (opts.forkSession) throw refuse('it would fork a session');
    if (opts.resumeSessionId) {
      if (this.authorClaudeSessions(projectId, entityId).has(opts.resumeSessionId)) throw refuse("it would resume the author's Claude session");
      throw refuse('it would resume a session');
    }
  }

  /** §0: the reviewer reported an author's session id — stop it and tell the user. */
  private refuseDependentReview(l: Live): void {
    if (l.stale) return; // review #11: one error per refused session
    l.stale = true;
    try {
      const svc = this.o.registry.get(l.projectId);
      const msg = "Refused the review: its session shares the author's Claude session (an author never reviews its own work)";
      svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: `${msg}.`, retry: l.entityId.startsWith('REQ-') ? 'plan_review' : 'session' } });
      svc.raiseNeedsYou(l.entityId, 'error', msg);
    } catch {
      /* project gone */
    }
    void this.interruptLive(l.projectId, l.entityId).catch(() => undefined);
  }

  /** Spec paths of the staged proposal with their change kind (prompt summary). */
  private stagedSummary(svc: ProjectService, rid: string, round: number) {
    const staged = this.o.store.planningDraft(svc.id, rid, round);
    if (!staged?.files.length) return { staged: null, checks: [] as string[] };
    const files = staged.files.map((f) => {
      let cur: string | null = null;
      try {
        cur = fs.readFileSync(path.join(svc.repo.paths.spec, ...f.path.split('/')), 'utf8');
      } catch {
        cur = null;
      }
      return { path: f.path, change: f.content === null ? 'deleted' : cur === null ? 'new' : 'modified' };
    });
    // R12-1 / R12-8: ADR numbers are re-checked when each review starts (spec + pending proposals)
    let checks: string[] = [];
    try {
      checks = svc.adrConflicts(svc.validateProposalFiles('system', staged.files), { requestId: rid });
    } catch (e) {
      checks = [e instanceof Error ? e.message : String(e)];
    }
    return { staged: { title: staged.title, summary: staged.summary, files }, checks };
  }

  /** R12-5: launch a fresh, read-only plan reviewer (role `reviewer`, REQ entity). */
  private async launchPlanReviewer(entry: QueueEntry): Promise<void> {
    const { projectId, entityId: rid } = entry;
    const k = key(projectId, rid);
    const svc = this.o.registry.get(projectId);
    const { store } = this.o;
    // R12-7: a queued reviewer launch re-checks state (cancel / activate_direct / skip meanwhile)
    if (this.requestRoleFor(svc, svc.getRequest(rid)) !== 'reviewer') return this.rerouteRequest(svc, rid, 'reviewer');
    const rounds = this.planReviewRounds(svc);
    const rr = store.requestRound(projectId, rid);
    const used = store.planReviewsUsed(projectId, rid, rr.round, rr.planEpoch);
    if (rounds <= 0 || used >= rounds) {
      // plan review was turned off / lowered meanwhile: the plan goes to the user as it is
      const last = store.currentPlanReviews(projectId, rid).at(-1) ?? null;
      this.proposeDeferred(svc, rid, { review: last, exhausted: !!last && last.verdict !== 'approve' });
      return;
    }
    const { cwd } = await this.workdirFor(svc, rid);
    if (this.cancelled.has(k) || this.closed) return;
    const req = svc.getRequest(rid);
    if (this.requestRoleFor(svc, req) !== 'reviewer') return this.rerouteRequest(svc, rid, 'reviewer');
    const drafts = req.frontmatter.tasks
      .map((t) => svc.repo.readTask(t))
      .filter((t): t is TaskDoc => t?.frontmatter.status === 'draft')
      .map((t) => ({
        id: t.frontmatter.id,
        title: t.frontmatter.title,
        order: t.frontmatter.order,
        depends_on: t.frontmatter.depends_on,
        spec_refs: t.frontmatter.spec_refs,
        description: getSection(t.sections, 'Description')?.trim() ?? '',
        acceptance: getSection(t.sections, 'Acceptance criteria')?.trim() ?? '',
        model: t.frontmatter.model ?? null,
        model_reason: t.frontmatter.model_reason ?? null,
        // M15 (R15-8): Files and Interfaces compact; Steps through read_staged_plan
        contract: contractText(t.frontmatter, { steps: false }),
      }));
    const { staged, checks: adrChecks } = this.stagedSummary(svc, rid, rr.round);
    // M15 (§4, D15-4): Specboard's plan checks go to the reviewer (errors were refused by finish_planning)
    let checks = adrChecks;
    if (svc.config().plans.structured) {
      try {
        const all = req.frontmatter.tasks.map((t) => svc.repo.readTask(t)).filter((t): t is TaskDoc => t?.frontmatter.status === 'draft');
        checks = [...adrChecks, ...planChecks({ req, drafts: all, staged: svc.stagedForChecks(req) }).map(checkLine)];
      } catch {
        /* the checks are advisory */
      }
    }
    const prev = store.currentPlanReviews(projectId, rid).at(-1) ?? null;
    const prompt = planReviewerPrompt({
      req,
      review: used + 1,
      rounds,
      drafts,
      staged,
      specIndex: specIndexText(svc, rid),
      checks,
      previous: prev ? { round: prev.round, verdict: prev.verdict, summary: prev.summary, findings: prev.findings } : null,
    });
    const opts: StartSessionOptions = {
      role: 'reviewer',
      cwd,
      projectRoot: svc.root,
      prompt,
      appendSystemPrompt: rolePrompt('reviewer', { entityKind: 'request', requestId: rid, title: req.frontmatter.title, minConfidence: svc.config().plan_review.min_confidence, style: this.agentStyle() }),
      mode: 'edit',
      planReview: true,
    };
    // M14 (§1 layer 4): the plan reviewer runs on Opus by default (judges never escalate)
    const pm = this.launchModel(svc, rid, 'reviewer', { resume: false, planReview: true });
    opts.model = pm.model;
    // §0: never the planner's session — a fresh one of its own, every review
    this.assertIndependentReview(projectId, rid, opts);
    const session = store.createSession({ projectId, entityId: rid, requestId: rid, role: 'reviewer', cwd, mode: 'edit', round: rr.round, ...this.sessionModelCols(pm) });
    // review #8: the plan this reviewer is given (the dock flags a plan changed after its review)
    store.setSessionPlanHash(session.id, svc.planHash(rid, store.planningDraft(projectId, rid, rr.round)?.files ?? []));
    svc.appendMessage({
      entityId: rid,
      sessionId: session.id,
      role: 'system',
      kind: 'status',
      content: { text: `Plan reviewer started · review ${used + 1} of ${rounds}`, boundary: { role: 'reviewer', round: rr.round, review: used + 1 }, reviewRound: { stage: 'request_plan', round: used + 1 } },
    });
    const tools = this.toolsFor({ kind: 'session', projectId, sessionId: session.id, entityId: rid, role: 'reviewer', taskId: null, requestId: rid, round: rr.round, cwd });
    const handle = this.o.runner.start({ ...opts, tools });
    const turn = store.startTurn(session.id, null, null, null);
    store.updateSession(session.id, { status: 'running' });
    const l: Live = {
      projectId,
      entityId: rid,
      role: 'reviewer',
      sessionId: session.id,
      handle,
      mode: 'edit',
      turnId: turn.id,
      statusAtTurnStart: null,
      planSeen: false,
      stale: false,
      busy: true,
      held: new Set(),
      cwd,
      commitBefore: null,
      promptMsgIds: [],
      promptPending: new Set(),
      commits: false,
    };
    this.live.set(k, l);
    this.starting.delete(k);
    svc.clearNeedsYou(rid, 'error');
    svc.setStatusLine(rid, `Reviewing the plan · round ${used + 1}/${rounds}`);
    this.emitBoard(projectId, [rid]);
    void this.consume(l);
  }

  /** The plan reviewer's turn ended: apply its verdict, or report the failure (Retry / Skip plan review). */
  private planReviewTurnEnd(l: Live, svc: ProjectService, ev: Extract<AgentEvent, { type: 'turn_end' }>): void {
    const { store } = this.o;
    const rid = l.entityId;
    const recorded = store.reviewForSession(l.sessionId);
    this.release(l, ev.isError ? 'error' : 'ended');
    if (recorded) {
      this.applyPlanVerdictDeferred(svc, rid, recorded);
      return;
    }
    if (this.requestRoleFor(svc, svc.getRequest(rid)) !== 'reviewer') return; // moved on meanwhile
    const msg = ev.isError ? `Plan review failed: ${ev.summary || 'the reviewer turn failed.'}` : 'The plan reviewer ended without a verdict';
    svc.appendMessage({ entityId: rid, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: msg.endsWith('.') ? msg : `${msg}.`, retry: 'plan_review' } });
    svc.raiseNeedsYou(rid, 'error', msg.slice(0, 500));
    svc.setStatusLine(rid, ev.isError ? 'Plan review failed' : 'Plan review ended without a verdict');
  }

  private applyPlanVerdictDeferred(svc: ProjectService, rid: string, review: ReviewRow): void {
    try {
      this.applyPlanVerdict(svc, rid, review);
    } catch (e) {
      if (!isDeferrable(e)) throw e;
      svc.defer(`${rid} plan review verdict`, () => this.applyPlanVerdict(svc, rid, review));
    }
  }

  /**
   * R12-1 / R12-3: approve, or no review left → the system proposes the staged plan (the open
   * findings stay in view); changes requested with reviews left → a revision of the same round.
   */
  private applyPlanVerdict(svc: ProjectService, rid: string, review: ReviewRow): void {
    const { store } = this.o;
    const rr = store.requestRound(svc.id, rid);
    // moved on meanwhile (skipped, cancelled, a later revision, a new round)
    if (this.requestRoleFor(svc, svc.getRequest(rid)) !== 'reviewer' || review.planningRound !== rr.round || review.revision !== rr.revision || (review.planEpoch ?? 0) !== rr.planEpoch) return;
    const rounds = this.planReviewRounds(svc);
    const used = store.planReviewsUsed(svc.id, rid, rr.round, rr.planEpoch);
    if (review.verdict === 'approve' || used >= rounds) {
      this.proposeFromStaged(svc, rid, { review, exhausted: review.verdict !== 'approve' });
      return;
    }
    // R12-3: reopen the planner tools for a revision (same round: drafts and staged proposal kept)
    store.setPlanState(svc.id, rid, { planState: 'revising', revision: rr.revision + 1 });
    const lines = [`An independent reviewer requested changes to your plan (review ${review.round} of ${rounds}): ${review.summary}`];
    for (const f of review.findings) lines.push(`- [${f.severity}${f.area ? ` · ${f.area}` : ''}]${f.target ? ` ${f.target}:` : ''} ${f.text}`);
    if (review.belowBar && review.confidence !== null) lines.push(`The reviewer rated the plan ${review.confidence}% (bar ${svc.config().plan_review.min_confidence}%). Address what would raise it.`);
    const esc = this.escalationNote(svc, rid, review);
    if (esc) lines[0] = `${lines[0]} ${esc}`;
    lines.push('Revise the plan with your tools (fix the draft tasks, criteria, plan and staged spec proposal in place), then call finish_planning again and end your turn.');
    svc.appendMessage({ entityId: rid, role: 'system', kind: 'text', content: { text: lines.join('\n'), reviewId: review.id }, delivery: 'queued' });
    svc.setStatusLine(rid, `Plan review ${review.round}/${rounds}: changes requested — revising`);
    this.enqueue(svc.id, rid, 'planner', 'resume');
  }

  private proposeDeferred(svc: ProjectService, rid: string, o: { review: ReviewRow | null; exhausted?: boolean; audit?: { kind: 'plan_review_skipped' | 'last_plan_proposed'; text: string }; expect?: PlanKey }): void {
    // review #3: a replay back on base proposes only the same plan state it was deferred for
    const at = { ...o, expect: o.expect ?? this.planKeyOf(svc, rid) ?? undefined };
    try {
      this.proposeFromStaged(svc, rid, at);
    } catch (e) {
      if (!isDeferrable(e)) throw e;
      svc.defer(`${rid} propose plan`, () => void this.proposeFromStaged(svc, rid, at));
    }
  }

  /**
   * Review #3: the plan state an action applies to — being planned, under review or revision, at a
   * planning round / revision / epoch. null when the request moved on.
   */
  private planKeyOf(svc: ProjectService, rid: string): PlanKey | null {
    let req: RequestDoc;
    try {
      req = svc.getRequest(rid);
    } catch {
      return null;
    }
    const role = this.requestRoleFor(svc, req);
    const rr = this.o.store.requestRound(svc.id, rid);
    if ((role !== 'reviewer' && role !== 'planner') || (rr.planState !== 'reviewing' && rr.planState !== 'revising')) return null;
    return { round: rr.round, revision: rr.revision, epoch: rr.planEpoch, state: rr.planState };
  }

  /**
   * R12-1: the system fires `propose` through createProposal from the staged draft (one synchronous
   * unit with the verdict's application). A failure (e.g. adr_conflict) → needs-you `error`
   * "The plan could not be proposed: <reason>" with Retry planning. Throws RepoStateError off base.
   */
  private proposeFromStaged(svc: ProjectService, rid: string, o: { review: ReviewRow | null; exhausted?: boolean; audit?: { kind: 'plan_review_skipped' | 'last_plan_proposed'; text: string }; expect?: PlanKey }): boolean {
    const { store } = this.o;
    // review #3: only a plan still under review / revision (and the same one the caller saw)
    const cur = this.planKeyOf(svc, rid);
    if (!cur || (o.expect && !samePlanKey(cur, o.expect))) return false;
    const rr = store.requestRound(svc.id, rid);
    const req = svc.getRequest(rid);
    const staged = store.planningDraft(svc.id, rid, rr.round);
    const impact = getSection(req.sections, 'Spec impact')?.trim() || 'None — no Spec impact recorded';
    const drafts = req.frontmatter.tasks.filter((t) => svc.repo.readTask(t)?.frontmatter.status === 'draft').length;
    const title = staged?.title ?? clipText(oneLine(`Plan: ${req.frontmatter.title}`), PROPOSAL_TITLE_MAX);
    let doc;
    try {
      doc = svc.createProposal(
        { actor: 'system' },
        { request: rid, title, summary: staged?.summary ?? `No spec changes. ${impact}`, rationale: staged?.rationale ?? impact, files: staged?.files ?? [], baseCommit: rr.baseCommit },
      );
    } catch (e) {
      if (isDeferrable(e)) throw e;
      const reason = e instanceof Error ? e.message : String(e);
      // the plan stays (drafts, staged proposal); Retry planning starts the round's planner over
      store.setPlanState(svc.id, rid, { planState: 'planning', finishedRevision: null });
      store.setFinishedRound(svc.id, rid, null);
      const msg = `The plan could not be proposed: ${reason}`;
      svc.appendMessage({ entityId: rid, role: 'system', kind: 'error', content: { text: msg, retry: 'planning' } });
      svc.raiseNeedsYou(rid, 'error', msg.slice(0, 500));
      svc.setStatusLine(rid, 'The plan could not be proposed');
      return false;
    }
    const pid = doc.frontmatter.id;
    store.deletePlanningDrafts(svc.id, rid);
    store.setPlanState(svc.id, rid, { planState: 'proposed' });
    store.linkPlanReviews(svc.id, rid, rr.round, pid, rr.planEpoch);
    if (o.audit) svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: o.audit.text, audit: o.audit.kind, proposal: pid } });
    if (o.exhausted && o.review) {
      svc.appendMessage({
        entityId: rid,
        role: 'system',
        kind: 'status',
        content: { text: `The plan reviewer still requested changes (review ${o.review.round}); ${pid} goes to you with its open findings.`, exhausted: true, reviewId: o.review.id, proposal: pid },
      });
    }
    const bar = svc.config().plan_review.min_confidence;
    const note =
      o.review?.belowBar && o.review.confidence !== null
        ? ` — plan review: ${o.review.confidence}%, below the ${bar}% bar`
        : o.audit?.kind === 'plan_review_skipped'
          ? ' (plan review skipped)'
          : o.exhausted
            ? ' — reviewer still requested changes'
            : o.review
              ? ' (plan review approved)'
              : '';
    svc.setStatusLine(rid, `Plan + ${drafts} task${drafts === 1 ? '' : 's'} drafted${note}`);
    this.emitBoard(svc.id, [rid, pid]);
    return true;
  }

  /** The open findings of the last plan review of a round (the clarifier's recap after a reject, R12-7). */
  private lastReviewFindings(projectId: string, rid: string, planningRound: number): string | null {
    const last = this.o.store.planReviews(projectId, rid, planningRound).at(-1);
    if (!last || !last.findings.length) return null;
    return [
      `Review ${last.round} (${last.verdict === 'approve' ? 'approved' : 'changes requested'}): ${last.summary}`,
      ...last.findings.map((f) => `- [${f.severity}${f.area ? ` · ${f.area}` : ''}]${f.target ? ` ${f.target}:` : ''} ${f.text}`),
    ].join('\n');
  }

  /** The plan review an action may act on (reviewing or revising, being planned). */
  private assertPlanReview(svc: ProjectService, rid: string, states: ('reviewing' | 'revising')[]): void {
    const req = svc.getRequest(rid);
    const role = this.requestRoleFor(svc, req);
    const st = this.o.store.requestRound(svc.id, rid).planState;
    if (!role || role === 'clarifier' || !(states as string[]).includes(st)) {
      throw new ServiceError(`${rid} has no plan ${states.includes('reviewing') ? 'under review' : 'being revised'} (${req.frontmatter.status}, ${st}).`, 'invalid_state', 409);
    }
  }

  /** R12-11 "Retry plan review" (also "Retry review" after a failed revision): a fresh reviewer. */
  async retryPlanReview(projectId: string, rid: string): Promise<void> {
    const svc = this.o.registry.get(projectId);
    this.assertPlanReview(svc, rid, ['reviewing', 'revising']);
    await this.withPlanOp(projectId, rid, async () => {
      const before = this.planKeyOf(svc, rid);
      const recorded = this.liveReviewVerdict(projectId, rid);
      await this.stop(projectId, rid);
      const now = this.planKeyOf(svc, rid);
      if (!before || !now || !samePlanKey(before, now)) throw new ServiceError(`${rid} changed meanwhile; nothing was retried.`, 'state_changed', 409);
      svc.clearNeedsYou(rid, 'error');
      // review #4: a verdict the stopped reviewer already recorded is applied, not thrown away
      if (recorded) return this.applyPlanVerdictDeferred(svc, rid, recorded);
      const rr = this.o.store.requestRound(projectId, rid);
      if (rr.planState === 'revising') this.o.store.setPlanState(projectId, rid, { planState: 'reviewing', finishedRevision: rr.revision });
      this.startPlanReview(svc, rid);
    });
  }

  /** Review #3: one plan review action per request at a time (concurrent calls → 409 busy). */
  private planOps = new Set<string>();
  private async withPlanOp<T>(projectId: string, rid: string, fn: () => Promise<T>): Promise<T> {
    const k = key(projectId, rid);
    if (this.planOps.has(k)) throw new ServiceError(`Another plan review action on ${rid} is in progress.`, 'busy', 409);
    this.planOps.add(k);
    try {
      return await fn();
    } finally {
      this.planOps.delete(k);
    }
  }

  /** Review #4: the verdict a live (current) plan reviewer already recorded, if any. */
  private liveReviewVerdict(projectId: string, rid: string): ReviewRow | undefined {
    const l = this.live.get(key(projectId, rid));
    return l && this.current(l) && l.role === 'reviewer' ? this.o.store.reviewForSession(l.sessionId) : undefined;
  }

  /**
   * R12-7 "Skip plan review" / R12-3 "Propose last plan" (user): stop any reviewer or revision and
   * fire a system `propose` with the plan as it is; the conversation logs the audit message.
   */
  async proposePlanNow(projectId: string, rid: string, how: 'skip' | 'last'): Promise<{ proposal: string | null }> {
    const svc = this.o.registry.get(projectId);
    this.assertPlanReview(svc, rid, ['reviewing', 'revising']);
    return this.withPlanOp(projectId, rid, async () => {
      const before = this.planKeyOf(svc, rid);
      await this.stop(projectId, rid);
      // review #3: re-check after the await — cancelled, proposed or revised meanwhile → nothing
      const now = this.planKeyOf(svc, rid);
      if (!before || !now || !samePlanKey(before, now)) throw new ServiceError(`${rid} changed meanwhile; nothing was proposed.`, 'state_changed', 409);
      svc.clearNeedsYou(rid, 'error');
      const last = this.o.store.currentPlanReviews(projectId, rid).at(-1) ?? null;
      const ok = this.proposeFromStaged(svc, rid, {
        review: last,
        expect: now,
        exhausted: how === 'last' && !!last && last.verdict !== 'approve',
        audit:
          how === 'skip'
            ? { kind: 'plan_review_skipped', text: 'Plan review skipped by the user' }
            : { kind: 'last_plan_proposed', text: 'The current plan was proposed by the user (the revision did not finish)' },
      });
      return { proposal: ok ? svc.getRequest(rid).frontmatter.proposal : null };
    });
  }

  /** R12-7: the user's Stop on a request — a stopped plan review asks for Retry / Skip plan review. */
  async stopRequest(projectId: string, rid: string): Promise<void> {
    const svc = this.o.registry.get(projectId);
    const k = key(projectId, rid);
    const wasActive = this.live.has(k) || this.starting.has(k) || this.o.store.queue().some((q) => q.projectId === projectId && q.entityId === rid);
    // M14 (§5.3): Stop while verifying stops the run (Retry verification / Mark done)
    if (svc.getRequest(rid).frontmatter.status === 'verifying' && (await this.stopVerification(svc, rid))) return;
    const recorded = this.liveReviewVerdict(projectId, rid);
    await this.stop(projectId, rid);
    if (!wasActive) return;
    // review #4: the reviewer had already recorded its verdict — apply it (not an orphaned review)
    if (recorded) return this.applyPlanVerdictDeferred(svc, rid, recorded);
    const retry = this.requestRetryKind(svc, rid);
    if (retry === 'plan_review') {
      svc.appendMessage({ entityId: rid, role: 'system', kind: 'error', content: { text: 'Plan review stopped. Retry it, or skip it and look at the plan yourself.', retry: 'plan_review' } });
      svc.raiseNeedsYou(rid, 'error', 'Plan review stopped');
      svc.setStatusLine(rid, 'Plan review stopped');
    } else if (retry === 'plan_revision') {
      svc.appendMessage({ entityId: rid, role: 'system', kind: 'error', content: { text: 'Plan revision stopped. Propose the current plan, or review it again.', retry: 'plan_revision' } });
      svc.raiseNeedsYou(rid, 'error', 'Plan revision stopped');
      svc.setStatusLine(rid, 'Plan revision stopped');
    }
  }

  /** R12-11: what the proposal dock / request detail shows about a request's plan reviews. */
  planReviewState(projectId: string, rid: string) {
    const svc = this.o.registry.get(projectId);
    const rr = this.o.store.requestRound(projectId, rid);
    const l = this.live.get(key(projectId, rid));
    return {
      rounds: this.planReviewRounds(svc),
      planningRound: rr.round,
      planState: rr.planState,
      revision: rr.revision,
      used: this.o.store.planReviewsUsed(projectId, rid, rr.round, rr.planEpoch),
      running: !!l && this.current(l) && l.role === 'reviewer',
      reviews: this.o.store.planReviews(projectId, rid),
    };
  }

  // ------------------------------------------------------------------ M6: AI review rounds (A1, R6-1, R6-2)

  /** Queue the next review round of a task in ai_review_* (kind `review`, a fresh reviewer). */
  private startReviewRound(svc: ProjectService, taskId: string): void {
    const t = svc.getTask(taskId).frontmatter;
    const stage = t.status === 'ai_review_plan' ? 'plan' : 'changes';
    const used = this.o.store.reviewRoundsUsed(svc.id, taskId, stage);
    if (used >= t.review_rounds) {
      // review fix #4: no round left (e.g. a revision after the last verdict) → the user's stop point
      const after = this.o.store.reviewResetAfter(svc.id, taskId, stage);
      const last = [...this.o.store.reviewsFor(svc.id, taskId)].reverse().find((r) => r.stage === stage && r.id > after) ?? null;
      this.completeRounds(svc, taskId, stage, last);
      return;
    }
    svc.setStatusLine(taskId, `AI review round ${used + 1} of ${t.review_rounds}…`);
    this.enqueue(svc.id, taskId, 'reviewer', 'review');
  }

  /** R6-1: a paused round continues — with a fresh reviewer, or the implementer's revision turn. */
  private resumeRound(projectId: string, taskId: string): void {
    const { store } = this.o;
    const latest = store.latestSessionFor(projectId, taskId);
    let reviewerNext = true;
    if (latest?.role === 'implementer') {
      // the implementer's last turn failed or was cut off (or, at the plan stage, produced no new
      // plan — R6-2) → it runs again; else the reviewer
      const turns = store.turnsForSession(latest.id);
      const last = turns[turns.length - 1];
      reviewerNext = !!last && last.status === 'done';
      if (reviewerNext && this.o.registry.get(projectId).getTask(taskId).frontmatter.status === 'ai_review_plan') {
        reviewerNext = store.messagesFor(projectId, taskId).some((m) => m.kind === 'plan' && m.turnId === last!.id);
      }
    } else if (latest?.role === 'reviewer' && store.reviewForSession(latest.id)) {
      // the verdict was applied: the implementer revision is what is missing
      reviewerNext = false;
    }
    if (reviewerNext) this.enqueue(projectId, taskId, 'reviewer', 'review');
    else this.enqueue(projectId, taskId, 'implementer', 'restart');
  }

  /** A1 step 1: launch a fresh reviewer session for the task's current round. */
  private async launchReviewer(entry: QueueEntry): Promise<void> {
    const { projectId, entityId } = entry;
    const k = key(projectId, entityId);
    const svc = this.o.registry.get(projectId);
    const { store } = this.o;
    const task = svc.getTask(entityId);
    const status = task.frontmatter.status;
    if (status !== 'ai_review_plan' && status !== 'ai_review_changes') return; // the round is over
    const stage = status === 'ai_review_plan' ? 'plan' : 'changes';
    const { cwd } = this.o.workdir || this.o.worktrees ? await this.workdirFor(svc, entityId) : { cwd: this.scratchDir(projectId, entityId) };
    // the changes under review: <merge target>...HEAD (R6-10: a subtask against its lead's tip)
    let diffStat = '';
    let files: string[] = [];
    let range: string | undefined;
    const wm = this.o.worktrees;
    if (stage === 'changes' && wm && !this.o.workdir) {
      try {
        const target = svc.mergeTarget(task.frontmatter);
        const tip = await wm.revParse(cwd, target);
        if (tip) {
          range = `${target}...HEAD`;
          files = await wm.diffNames(cwd, `${tip}...HEAD`);
          diffStat = await wm.diffStat(cwd, `${tip}...HEAD`);
        }
      } catch {
        /* no diff available */
      }
    }
    if (this.cancelled.has(k) || this.closed) return;
    if (svc.repo.readTask(entityId)?.frontmatter.status !== status) return;
    const used = store.reviewRoundsUsed(projectId, entityId, stage);
    const prevReview = [...store.reviewsFor(projectId, entityId)].reverse().find((r) => r.stage === stage && r.id > store.reviewResetAfter(projectId, entityId, stage));
    const prompt = reviewerPrompt({
      taskId: entityId,
      title: task.frontmatter.title,
      description: getSection(task.sections, 'Description') ?? '',
      acceptance: getSection(task.sections, 'Acceptance criteria') ?? '',
      stage,
      round: used + 1,
      rounds: task.frontmatter.review_rounds,
      plan: getSection(task.sections, 'Plan') ?? '',
      specRefs: task.frontmatter.spec_refs,
      diffStat,
      files,
      range,
      implementerSummary: this.lastSummary(projectId, entityId),
      previous: prevReview ? { round: prevReview.round, verdict: prevReview.verdict, summary: prevReview.summary } : null,
      minConfidence: svc.config().plan_review.min_confidence,
      // M15 (§5.2): the task's contract and the ExitPlanMode lint
      contract: stage === 'plan' ? contractText(task.frontmatter) : undefined,
      lint: stage === 'plan' ? svc.planLint(entityId) : null,
    });
    // R14-9: the task plan reviewer keeps the reviewer role's model
    const rm = this.launchModel(svc, entityId, 'reviewer', { resume: false });
    // A1: fresh every round; the held user messages are not shown to the reviewer
    const session = store.createSession({ projectId, entityId, requestId: task.frontmatter.parent, role: 'reviewer', cwd, mode: 'edit', ...this.sessionModelCols(rm) });
    svc.appendMessage({
      entityId,
      sessionId: session.id,
      role: 'system',
      kind: 'status',
      content: { text: `AI review round ${used + 1} of ${task.frontmatter.review_rounds} (${stage === 'plan' ? 'plan' : 'changes'}) started.`, reviewRound: { stage, round: used + 1 } },
    });
    const tools = this.toolsFor({ kind: 'session', projectId, sessionId: session.id, entityId, role: 'reviewer', taskId: entityId, requestId: task.frontmatter.parent, round: 0, cwd });
    const opts: StartSessionOptions = {
      role: 'reviewer',
      cwd,
      projectRoot: svc.root,
      prompt,
      appendSystemPrompt: rolePrompt('reviewer', { taskId: entityId, title: task.frontmatter.title, style: this.agentStyle() }),
      mode: 'edit',
      tools,
      model: rm.model,
    };
    this.assertIndependentReview(projectId, entityId, opts); // §0
    const handle = this.o.runner.start(opts);
    const turn = store.startTurn(session.id, null, null, null);
    store.updateSession(session.id, { status: 'running' });
    const l: Live = {
      projectId,
      entityId,
      role: 'reviewer',
      sessionId: session.id,
      handle,
      mode: 'edit',
      turnId: turn.id,
      statusAtTurnStart: status,
      planSeen: false,
      stale: false,
      busy: true,
      held: new Set(),
      cwd,
      commitBefore: null,
      promptMsgIds: [],
      promptPending: new Set(),
      commits: false,
    };
    this.live.set(k, l);
    this.starting.delete(k);
    svc.clearNeedsYou(entityId, 'error');
    svc.setStatusLine(entityId, `AI review round ${used + 1} of ${task.frontmatter.review_rounds}…`);
    this.emitBoard(projectId, [entityId]);
    void this.consume(l);
  }

  /** applyVerdict, replayed when the checkout is back on base. */
  private applyVerdictDeferred(svc: ProjectService, taskId: string, review: ReviewRow): void {
    try {
      this.applyVerdict(svc, taskId, review);
    } catch (e) {
      if (!isDeferrable(e)) throw e;
      svc.defer(`${taskId} review verdict`, () => this.applyVerdict(svc, taskId, review));
    }
  }

  /** A1 steps 3–4 (R6-2): approve or rounds used up → the user's stop point; else a revision turn. */
  private applyVerdict(svc: ProjectService, taskId: string, review: ReviewRow): void {
    const { store } = this.o;
    const t = svc.getTask(taskId).frontmatter;
    const want = review.stage === 'plan' ? 'ai_review_plan' : 'ai_review_changes';
    if (t.status !== want) return; // stopped or moved on meanwhile (R2-3)
    const used = store.reviewRoundsUsed(svc.id, taskId, review.stage as 'plan' | 'changes');
    if (review.verdict === 'approve' || used >= t.review_rounds) {
      this.completeRounds(svc, taskId, review.stage as 'plan' | 'changes', review);
      return;
    }
    // changes requested and rounds left: the task's own session revises
    const lines = [`An AI reviewer requested changes (round ${review.round} of ${t.review_rounds}): ${review.summary}`];
    for (const f of review.findings) lines.push(`- [${f.severity}]${f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : ''} ${f.text}`);
    lines.push(review.stage === 'plan' ? 'Revise the plan accordingly and submit it again.' : 'Address these findings, then end your turn.');
    if (review.stage === 'plan' && review.belowBar && review.confidence !== null) lines.push(`The reviewer rated the plan ${review.confidence}% (bar ${svc.config().plan_review.min_confidence}%): address what would raise it.`);
    const esc = this.escalationNote(svc, taskId, review);
    if (esc) lines[0] = `${lines[0]} ${esc}`;
    svc.appendMessage({ entityId: taskId, role: 'system', kind: 'text', content: { text: lines.join('\n'), reviewId: review.id }, delivery: 'queued' });
    svc.setStatusLine(taskId, `AI review round ${review.round} of ${t.review_rounds}: changes requested — revising`);
    this.enqueue(svc.id, taskId, 'implementer', 'resume');
  }

  /** A1 step 3: the rounds end (approved, or used up) → ai_review_done and the user's stop point. */
  private completeRounds(svc: ProjectService, taskId: string, stage: 'plan' | 'changes', review: ReviewRow | null): void {
    const { store } = this.o;
    {
      const exhausted = !review || review.verdict !== 'approve';
      const r = svc.taskEvent('system', taskId, { type: 'ai_review_done' });
      if (!r.ok) {
        svc.raiseNeedsYou(taskId, 'error', r.reason);
        return;
      }
      const note = exhausted ? 'Rounds used up — the last review still requested changes' : '';
      if (exhausted) svc.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: `${note}.`, exhausted: true, reviewId: review?.id ?? null } });
      // M14 Addendum B (B-1): Auto confirms a task plan the plan review approved at or above the bar
      if (stage === 'plan' && !exhausted && this.maybeAutoConfirm(svc, taskId, review)) {
        if (store.queuedMessages(svc.id, taskId).some((m) => (m.content as { held?: boolean } | null)?.held === true)) void this.routeQueued(svc.id, taskId).catch(() => undefined);
        return;
      }
      if (stage === 'plan') {
        const below = !!review?.belowBar && review.confidence !== null;
        const bar = svc.config().plan_review.min_confidence;
        const flag = below ? ` Plan review: ${review!.confidence}% — below the ${bar}% bar.` : '';
        svc.setStatusLine(taskId, below ? `Plan ready — ${review!.confidence}%, below the ${bar}% bar — needs your OK` : exhausted ? 'Plan ready — rounds used up, needs your OK' : 'Plan ready (AI approved) — needs your OK');
        svc.raiseNeedsYou(taskId, 'plan', (exhausted ? `${note}. A plan is ready for you to confirm.` : 'A plan is ready for you to confirm (AI review approved).') + flag);
      } else {
        this.finishedFlag(
          svc,
          taskId,
          exhausted ? 'Ready for review — rounds used up' : 'Ready for review (AI approved)',
          exhausted ? `${note}.` : 'Finished work is ready for your review (AI review approved).',
        );
      }
      // R6-1: messages held during the round are delivered now
      if (store.queuedMessages(svc.id, taskId).length) void this.routeQueued(svc.id, taskId).catch(() => undefined);
    }
  }

  /**
   * The task finished into review: raise needs-you `review` — except for a subtask whose lead is
   * still open (R6-11: the card notes "Waiting for lead TASK-x"; the lead is woken instead).
   */
  private finishedFlag(svc: ProjectService, taskId: string, statusLine: string, detail: string): void {
    const t = svc.getTask(taskId).frontmatter;
    if (t.parent_task) {
      const lead = svc.repo.readTask(t.parent_task)?.frontmatter;
      if (lead && lead.status !== 'done' && lead.status !== 'abandoned') {
        svc.setStatusLine(taskId, `Waiting for lead ${lead.id}`);
        return;
      }
    }
    svc.setStatusLine(taskId, statusLine);
    svc.raiseNeedsYou(taskId, 'review', detail);
  }

  /** The Review tab (A2): rounds, configuration, rounds used, and whether a round runs now. */
  reviewState(projectId: string, taskId: string) {
    const svc = this.o.registry.get(projectId);
    const t = svc.getTask(taskId).frontmatter;
    const { store } = this.o;
    const reviews = store.reviewsFor(projectId, taskId);
    const l = this.live.get(key(projectId, taskId));
    const reviewing = !!l && l.role === 'reviewer' && this.current(l);
    const queuedReview = store.queue().some((q) => q.projectId === projectId && q.entityId === taskId && q.kind === 'review');
    const stage = t.status === 'ai_review_plan' ? 'plan' : t.status === 'ai_review_changes' ? 'changes' : null;
    const usedOf = (s: 'plan' | 'changes') => store.reviewRoundsUsed(projectId, taskId, s);
    const lastByStage = (s: 'plan' | 'changes') => [...reviews].reverse().find((r) => r.stage === s);
    const exhausted = (s: 'plan' | 'changes') => {
      const last = lastByStage(s);
      return !!last && last.verdict === 'changes_requested' && usedOf(s) >= t.review_rounds && t.review_rounds > 0;
    };
    return {
      config: { rounds: t.review_rounds, at: t.review_at },
      used: { plan: usedOf('plan'), changes: usedOf('changes') },
      exhausted: { plan: exhausted('plan'), changes: exhausted('changes') },
      running: stage && (reviewing || queuedReview) ? { stage, round: usedOf(stage) + 1, live: reviewing } : null,
      reviews,
    };
  }

  // ------------------------------------------------------------------ M7: subtasks and Lead mode (B1, R6-5 … R6-11)

  /** R6-5: at a lead's turn end, open subtasks are waited on; true = the lead stays (no exit). */
  private leadWaits(svc: ProjectService, taskId: string): boolean {
    const t = svc.getTask(taskId).frontmatter;
    const open = svc.repo
      .listTasks()
      .map((x) => x.frontmatter)
      .filter((x) => x.parent_task === taskId && x.status !== 'done' && x.status !== 'abandoned');
    if (!open.length) return false;
    const running = open.filter((x) => x.status !== 'review');
    if (running.length) {
      for (const s of running) this.o.store.addWait(svc.id, taskId, s.id);
      svc.setStatusLine(taskId, `Waiting on ${running.map((s) => s.id).join(', ')}`);
      svc.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: `Waiting on subtasks: ${running.map((s) => s.id).join(', ')}.`, waiting: running.map((s) => s.id) } });
      return true;
    }
    // every open subtask finished but is not merged: the lead cannot finish (R6-6)
    const msg = `${t.id} ended its turn with ${open.length} finished subtask${open.length === 1 ? '' : 's'} not merged (${open.map((s) => s.id).join(', ')}). Reply to let it merge them, or abandon them.`;
    svc.appendMessage({ entityId: taskId, role: 'system', kind: 'error', content: { text: msg } });
    svc.raiseNeedsYou(taskId, 'error', msg);
    svc.setStatusLine(taskId, `Subtasks waiting to be merged: ${open.map((s) => s.id).join(', ')}`);
    return true;
  }

  /** Task events: lead wake-ups (R6-5) and auto pickup on newly planned work (R6-12). */
  private onTaskEvent(projectId: string, taskId: string, event: TaskEvent, _actor: Actor, res: { from: TaskStatus; to: TaskStatus }): void {
    queueMicrotask(() => {
      if (this.closed) return;
      void (async () => {
        try {
          const svc = this.o.registry.get(projectId);
          const t = svc.repo.readTask(taskId)?.frontmatter;
          if (t?.parent_task && res.from !== res.to && (res.to === 'review' || res.to === 'done' || res.to === 'abandoned')) {
            await this.wakeLead(svc, t.parent_task, taskId, res.to, event.type === 'merged');
          }
          // review fix #6: the user stopped a subtask its lead waits on → tell the lead and the user
          if (t?.parent_task && event.type === 'stop' && _actor === 'user' && this.o.store.waitersOn(projectId, taskId).includes(t.parent_task)) {
            const leadId = t.parent_task;
            const msg = `${taskId} was stopped; restart it or abandon it.`;
            svc.appendMessage({ entityId: leadId, role: 'system', kind: 'text', content: { text: `For your information: subtask ${msg} Keep waiting.`, info: taskId, reason: 'stopped' }, delivery: 'queued' });
            svc.raiseNeedsYou(leadId, 'error', msg);
          }
          // a lead that ends: nobody waits for its subtasks any more
          if (t?.lead && (res.to === 'done' || res.to === 'abandoned')) this.o.store.deleteWaitsOf(projectId, taskId);
          // M14 (§5.1, R14-7): the request is verifying → start a run; left verifying → supersede it
          if (t) this.syncVerification(svc, t.parent);
        } catch (e) {
          process.stderr.write(`specboard: task event follow-up failed: ${e instanceof Error ? e.message : String(e)}\n`);
        }
        void this.pump();
      })();
    });
  }

  /**
   * R6-5: a subtask reached review/done/abandoned → its lead is woken (de-duplicated): a live lead
   * gets it at its turn end (D-30), a waiting lead is resumed, a stopped lead finds it queued (R6-11).
   */
  private async wakeLead(svc: ProjectService, leadId: string, subId: string, to: TaskStatus, mergedByLead: boolean): Promise<void> {
    const { store } = this.o;
    const lead = svc.repo.readTask(leadId)?.frontmatter;
    if (!lead || lead.status === 'done' || lead.status === 'abandoned') return;
    const waited = store.waitersOn(svc.id, subId).includes(leadId);
    store.deleteWait(svc.id, leadId, subId);
    if (mergedByLead) return; // merge_subtask already told the lead
    const isLive = () => {
      const l = this.live.get(key(svc.id, leadId));
      return !!l && this.current(l) && l.role === 'implementer';
    };
    if (!waited && !isLive() && to === 'done') return;
    // review fix #3: the (async) report first; liveness is read only after it, right before routing
    const report = to === 'review' ? await this.subtaskReport(svc.id, subId).catch(() => '') : '';
    const dup = store.queuedMessages(svc.id, leadId).some((m) => {
      const c = m.content as { wake?: string; to?: string };
      return c.wake === subId && c.to === to;
    });
    if (dup) return;
    const head =
      to === 'review'
        ? `Subtask ${subId} finished and waits for you to review and merge it (merge_subtask).`
        : to === 'done'
          ? `Subtask ${subId} was merged into your branch.`
          : `Subtask ${subId} was abandoned.`;
    svc.appendMessage({ entityId: leadId, role: 'system', kind: 'text', content: { text: [head, report].filter(Boolean).join('\n\n'), wake: subId, to }, delivery: 'queued' });
    this.routeWake(svc, leadId);
  }

  /** Resume a waiting lead that has queued wake-ups (not live, not starting, nothing open for the user). */
  private routeWake(svc: ProjectService, leadId: string): void {
    const k = key(svc.id, leadId);
    const l = this.live.get(k);
    if (l && this.current(l)) return; // delivered at its turn end (D-30)
    if (this.starting.has(k)) return; // the launch (or its turn end) picks the message up
    const lead = svc.repo.readTask(leadId)?.frontmatter;
    if (lead?.status !== 'in_progress') return; // stopped (planned) etc.: delivered with the next launch (R6-11)
    // review fix #7: a lead waiting on the user (error / question) is not resumed; the wake stays queued
    if (this.o.store.openNeedsYou(svc.id).some((n) => n.entityId === leadId && (n.reason === 'error' || n.reason === 'question'))) return;
    this.enqueue(svc.id, leadId, 'implementer', 'resume');
  }

  /** R6-5: a subtask's error/question is reported to its lead (informational, no wake). */
  private onNeedsYou(projectId: string, entityId: string, reason: NeedsYouReason, detail: string): void {
    if (reason !== 'error' && reason !== 'question') return;
    if (!entityId.startsWith('TASK-')) return;
    queueMicrotask(() => {
      try {
        const svc = this.o.registry.get(projectId);
        const t = svc.repo.readTask(entityId)?.frontmatter;
        if (!t?.parent_task) return;
        const lead = svc.repo.readTask(t.parent_task)?.frontmatter;
        if (!lead || lead.status === 'done' || lead.status === 'abandoned') return;
        const dup = this.o.store.queuedMessages(projectId, lead.id).some((m) => {
          const c = m.content as { info?: string; reason?: string };
          return c.info === entityId && c.reason === reason;
        });
        if (dup) return;
        const what = reason === 'error' ? 'hit an error' : 'asked the user a question';
        svc.appendMessage({
          entityId: lead.id,
          role: 'system',
          kind: 'text',
          content: { text: `For your information: subtask ${entityId} ${what}${detail ? ` (${detail})` : ''}. The user handles it; keep waiting.`, info: entityId, reason },
          delivery: 'queued',
        });
      } catch {
        /* project gone */
      }
    });
  }

  /** R6-8/R6-10: snapshot-commit the lead's worktree; returns HEAD (null outside git). */
  private async checkpointLead(c: SessionCaller): Promise<string | null> {
    const wm = this.o.worktrees;
    if (!wm || !c.taskId || !c.cwd || this.o.workdir) return null;
    const svc = this.o.registry.get(c.projectId);
    if (!(await wm.repoInfo(svc.root))) return null;
    if (await wm.mergeInProgress(c.cwd)) throw new ServiceError('A subtask merge is still in progress in your worktree; resolve it and end your turn first.', 'merge_in_progress');
    await wm.commitTurn(svc, c.taskId, c.cwd, 'checkpoint for subtasks', {});
    return wm.head(c.cwd);
  }

  /** R6-10: the subtask branch is created at the checkpoint sha right away. */
  private async forkBranch(projectId: string, subId: string, sha: string): Promise<void> {
    const wm = this.o.worktrees;
    if (!wm) return;
    const svc = this.o.registry.get(projectId);
    const t = svc.getTask(subId).frontmatter;
    const branch = t.branch ?? branchName(subId, t.title);
    await wm.createBranchAt(svc, branch, sha);
    if (!t.branch) svc.setTaskBranch(subId, branch);
  }

  /** Completion summary, branch and diff stat of a subtask (wait_todo / wake-ups). */
  async subtaskReport(projectId: string, subId: string): Promise<string> {
    const svc = this.o.registry.get(projectId);
    const t = svc.getTask(subId).frontmatter;
    const summary = getSection(svc.getTask(subId).sections, 'Completion summary')?.trim() || this.lastSummary(projectId, subId) || '(no summary)';
    const lines = [`${subId} [${t.status}] ${t.title}`, `Summary: ${summary}`];
    if (t.branch) lines.push(`Branch: ${t.branch}`);
    const wm = this.o.worktrees;
    if (wm && t.branch && t.parent_task && t.status !== 'abandoned') {
      try {
        const lead = svc.repo.readTask(t.parent_task)?.frontmatter;
        if (lead?.branch && (await wm.repoInfo(svc.root))) {
          const stat = await wm.diffStat(svc.root, `${lead.branch}...${t.branch}`);
          if (stat) lines.push(`Diff stat (${lead.branch}...${t.branch}):\n${stat}`);
        }
      } catch {
        /* no diff */
      }
    }
    return lines.join('\n');
  }

  /** R6-8: merge a finished subtask into the lead's worktree (merge_subtask). */
  private async mergeSubtask(c: SessionCaller, subId: string): Promise<{ text: string; isError?: boolean }> {
    const wm = this.o.worktrees;
    const svc = this.o.registry.get(c.projectId);
    const leadId = c.taskId!;
    if (!wm || !c.cwd || this.o.workdir || !(await wm.repoInfo(svc.root))) return { text: 'Merging subtasks needs a git repository.', isError: true };
    const sub = svc.getTask(subId).frontmatter;
    const lead = svc.getTask(leadId).frontmatter;
    if (!sub.branch || !lead.branch) return { text: `${subId} has no branch to merge.`, isError: true };
    if (await wm.mergeInProgress(c.cwd)) return { text: 'A merge is already in progress in your worktree (unresolved). Resolve it and end your turn before merging another subtask.', isError: true };
    const leadTip = await wm.revParse(c.cwd, 'HEAD');
    const subTip = await wm.revParse(c.cwd, sub.branch);
    if (!leadTip || !subTip) return { text: `Could not resolve the branches of ${leadId} and ${subId}.`, isError: true };
    // merge-block (R6-10: three-dot against the lead's tip)
    const prefix = (await wm.repoInfo(svc.root))?.prefix ?? '';
    const names = await wm.diffNames(c.cwd, `${leadTip}...${subTip}`);
    const low = (s: string) => s.toLowerCase();
    const blocked = names.filter((n) => low(n).startsWith(low(`${prefix}spec/`)) || low(n).startsWith(low(`${prefix}board/`)));
    if (blocked.length) {
      return { text: `Merge blocked: ${subId} changes ${blocked.slice(0, 5).join(', ')}${blocked.length > 5 ? ', …' : ''} (spec/ and board/ are changed only through Specboard). Ask the subtask to revert those files with message_todo.`, isError: true };
    }
    // R6-8: checkpoint-commit the lead's work first
    await wm.commitTurn(svc, leadId, c.cwd, 'checkpoint for subtasks', {});
    const turn = this.o.store.runningTurn(c.sessionId);
    this.o.store.addSubtaskMerge({ projectId: c.projectId, leadTask: leadId, subtask: subId, kind: 'checkpoint', mergeSha: await wm.head(c.cwd), turnId: turn?.id ?? null });
    const res = await wm.mergeBranch(c.cwd, sub.branch, `${leadId}: merge ${subId} (${sub.title})`);
    if (!res.ok) {
      if (!res.conflicts.length) return { text: `The merge of ${subId} failed: ${res.error ?? 'unknown git error'}`, isError: true };
      this.o.store.addSubtaskMerge({ projectId: c.projectId, leadTask: leadId, subtask: subId, kind: 'merge', mergeSha: null, turnId: turn?.id ?? null, conflictPaths: res.conflicts });
      return {
        text: `Merging ${subId} into ${lead.branch} hit conflicts in:\n${res.conflicts.map((f) => `- ${f}`).join('\n')}\nThe merge is in progress in your worktree. Resolve every conflict by editing these files (remove all conflict markers). Specboard concludes the merge when your turn ends; ${subId} is marked merged then.`,
      };
    }
    // R6-8: merged fires only after verifying the subtask tip is in the lead's HEAD
    if (!(await wm.isAncestor(c.cwd, subTip, res.head))) return { text: `The merge commit does not contain ${subId}'s branch tip; nothing was marked merged.`, isError: true };
    this.o.store.addSubtaskMerge({ projectId: c.projectId, leadTask: leadId, subtask: subId, kind: 'merge', mergeSha: res.head, turnId: turn?.id ?? null });
    const done = await this.finishSubtaskMerge(svc, leadId, subId);
    if (!done.ok) return { text: `Merged the branch, but ${subId} could not be marked merged: ${done.reason}`, isError: true };
    return { text: `Merged ${subId} into ${lead.branch} (${res.head.slice(0, 10)}). ${subId} is done.` };
  }

  /** Fire `merged` (agent, callerTaskId = lead, into = lead branch — D-7) and remove the subtask worktree (branch kept). */
  private async finishSubtaskMerge(svc: ProjectService, leadId: string, subId: string): Promise<{ ok: boolean; reason?: string }> {
    const lead = svc.getTask(leadId).frontmatter;
    const ev = () => svc.taskEvent('agent', subId, { type: 'merged', into: lead.branch ?? '' }, leadId);
    const after = async () => {
      svc.clearNeedsYou(subId);
      await this.stop(svc.id, subId).catch(() => undefined);
      svc.setStatusLine(subId, `Merged into ${lead.id}`);
      if (this.o.worktrees) await this.o.worktrees.removeWorktree(svc, subId, { deleteBranch: false }).catch(() => undefined);
    };
    let r;
    try {
      r = ev();
    } catch (e) {
      if (!isDeferrable(e)) throw e;
      // review fix #8: the post-merge work runs with the deferred event, back on base
      svc.defer(`${subId} merged`, () => {
        const d = ev();
        if (d.ok) void after();
      });
      return { ok: true };
    }
    if (!r.ok) return { ok: false, reason: r.reason };
    await after();
    return { ok: true };
  }

  /** R6-8: after the lead's turn commit, conflicted merges that are now concluded are marked merged. */
  private async concludePendingMerges(l: Live): Promise<void> {
    const wm = this.o.worktrees;
    if (!wm) return;
    const { store } = this.o;
    const rows = store.subtaskMerges(l.projectId, l.entityId);
    const base = rows.filter((m) => m.kind === 'base' && !m.mergeSha);
    const pending = rows.filter((m) => m.kind === 'merge' && !m.mergeSha);
    if (!pending.length && !base.length) return;
    const svc = this.o.registry.get(l.projectId);
    if (await wm.mergeInProgress(l.cwd)) return; // still unresolved (the commit refused)
    const head = await wm.head(l.cwd);
    // M9 (A2.4): a "Resolve with agent" merge of the target was concluded by this turn's commit
    for (const m of base) {
      if (head) store.completeSubtaskMerge(m.id, head, null);
      svc.appendMessage({ entityId: l.entityId, role: 'system', kind: 'status', content: { text: `The merge of ${m.subtask} into this branch is concluded; try Merge again.` } });
    }
    for (const m of pending) {
      const sub = svc.repo.readTask(m.subtask)?.frontmatter;
      const tip = sub?.branch ? await wm.revParse(l.cwd, sub.branch) : null;
      if (!sub || !tip || !head || !(await wm.isAncestor(l.cwd, tip, head))) {
        store.deleteSubtaskMerge(m.id);
        svc.appendMessage({ entityId: l.entityId, role: 'system', kind: 'status', content: { text: `The merge of ${m.subtask} was not concluded (its branch is not in ${l.entityId}'s history); it stays unmerged.` } });
        continue;
      }
      store.completeSubtaskMerge(m.id, head, l.turnId);
      if (sub.status === 'review') {
        const r = await this.finishSubtaskMerge(svc, l.entityId, m.subtask);
        svc.appendMessage({ entityId: l.entityId, role: 'system', kind: 'status', content: { text: r.ok ? `Concluded the merge of ${m.subtask}; it is done.` : `Concluded the merge of ${m.subtask}, but it could not be marked merged: ${r.reason}` } });
      }
    }
  }

  /** R6-11: abandoning a lead abandons its open subtasks (the caller confirmed the list). */
  async abandonTask(projectId: string, taskId: string, opts: { confirmSubtasks?: readonly string[] } = {}): Promise<{ abandoned: string[] }> {
    const svc = this.o.registry.get(projectId);
    svc.getTask(taskId);
    const openNow = () =>
      svc.repo
        .listTasks()
        .map((x) => x.frontmatter)
        .filter((x) => x.parent_task === taskId && x.status !== 'done' && x.status !== 'abandoned');
    const refuse = (open: ReturnType<typeof openNow>, changed: boolean) =>
      new ServiceError(
        changed
          ? `${taskId}'s open subtasks changed since you confirmed (${open.map((s) => s.id).join(', ') || 'none'}); confirm again.`
          : `${taskId} has open subtasks: ${open.map((s) => s.id).join(', ')}. Abandoning it abandons them too.`,
        'has_open_subtasks',
        409,
        { subtasks: open.map((s) => ({ id: s.id, title: s.title, status: s.status })) },
      );
    // review fix #5: the confirmation names the exact subtasks the user saw
    const sameSet = (open: ReturnType<typeof openNow>) => {
      const seen = new Set(opts.confirmSubtasks ?? []);
      return open.length === seen.size && open.every((s) => seen.has(s.id));
    };
    let open = openNow();
    if (open.length && !opts.confirmSubtasks) throw refuse(open, false);
    if ((open.length || opts.confirmSubtasks?.length) && !sameSet(open)) throw refuse(open, true);
    // review fix #5: stop the lead first (it cannot create more subtasks meanwhile), then abandon
    await this.stop(projectId, taskId);
    open = openNow();
    if ((open.length || opts.confirmSubtasks?.length) && !sameSet(open)) throw refuse(open, true);
    const r0 = svc.taskEvent('user', taskId, { type: 'abandon' });
    if (!r0.ok) throw new ServiceError(r0.reason, r0.code, 409);
    const abandoned = [taskId];
    svc.clearNeedsYou(taskId);
    for (const s of open) {
      await this.stop(projectId, s.id);
      const r = svc.taskEvent('user', s.id, { type: 'abandon' });
      if (!r.ok) continue;
      abandoned.push(s.id);
      svc.clearNeedsYou(s.id);
    }
    this.o.store.deleteWaitsOf(projectId, taskId);
    return { abandoned };
  }

  // ------------------------------------------------------------------ recovery

  /** D-31: called once at startup before serving. */
  recover(): { interrupted: number; resumed: string[] } {
    this.closed = false; // (re)starting: launches are allowed again
    const { store } = this.o;
    store.markRunningTurnsInterrupted();
    const stuck = store.sessionsWithStatus(['starting', 'running']);
    for (const s of stuck) store.updateSession(s.id, { status: 'interrupted' });
    const resumed: string[] = [];
    const commitFirst: typeof stuck = [];
    for (const s of stuck) {
      if (!s.entityId || s.origin !== 'board') continue;
      try {
        const svc = this.o.registry.get(s.projectId);
        if (s.entityId.startsWith('REQ-')) {
          // R5-3: request sessions resume while the request is still being clarified/planned.
          const r = svc.repo.readRequest(s.entityId);
          const role = r ? this.requestRoleFor(svc, r) : null;
          if (!role) continue;
          if (s.role === 'reviewer') {
            // R12-2 (mirrors R6-1): a recorded verdict is applied; none → a fresh reviewer
            const verdict = store.reviewForSession(s.id);
            if (verdict) {
              store.updateSession(s.id, { status: 'ended' });
              const eid = s.entityId;
              queueMicrotask(() => {
                try {
                  this.applyPlanVerdictDeferred(svc, eid, verdict);
                } catch (e) {
                  process.stderr.write(`specboard: applying the plan review verdict of ${eid} failed: ${e instanceof Error ? e.message : String(e)}
`);
                }
              });
            } else if (role === 'reviewer') {
              svc.appendMessage({ entityId: s.entityId, role: 'system', kind: 'status', content: { text: 'Specboard restarted during the plan review; the reviewer starts again.' } });
              store.enqueue(s.projectId, s.entityId, 'reviewer', 'review', true);
            } else continue;
            resumed.push(s.entityId);
            continue;
          }
          if (role === 'reviewer') {
            // R12-2: the planner finished (finish_planning) but crashed before its turn ended → review
            svc.appendMessage({ entityId: s.entityId, role: 'system', kind: 'status', content: { text: 'Specboard restarted after the plan was submitted; the plan review starts.' } });
            store.enqueue(s.projectId, s.entityId, 'reviewer', 'review', true);
            resumed.push(s.entityId);
            continue;
          }
          svc.appendMessage({ entityId: s.entityId, role: 'system', kind: 'status', content: { text: 'Specboard restarted; resuming this session.' } });
          store.enqueue(s.projectId, s.entityId, role, role === s.role ? 'resume' : role === 'planner' && store.requestRound(s.projectId, s.entityId).planState === 'revising' ? 'resume' : 'request', true);
          resumed.push(s.entityId);
          continue;
        }
        const t = svc.repo.readTask(s.entityId);
        if (!t || !OPEN_RUNNING.includes(t.frontmatter.status)) continue;
        if (s.role === 'reviewer') {
          // R6-1: a round cut off without a verdict re-runs a fresh reviewer; with one, it is applied
          const st = t.frontmatter.status;
          if (st !== 'ai_review_plan' && st !== 'ai_review_changes') continue;
          const verdict = store.reviewForSession(s.id);
          if (verdict) {
            store.updateSession(s.id, { status: 'ended' });
            const eid = s.entityId;
            queueMicrotask(() => {
              try {
                this.applyVerdictDeferred(svc, eid, verdict);
              } catch (e) {
                process.stderr.write(`specboard: applying the review verdict of ${eid} failed: ${e instanceof Error ? e.message : String(e)}\n`);
              }
            });
          } else {
            svc.appendMessage({ entityId: s.entityId, role: 'system', kind: 'status', content: { text: 'Specboard restarted during an AI review round; the reviewer starts again.' } });
            store.enqueue(s.projectId, s.entityId, 'reviewer', 'review', true);
          }
          resumed.push(s.entityId);
          continue;
        }
        svc.appendMessage({ entityId: s.entityId, role: 'system', kind: 'status', content: { text: 'Specboard restarted; resuming this session.' } });
        // Review #13: commit whatever the crashed turn left in its worktree before resuming.
        if (this.o.worktrees && s.entityId.startsWith('TASK-') && fs.existsSync(s.cwd)) commitFirst.push(s);
        else store.enqueue(s.projectId, s.entityId, s.role, 'resume', true);
        resumed.push(s.entityId);
      } catch {
        /* project unregistered */
      }
    }
    if (commitFirst.length) {
      this.recovering = (async () => {
        for (const s of commitFirst) {
          await this.commitDirty(s.projectId, s.entityId!, s.cwd, s.id);
          store.enqueue(s.projectId, s.entityId!, s.role, 'resume', true);
          this.emitBoard(s.projectId, [s.entityId!]);
        }
        await this.pump();
      })();
    }
    // M14 (§16): open verification runs, and Addendum A: a usage-limit pause that expired meanwhile
    this.recoverVerifications();
    this.recoverLimitPause();
    // A task left in 'queued' without a queue row (crash between the start event and enqueue).
    const inQueue = new Set(store.queue().map((q) => key(q.projectId, q.entityId)));
    for (const p of this.o.registry.list()) {
      try {
        const svc = this.o.registry.get(p.id);
        // R12-2: a plan waiting for its review with no reviewer queued or running (restart between
        // finish_planning and the reviewer launch) gets its review; a recorded verdict is applied
        for (const r of svc.repo.listRequests()) {
          const rid = r.frontmatter.id;
          if (inQueue.has(key(p.id, rid)) || resumed.includes(rid) || this.requestRoleFor(svc, r) !== 'reviewer') continue;
          if (store.openNeedsYou(p.id).some((n) => n.entityId === rid && n.reason === 'error')) continue; // the user decides
          const rr = store.requestRound(p.id, rid);
          const latest = store.latestSessionFor(p.id, rid);
          const verdict = latest?.role === 'reviewer' && latest.round === rr.round ? store.reviewForSession(latest.id) : undefined;
          if (verdict && verdict.revision === rr.revision && (verdict.planEpoch ?? 0) === rr.planEpoch) {
            queueMicrotask(() => {
              try {
                this.applyPlanVerdictDeferred(svc, rid, verdict);
              } catch {
                /* reported by the next start */
              }
            });
          } else store.enqueue(p.id, rid, 'reviewer', 'review', true);
          resumed.push(rid);
        }
        for (const t of svc.repo.listTasks()) {
          const tid = t.frontmatter.id;
          if (t.frontmatter.status === 'queued' && !inQueue.has(key(p.id, tid))) store.enqueue(p.id, tid, 'implementer', 'start');
          // R4-10: a running-status task with no session and no queue row is stranded.
          if (OPEN_RUNNING.includes(t.frontmatter.status) && !inQueue.has(key(p.id, tid)) && !store.latestSessionFor(p.id, tid)) {
            if (!store.openNeedsYou(p.id).some((n) => n.entityId === tid && n.reason === 'error')) {
              svc.appendMessage({ entityId: tid, role: 'system', kind: 'error', content: { text: 'Session lost — restart.', retry: 'session' } });
              svc.raiseNeedsYou(tid, 'error', 'Session lost — restart.');
            }
          }
        }
      } catch {
        /* unreadable project */
      }
    }
    void this.pump();
    return { interrupted: stuck.length, resumed };
  }

  /** M14 Addendum F: the agents' prose style, read at every launch. */
  private agentStyle(): 'concise' | 'normal' {
    return this.o.store.getSettings().agent_style === 'normal' ? 'normal' : 'concise';
  }

  // ------------------------------------------------------------------ M14 Addendum B: Auto confirms reviewed task plans

  /**
   * B-1 / B-2: with Auto on and auto.confirm_plans, a task plan the AI plan review approved at or
   * above the bar is confirmed by actor `auto` and implementation continues. Returns whether it did.
   * Waits for the user (false) on: changes requested or below the bar, no review (unless
   * confirm_unreviewed_plans), an open question, a terminal-filed request, Auto off, a limit pause.
   */
  private maybeAutoConfirm(svc: ProjectService, taskId: string, review: ReviewRow | null): boolean {
    try {
      const cfg = svc.config();
      if (!this.o.store.getProject(svc.id)?.autoPickup) return false;
      if (!cfg.auto.confirm_plans) return false;
      if (this.activePause()) return false;
      const t = svc.getTask(taskId);
      if (t.frontmatter.status !== 'awaiting_plan_confirm') return false;
      if (this.o.store.openQuestions(svc.id, taskId).length) return false;
      // B-2: terminal-filed work waits — a terminal request, or a todo / adopted task (terminal todos are created_via 'todo')
      if (t.frontmatter.created_via === 'todo' || t.frontmatter.created_via === 'adopted') return false;
      const req = svc.repo.readRequest(t.frontmatter.parent);
      if (!req || req.frontmatter.created_via === 'terminal') return false;
      // M15 (R15-3): a plan with lint (template incomplete) never auto-confirms
      if (svc.planLint(taskId)) return false;
      const bar = cfg.plan_review.min_confidence;
      if (review) {
        if (review.verdict !== 'approve' || review.belowBar) return false;
        if (bar > 0 && (review.confidence === null || review.confidence < bar)) return false;
      } else if (!cfg.auto.confirm_unreviewed_plans) return false;
      const r = svc.taskEvent('auto', taskId, { type: 'confirm_plan' });
      if (!r.ok) return false;
      const why = review ? `Auto is on and the plan review approved it${review.confidence !== null ? ` (confidence ${review.confidence}%)` : ''}` : 'Auto is on and unreviewed plans are confirmed automatically in this project';
      svc.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: `Plan confirmed automatically — ${why}.`, autoConfirmed: true, reviewId: review?.id ?? null } });
      svc.setStatusLine(taskId, 'Plan confirmed automatically — implementing');
      void this.afterConfirmPlan(svc.id, taskId);
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ M14: models and escalation (§1, §3, §11)

  /**
   * §11: resolve the model of a launch. Author roles apply their escalation level (a pending step is
   * consumed by this launch); a resume always passes an explicit model (R14-2).
   */
  private launchModel(svc: ProjectService, entityId: string, role: string, o: { resume: boolean; prev?: SessionRow; planReview?: boolean }): { res: ResolvedModel; model: string | null; level: number; pending: EscalationRow | null } {
    const { store } = this.o;
    const author = role === 'implementer' || role === 'planner';
    const lv = author ? entityLevel(store, svc, entityId, role) : { level: 0, pending: null as EscalationRow | null };
    const level = lv.pending ? lv.pending.level : lv.level;
    const res = resolveFor(store, svc, { role, entityId, planReview: o.planReview, level });
    let model = res.model;
    if (o.resume) model = resumeModel(model, o.prev?.model ?? null, store.getSettings());
    return { res, model, level, pending: lv.pending };
  }

  private sessionModelCols(m: { res: ResolvedModel; model: string | null; level: number }) {
    return { model: m.model, modelTier: m.res.tier ?? tierOf(m.model), modelSource: m.res.source, escalationLevel: m.level };
  }

  /** §3.2: the launch consumes a pending step (pending → applied); notes go to the conversation. */
  private applyPending(svc: ProjectService, entityId: string, m: { res: ResolvedModel; pending: EscalationRow | null }, sessionId: string): void {
    if (m.pending) {
      this.o.store.setEscalationState(m.pending.id, 'applied', sessionId);
      svc.appendMessage({ entityId, role: 'system', kind: 'status', content: { text: `Running on ${tierLabel(m.pending.toTier)} (escalated from ${tierLabel(m.pending.fromTier)} after a failed turn).`, escalation: { from: m.pending.fromTier, to: m.pending.toTier, reason: m.pending.reason, level: m.pending.level, state: 'applied' } } });
    }
    if (m.res.note) svc.appendMessage({ entityId, role: 'system', kind: 'status', content: { text: m.res.note } });
  }

  /** §3.2: "(now on Opus after 2 change requests)" for a revision whose verdict escalated. */
  private escalationNote(svc: ProjectService, entityId: string, review: ReviewRow): string | null {
    const row = this.o.store.escalations(svc.id, entityId).find((r) => r.reason === 'changes_requested' && r.sessionId === review.sessionId && r.state === 'applied');
    return row ? `(now on ${tierLabel(row.toTier)} ${row.detail ?? ''})`.replace(/\s+\)/, ')') : null;
  }

  // ------------------------------------------------------------------ M14 Addendum A: usage-limit pause

  private limitTimer: NodeJS.Timeout | null = null;

  private nowMs(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** The global pause, or null. */
  activePause() {
    return this.o.store.getLimitPause();
  }

  /** A-2 / A-4 / A-5: whether a queue entry must wait for the pause. */
  private limitBlocks(q: QueueEntry, pause: ReturnType<Store['getLimitPause']>): boolean {
    if (!pause) return false;
    const opus = () => this.entryTier(q) === 'opus';
    if (pause.probeSession) {
      if (pause.probeSession === key(q.projectId, q.entityId)) return false;
      return pause.opusOnly ? opus() : true;
    }
    return pause.opusOnly ? opus() : true;
  }

  /** The tier an entry would launch on (Opus-only windows, A-5). */
  private entryTier(q: QueueEntry): string | null {
    try {
      const svc = this.o.registry.get(q.projectId);
      const role = q.kind === 'verify' ? 'verifier' : q.role;
      const planReview = q.entityId.startsWith('REQ-') && (q.kind === 'review' || q.role === 'reviewer');
      const author = role === 'implementer' || role === 'planner';
      const lv = author ? entityLevel(this.o.store, svc, q.entityId, role) : null;
      const level = lv ? (lv.pending ? lv.pending.level : lv.level) : 0;
      return resolveFor(this.o.store, svc, { role, entityId: q.entityId, planReview, level }).tier;
    } catch {
      return null;
    }
  }

  /**
   * A-1: a rejected window (or an infra rate_limit turn) creates or extends the global pause:
   * resetsAt from the event, else now + 30 min (estimated, re-probed). The weekly Opus window pauses
   * only Opus launches (A-5).
   */
  limitHit(info: Record<string, unknown>, l?: Live): void {
    const ra = info.resetsAt;
    const at = typeof ra === 'number' && ra > 0 ? new Date(ra < 1e12 ? ra * 1000 : ra) : typeof ra === 'string' && Date.parse(ra) ? new Date(ra) : null;
    const window = typeof info.rateLimitType === 'string' ? info.rateLimitType : typeof info.window === 'string' ? info.window : null;
    const opusOnly = !!window && /opus/i.test(window);
    const valid = at && at.getTime() > this.nowMs() - 60_000;
    this.o.store.setLimitPause({ window, opusOnly, resetsAt: (valid ? at! : new Date(this.nowMs() + LIMIT_UNKNOWN_MS)).toISOString(), estimated: !valid });
    this.scheduleLimitResume();
    for (const p of this.o.registry.list()) this.emitBoard(p.id, l && l.projectId === p.id ? [l.entityId] : []);
  }

  /** A-2: the interrupted turn is not an error — the session waits for the limit. */
  private limitWait(l: Live, svc: ProjectService, ev: Extract<AgentEvent, { type: 'turn_end' }>): void {
    const before = this.activePause();
    // A-4: no pause yet, or the probe was limited again without a rejected event of its own: the
    // pause is (re)set to now + 30 min and the probe cleared, so nothing relaunches at once
    if (!before || (before.probeSession === key(l.projectId, l.entityId) && !l.limitHit)) this.limitHit({ errorCode: ev.errorCode ?? 'rate_limit' }, l);
    else if (before.probeSession === key(l.projectId, l.entityId)) this.o.store.setLimitPauseProbe(null);
    this.release(l, 'waiting_limit');
    this.o.store.markLimitWaiting(l.sessionId);
    const p = this.activePause();
    // a re-rejected probe extends the pause (setLimitPause cleared the probe); A-4
    svc.setStatusLine(l.entityId, this.pauseLine(p));
    svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'status', content: { text: `${this.pauseLine(p)}.`, limitPause: true } });
    this.scheduleLimitResume();
  }

  private pauseLine(p: ReturnType<Store['getLimitPause']>): string {
    if (!p) return 'Paused — usage limit';
    const auto = this.o.store.getSettings().limits?.auto_resume !== false && !p.hold;
    const t = new Date(Date.parse(p.resetsAt) + LIMIT_GRACE_MS);
    const hhmm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    return auto ? `Paused — usage limit; resumes at ${hhmm}` : 'Paused — usage limit; waiting for you to resume';
  }

  private scheduleLimitResume(): void {
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = null;
    const p = this.activePause();
    if (!p || this.closed) return;
    const delay = Math.max(0, Date.parse(p.resetsAt) + LIMIT_GRACE_MS - this.nowMs());
    this.limitTimer = setTimeout(() => this.limitResume(false), Math.min(delay, 2 ** 31 - 1));
    this.limitTimer.unref?.();
  }

  /**
   * A-3 / A-4: at resetsAt + 2 min (or "Resume now") the first waiting session resumes as the probe;
   * the others follow when its turn succeeds. With auto_resume off (or held) only the user resumes.
   */
  limitResume(manual: boolean): { resumed: string | null } {
    const { store } = this.o;
    const p = this.activePause();
    if (!p || this.closed) return { resumed: null };
    if (!manual) {
      if (p.hold || store.getSettings().limits?.auto_resume === false) return { resumed: null };
      if (this.nowMs() < Date.parse(p.resetsAt) + LIMIT_GRACE_MS) {
        this.scheduleLimitResume();
        return { resumed: null };
      }
    } else if (p.hold) store.setLimitPauseHold(false);
    // A-4: the first waiting session that can actually be relaunched becomes the probe; sessions
    // with nothing left to run are dropped from the wait and the next one is tried
    for (const s of store.limitWaitingSessions()) {
      const k = key(s.projectId, s.entityId ?? '');
      store.setLimitPauseProbe(k);
      if (!this.requeueWaiting(s)) {
        store.setLimitPauseProbe(null);
        continue;
      }
      this.armProbeFallback(k);
      void this.pump();
      return { resumed: s.entityId };
    }
    store.clearLimitPause();
    this.notifyLimitResumed();
    void this.pump();
    return { resumed: null };
  }

  private probeTimer: NodeJS.Timeout | null = null;
  /** S3: a probe that never ends (never launched, or launched and lost) is given up after 30 min. */
  private armProbeFallback(probe: string): void {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.activePause()?.probeSession !== probe) return;
      this.o.store.setLimitPauseProbe(null);
      this.limitResume(false);
    }, LIMIT_UNKNOWN_MS);
    this.probeTimer.unref?.();
  }

  /**
   * S3: the probe session ended without hitting the limit (an error, a Stop, an abandon, a failed
   * launch): the API answered, so the pause ends and the other waiting sessions resume.
   */
  private probeEnded(projectId: string, entityId: string): void {
    const p = this.activePause();
    if (!p?.probeSession || p.probeSession !== key(projectId, entityId)) return;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    this.o.store.clearLimitPause();
    for (const s of this.o.store.limitWaitingSessions()) this.requeueWaiting(s);
    this.notifyLimitResumed();
    void this.pump();
  }

  /** A-4: the probe's turn succeeded → the pause ends and every other waiting session resumes in order. */
  private limitProbeSucceeded(l: Live): void {
    this.probeEnded(l.projectId, l.entityId);
  }

  private notifyLimitResumed(): void {
    for (const p of this.o.registry.list()) {
      this.emitBoard(p.id, []);
      try {
        this.o.registry.get(p.id);
      } catch {
        /* gone */
      }
    }
    this.o.bus.emit({ type: 'notice', level: 'info', text: 'The usage limit has reset — Specboard resumed work.' } as never);
  }

  /** A-3: re-enqueue one waiting session the way its role continues (same session id and model). */
  private requeueWaiting(s: SessionRow): boolean {
    const { store } = this.o;
    store.updateSession(s.id, { status: 'interrupted' });
    if (!s.entityId) return false;
    // queued, or already picked up by the pump (enqueue pumps synchronously up to the launch)
    const queued = () => this.entityBusy(s.projectId, s.entityId!);
    try {
      const svc = this.o.registry.get(s.projectId);
      const eid = s.entityId;
      if (eid.startsWith('REQ-')) {
        const req = svc.repo.readRequest(eid);
        if (!req) return false;
        if (s.role === 'verifier') {
          if (!store.openVerification(s.projectId, eid) || req.frontmatter.status !== 'verifying') return false;
          svc.setStatusLine(eid, 'Resuming after the usage limit…');
          this.enqueue(s.projectId, eid, 'verifier', 'verify');
          return queued();
        }
        const role = this.requestRoleFor(svc, req);
        if (!role) return false;
        svc.setStatusLine(eid, 'Resuming after the usage limit…');
        if (role === 'reviewer') {
          this.enqueue(s.projectId, eid, 'reviewer', 'review');
          return queued();
        }
        svc.appendMessage({ entityId: eid, role: 'user', kind: 'text', content: { text: LIMIT_RESUME_PROMPT }, delivery: 'queued' });
        this.enqueue(s.projectId, eid, role, 'resume');
        return queued();
      }
      const st = svc.repo.readTask(eid)?.frontmatter.status;
      if (!st || !(OPEN_RUNNING.includes(st) || st === 'awaiting_plan_confirm')) return false; // stopped, abandoned, done meanwhile
      svc.setStatusLine(eid, 'Resuming after the usage limit…');
      if (s.role === 'reviewer') {
        this.resumeRound(s.projectId, eid);
        return queued();
      }
      svc.appendMessage({ entityId: eid, role: 'user', kind: 'text', content: { text: LIMIT_RESUME_PROMPT }, delivery: 'queued' });
      this.enqueue(s.projectId, eid, 'implementer', 'resume');
      return queued();
    } catch {
      return false; /* project gone */
    }
  }

  /** A-3: on start, a pause that expired while the server was down resumes; else its timer is set. */
  private recoverLimitPause(): void {
    const p = this.activePause();
    if (!p) return;
    if (p.probeSession) this.o.store.setLimitPauseProbe(null); // the probe died with the server: probe again
    if (this.nowMs() >= Date.parse(p.resetsAt) + LIMIT_GRACE_MS) queueMicrotask(() => this.limitResume(false));
    else this.scheduleLimitResume();
  }

  /** A-7 "Don't auto-resume" / undo it. */
  holdLimitPause(hold: boolean): void {
    if (!this.activePause()) throw new ServiceError('There is no usage-limit pause.', 'no_pause', 409);
    this.o.store.setLimitPauseHold(hold);
    for (const p of this.o.registry.list()) this.emitBoard(p.id, []);
    if (!hold) this.scheduleLimitResume();
  }

  // ------------------------------------------------------------------ M14: request verification (§5, §11, §16)

  /** running verification command phases (Stop aborts them) */
  private verifyAborts = new Map<string, AbortController>();

  /** R14-7: a request now verifying gets a run; one that left verifying has its open run superseded. */
  syncVerification(svc: ProjectService, rid: string): void {
    const { store } = this.o;
    const req = svc.repo.readRequest(rid);
    if (!req) return;
    const open = store.openVerification(svc.id, rid);
    if (req.frontmatter.status === 'verifying') {
      if (open) return;
      if (store.openNeedsYou(svc.id).some((n) => n.entityId === rid && (n.reason === 'verify' || n.reason === 'error'))) return; // the user decides
      const latest = store.latestVerification(svc.id, rid);
      void latest;
      this.startVerification(svc, rid);
    } else if (open) void this.supersedeVerification(svc, rid).catch(() => undefined);
  }

  /** §5.1: insert a run (queued, or waiting_base when a GitHub merge is missing locally) and enqueue it. */
  startVerification(svc: ProjectService, rid: string): VerificationRow {
    const { store } = this.o;
    const req = svc.getRequest(rid);
    const behind = svc.baseBehind().filter((b) => req.frontmatter.tasks.includes(b.taskId));
    const run = store.insertVerification({ projectId: svc.id, requestId: rid, state: behind.length ? 'waiting_base' : 'queued' });
    const base = svc.config().base_branch;
    if (behind.length) {
      svc.setStatusLine(rid, `${WAIT_PULL_PREFIX} ${base} (${behind.map((b) => b.taskId).join(', ')} merged on GitHub)`);
      svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: `Verification run ${run.run} waits for you to pull ${base}.`, verification: { run: run.run, state: 'waiting_base' } } });
    } else {
      svc.setStatusLine(rid, `Verifying on ${base}…`);
      svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: `Every task is closed: verification run ${run.run} checks the request on ${base}.`, verification: { run: run.run, state: 'queued' } } });
      this.enqueue(svc.id, rid, 'verifier', 'verify');
    }
    this.emitBoard(svc.id, [rid]);
    return run;
  }

  /** §5.1: waiting_base runs re-check after the user pulls (HEAD watch / PR poller → pump). */
  private recheckWaitingBase(): void {
    for (const v of this.o.store.openVerifications()) {
      if (v.state !== 'waiting_base') continue;
      try {
        const svc = this.o.registry.get(v.projectId);
        const req = svc.getRequest(v.requestId);
        if (svc.baseBehind().some((b) => req.frontmatter.tasks.includes(b.taskId))) continue;
        this.o.store.updateVerification(v.id, { state: 'queued' });
        svc.setStatusLine(v.requestId, `Verifying on ${svc.config().base_branch}…`);
        this.o.store.enqueue(v.projectId, v.requestId, 'verifier', 'verify');
        this.emitBoard(v.projectId, [v.requestId]);
      } catch {
        /* project gone */
      }
    }
  }

  /** §5.2: prepare a fresh worktree, run the commands, then a fresh read-only verifier session. */
  private async launchVerifier(entry: QueueEntry): Promise<void> {
    const { projectId, entityId: rid } = entry;
    const { store } = this.o;
    const k = key(projectId, rid);
    const svc = this.o.registry.get(projectId);
    const req = svc.getRequest(rid);
    const run0 = store.openVerification(projectId, rid);
    if (!run0 || req.frontmatter.status !== 'verifying' || run0.state === 'waiting_base') return;
    const runId = run0.id;
    if (run0.attempt > 3) return this.verificationError(svc, rid, runId, 'Verification keeps getting interrupted');
    const abort = new AbortController();
    this.verifyAborts.set(k, abort);
    const stillOpen = () => {
      const v = store.getVerification(runId);
      return !!v && (v.state === 'queued' || v.state === 'preparing' || v.state === 'testing' || v.state === 'reviewing') && !this.cancelled.has(k) && !this.closed && !abort.signal.aborted;
    };
    try {
      let wt = run0.worktree;
      let cwd = wt;
      let base = run0.baseCommit;
      let results: VerifyResult[] | null = run0.state === 'reviewing' ? run0.results : null;
      let notes: string[] = [];
      let attempt = run0.attempt;
      const wm = this.o.worktrees && (await this.o.worktrees.repoInfo(svc.root)) ? this.o.worktrees : null;
      const reuse = !!results && !!wt && (wm ? (await wm.verifyHead(wt)) === base : fs.existsSync(wt!));
      if (reuse && wm) {
        const info = await wm.repoInfo(svc.root);
        cwd = info?.prefix ? path.join(wt!, info.prefix) : wt!;
      }
      if (!reuse) {
        // R14-12 / R14-3: a missing or moved worktree is recreated on a new path (attempt + 1)
        if (wt) attempt = Math.max(attempt, run0.attempt) + (results ? 1 : 0);
        store.updateVerification(runId, { state: 'preparing', attempt });
        svc.setStatusLine(rid, 'Preparing the verification worktree…');
        try {
          if (wm) {
            const r = await wm.addVerifyWorktree(svc, rid, run0.run, attempt, results ? base : null);
            wt = r.path;
            cwd = r.cwd;
            base = r.baseCommit;
          } else {
            wt = cwd = path.join(entityWorkdir(projectId, `${rid}-verify-${run0.run}-${attempt}`, this.o.home));
            fs.mkdirSync(wt, { recursive: true });
            base = svc.gitDir ? (await git.out(svc.root, ['rev-parse', '--verify', `refs/heads/${svc.config().base_branch}^{commit}`]).catch(() => '')).trim() || null : null;
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const tail = e instanceof SetupError && e.tail ? ` — ${e.tail.split('\n').slice(-3).join(' / ')}` : '';
          return this.verificationError(svc, rid, runId, `Verification setup failed: ${msg}${tail}`);
        }
        store.updateVerification(runId, { worktree: wt, baseCommit: base });
        if (!stillOpen()) return void (this.closed ? undefined : this.removeVerifyWorktreeSafe(svc, rid, wt));
        if (!results) {
          const resolved = resolveVerifyCommands(svc.config(), cwd!);
          notes = resolved.notes;
          store.updateVerification(runId, { state: 'testing', commands: resolved.commands });
          for (const n of notes) svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: n } });
          results = [];
          const runner: VerifyCommandRunner =
            this.o.verifyCommand ?? ((o) => (this.o.worktrees ? this.o.worktrees.runVerifyCommand(o.wt, o.cwd, o.argv, o.timeoutS, o.env, o.signal) : Promise.resolve({ exit: 127, timedOut: false, durationMs: 0, outputTail: 'no command runner' })));
          for (const c of resolved.commands) {
            if (!stillOpen()) return void (this.closed ? undefined : this.removeVerifyWorktreeSafe(svc, rid, wt));
            svc.setStatusLine(rid, `Verification: running ${c.cmd}…`);
            const r = await runner({ wt: wt!, cwd: cwd!, argv: commandArgv(c.cmd), timeoutS: svc.config().verify.command_timeout_s, env: sessionEnv({ CI: '1' }), signal: abort.signal });
            results.push({ cmd: c.cmd, source: c.source, exit: r.exit, timedOut: r.timedOut, durationMs: r.durationMs, outputTail: r.outputTail, binding: c.source === 'config' });
            store.updateVerification(runId, { results });
            svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: `\`${c.cmd}\` ${r.timedOut ? 'timed out' : r.exit === 0 ? 'passed' : `failed (exit ${r.exit})`} in ${Math.round(r.durationMs / 1000)} s.`, verification: { run: run0.run, cmd: c.cmd } } });
          }
        }
      }
      if (!stillOpen()) return void (this.closed ? undefined : this.removeVerifyWorktreeSafe(svc, rid, wt));
      store.updateVerification(runId, { state: 'reviewing' });
      const run = store.getVerification(runId)!;
      const fresh = svc.getRequest(rid);
      const criteria = parseCriteria(getSection(fresh.sections, 'Acceptance criteria'));
      const tasks = fresh.frontmatter.tasks.map((t) => svc.repo.readTask(t)).filter((t): t is TaskDoc => !!t && t.frontmatter.status !== 'draft');
      const merges = new Map<string, string>();
      for (const t of tasks) {
        const mr = store.mergeRecord(projectId, t.frontmatter.id);
        const pr = store.getPr(projectId, t.frontmatter.id);
        if (pr?.state === 'merged') merges.set(t.frontmatter.id, `PR #${pr.number}${pr.mergedSha ? ` (${pr.mergedSha.slice(0, 7)})` : ''}`);
        else if (mr) merges.set(t.frontmatter.id, (mr.resultSha ?? mr.mergedSha).slice(0, 10));
      }
      if (entry.recovery) svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: 'Specboard restarted during verification; the verifier starts again.' } });
      const prompt = verifierPrompt({ req: fresh, criteria, tasks, merges, results: run.results ?? [], notes, baseCommit: run.baseCommit, baseBranch: svc.config().base_branch, run: run.run });
      const m = this.launchModel(svc, rid, 'verifier', { resume: false });
      const session = store.createSession({ projectId, entityId: rid, requestId: rid, role: 'verifier', cwd: cwd!, mode: 'edit', ...this.sessionModelCols(m) });
      store.updateVerification(runId, { sessionId: session.id });
      svc.appendMessage({ entityId: rid, sessionId: session.id, role: 'system', kind: 'status', content: { text: `Verifier started · run ${run.run}`, boundary: { role: 'verifier', run: run.run } } });
      const tools = this.toolsFor({ kind: 'session', projectId, sessionId: session.id, entityId: rid, role: 'verifier', taskId: null, requestId: rid, round: 0, cwd: cwd! });
      const opts: StartSessionOptions = {
        role: 'verifier',
        cwd: cwd!,
        projectRoot: svc.root,
        prompt,
        appendSystemPrompt: rolePrompt('verifier', { requestId: rid, title: fresh.frontmatter.title, style: this.agentStyle() }),
        mode: 'edit',
        tools,
        model: m.model,
        verifyCommands: (run.commands ?? []).map((c) => c.cmd),
      };
      // §5.2 step 3 (§0 of M12): the verifier never resumes or forks a session
      if (opts.resumeSessionId || opts.forkSession) throw new ServiceError('Refused to start the verifier: it never resumes or forks a session.', 'not_independent', 409);
      const handle = this.o.runner.start(opts);
      const turn = store.startTurn(session.id, null, null, null);
      store.updateSession(session.id, { status: 'running' });
      const l: Live = {
        projectId,
        entityId: rid,
        role: 'verifier',
        sessionId: session.id,
        handle,
        mode: 'edit',
        turnId: turn.id,
        statusAtTurnStart: null,
        planSeen: false,
        stale: false,
        busy: true,
        held: new Set(),
        cwd: cwd!,
        commitBefore: null,
        promptMsgIds: [],
        promptPending: new Set(),
        commits: false,
        tier: m.res.tier,
      };
      this.live.set(k, l);
      this.starting.delete(k);
      svc.clearNeedsYou(rid, 'error');
      svc.setStatusLine(rid, `Verifying on ${svc.config().base_branch}…`);
      this.emitBoard(projectId, [rid]);
      void this.consume(l);
    } finally {
      this.verifyAborts.delete(k);
    }
  }

  /** The verifier's turn ended: apply its verdict, or report the failure (Retry / Mark done). */
  private verifierTurnEnd(l: Live, svc: ProjectService, ev: Extract<AgentEvent, { type: 'turn_end' }>): void {
    const { store } = this.o;
    this.release(l, ev.isError ? 'error' : 'ended');
    const run = store.verificationForSession(l.sessionId);
    if (!run) return;
    if (run.verdict) return this.applyVerificationDeferred(svc, run.requestId, run.id);
    if (run.state !== 'reviewing') return;
    this.verificationError(svc, run.requestId, run.id, ev.isError ? `Verification failed to run: ${ev.summary || 'the verifier turn failed.'}` : 'The verifier ended without a verdict');
  }

  /** §5.2: error, or no verdict → needs-you error with Retry verification / Mark done anyway. */
  private verificationError(svc: ProjectService, rid: string, runId: number, msg: string): void {
    const v = this.o.store.getVerification(runId);
    this.o.store.updateVerification(runId, { state: 'error', error: msg });
    if (v?.worktree) void this.removeVerifyWorktreeSafe(svc, rid, v.worktree);
    svc.appendMessage({ entityId: rid, role: 'system', kind: 'error', content: { text: msg.endsWith('.') ? msg : `${msg}.`, retry: 'verification', markDone: true } });
    svc.raiseNeedsYou(rid, 'error', msg.slice(0, 500));
    svc.setStatusLine(rid, msg.slice(0, 140));
    this.emitBoard(svc.id, [rid]);
  }

  private applyVerificationDeferred(svc: ProjectService, rid: string, runId: number): void {
    try {
      this.applyVerification(svc, rid, runId);
    } catch (e) {
      if (!isDeferrable(e)) throw e;
      svc.defer(`${rid} verification verdict`, () => this.applyVerification(svc, rid, runId));
    }
  }

  /** §5.2 step 4: pass → done; fail → stays verifying with needs-you `verify` and stored follow-ups. */
  private applyVerification(svc: ProjectService, rid: string, runId: number): void {
    const { store } = this.o;
    const run = store.getVerification(runId);
    if (!run || run.state !== 'reviewing' || !run.verdict) return;
    const req = svc.getRequest(rid);
    if (req.frontmatter.status !== 'verifying') {
      store.updateVerification(runId, { state: 'superseded' });
      if (run.worktree) void this.removeVerifyWorktreeSafe(svc, rid, run.worktree);
      return;
    }
    const at = new Date(this.nowMs()).toISOString();
    const sha = run.baseCommit ? run.baseCommit.slice(0, 7) : '?';
    const base = svc.config().base_branch;
    if (run.verdict === 'pass') {
      const r = svc.recordVerification(rid, { result: 'pass', run: run.run, base_commit: run.baseCommit, at }, 'verification_passed');
      if (r && !r.ok) return this.verificationError(svc, rid, runId, r.reason);
      store.updateVerification(runId, { state: 'passed' });
      const unver = (run.criteria ?? []).filter((c) => c.status === 'unverifiable').length;
      svc.setStatusLine(rid, `Verified on ${base} @${sha}`);
      svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: `Verified on ${base} @${sha}: ${run.summary ?? ''}${unver ? ` (${unver} criteri${unver === 1 ? 'on' : 'a'} unverifiable)` : ''}`, verification: { run: run.run, verdict: 'pass' } } });
      svc.clearNeedsYou(rid, 'verify');
    } else {
      svc.recordVerification(rid, { result: 'fail', run: run.run, base_commit: run.baseCommit, at }, null);
      store.updateVerification(runId, { state: 'failed' });
      const crit = run.criteria ?? [];
      const notMet = crit.filter((c) => c.status === 'not_met').length;
      const failedCmds = (run.results ?? []).filter((r) => r.binding && (r.timedOut || r.exit !== 0)).map((r) => `\`${r.cmd}\` failed`);
      const detail = `Verification failed: ${notMet} of ${crit.length} criteria not met${failedCmds.length ? `, ${failedCmds.join(', ')}` : ''}`;
      svc.setStatusLine(rid, 'Verification failed — needs you');
      svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: `${detail}. ${run.followups?.length ?? 0} follow-up task(s) proposed.`, verification: { run: run.run, verdict: 'fail' } } });
      svc.raiseNeedsYou(rid, 'verify', detail);
    }
    if (run.worktree) void this.removeVerifyWorktreeSafe(svc, rid, run.worktree);
    this.emitBoard(svc.id, [rid]);
  }

  /** §16: a failed removal (a Windows lock) raises needs-you naming the path. */
  private async removeVerifyWorktreeSafe(svc: ProjectService, rid: string, wt: string | null): Promise<void> {
    if (!wt) return;
    try {
      if (this.o.worktrees && (await this.o.worktrees.repoInfo(svc.root))) await this.o.worktrees.removeVerifyWorktree(svc, wt);
      else fs.rmSync(wt, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (e) {
      try {
        const msg = e instanceof Error ? e.message : String(e);
        svc.appendMessage({ entityId: rid, role: 'system', kind: 'error', content: { text: msg, retry: 'verify_cleanup', path: wt } });
        svc.raiseNeedsYou(rid, 'error', msg.slice(0, 500));
      } catch {
        /* project gone */
      }
    }
  }

  /** §5.3: the request left verifying (a task added, cancel) → the open run is superseded. */
  async supersedeVerification(svc: ProjectService, rid: string): Promise<void> {
    const { store } = this.o;
    const run = store.openVerification(svc.id, rid);
    if (!run) return;
    store.updateVerification(run.id, { state: 'superseded' });
    this.verifyAborts.get(key(svc.id, rid))?.abort();
    const l = this.live.get(key(svc.id, rid));
    if (l && l.role === 'verifier') await this.interruptLive(svc.id, rid);
    this.o.store.dequeue(svc.id, rid);
    svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: `Verification run ${run.run} was superseded.`, verification: { run: run.run, state: 'superseded' } } });
    await this.removeVerifyWorktreeSafe(svc, rid, run.worktree);
    this.emitBoard(svc.id, [rid]);
  }

  private assertVerifying(svc: ProjectService, rid: string): RequestDoc {
    const req = svc.getRequest(rid);
    if (req.frontmatter.status !== 'verifying') throw new ServiceError(`${rid} is ${req.frontmatter.status}; it is not being verified.`, 'invalid_state', 409);
    return req;
  }

  /** §5.3 "Re-run verification": a new run (409 unless verifying and no run is open). */
  retryVerification(projectId: string, rid: string): VerificationRow {
    const svc = this.o.registry.get(projectId);
    this.assertVerifying(svc, rid);
    if (this.o.store.openVerification(projectId, rid)) throw new ServiceError(`A verification run of ${rid} is still open.`, 'busy', 409);
    svc.clearNeedsYou(rid, 'verify');
    svc.clearNeedsYou(rid, 'error');
    return this.startVerification(svc, rid);
  }

  /** §5.3 / R14-12 "Mark done anyway…": stops an open run (overridden) and fires the user's override. */
  async overrideVerification(projectId: string, rid: string, reason: string): Promise<void> {
    const svc = this.o.registry.get(projectId);
    const why = String(reason ?? '').trim();
    if (!why) throw new ServiceError('Marking a request done without a passing verification needs a reason.', 'invalid', 400);
    this.assertVerifying(svc, rid);
    const { store } = this.o;
    const open = store.openVerification(projectId, rid);
    if (open) {
      store.updateVerification(open.id, { state: 'overridden', decidedBy: 'user', overrideReason: why });
      this.verifyAborts.get(key(projectId, rid))?.abort();
      await this.stop(projectId, rid);
      void this.removeVerifyWorktreeSafe(svc, rid, open.worktree);
    }
    const latest = store.latestVerification(projectId, rid);
    if (latest && !open) store.updateVerification(latest.id, { state: 'overridden', decidedBy: 'user', overrideReason: why });
    const r = svc.recordVerification(rid, { result: 'overridden', run: latest?.run ?? 0, base_commit: latest?.baseCommit ?? null, at: new Date(this.nowMs()).toISOString(), reason: why }, 'override_verification', 'user');
    if (r && !r.ok) throw new ServiceError(r.reason, r.code, 409);
    svc.clearNeedsYou(rid, 'verify');
    svc.clearNeedsYou(rid, 'error');
    svc.appendMessage({ entityId: rid, role: 'system', kind: 'status', content: { text: `Marked done without a passing verification: ${why}`, audit: 'verification_overridden' } });
    svc.setStatusLine(rid, 'Done (verification overridden)');
    this.emitBoard(projectId, [rid]);
  }

  /**
   * §5.3 / R14-13: create proposed follow-ups as planned, plan-first tasks (created_via verifier,
   * the suggested tier). Idempotent per index (0-based); a second call returns the existing id.
   */
  createFollowups(projectId: string, rid: string, runNo: number, items: { index: number }[]): { created: string[] } {
    const svc = this.o.registry.get(projectId);
    const { store } = this.o;
    const run = store.verificationsFor(projectId, rid).find((v) => v.run === runNo);
    if (!run || !run.followups?.length) throw new ServiceError(`Run ${runNo} of ${rid} has no follow-ups.`, 'not_found', 404);
    if (!Array.isArray(items) || !items.length) throw new ServiceError('items must list follow-up indexes.', 'invalid', 400);
    const followups = run.followups.map((f) => ({ ...f }));
    const created: string[] = [];
    for (const it of items) {
      const i = Number(it?.index);
      const f = followups[i];
      if (!Number.isInteger(i) || !f) throw new ServiceError(`There is no follow-up ${it?.index} in run ${runNo}.`, 'invalid', 400);
      if (f.created_task) {
        created.push(f.created_task);
        continue;
      }
      const st = svc.getRequest(rid).frontmatter.status;
      if (st !== 'verifying' && st !== 'active') throw new ServiceError(`${rid} is ${st}; follow-ups can't be created.`, 'invalid_state', 409);
      const tier = (['haiku', 'sonnet', 'opus'] as const).find((t) => t === f.model) ?? null;
      const doc = svc.createTask('user', {
        request: rid,
        title: f.title,
        description: f.description,
        acceptance: f.acceptance,
        createdVia: 'verifier',
        plan_first: true,
        model: tier,
        model_reason: tier ? f.model_reason : null,
        model_set_by: tier ? 'verifier' : null,
      });
      f.created_task = doc.frontmatter.id;
      created.push(doc.frontmatter.id);
      store.updateVerification(run.id, { followups });
    }
    svc.clearNeedsYou(rid, 'verify');
    this.emitBoard(projectId, [rid, ...created]);
    void this.pump();
    return { created };
  }

  /** §5.3 Stop while verifying: the run stops; needs-you error with Retry verification / Mark done. */
  private async stopVerification(svc: ProjectService, rid: string): Promise<boolean> {
    const run = this.o.store.openVerification(svc.id, rid);
    if (!run) return false;
    this.verifyAborts.get(key(svc.id, rid))?.abort();
    await this.stop(svc.id, rid);
    this.verificationError(svc, rid, run.id, 'Verification stopped');
    return true;
  }

  /** GET …/verification */
  verificationState(projectId: string, rid: string) {
    const svc = this.o.registry.get(projectId);
    return { state: svc.getRequest(rid).frontmatter.status, runs: this.o.store.verificationsFor(projectId, rid) };
  }

  /** §16: open runs after a restart. */
  private recoverVerifications(): void {
    const { store } = this.o;
    for (const v of store.openVerifications()) {
      try {
        const svc = this.o.registry.get(v.projectId);
        const req = svc.repo.readRequest(v.requestId);
        if (!req || req.frontmatter.status !== 'verifying') {
          store.updateVerification(v.id, { state: 'superseded' });
          void this.removeVerifyWorktreeSafe(svc, v.requestId, v.worktree);
          continue;
        }
        if (v.verdict) {
          queueMicrotask(() => {
            try {
              this.applyVerificationDeferred(svc, v.requestId, v.id);
            } catch {
              /* reported later */
            }
          });
          continue;
        }
        if (v.state === 'waiting_base') continue;
        if (v.attempt >= 3) {
          this.verificationError(svc, v.requestId, v.id, 'Verification keeps getting interrupted');
          continue;
        }
        if (v.state === 'reviewing' && v.results) {
          // keep the stored results; launchVerifier reuses the worktree at base_commit or recreates it
          store.updateVerification(v.id, { attempt: v.attempt + 1 });
        } else {
          // R14-3: the old path is never reused or force-removed (the m9 cleanup lists it)
          store.updateVerification(v.id, { state: 'queued', attempt: v.attempt + 1, results: null, worktree: null });
        }
        store.enqueue(v.projectId, v.requestId, 'verifier', 'verify', true);
      } catch {
        /* project gone */
      }
    }
    // a crash between tasks_changed and the insert: verifying with no open run and nobody asked
    for (const p of this.o.registry.list()) {
      try {
        const svc = this.o.registry.get(p.id);
        for (const r of svc.repo.listRequests()) if (r.frontmatter.status === 'verifying') this.syncVerification(svc, r.frontmatter.id);
      } catch {
        /* unreadable */
      }
    }
  }

  /** Startup recovery's async part (review #13: commits before resumes). */
  recovering: Promise<void> = Promise.resolve();

  /** Review #13: commit a task worktree's uncommitted work as " (interrupted)" (git queue), recording commit_after. */
  private async commitDirty(projectId: string, taskId: string, cwd: string, sessionId: string): Promise<void> {
    const wm = this.o.worktrees;
    if (!wm) return;
    try {
      const svc = this.o.registry.get(projectId);
      const turns = this.o.store.turnsForSession(sessionId);
      const t = turns[turns.length - 1];
      const r = await wm.commitTurn(svc, taskId, cwd, t?.summary ?? '', { suffix: ' (interrupted)', turnIdx: t?.idx });
      if (t && r.commit) this.o.store.db.run('UPDATE turns SET commit_after = ? WHERE id = ?', r.commit, t.id);
    } catch (e) {
      process.stderr.write(`specboard: committing the interrupted work of ${taskId} failed: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.limitTimer) clearTimeout(this.limitTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    for (const a of this.verifyAborts.values()) a.abort();
    await this.o.worktrees?.shutdown().catch(() => undefined);
    await this.recovering.catch(() => undefined);
    await Promise.allSettled([...this.launching.keys()]);
    for (const l of [...this.live.values()]) {
      l.stale = true;
      try {
        await l.handle.close();
      } catch {
        /* ignore */
      }
      // Review #13: keep the work of a turn cut off by shutdown in its branch.
      if (l.commits && this.o.worktrees) await this.commitDirty(l.projectId, l.entityId, l.cwd, l.sessionId);
    }
    this.live.clear();
  }

  /** test helper: resolves when no sessions are running or starting and the queue is empty */
  async idle(timeoutMs = 10_000): Promise<void> {
    const t0 = Date.now();
    while (this.runningCount() > 0 || this.o.store.queue().length > 0) {
      if (Date.now() - t0 > timeoutMs) throw new Error('orchestrator did not go idle');
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

/** Review #3: the plan state a plan review action was decided for. */
interface PlanKey {
  round: number;
  revision: number;
  epoch: number;
  state: 'reviewing' | 'revising';
}
function samePlanKey(a: PlanKey, b: PlanKey): boolean {
  return a.round === b.round && a.revision === b.revision && a.epoch === b.epoch && a.state === b.state;
}

function clipText(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function firstLine(s: string): string {
  return (s.split(/\r?\n/).find((x) => x.trim()) ?? '').trim().slice(0, 140);
}

/** Specboard's own MCP tools, as the card's status line says them. */
const SPECBOARD_TOOL_LINES: Record<string, string> = {
  set_plan: 'Writing the plan',
  create_task: 'Drafting a task',
  update_task: 'Revising a task',
  delete_task: 'Removing a draft task',
  set_task_model: 'Choosing a model for a task',
  finish_planning: 'Finishing the plan',
  read_staged_plan: 'Reading the plan',
  record_clarification: 'Recording what it understood',
  ask_user: 'Asking you questions',
  submit_plan_review: 'Submitting the plan review',
  submit_review: 'Submitting the review',
  propose_spec_change: 'Proposing a spec change',
  complete_task: 'Wrapping up',
};

/** A short, readable path: the last two segments, forward slashes. */
function shortPath(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : parts.join('/');
}

/**
 * The card's status line while a tool runs, in plain words ("Reading …/src/app.ts", "Writing the
 * plan") — never a raw tool id such as mcp__specboard__set_plan.
 */
export function toolLine(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const file = str(i.file_path) || str(i.notebook_path) || str(i.path);
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  if (mcp) {
    const tool = mcp[2]!;
    if (mcp[1] === 'specboard' && SPECBOARD_TOOL_LINES[tool]) return SPECBOARD_TOOL_LINES[tool]!;
    const words = tool.replace(/_/g, ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  switch (name) {
    case 'Read':
      return file ? `Reading ${shortPath(file)}` : 'Reading files';
    case 'Write':
      return file ? `Writing ${shortPath(file)}` : 'Writing a file';
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return file ? `Editing ${shortPath(file)}` : 'Editing files';
    case 'Glob':
    case 'Grep':
    case 'LS':
      return 'Searching the code';
    case 'Bash':
    case 'PowerShell': {
      const cmd = str(i.command).replace(/\s+/g, ' ').trim();
      return cmd ? `Running ${cmd.length > 60 ? `${cmd.slice(0, 60)}…` : cmd}` : 'Running a command';
    }
    case 'WebFetch':
    case 'WebSearch':
      return 'Reading the web';
    case 'Task':
    case 'Agent':
      return 'Working with a helper agent';
    case 'TodoWrite':
      return 'Updating its to-do list';
    case 'ExitPlanMode':
      return 'Handing in the plan';
    default:
      return name;
  }
}

/** §5: a fresh session's first prompt after a non-resumable session or an undo without rewind. */
function recapPrompt(task: TaskDoc, mode: AgentMode, lastSummary: string | null, req: RequestDoc | null = null): string {
  const base = taskPrompt(task, mode, req);
  const parts = [base];
  if (lastSummary) parts.push(`## Last completed turn\n${lastSummary}`);
  parts.push('This continues earlier work on this task in this worktree; check `git log` and the current files before you change anything.');
  return parts.join('\n\n');
}

/** R9-1: the first prompt of a task continued from an outside session (forked into the worktree). */
function adoptedTaskPrompt(task: TaskDoc, cwd: string): string {
  const fm = task.frontmatter;
  return [
    `This conversation now continues as Specboard task ${fm.id}: ${fm.title}.`,
    `You are working in a git worktree at ${cwd.replace(/\\/g, '/')} on branch ${fm.branch ?? '(new branch)'} — not in the folder this conversation started in. Make every change here; Specboard commits your work after each turn.`,
    'Never edit spec/ or board/; use the specboard tools for spec changes and follow-up work.',
  ].join('\n');
}

/** R9-1: the appended system prompt of a read-only continued outside session. */
export const ADOPTED_PROMPT =
  'Specboard continued this session from its board. It runs read-only in the user\'s own folder: you can read files and answer, but you cannot edit files or run commands here. If the user wants changes made, tell them to use "Continue as task", which forks this conversation into its own git worktree.';

/** M15 (§2, R15-12): the executor's view of the parent request (≤ 2 KB). */
export const REQUEST_CONTEXT_MAX = 2000;
export function requestContext(req: RequestDoc | null): string {
  if (!req) return '';
  const plan = getSection(req.sections, 'Plan')?.trim() ?? '';
  let text: string;
  const h = parsePlanHeader(plan);
  if (h) {
    const lines = [`Request ${req.frontmatter.id}: ${req.frontmatter.title}`, `Goal: ${h.goal}`, `Architecture: ${h.architecture}`];
    if (h.constraints.length) lines.push(`Global constraints:\n${h.constraints.map((c) => `- ${c}`).join('\n')}`);
    text = lines.join('\n');
  } else if (plan && !hasPlanHeader(plan)) {
    // R15-12: an old prose Plan goes in as the first 2 KB
    text = `Request ${req.frontmatter.id}: ${req.frontmatter.title}\nPlan:\n${plan}`;
  } else return '';
  return text.length > REQUEST_CONTEXT_MAX ? `${text.slice(0, REQUEST_CONTEXT_MAX - 1)}…` : text;
}

function taskPrompt(task: TaskDoc, mode: AgentMode, req: RequestDoc | null = null): string {
  const fm = task.frontmatter;
  const desc = getSection(task.sections, 'Description') ?? '';
  const ac = getSection(task.sections, 'Acceptance criteria') ?? '';
  const plan = getSection(task.sections, 'Plan') ?? '';
  const parts = [`# ${fm.id}: ${fm.title}`];
  // M15 (§2, D15-5): the request context and the task's own contract
  const rc = fm.parent_task ? '' : requestContext(req);
  if (rc) parts.push(`## Request context\n${rc}`);
  if (desc) parts.push(`## Description\n${desc}`);
  if (ac) parts.push(`## Acceptance criteria\n${ac}`);
  if (fm.files?.length) parts.push(`## Files\n${fm.files.map((x) => `- ${x.action}: ${x.path} — ${x.role}`).join('\n')}`);
  const i = fm.interfaces;
  if (i && (i.consumes.length || i.produces.length)) {
    const lines: string[] = [];
    if (i.consumes.length) lines.push(`Consumes:\n${i.consumes.map((x) => `- ${x.name}: \`${x.signature}\` (from ${x.from})`).join('\n')}`);
    if (i.produces.length) lines.push(`Produces (later tasks rely on these exact signatures):\n${i.produces.map((x) => `- ${x.name}: \`${x.signature}\``).join('\n')}`);
    parts.push(`## Interfaces\n${lines.join('\n')}`);
  }
  if (fm.steps?.length || fm.no_tests) parts.push(`## Steps\n${renderSteps(fm.steps ?? [], fm.no_tests)}`);
  if (fm.spec_refs.length) parts.push(`## Spec references\n${fm.spec_refs.map((r) => `- spec/${r}`).join('\n')}`);
  if (mode === 'plan') parts.push('Write a plan for this task. Do not change any files yet.');
  else if (plan) parts.push(`## Confirmed plan\n${plan}\n\nImplement this plan.`);
  else parts.push('Implement this task.');
  return parts.join('\n\n');
}

export type { Usage };

/** R5-4: the reason the request's latest planning proposal was rejected (for the clarifier's recap). */
function lastRejection(svc: ProjectService, requestId: string): string | null {
  const rejected = svc.repo
    .listProposals()
    .filter((p) => p.frontmatter.request === requestId && p.frontmatter.origin_task === null && p.frontmatter.status === 'rejected')
    .sort((a, b) => (a.frontmatter.updated < b.frontmatter.updated ? 1 : -1));
  return rejected[0]?.frontmatter.rejection_reason ?? null;
}
