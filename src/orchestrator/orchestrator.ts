// Orchestrator: queue, agent slots, session lifecycle, turn-end rules, startup recovery.
// architecture.md "Orchestrator rules"; m2-contracts §4; R2-1, R2-2, R2-3, R2-10, R2-11.
//
// Lifecycle: a session runs until a stop point (plan ready, review, question, error, stop). At a
// stop point the handle is closed and its slot freed. Continuing work (confirm, revise, reply,
// answer, restart, recovery) enqueues a non-start entry that resumes the same Claude session.
import fs from 'node:fs';
import type { AgentEvent, AgentMode, AgentRole, AgentRunner, AgentSessionHandle, Usage } from '../agent/types.js';
import { rolePrompt } from '../agent/roles.js';
import type { Store, SessionRow, QueueKind, QueueEntry } from '../db/store.js';
export type { QueueKind };
import type { EventBus } from '../core/bus.js';
import type { ProjectRegistry } from '../core/registry.js';
import type { ProjectService } from '../core/project-service.js';
import { isDeferrable, RepoStateError, ServiceError } from '../core/project-service.js';
import type { EntityId, TaskDoc, TaskStatus } from '../model/types.js';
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
}

export interface OrchestratorOptions {
  registry: ProjectRegistry;
  store: Store;
  runner: AgentRunner;
  bus: EventBus;
  home: string;
  /** cwd for a session; default: an empty scratch dir under SPECBOARD_HOME (M4: worktrees) */
  workdir?: (svc: ProjectService, entityId: string) => Promise<string>;
  /** commit the turn's work (M4). Returns the commit sha or null when nothing changed. */
  commitTurn?: (svc: ProjectService, taskId: EntityId, cwd: string, summary: string) => Promise<string | null>;
}

const OPEN_RUNNING: TaskStatus[] = ['planning', 'in_progress', 'ai_review_plan', 'ai_review_changes'];
const key = (p: string, e: string) => `${p}\u0000${e}`;

export class Orchestrator {
  private live = new Map<string, Live>();
  private starting = new Set<string>();
  /** entities stopped while their launch was still in progress (workdir pending) */
  private cancelled = new Set<string>();
  private pumping = false;

