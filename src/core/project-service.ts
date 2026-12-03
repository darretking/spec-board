// ProjectService: the single writer of board/ and spec/ for one project (architecture.md, D-28).
// Every mutator is synchronous from read to write and goes through the state machine.
import fs from 'node:fs';
import path from 'node:path';
import { BoardRepo } from '../model/repo.js';
import { newRequest } from '../model/request.js';
import { newTask } from '../model/task.js';
import { setSection, getSection } from '../model/markdown.js';
import type {
  Actor,
  Column,
  CreatedVia,
  EntityId,
  ProjectConfig,
  RequestDoc,
  RequestEvent,
  RequestStatus,
  ReviewStage,
  Section,
  TaskContext,
  TaskDefaults,
  TaskDoc,
  TaskEvent,
  TaskStatus,
  TransitionResult,
} from '../model/types.js';
import { REQUEST_SECTIONS } from '../model/types.js';
import { requestColumn, taskColumn, transitionProposal, transitionRequest, transitionTask, OPEN_TASK_STATUSES } from '../state/machine.js';
import { git, type RepoState } from '../git/git.js';
import type { Store, NeedsYouReason, MessageView, MessageKind, MessageRole } from '../db/store.js';
import type { EventBus } from './bus.js';
import { BoardCommitter } from './committer.js';

/**
 * Make agent-written markdown safe to store inside a level-2 section: drop a leading heading that
 * repeats the section name, and demote `#`/`##` headings (outside code fences) to `###` so they
 * cannot split the document into new sections.
 */
