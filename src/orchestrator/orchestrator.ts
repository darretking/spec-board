// Orchestrator: queue, agent slots, session lifecycle, turn-end rules, startup recovery.
// architecture.md "Orchestrator rules"; m2-contracts §4; R2-1, R2-2, R2-3, R2-10, R2-11.
//
// Lifecycle: a session runs until a stop point (plan ready, review, question, error, stop). At a
// stop point the handle is closed and its slot freed. Continuing work (confirm, revise, reply,
// answer, restart, recovery) enqueues a non-start entry that resumes the same Claude session.
import fs from 'node:fs';
import path from 'node:path';
import type { AgentEvent, AgentMode, AgentRole, AgentRunner, AgentSessionHandle, Usage } from '../agent/types.js';
import { messageUuid } from '../agent/types.js';
import type { WorktreeManager, CommitResult } from '../git/worktree.js';
import { SetupError } from '../git/worktree.js';
import { clarifierPrompt, plannerPrompt, rolePrompt } from '../agent/roles.js';
import { createToolset, specIndexText } from '../mcp/tools.js';
import type { SessionCaller } from '../mcp/types.js';
import type { Store, SessionRow, QueueKind, QueueEntry } from '../db/store.js';
export type { QueueKind };
import type { EventBus } from '../core/bus.js';
import type { ProjectRegistry } from '../core/registry.js';
import type { ProjectService } from '../core/project-service.js';
import { isDeferrable, RepoStateError, ServiceError } from '../core/project-service.js';
import type { Actor, EntityId, RequestDoc, RequestEvent, TaskDoc, TaskStatus } from '../model/types.js';
import { getSection } from '../model/markdown.js';
import { entityWorkdir } from '../config/paths.js';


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
}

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
  private launching = new Set<Promise<void>>();

  constructor(private readonly o: OrchestratorOptions) {
    o.registry.setHooks({
      isRunning: (p, e) => this.live.has(key(p, e)) || this.starting.has(key(p, e)),
      queuePosition: (p, e) => this.queuePosition(p, e),
      runningCount: () => this.runningCount(),
      maxAgents: () => this.maxAgents(),
      stopEntity: (p, e) => void this.stop(p, e),
      stopProject: (p) => this.stopProject(p),
      onBackOnBase: () => void this.pump(),
      onRequestEvent: (p, r, e, a) => this.onRequestEvent(p, r, e, a),
    });
  }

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
      const blocked = new Map<string, boolean>();
      const ok = (pid: string) => {
        if (!blocked.has(pid)) blocked.set(pid, !this.launchable(pid));
        return !blocked.get(pid);
      };
      for (;;) {
        if (this.runningCount() >= this.maxAgents()) break;
        const next = this.o.store
          .queue()
          .find((q) => !this.live.has(key(q.projectId, q.entityId)) && !this.starting.has(key(q.projectId, q.entityId)) && ok(q.projectId));
        if (!next) break;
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
        this.launching.add(run);
      }
    } catch (e) {
      process.stderr.write(`specboard: queue pump failed: ${e instanceof Error ? e.message : String(e)}\n`);
    } finally {
      this.pumping = false;
    }
  }

  private failLaunch(projectId: string, entityId: string, e: unknown): void {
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
      const retry = entityId.startsWith('REQ-') ? 'request' : status && OPEN_RUNNING.includes(status) ? 'session' : undefined;
      svc.appendMessage({ entityId, role: 'system', kind: 'error', content: { text: `Could not start the agent: ${msg}`, ...(retry ? { retry } : {}) } });
      svc.raiseNeedsYou(entityId, 'error', msg);
    } catch {
      /* project gone */
    }
  }

  /** The session cwd: test seam, else a task/request worktree, else a scratch dir (non-git projects). */
  private async workdirFor(svc: ProjectService, entityId: string): Promise<{ cwd: string; commits: boolean }> {
    if (this.o.workdir) return { cwd: await this.o.workdir(svc, entityId), commits: !!this.o.commitTurn && entityId.startsWith('TASK-') };
    const wm = this.o.worktrees;
    if (wm && (await wm.repoInfo(svc.root))) {
      if (entityId.startsWith('REQ-')) return { cwd: (await wm.ensureRequest(svc, entityId)).cwd, commits: false };
      return { cwd: (await wm.ensureTask(svc, entityId)).cwd, commits: true };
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
    if (entityId.startsWith('REQ-')) return this.launchRequest(entry);
    const role = entry.role as AgentRole;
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
      this.o.workdir || this.o.worktrees ? await this.workdirFor(svc, entityId) : { cwd: this.scratchDir(projectId, entityId), commits: !!this.o.commitTurn && entityId.startsWith('TASK-') };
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

    const prev = this.o.store.latestSessionFor(projectId, entityId);
    const queued = this.o.store.queuedMessages(projectId, entityId);
    // R4-8 / §5: a rewind or restart instruction left on the latest session row.
    const note = prev?.rewindNote ?? null;
    const fresh = note?.startsWith(NOTE_FRESH) ?? false;
    const noteText = note ? note.replace(/^(fresh|plain):/, '') : '';
    const resumeId = fresh ? null : (prev?.claudeSessionId ?? null);
    const resumeAt = resumeId && !note ? (prev?.resumeAt ?? null) : null;
    const dropTurn = resumeAt ? (prev?.dropTurnUuid ?? null) : null;
    const isFirst = !resumeId;
    const userTexts = queued.map((m) => (m.content as { text?: string }).text ?? '').filter(Boolean);
    const head = isFirst ? [fresh ? recapPrompt(task, mode, this.lastSummary(projectId, entityId)) : taskPrompt(task, mode)] : [];
    if (noteText) head.push(noteText);
    let prompt = [...head, ...userTexts].join('\n\n');
    if (!prompt) prompt = entry.recovery ? RESTART_PROMPT : 'Continue.';
    if (fresh && noteText) svc.appendMessage({ entityId, role: 'system', kind: 'status', content: { text: noteText } });
    // Review #12: the folded-in messages stay 'queued' until the agent shows it received them
    // (user_delivered or its first output); an error turn with no output leaves them queued.

    const session = this.o.store.createSession({
      projectId,
      entityId,
      requestId: task.frontmatter.parent,
      role,
      cwd,
      mode,
      claudeSessionId: resumeId,
    });
    // carry the rewind target until the SDK reports the session (cleared on the `session` event)
    if (resumeAt) this.o.store.updateSession(session.id, { resumeAt, dropTurnUuid: dropTurn });
    const promptMessageId = queued.length ? queued[queued.length - 1]!.id : undefined;
    const tools = this.toolsFor({ kind: 'session', projectId, sessionId: session.id, entityId, role, taskId: entityId, requestId: task.frontmatter.parent, round: 0, cwd });
    const handle = this.o.runner.start({
      role,
      cwd,
      projectRoot: svc.root,
      prompt,
      appendSystemPrompt: rolePrompt(role, { taskId: entityId, title: task.frontmatter.title }),
      mode,
      tools,
      resumeSessionId: resumeId ?? undefined,
      resumeAtMessageId: resumeAt ?? undefined,
      resumeDropsTurn: dropTurn ?? undefined,
      // review #14: stable per task across relaunches (a revision can Edit the same plan file)
      planDir,
      promptMessageId,
      priorCostUsd: resumeId ? this.o.store.priorCostFor(resumeId) : undefined,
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
      promptMsgIds: queued.map((m) => m.id),
      promptPending: new Set(queued.map((m) => m.id)),
      commits,
    };
    this.live.set(key(projectId, entityId), l);
    // Now counted as live; drop the 'starting' mark so runningCount() does not count it twice.
    this.starting.delete(key(projectId, entityId));
    svc.clearNeedsYou(entityId, 'error');
    svc.setStatusLine(entityId, mode === 'plan' ? 'Claude is planning…' : 'Claude is working…');
    this.emitBoard(projectId, [entityId]);
    void this.consume(l);
  }

  private lastSummary(projectId: string, entityId: string): string | null {
    const t = [...this.o.store.turnsForEntity(projectId, entityId)].reverse().find((x) => x.status === 'done' && x.summary);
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
          svc.appendMessage({ entityId: l.entityId, role: 'system', kind: 'error', content: { text: 'The agent session ended unexpectedly.', retry: l.entityId.startsWith('REQ-') ? 'request' : 'session' } });
          svc.raiseNeedsYou(l.entityId, 'error', 'The agent session ended unexpectedly.');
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
      case 'session':
        // R4-8: the rewind target is consumed once the SDK reports the (resumed/forked) session.
        this.o.store.updateSession(l.sessionId, { claudeSessionId: ev.sessionId, resumeAt: null, dropTurnUuid: null });
        this.o.store.db.run('UPDATE turns SET claude_session_id = ? WHERE id = ?', ev.sessionId, l.turnId);
        break;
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
        svc.appendMessage({ ...base, role: 'tool', kind: 'tool_result', content: { name: ev.name, ok: ev.ok, summary: ev.summary ?? null } });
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
        svc.appendMessage({ ...base, role: 'assistant', kind: 'plan', content: { text: ev.plan } });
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
    const statusNow: TaskStatus | null = isReq ? null : svc.getTask(l.entityId).frontmatter.status;
    // R4-7: every turn end in a task worktree is committed (errors too, with a suffix).
    try {
      if (l.commits) commitAfter = await this.commitTurnOf(l, ev.summary, ev.isError ? ' (error)' : '');
    } catch (e) {
      const msg = `Committing the turn failed: ${e instanceof Error ? e.message : String(e)}`;
      store.endTurn(l.turnId, { status: 'error', summary: ev.summary, usage: ev.usage, costUsd: ev.costUsd, lastMessageId: ev.lastMessageId ?? null });
      svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: msg } });
      svc.raiseNeedsYou(l.entityId, 'error', msg);
      this.release(l, 'error');
      return;
    }
    if (!this.current(l)) {
      // stopped while committing: the stop path owns the bookkeeping
      store.endTurn(l.turnId, { status: 'interrupted', summary: ev.summary, usage: ev.usage, costUsd: ev.costUsd, commitAfter, lastMessageId: ev.lastMessageId ?? null });
      return;
    }
    store.endTurn(l.turnId, {
      status: turnStatus,
      summary: ev.summary,
      usage: ev.usage,
      costUsd: ev.costUsd,
      commitAfter,
      lastMessageId: ev.lastMessageId ?? null,
    });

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

    // D-30: still-queued user messages → deliver and keep going (no exit, no needs-you flicker).
    const pending = store.queuedMessages(l.projectId, l.entityId).filter((m) => !l.promptPending.has(m.id));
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

    if (ev.isError) {
      svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: ev.summary, retry: isReq ? 'request' : 'session' } });
      svc.raiseNeedsYou(l.entityId, 'error', ev.summary || 'The agent turn failed.');
      this.release(l, 'error');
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
          svc.raiseNeedsYou(x.entityId, 'error', 'The planning turn ended without a plan.');
          return;
        }
        const viaReview = svc.taskEvent('system', x.entityId, { type: 'start_ai_review' });
        if (viaReview.ok) {
          // M2 has no reviewer (M6): the review completes immediately.
          svc.taskEvent('system', x.entityId, { type: 'ai_review_done' });
        } else {
          const r = svc.taskEvent('system', x.entityId, { type: 'plan_ready' });
          if (!r.ok) svc.raiseNeedsYou(x.entityId, 'error', r.reason);
        }
        svc.setStatusLine(x.entityId, 'Plan ready — needs your OK');
        svc.raiseNeedsYou(x.entityId, 'plan', 'A plan is ready for you to confirm.');
        break;
      }
      case 'in_progress': {
        const viaReview = svc.taskEvent('system', x.entityId, { type: 'start_ai_review' });
        if (viaReview.ok) svc.taskEvent('system', x.entityId, { type: 'ai_review_done' });
        else {
          const r = svc.taskEvent('system', x.entityId, { type: 'turn_finished' });
          if (!r.ok) svc.raiseNeedsYou(x.entityId, 'error', r.reason);
        }
        svc.setStatusLine(x.entityId, firstLine(x.summary) || 'Finished — ready for review');
        svc.raiseNeedsYou(x.entityId, 'review', 'Finished work is ready for your review.');
        break;
      }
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
  async sendMessage(projectId: string, entityId: string, text: string): Promise<'queued' | 'delivered'> {
    const t = text.trim();
    if (!t) throw new ServiceError('Message is empty.', 'invalid', 400);
    const svc = this.o.registry.get(projectId);
    // review #5: a reply to a task supersedes its open round of questions
    if (entityId.startsWith('TASK-') && this.o.store.openQuestions(projectId, entityId).length) svc.closeQuestions(entityId);
    const l = this.live.get(key(projectId, entityId));
    if (l && this.current(l)) {
      const msg = svc.appendMessage({ entityId, sessionId: l.sessionId, role: 'user', kind: 'text', content: { text: t }, delivery: 'queued' });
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
      svc.appendMessage({ entityId, role: 'user', kind: 'text', content: { text: t }, delivery: 'queued' });
      svc.clearNeedsYou(entityId, 'error');
      this.enqueue(projectId, entityId, role, 'resume');
      return 'queued';
    }
    const task: TaskDoc = svc.getTask(entityId);
    const status = task.frontmatter.status;
    switch (status) {
      case 'review': {
        const r = svc.taskEvent('user', entityId, { type: 'reply' });
        if (!r.ok) throw new ServiceError(r.reason, r.code);
        svc.clearNeedsYou(entityId, 'review');
        svc.appendMessage({ entityId, role: 'user', kind: 'text', content: { text: t }, delivery: 'queued' });
        this.enqueue(projectId, entityId, 'implementer', 'resume');
        return 'queued';
      }
      case 'planned':
      case 'queued':
        svc.appendMessage({ entityId, role: 'user', kind: 'text', content: { text: t }, delivery: 'queued' });
        return 'queued';
      case 'awaiting_plan_confirm':
      case 'planning':
      case 'in_progress':
      case 'ai_review_plan':
      case 'ai_review_changes':
        svc.appendMessage({ entityId, role: 'user', kind: 'text', content: { text: t }, delivery: 'queued' });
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
      if (role) this.enqueue(projectId, entityId, role, 'resume');
      return;
    }
    const status = svc.getTask(entityId).frontmatter.status;
    if (status === 'review') {
      const r = svc.taskEvent('user', entityId, { type: 'reply' });
      if (!r.ok) return;
      svc.clearNeedsYou(entityId, 'review');
      this.enqueue(projectId, entityId, 'implementer', 'resume');
    } else if (status === 'awaiting_plan_confirm') this.enqueue(projectId, entityId, 'implementer', 'resume');
    else if (OPEN_RUNNING.includes(status)) this.enqueue(projectId, entityId, 'implementer', 'restart');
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
  async undoTurn(projectId: string, taskId: string): Promise<{ turnId: number; resetTo: string; rewind: 'resume_at' | 'recap' }> {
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
    if (sess.role !== 'implementer') throw new ServiceError('Only implementer turns can be undone.', 'nothing_to_undo', 409);
    const dir = sess.cwd;
    const wm = this.o.worktrees;
    if (!wm) throw new ServiceError('Undo needs a git worktree.', 'not_repo', 409);
    if (await wm.isDirty(dir)) throw new ServiceError('The worktree has uncommitted changes; undo would discard them.', 'dirty_worktree', 409);
    const ev = svc.taskEvent('user', taskId, { type: 'undo_turn' });
    if (!ev.ok) throw new ServiceError(ev.reason, ev.code, 409);
    await wm.resetHard(dir, target.commitBefore!);
    this.o.store.setTurnStatus(target.id, 'undone');
    // R4-8: rewind the conversation to the end of the previous turn of the same Claude session.
    const prev = [...turns]
      .reverse()
      .find((t) => t.id < target.id && t.status === 'done' && t.claudeSessionId && t.claudeSessionId === target.claudeSessionId && t.lastMessageId);
    const latest = this.o.store.latestSessionFor(projectId, taskId)!;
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
    this.o.worktrees?.resetSetup(projectId, taskId);
    this.restartSession(projectId, taskId);
  }

  /** "Restart session": enqueue a restart for a running-status task that has no live session. */
  restartSession(projectId: string, taskId: string): void {
    const svc = this.o.registry.get(projectId);
    const status = svc.getTask(taskId).frontmatter.status;
    const k = key(projectId, taskId);
    if (this.live.has(k) || this.starting.has(k)) throw new ServiceError('The agent is already running.', 'busy', 409);
    if (!OPEN_RUNNING.includes(status)) throw new ServiceError(`${taskId} is ${status}; start it instead.`, 'invalid_transition', 409);
    svc.clearNeedsYou(taskId, 'error');
    this.enqueue(projectId, taskId, 'implementer', 'restart');
  }

  /** Stop and dequeue an entity (stop, abandon, cancel, pr_merged). */
  async stop(projectId: string, entityId: string): Promise<void> {
    this.o.store.dequeue(projectId, entityId);
    const k = key(projectId, entityId);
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

  /** Stop everything of a project (it is being unregistered). */
  stopProject(projectId: string): void {
    this.o.store.dequeueProject(projectId);
    for (const k of this.starting) if (k.startsWith(projectId + '\u0000')) this.cancelled.add(k);
    for (const l of [...this.live.values()]) if (l.projectId === projectId) void this.interruptLive(projectId, l.entityId).catch(() => undefined);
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
  requestRoleFor(svc: ProjectService, req: RequestDoc): 'clarifier' | 'planner' | null {
    const f = req.frontmatter;
    if (f.status === 'clarifying') return f.clarification_skipped || (f.confidence ?? -1) >= svc.config().confidence_threshold ? 'planner' : 'clarifier';
    if (f.status === 'intake' && f.clarification_skipped) return 'planner';
    return null;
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
            break;
        }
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

  /** "Retry" on a request (clarifier: resume; planner: fresh, R5-12 "Retry planning"). */
  retryRequest(projectId: string, requestId: string): 'clarifier' | 'planner' {
    const svc = this.o.registry.get(projectId);
    const k = key(projectId, requestId);
    if (this.live.has(k) || this.starting.has(k)) throw new ServiceError('The agent is already running.', 'busy', 409);
    const role = this.requestRoleFor(svc, svc.getRequest(requestId));
    if (!role) throw new ServiceError(`${requestId} is ${svc.getRequest(requestId).frontmatter.status}; there is nothing to retry.`, 'invalid_state', 409);
    svc.clearNeedsYou(requestId, 'error');
    this.enqueue(projectId, requestId, role, role === 'planner' ? 'request' : 'resume');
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
    if (entityId.startsWith('REQ-')) role = this.requestRoleFor(svc, svc.getRequest(entityId)) ?? 'clarifier';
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
    const { round } = store.requestRound(projectId, rid);
    // R5-4: resume only the latest session with the same role and round.
    const prev = store.latestSessionFor(projectId, rid, { role, round });
    const note = prev?.rewindNote ?? null;
    const fresh = note?.startsWith(NOTE_FRESH) ?? false;
    const noteText = note ? note.replace(/^(fresh|plain):/, '') : '';
    // The planner starts fresh on every new launch (new round, Retry planning); answers,
    // messages and recovery resume it. The clarifier resumes its round's session.
    const resumeId = fresh || (role === 'planner' && kind === 'request') ? null : (prev?.claudeSessionId ?? null);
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
          ? plannerPrompt(req, { specIndex: specIndexText(svc, rid), taskDefaults: req.frontmatter.task_defaults ?? null })
          : clarifierPrompt(req, { threshold, rejection: round > 0 ? lastRejection(svc, rid) : null }),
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
    const session = store.createSession({ projectId, entityId: rid, requestId: rid, role, cwd, mode: 'edit', claudeSessionId: resumeId, round });
    const promptMessageId = queued.length ? queued[queued.length - 1]!.id : undefined;
    const tools = this.toolsFor({ kind: 'session', projectId, sessionId: session.id, entityId: rid, role, taskId: null, requestId: rid, round, cwd });
    const handle = this.o.runner.start({
      role,
      cwd,
      projectRoot: svc.root,
      prompt,
      appendSystemPrompt: rolePrompt(role, { threshold }),
      // R5-3: never plan mode; the read-only role policy applies
      mode: 'edit',
      resumeSessionId: resumeId ?? undefined,
      tools,
      promptMessageId,
      priorCostUsd: resumeId ? store.priorCostFor(resumeId) : undefined,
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
      promptMsgIds: queued.map((m) => m.id),
      promptPending: new Set(queued.map((m) => m.id)),
      commits: false,
    };
    this.live.set(k, l);
    this.starting.delete(k);
    svc.clearNeedsYou(rid, 'error');
    svc.setStatusLine(rid, role === 'planner' ? 'Planning…' : 'Clarifying…');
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
      this.o.store.enqueue(svc.id, rid, now, now === 'planner' && was !== 'planner' ? 'request' : 'resume');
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
          svc.appendMessage({ entityId: s.entityId, role: 'system', kind: 'status', content: { text: 'Specboard restarted; resuming this session.' } });
          store.enqueue(s.projectId, s.entityId, role, role === s.role ? 'resume' : 'request', true);
          resumed.push(s.entityId);
          continue;
        }
        const t = svc.repo.readTask(s.entityId);
        if (!t || !OPEN_RUNNING.includes(t.frontmatter.status)) continue;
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
    // A task left in 'queued' without a queue row (crash between the start event and enqueue).
    const inQueue = new Set(store.queue().map((q) => key(q.projectId, q.entityId)));
    for (const p of this.o.registry.list()) {
      try {
        const svc = this.o.registry.get(p.id);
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
    await this.recovering.catch(() => undefined);
    await Promise.allSettled([...this.launching]);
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

function firstLine(s: string): string {
  return (s.split(/\r?\n/).find((x) => x.trim()) ?? '').trim().slice(0, 140);
}

function toolLine(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const target = (i.file_path ?? i.path ?? i.command ?? i.pattern ?? '') as string;
  return `${name}${target ? ' ' + String(target).slice(0, 100) : ''}`;
}

/** §5: a fresh session's first prompt after a non-resumable session or an undo without rewind. */
function recapPrompt(task: TaskDoc, mode: AgentMode, lastSummary: string | null): string {
  const base = taskPrompt(task, mode);
  const parts = [base];
  if (lastSummary) parts.push(`## Last completed turn\n${lastSummary}`);
  parts.push('This continues earlier work on this task in this worktree; check `git log` and the current files before you change anything.');
  return parts.join('\n\n');
}

function taskPrompt(task: TaskDoc, mode: AgentMode): string {
  const fm = task.frontmatter;
  const desc = getSection(task.sections, 'Description') ?? '';
  const ac = getSection(task.sections, 'Acceptance criteria') ?? '';
  const plan = getSection(task.sections, 'Plan') ?? '';
  const parts = [`# ${fm.id}: ${fm.title}`];
  if (desc) parts.push(`## Description\n${desc}`);
  if (ac) parts.push(`## Acceptance criteria\n${ac}`);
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