  constructor(private readonly o: OrchestratorOptions) {
    o.registry.setHooks({
      isRunning: (p, e) => this.live.has(key(p, e)) || this.starting.has(key(p, e)),
      queuePosition: (p, e) => this.queuePosition(p, e),
      runningCount: () => this.runningCount(),
      maxAgents: () => this.maxAgents(),
      stopEntity: (p, e) => void this.stop(p, e),
      stopProject: (p) => this.stopProject(p),
      onBackOnBase: () => void this.pump(),
    });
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
    if (this.pumping) return;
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
        void this.launch(next)
          .catch((e) => {
            if (isDeferrable(e)) this.o.store.requeue(next); // wait for the checkout (HEAD watch re-pumps)
            else this.failLaunch(next.projectId, next.entityId, e);
          })
          .finally(() => {
            this.starting.delete(k);
            this.cancelled.delete(k);
            this.emitAgents();
            void this.pump();
          });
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
      const msg = e instanceof Error ? e.message : String(e);
      svc.appendMessage({ entityId, role: 'system', kind: 'error', content: { text: `Could not start the agent: ${msg}` } });
      svc.raiseNeedsYou(entityId, 'error', msg);
    } catch {
      /* project gone */
    }
  }

  // ------------------------------------------------------------------ launch

  private async launch(entry: QueueEntry): Promise<void> {
    const { projectId, entityId, kind } = entry;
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
    const cwd = this.o.workdir ? await this.o.workdir(svc, entityId) : this.scratchDir(projectId, entityId);
    // Stopped/abandoned while the workdir was being prepared: bail out before anything starts.
    if (this.cancelled.has(k)) return;
    const after = svc.repo.readTask(entityId)?.frontmatter.status;
    if (after !== status) return;

    const prev = this.o.store.latestSessionFor(projectId, entityId);
    const queued = this.o.store.queuedMessages(projectId, entityId);
    const isFirst = !prev?.claudeSessionId;
    const userTexts = queued.map((m) => (m.content as { text?: string }).text ?? '').filter(Boolean);
    const prompt = isFirst ? [taskPrompt(task, mode), ...userTexts].join('\n\n') : userTexts.join('\n\n') || 'Continue.';
    for (const m of queued) {
      const v = this.o.store.setDelivery(m.id, 'delivered');
      if (v) this.o.bus.emit({ type: 'message', projectId, entityId, message: v });
    }

    const session = this.o.store.createSession({
      projectId,
      entityId,
      requestId: task.frontmatter.parent,
      role,
      cwd,
      mode,
      claudeSessionId: prev?.claudeSessionId ?? null,
    });
    const handle = this.o.runner.start({
      role,
      cwd,
      projectRoot: svc.root,
      prompt,
      appendSystemPrompt: rolePrompt(role, { taskId: entityId, title: task.frontmatter.title }),
      mode,
      resumeSessionId: prev?.claudeSessionId ?? undefined,
    });
    const turn = this.o.store.startTurn(session.id, prev?.claudeSessionId ?? null);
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
    };
    this.live.set(key(projectId, entityId), l);
    // Now counted as live; drop the 'starting' mark so runningCount() does not count it twice.
    this.starting.delete(key(projectId, entityId));
    svc.clearNeedsYou(entityId, 'error');
    svc.setStatusLine(entityId, mode === 'plan' ? 'Claude is planning…' : 'Claude is working…');
    this.emitBoard(projectId, [entityId]);
    void this.consume(l);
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
          this.release(l, 'error');
          const svc = this.o.registry.get(l.projectId);
          svc.raiseNeedsYou(l.entityId, 'error', 'The agent session ended unexpectedly.');
        }
      } catch {
        /* project unregistered or DB closed during shutdown */
      }
    }
  }

  private async onEvent(l: Live, ev: AgentEvent): Promise<void> {
    const svc = this.o.registry.get(l.projectId);
    const base = { entityId: l.entityId, sessionId: l.sessionId, turnId: l.turnId };
    switch (ev.type) {
      case 'session':
        this.o.store.updateSession(l.sessionId, { claudeSessionId: ev.sessionId });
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
        const q = queued.find((m) => (m.content as { text?: string }).text === ev.text) ?? queued.find((m) => l.held.has(m.id));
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

    // R2-10: commit the work first (implementer turns), then decide the exit.
    const task = svc.getTask(l.entityId);
    const statusNow = task.frontmatter.status;
    if (!ev.isError && l.mode === 'edit' && this.o.commitTurn) {
      try {
        commitAfter = await this.o.commitTurn(svc, l.entityId, store.getSession(l.sessionId)!.cwd, ev.summary);
      } catch (e) {
        store.endTurn(l.turnId, { status: 'error', summary: ev.summary, usage: ev.usage, costUsd: ev.costUsd });
        svc.raiseNeedsYou(l.entityId, 'error', `Committing the turn failed: ${e instanceof Error ? e.message : String(e)}`);
        this.release(l, 'error');
        return;
      }
    }
    store.endTurn(l.turnId, {
      status: turnStatus,
      summary: ev.summary,
      usage: ev.usage,
      costUsd: ev.costUsd,
      commitAfter,
      lastMessageId: ev.lastMessageId ?? null,
    });

    // D-30: still-queued user messages → deliver and keep going (no exit, no needs-you flicker).
    const pending = store.queuedMessages(l.projectId, l.entityId);
    if (pending.length && !ev.isError) {
      const turn = store.startTurn(l.sessionId, store.getSession(l.sessionId)?.claudeSessionId ?? null);
      l.turnId = turn.id;
      l.busy = true;
      // A new turn of the same session: R2-1/R2-3 bookkeeping is per turn.
      l.statusAtTurnStart = statusNow;
      l.planSeen = false;
      for (const m of pending) {
        if (l.held.has(m.id)) continue; // the runner already holds it and delivers it itself
        const text = (m.content as { text?: string }).text ?? '';
        const delivery = await l.handle.send(text);
        const v = store.setDelivery(m.id, delivery === 'queued' ? 'queued' : 'delivered');
        if (v) this.o.bus.emit({ type: 'message', projectId: l.projectId, entityId: l.entityId, message: v });
      }
      return;
    }

    if (ev.isError) {
      svc.appendMessage({ entityId: l.entityId, sessionId: l.sessionId, role: 'system', kind: 'error', content: { text: ev.summary } });
      svc.raiseNeedsYou(l.entityId, 'error', ev.summary || 'The agent turn failed.');
      this.release(l, 'error');
      return;
    }

    // R2-1: an open question means the agent is waiting for the user.
    const openQ = store.db.get<{ id: number }>(
      "SELECT id FROM questions WHERE project_id = ? AND entity_id = ? AND status = 'open'",
      l.projectId,
      l.entityId,
    );
    if (openQ) {
      svc.raiseNeedsYou(l.entityId, 'question', 'The agent asked you a question.');
      this.release(l, 'idle');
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
  afterConfirmPlan(projectId: string, taskId: string): void {
    const svc = this.o.registry.get(projectId);
    void this.interruptLive(projectId, taskId); // an R2-11 plan-question turn must not swallow this
    svc.clearNeedsYou(taskId, 'plan');
    svc.appendMessage({ entityId: taskId, role: 'user', kind: 'text', content: { text: 'Plan confirmed. Implement it.' }, delivery: 'queued' });
    this.enqueue(projectId, taskId, 'implementer', 'resume');
  }

  /** After a successful revise_plan: send the feedback in plan mode. */
  afterRevisePlan(projectId: string, taskId: string, feedback: string): void {
    const svc = this.o.registry.get(projectId);
    void this.interruptLive(projectId, taskId);
    svc.clearNeedsYou(taskId, 'plan');
    svc.appendMessage({ entityId: taskId, role: 'user', kind: 'text', content: { text: `Please revise the plan: ${feedback}` }, delivery: 'queued' });
    this.enqueue(projectId, taskId, 'implementer', 'resume');
  }

  /** R2-11: a message from the reply box, in any status. */
  async sendMessage(projectId: string, entityId: string, text: string): Promise<'queued' | 'delivered'> {
    const t = text.trim();
    if (!t) throw new ServiceError('Message is empty.', 'invalid', 400);
    const svc = this.o.registry.get(projectId);
    const l = this.live.get(key(projectId, entityId));
    if (l && this.current(l)) {
      const msg = svc.appendMessage({ entityId, sessionId: l.sessionId, role: 'user', kind: 'text', content: { text: t }, delivery: 'queued' });
      const delivery = await l.handle.send(t);
      if (delivery === 'delivered') {
        const v = this.o.store.setDelivery(msg.id, 'delivered');
        if (v) this.o.bus.emit({ type: 'message', projectId, entityId, message: v });
        l.busy = true;
      } else {
        l.held.add(msg.id);
      }
      return delivery;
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
    }
  }

  // ------------------------------------------------------------------ recovery

  /** D-31: called once at startup before serving. */
  recover(): { interrupted: number; resumed: string[] } {
    const { store } = this.o;
    store.markRunningTurnsInterrupted();
    const stuck = store.sessionsWithStatus(['starting', 'running']);
    for (const s of stuck) store.updateSession(s.id, { status: 'interrupted' });
    const resumed: string[] = [];
    for (const s of stuck) {
      if (!s.entityId || s.origin !== 'board') continue;
      try {
        const svc = this.o.registry.get(s.projectId);
        const t = svc.repo.readTask(s.entityId);
        if (!t || !OPEN_RUNNING.includes(t.frontmatter.status)) continue;
        svc.appendMessage({ entityId: s.entityId, role: 'system', kind: 'status', content: { text: 'Specboard restarted; resuming this session.' } });
        store.enqueue(s.projectId, s.entityId, s.role, 'resume', true);
        resumed.push(s.entityId);
      } catch {
        /* project unregistered */
      }
    }
    // A task left in 'queued' without a queue row (crash between the start event and enqueue).
    const inQueue = new Set(store.queue().map((q) => key(q.projectId, q.entityId)));
    for (const p of this.o.registry.list()) {
      try {
        const svc = this.o.registry.get(p.id);
        for (const t of svc.repo.listTasks()) {
          if (t.frontmatter.status === 'queued' && !inQueue.has(key(p.id, t.frontmatter.id))) store.enqueue(p.id, t.frontmatter.id, 'implementer', 'start');
        }
      } catch {
        /* unreadable project */
      }
    }
    void this.pump();
    return { interrupted: stuck.length, resumed };
  }

  async shutdown(): Promise<void> {
    for (const l of [...this.live.values()]) {
      l.stale = true;
      try {
        await l.handle.close();
      } catch {
        /* ignore */
      }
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