export function normalizeEmbeddedMarkdown(text: string, sectionName: string): string {
  const lines = text.replace(/\r\n?/g, '\n').trim().split('\n');
  if (lines.length && new RegExp(`^#{1,3}\\s+${sectionName}\\s*$`, 'i').test(lines[0]!.trim())) lines.shift();
  let fence: string | null = null;
  const out = lines.map((l) => {
    const m = /^(\s{0,3})(`{3,}|~{3,})/.exec(l);
    if (m) {
      if (fence === null) fence = m[2]!;
      else if (m[2]!.startsWith(fence[0]!) && m[2]!.length >= fence.length) fence = null;
      return l;
    }
    if (fence === null && /^#{1,2}\s/.test(l)) return l.replace(/^#{1,2}/, '###');
    return l;
  });
  return out.join('\n').trim();
}

export class RepoStateError extends Error {
  readonly code = 'repo_not_on_base';
  constructor(readonly repoState: RepoState, base: string) {
    super(
      repoState.state === 'mid_op'
        ? `Your checkout has a merge or rebase in progress; the board is read-only until it finishes.`
        : `Your checkout is on "${repoState.branch ?? 'a detached HEAD'}"; the board is read-only until you switch back to "${base}".`,
    );
  }
}

export class ServiceError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export interface ProjectSummary {
  id: string;
  name: string;
  root: string;
  autoPickup: boolean;
  needsYou: number;
  running: number;
}

export type RequestView = RequestDoc['frontmatter'] & {
  sections: Section[];
  column: Column | null;
  progress: { done: number; total: number };
  statusLine: string | null;
  needsYou: NeedsYouReason | null;
};

export type TaskView = TaskDoc['frontmatter'] & {
  sections: Section[];
  column: Column;
  statusLine: string | null;
  queuePosition: number | null;
  running: boolean;
  needsYou: NeedsYouReason | null;
};

export interface BoardSnapshot {
  project: ProjectSummary;
  config: ProjectConfig;
  repoState: RepoState;
  requests: RequestView[];
  tasks: TaskView[];
  proposals: { id: string; request: string; originTask: string | null; status: string; summary: string; files: number }[];
  needsYou: { entityId: string; reason: NeedsYouReason; detail: string; raisedAt: string }[];
  agents: { running: number; max: number };
  generatedAt: string;
}

/** Hooks the orchestrator provides (set after construction). */
export interface RuntimeHooks {
  isRunning(projectId: string, entityId: string): boolean;
  queuePosition(projectId: string, entityId: string): number | null;
  runningCount(): number;
  maxAgents(): number;
  /** stop and dequeue an entity's session (used by cancel cascades) */
  stopEntity(projectId: string, entityId: string): void;
  /** stop and dequeue every live, starting or queued session of a project (unregister) */
  stopProject?(projectId: string): void;
  /** the project's checkout returned to its base branch (retry queued work) */
  onBackOnBase?(projectId: string): void;
}

const NO_HOOKS: RuntimeHooks = {
  isRunning: () => false,
  queuePosition: () => null,
  runningCount: () => 0,
  maxAgents: () => 3,
  stopEntity: () => undefined,
};

export interface CreateTaskInput {
  request: EntityId;
  title: string;
  description?: string;
  createdVia?: CreatedVia;
  plan_first?: boolean;
  lead?: boolean;
  review_rounds?: number;
  review_at?: ReviewStage[];
  depends_on?: EntityId[];
  parent_task?: EntityId | null;
  spec_refs?: string[];
}

export class ProjectService {
  readonly repo: BoardRepo;
  readonly committer: BoardCommitter;
  hooks: RuntimeHooks = NO_HOOKS;
  private configCache: ProjectConfig | null = null;
  /** git dir of the checkout (resolved once; also works for projects in a repo subfolder), null if not a repo */
  readonly gitDir: string | null;
  /** board writes that hit an off-base checkout (orchestrator output); replayed in order back on base */
  private deferred: { what: string; run: () => void }[] = [];
  private watcher: fs.FSWatcher | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private lastState: RepoState['state'] | null = null;

  constructor(
    readonly id: string,
    readonly root: string,
    private readonly store: Store,
    private readonly bus: EventBus,
    opts: { commitDelayMs?: number } = {},
  ) {
    this.repo = new BoardRepo(root);
    this.gitDir = git.gitDirSync(root);
    this.committer = new BoardCommitter({
      root,
      gitDir: this.gitDir,
      baseBranch: () => this.config().base_branch,
      enabled: () => this.config().board_autocommit,
      delayMs: opts.commitDelayMs,
      onError: (e) => {
        const message = e instanceof Error ? e.message : String(e);
        process.stderr.write(`specboard: board commit failed in ${this.root}: ${message}\n`);
        this.bus.emit({ type: 'board_commit_failed', projectId: this.id, message });
      },
    });
  }

  // ------------------------------------------------------------------ HEAD watch (D-27)

  /** Watch the git dir (HEAD, merge/rebase markers) to drive the banner, flushes and deferred work. */
  watch(debounceMs = 150): void {
    if (this.watcher || !this.gitDir) return;
    this.lastState = this.repoState().state;
    try {
      this.watcher = fs.watch(this.gitDir, { persistent: false }, (_ev, file) => {
        const f = String(file ?? '');
        if (f && !/^(HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-merge|rebase-apply)$/.test(f)) return;
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          this.watchTimer = null;
          void this.onHeadChange();
        }, debounceMs);
      });
      this.watcher.on('error', () => this.unwatch());
    } catch {
      this.watcher = null;
    }
  }

  unwatch(): void {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
    this.watcher?.close();
    this.watcher = null;
  }

  /** Re-evaluate the checkout state (called by the watcher; also usable directly). */
  async onHeadChange(): Promise<void> {
    const prev = this.lastState;
    const st = this.repoState();
    this.lastState = st.state;
    if (prev === st.state && st.state !== 'ok') return;
    if (prev !== st.state) {
      this.bus.emit({ type: 'repo_state', projectId: this.id, state: st.state, branch: st.branch });
      this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [] });
    }
    if (st.state !== 'ok') {
      await this.committer.flush().catch(() => undefined); // keeps its summaries while off base
      return;
    }
    if (prev !== 'ok' || this.deferred.length) await this.backOnBase();
  }

  private async backOnBase(): Promise<void> {
    this.retryDeferred();
    // Reconcile leftovers written while off base (or by hand) into a board commit.
    if (this.gitDir && this.config().board_autocommit) {
      const r = await git.read(this.root, ['status', '--porcelain', '--', 'board/', 'spec/_proposals/']).catch(() => null);
      if (r && r.code === 0 && r.stdout.trim()) this.committer.touch('reconcile board changes');
    }
    await this.committer.flush().catch(() => undefined);
    this.hooks.onBackOnBase?.(this.id);
  }

  /** Queue a board write that failed because the checkout is off base. */
  defer(what: string, run: () => void): void {
    this.deferred.push({ what, run });
  }

  get deferredCount(): number {
    return this.deferred.length;
  }

  /** Replay deferred writes in order; stops (keeping the rest) if the checkout is off base again. */
  retryDeferred(): void {
    while (this.deferred.length) {
      const op = this.deferred[0]!;
      try {
        op.run();
      } catch (e) {
        if (e instanceof RepoStateError) return;
        process.stderr.write(`specboard: deferred "${op.what}" failed: ${e instanceof Error ? e.message : String(e)}\n`);
      }
      this.deferred.shift();
    }
  }

  // ------------------------------------------------------------------ reads

  config(): ProjectConfig {
    if (!this.configCache) this.configCache = this.repo.readConfig();
    return this.configCache;
  }

  reloadConfig(): void {
    this.configCache = null;
  }

  repoState(): RepoState {
    return git.repoStateSync(this.root, this.config().base_branch, this.gitDir);
  }

  summary(): ProjectSummary {
    const p = this.store.getProject(this.id);
    return {
      id: this.id,
      name: p?.name ?? this.config().name,
      root: this.root,
      autoPickup: p?.autoPickup ?? false,
      needsYou: this.store.openNeedsYou(this.id).length,
      running: 0,
    };
  }

  snapshot(): BoardSnapshot {
    const requests = this.repo.listRequests();
    const tasks = this.repo.listTasks();
    const proposals = this.repo.listProposals();
    const lines = this.store.statusLines(this.id);
    const open = this.store.openNeedsYou(this.id);
    const flag = (id: string) => open.find((n) => n.entityId === id)?.reason ?? null;
    const byId = new Map(tasks.map((t) => [t.frontmatter.id, t]));
    const taskViews: TaskView[] = tasks.map((t) => ({
      ...t.frontmatter,
      sections: t.sections,
      column: taskColumn(t.frontmatter.status),
      statusLine: lines.get(t.frontmatter.id) ?? null,
      queuePosition: this.hooks.queuePosition(this.id, t.frontmatter.id),
      running: this.hooks.isRunning(this.id, t.frontmatter.id),
      needsYou: flag(t.frontmatter.id),
    }));
    const requestViews: RequestView[] = requests.map((r) => {
      const ts = r.frontmatter.tasks.map((id) => byId.get(id)).filter((t): t is TaskDoc => !!t);
      const live = ts.filter((t) => t.frontmatter.status !== 'abandoned');
      return {
        ...r.frontmatter,
        sections: r.sections,
        column: requestColumn(r.frontmatter.status),
        progress: { done: live.filter((t) => t.frontmatter.status === 'done').length, total: live.length },
        statusLine: lines.get(r.frontmatter.id) ?? null,
        needsYou: flag(r.frontmatter.id),
      };
    });
    const summary = this.summary();
    summary.running = taskViews.filter((t) => t.running).length;
    return {
      project: summary,
      config: this.config(),
      repoState: this.repoState(),
      requests: requestViews,
      tasks: taskViews,
      proposals: proposals.map((p) => ({
        id: p.frontmatter.id,
        request: p.frontmatter.request,
        originTask: p.frontmatter.origin_task,
        status: p.frontmatter.status,
        summary: p.summary,
        files: p.files.length,
      })),
      needsYou: open.map((n) => ({ entityId: n.entityId, reason: n.reason, detail: n.detail, raisedAt: n.raisedAt })),
      agents: { running: this.hooks.runningCount(), max: this.hooks.maxAgents() },
      generatedAt: new Date().toISOString(),
    };
  }

  getTask(id: EntityId): TaskDoc {
    const t = this.repo.readTask(id);
    if (!t) throw new ServiceError(`Task ${id} not found.`, 'not_found', 404);
    return t;
  }

  getRequest(id: EntityId): RequestDoc {
    const r = this.repo.readRequest(id);
    if (!r) throw new ServiceError(`Request ${id} not found.`, 'not_found', 404);
    return r;
  }

  /** Merge target for a task: the lead's branch for subtasks, else the base branch. */
  mergeTarget(task: TaskDoc['frontmatter']): string {
    if (task.parent_task) {
      const lead = this.repo.readTask(task.parent_task);
      return lead?.frontmatter.branch ?? `specboard/${task.parent_task}`;
    }
    return this.config().base_branch;
  }

  taskContext(actor: Actor, task: TaskDoc['frontmatter'], callerTaskId: EntityId | null = null): TaskContext {
    const dependencyStatuses: Record<string, TaskStatus> = {};
    for (const d of task.depends_on) {
      const dt = this.repo.readTask(d);
      if (dt) dependencyStatuses[d] = dt.frontmatter.status;
    }
    const req = this.repo.readRequest(task.parent);
    const subtaskStatuses = task.lead
      ? this.repo
          .listTasks()
          .filter((t) => t.frontmatter.parent_task === task.id)
          .map((t) => t.frontmatter.status)
      : [];
    return {
      actor,
      task,
      dependencyStatuses,
      requestStatus: req?.frontmatter.status ?? 'cancelled',
      subtaskStatuses,
      mergeTarget: this.mergeTarget(task),
      callerTaskId,
    };
  }

  // ------------------------------------------------------------------ guard

  private assertWritable(): void {
    const st = this.repoState();
    if (st.state === 'off_base' || st.state === 'mid_op') {
      this.lastState = st.state;
      this.bus.emit({ type: 'repo_state', projectId: this.id, state: st.state, branch: st.branch });
      throw new RepoStateError(st, this.config().base_branch);
    }
  }

  private changed(entityIds: string[], summary: string): void {
    this.committer.touch(summary);
    this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds });
  }

  // ------------------------------------------------------------------ requests

  createRequest(actor: Actor, input: { text: string; title?: string; taskDefaults?: TaskDefaults }): RequestDoc {
    this.assertWritable();
    const text = input.text.trim();
    if (!text) throw new ServiceError('A request needs some text.', 'invalid', 400);
    const firstLine = text.split(/\r?\n/)[0]!.trim();
    const title = (input.title?.trim() || firstLine).slice(0, 80);
    const id = this.repo.nextId('REQ');
    const doc = newRequest({ id, title, text });
    if (actor !== 'user') doc.frontmatter.created_by = actor;
    if (input.taskDefaults) doc.frontmatter.task_defaults = input.taskDefaults;
    this.repo.writeRequest(doc);
    this.changed([id], `add ${id} ${title}`);
    return doc;
  }

  requestEvent(actor: Actor, requestId: EntityId, event: RequestEvent): TransitionResult<RequestStatus> {
    this.assertWritable();
    const doc = this.getRequest(requestId);
    const taskStatuses = doc.frontmatter.tasks
      .map((t) => this.repo.readTask(t)?.frontmatter.status)
      .filter((s): s is TaskStatus => !!s);
    const res = transitionRequest({ actor, request: doc.frontmatter, taskStatuses }, event);
    if (!res.ok) return res;
    // R2-7 / D-8: a cancel cascade is evaluated in full before anything is written.
    const cascade: { tasks: TaskDoc[]; proposals: ReturnType<BoardRepo['listProposals']> } = { tasks: [], proposals: [] };
    if (event.type === 'cancel') {
      for (const tid of doc.frontmatter.tasks) {
        const t = this.repo.readTask(tid);
        if (!t || !OPEN_TASK_STATUSES.includes(t.frontmatter.status)) continue;
        const tr = transitionTask(this.taskContext(actor, t.frontmatter), { type: 'abandon' });
        if (!tr.ok) return { ok: false, from: res.from, code: tr.code, reason: `${tid}: ${tr.reason}` };
        cascade.tasks.push(t);
      }
      for (const p of this.repo.listProposals()) {
        if (p.frontmatter.request !== requestId || p.frontmatter.status !== 'pending') continue;
        const pr = transitionProposal({ actor: 'system', proposal: p.frontmatter }, { type: 'supersede' });
        if (!pr.ok) return { ok: false, from: res.from, code: pr.code, reason: `${p.frontmatter.id}: ${pr.reason}` };
        cascade.proposals.push(p);
      }
    }
    const fm = doc.frontmatter;
    const touched: string[] = [requestId];
    const ts = new Date().toISOString();

    switch (event.type) {
      case 'skip_clarification':
        fm.clarification_skipped = true;
        fm.skip_reason = event.reason;
        break;
      case 'activate_direct':
        fm.proposal_skipped = true;
        fm.skip_reason = event.reason;
        this.hooks.stopEntity(this.id, requestId); // R2-5: end any clarifier session
        break;
      case 'reject_proposal': {
        fm.confidence = null;
        fm.clarification_skipped = false;
        const log = getSection(doc.sections, 'Clarification log') ?? '';
        doc.sections = setSection(
          doc.sections,
          'Clarification log',
          `${log ? log + '\n\n' : ''}- ${ts.slice(0, 10)} — Rejected: ${event.reason}`,
          REQUEST_SECTIONS,
        );
        touched.push(...this.deleteDraftTasks(doc));
        break;
      }
      case 'cancel':
        touched.push(...this.deleteDraftTasks(doc));
        for (const t of cascade.tasks) {
          const tid = t.frontmatter.id;
          this.hooks.stopEntity(this.id, tid);
          this.store.dequeue(this.id, tid);
          t.frontmatter.status = 'abandoned';
          t.frontmatter.updated = ts;
          this.repo.writeTask(t);
          this.store.clearNeedsYou(this.id, tid);
          this.store.clearStatusLine(this.id, tid);
          touched.push(tid);
        }
        this.hooks.stopEntity(this.id, requestId);
        this.store.clearNeedsYou(this.id, requestId);
        break;
    }
    fm.status = res.to;
    fm.updated = ts;
    this.repo.writeRequest(doc);

    if (event.type === 'cancel') {
      // R2-7: pending proposals of a cancelled request are superseded.
      for (const p of cascade.proposals) {
        p.frontmatter.status = 'superseded';
        p.frontmatter.updated = ts;
        this.repo.writeProposal(p);
        touched.push(p.frontmatter.id);
      }
    }
    if (event.type === 'accept_proposal' || event.type === 'activate_direct') {
      // D-1 / R2-4: drafts become planned when the request becomes active.
      for (const tid of fm.tasks) {
        const t = this.repo.readTask(tid);
        if (t?.frontmatter.status !== 'draft') continue;
        const r = transitionTask(this.taskContext('system', t.frontmatter), { type: 'approve' });
        if (r.ok) {
          t.frontmatter.status = r.to;
          t.frontmatter.updated = ts;
          this.repo.writeTask(t);
          touched.push(tid);
        }
      }
    }
    this.changed(touched, `${requestId} ${event.type.replace(/_/g, ' ')}`);
    return res;
  }

  /** Delete draft task files of a request and drop them from request.tasks (D-1). Caller writes the request. */
  private deleteDraftTasks(doc: RequestDoc): string[] {
    const removed: string[] = [];
    doc.frontmatter.tasks = doc.frontmatter.tasks.filter((tid) => {
      const t = this.repo.readTask(tid);
      if (t?.frontmatter.status !== 'draft') return true;
      const f = this.repo.findFile(tid);
      if (f) fs.rmSync(f.absPath, { force: true });
      removed.push(tid);
      return false;
    });
    return removed;
  }

  // ------------------------------------------------------------------ tasks

  createTask(actor: Actor, input: CreateTaskInput): TaskDoc {
    this.assertWritable();
    const req = this.getRequest(input.request);
    const rs = req.frontmatter.status;
    if (rs === 'done' || rs === 'cancelled') {
      throw new ServiceError(`Request ${input.request} is ${rs}; it can't take new tasks.`, 'request_closed');
    }
    if (actor === 'user' && rs !== 'active') {
      throw new ServiceError(`Request ${input.request} is ${rs}; activate it before adding tasks directly.`, 'request_not_active');
    }
    const title = input.title.trim();
    if (!title) throw new ServiceError('A task needs a title.', 'invalid', 400);
    const createdVia: CreatedVia = input.createdVia ?? (actor === 'user' ? 'user' : 'todo');
    const td = req.frontmatter.task_defaults;
    const id = this.repo.nextId('TASK');
    const doc = newTask({
      id,
      parent: input.request,
      title,
      description: input.description ?? '',
      order: req.frontmatter.tasks.length + 1,
      created_by: actor,
      created_via: createdVia,
      plan_first: input.plan_first ?? td?.plan_first,
      lead: input.lead ?? td?.lead ?? false,
      review_rounds: input.review_rounds ?? td?.review_rounds,
      review_at: input.review_at ?? td?.review_at,
      depends_on: input.depends_on ?? [],
      parent_task: input.parent_task ?? null,
      spec_refs: input.spec_refs ?? [],
      defaults: this.config().defaults,
    });
    if (rs === 'intake' || rs === 'clarifying' || rs === 'proposed') doc.frontmatter.status = 'draft';
    this.repo.writeTask(doc);
    req.frontmatter.tasks = [...req.frontmatter.tasks, id];
    req.frontmatter.updated = doc.frontmatter.created;
    this.repo.writeRequest(req);
    this.changed([id, input.request], `add ${id} ${title}`);
    return doc;
  }

  taskEvent(actor: Actor, taskId: EntityId, event: TaskEvent, callerTaskId: EntityId | null = null): TransitionResult<TaskStatus> {
    this.assertWritable();
    const doc = this.getTask(taskId);
    const res = transitionTask(this.taskContext(actor, doc.frontmatter, callerTaskId), event);
    if (!res.ok) return res;
    const ts = new Date().toISOString();
    if (event.type === 'confirm_plan') doc.frontmatter.plan_confirmed_at = ts;
    if (event.type === 'revise_plan') doc.frontmatter.plan_confirmed_at = null;
    doc.frontmatter.status = res.to;
    doc.frontmatter.updated = ts;
    this.repo.writeTask(doc);
    const touched = [taskId, doc.frontmatter.parent];
    const closed = (s: TaskStatus) => s === 'done' || s === 'abandoned';
    if (closed(res.from) !== closed(res.to)) {
      const req = this.repo.readRequest(doc.frontmatter.parent);
      if (req) {
        const statuses = req.frontmatter.tasks
          .map((t) => (t === taskId ? res.to : this.repo.readTask(t)?.frontmatter.status))
          .filter((s): s is TaskStatus => !!s);
        const rr = transitionRequest({ actor: 'system', request: req.frontmatter, taskStatuses: statuses }, { type: 'tasks_changed' });
        if (rr.ok && rr.to !== req.frontmatter.status) {
          req.frontmatter.status = rr.to;
          req.frontmatter.updated = ts;
          this.repo.writeRequest(req);
        }
      }
    }
    this.changed(touched, `${taskId} ${event.type.replace(/_/g, ' ')}`);
    return res;
  }

  /** R2-12: edit a task's planning fields while it is draft or planned (user). */
  patchTask(
    taskId: EntityId,
    patch: {
      title?: string;
      description?: string;
      plan_first?: boolean;
      lead?: boolean;
      review_rounds?: number;
      review_at?: ReviewStage[];
      depends_on?: EntityId[];
    },
  ): TaskDoc {
    this.assertWritable();
    const doc = this.getTask(taskId);
    const fm = doc.frontmatter;
    if (fm.status !== 'draft' && fm.status !== 'planned') {
      throw new ServiceError(`Task ${taskId} is ${fm.status}; only draft or planned tasks can be edited.`, 'not_editable');
    }
    if (patch.title !== undefined) {
      const t = patch.title.trim();
      if (!t) throw new ServiceError('A task needs a title.', 'invalid', 400);
      fm.title = t;
      doc.preamble = `# ${t}`;
    }
    if (patch.description !== undefined) doc.sections = setSection(doc.sections, 'Description', patch.description.trim());
    if (patch.plan_first !== undefined) fm.plan_first = fm.created_via === 'todo' ? true : patch.plan_first;
    if (patch.lead !== undefined) fm.lead = patch.lead;
    if (patch.review_rounds !== undefined) {
      if (!Number.isInteger(patch.review_rounds) || patch.review_rounds < 0 || patch.review_rounds > 5)
        throw new ServiceError('review_rounds must be an integer from 0 to 5.', 'invalid', 400);
      fm.review_rounds = patch.review_rounds;
    }
    if (patch.review_at !== undefined) {
      if (!patch.review_at.every((s) => s === 'plan' || s === 'changes')) throw new ServiceError('review_at must be plan/changes.', 'invalid', 400);
      fm.review_at = [...new Set(patch.review_at)];
    }
    if (patch.depends_on !== undefined) {
      const deps = [...new Set(patch.depends_on)];
      for (const d of deps) {
        if (d === taskId) throw new ServiceError('A task cannot depend on itself.', 'invalid', 400);
        if (!this.repo.readTask(d)) throw new ServiceError(`Dependency ${d} does not exist.`, 'invalid', 400);
      }
      if (this.wouldCycle(taskId, deps)) throw new ServiceError('That dependency would create a cycle.', 'invalid', 400);
      fm.depends_on = deps;
    }
    fm.updated = new Date().toISOString();
    this.repo.writeTask(doc);
    this.changed([taskId], `edit ${taskId}`);
    return doc;
  }

  private wouldCycle(taskId: EntityId, deps: EntityId[]): boolean {
    const seen = new Set<string>();
    const stack = [...deps];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === taskId) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(this.repo.readTask(id)?.frontmatter.depends_on ?? []));
    }
    return false;
  }

  /** R2-4: delete a draft task (user). */
  deleteDraftTask(taskId: EntityId): void {
    this.assertWritable();
    const doc = this.getTask(taskId);
    if (doc.frontmatter.status !== 'draft') throw new ServiceError(`Only draft tasks can be deleted; ${taskId} is ${doc.frontmatter.status}.`, 'not_draft');
    const f = this.repo.findFile(taskId);
    if (f) fs.rmSync(f.absPath, { force: true });
    const req = this.repo.readRequest(doc.frontmatter.parent);
    if (req) {
      req.frontmatter.tasks = req.frontmatter.tasks.filter((t) => t !== taskId);
      req.frontmatter.updated = new Date().toISOString();
      this.repo.writeRequest(req);
    }
    this.changed([taskId, doc.frontmatter.parent], `delete draft ${taskId}`);
  }

  /** Write the plan text into the task's Plan section (runtime output, not a transition). */
  setTaskPlan(taskId: EntityId, plan: string): void {
    this.assertWritable();
    const doc = this.getTask(taskId);
    doc.sections = setSection(doc.sections, 'Plan', normalizeEmbeddedMarkdown(plan, 'Plan'));
    doc.frontmatter.updated = new Date().toISOString();
    this.repo.writeTask(doc);
    this.changed([taskId], `${taskId} plan`);
  }

  setTaskBranch(taskId: EntityId, branch: string): void {
    this.assertWritable();
    const doc = this.getTask(taskId);
    doc.frontmatter.branch = branch;
    doc.frontmatter.updated = new Date().toISOString();
    this.repo.writeTask(doc);
    this.changed([taskId], `${taskId} branch ${branch}`);
  }

  // ------------------------------------------------------------------ runtime (DB only)

  appendMessage(m: {
    entityId: string;
    sessionId?: string | null;
    turnId?: number | null;
    role: MessageRole;
    kind: MessageKind;
    content: unknown;
    delivery?: 'queued' | 'delivered' | null;
  }): MessageView {
    const msg = this.store.addMessage({ projectId: this.id, ...m });
    this.bus.emit({ type: 'message', projectId: this.id, entityId: m.entityId, message: msg });
    return msg;
  }

  setStatusLine(entityId: string, text: string): void {
    const t = text.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (t) this.store.setStatusLine(this.id, entityId, t);
    else this.store.clearStatusLine(this.id, entityId);
    this.bus.emit({ type: 'status_line', projectId: this.id, entityId, text: t });
  }

  raiseNeedsYou(entityId: string, reason: NeedsYouReason, detail = ''): void {
    this.store.raiseNeedsYou(this.id, entityId, reason, detail);
    this.bus.emit({ type: 'needs_you', projectId: this.id, entityId, reason, detail, count: this.needsYouCount() });
    this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [entityId] });
  }

  clearNeedsYou(entityId: string, reason?: NeedsYouReason): number {
    const n = this.store.clearNeedsYou(this.id, entityId, reason);
    if (n > 0) {
      this.bus.emit({ type: 'needs_you', projectId: this.id, entityId, reason: null, detail: '', count: this.needsYouCount() });
      this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [entityId] });
    }
    return this.needsYouCount();
  }

  needsYouCount(): number {
    return this.store.openNeedsYou(this.id).length;
  }

  /** Path inside the repo, for display. */
  rel(abs: string): string {
    return path.relative(this.root, abs).replace(/\\/g, '/');
  }
}
