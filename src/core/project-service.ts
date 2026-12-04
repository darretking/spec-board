// ProjectService: the single writer of board/ and spec/ for one project (architecture.md, D-28).
// Every mutator is synchronous from read to write and goes through the state machine.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { parseConfig } from '../model/config.js';
import path from 'node:path';
import { BoardRepo, writeTextFile } from '../model/repo.js';
import { ModelError } from '../model/errors.js';
import {
  COMMIT_ID_RE,
  isBaseMarker,
  newProposal,
  oneLine,
  planOnlyCommitMessage,
  PROPOSAL_TITLE_MAX,
  proposalCommitMessage,
  proposalPathProblem,
  serializeProposal,
} from '../model/proposal.js';
import { serializeRequest } from '../model/request.js';
import { serializeTask } from '../model/task.js';
import {
  addIndexEntry,
  baseMarker,
  caseCollision,
  contentHash,
  indexLists,
  insertChangelogEntry,
  localDate,
  readSpecFile,
  removeIndexEntry,
  safeSpecTarget,
  SpecPathError,
  specPurpose,
  toLf,
} from './spec-files.js';
import { newRequest } from '../model/request.js';
import { newTask } from '../model/task.js';
import { setSection, getSection, closeOpenFence } from '../model/markdown.js';
import type {
  Actor,
  Column,
  CreatedVia,
  EntityId,
  ProjectConfig,
  ProposalDoc,
  ProposalFrontmatter,
  ProposedFile,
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
import { git, bookkeepingArgs, type RepoState } from '../git/git.js';
import { isPristineScaffold, SCAFFOLD_COMMIT_MESSAGE, untrackedPaths } from '../init/scaffold.js';
import type { Store, NeedsYouReason, MessageView, MessageKind, MessageRole, QuestionRow, ReviewRow } from '../db/store.js';
import { listSpecPaths } from './spec-files.js';
import type { EventBus } from './bus.js';
import { BoardCommitter } from './committer.js';
import { entityLevel, resetEscalation, resolveFor } from './escalation.js';
import { tierLabel } from '../agent/models.js';
import { MODEL_TIERS, type ModelTier, type ModelSetBy, type RequestVerification } from '../model/types.js';
import type { LimitPauseRow, VerificationState } from '../db/store.js';
import { normalizePlanPath, parsePlanHeader, renderPlanHeader, type PlanHeader } from '../model/plan.js';
import { fileMap, planChecks, reviewFocusView, type FileMapEntry, type PlanCheck } from './plan-checks.js';
import type { PlanFile, PlanStep, TaskInterfaces } from '../model/types.js';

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
  // an unclosed fence would swallow every later "## " section of the document
  return closeOpenFence(out.join('\n').trim());
}

/** Review M5 #1: a task title is one line (no newlines, no "#"), at most 120 characters. */
export const TASK_TITLE_MAX = 120;
export function safeTaskTitle(t: string): string {
  return oneLine(t).slice(0, TASK_TITLE_MAX).trim();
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
    /** extra fields for the HTTP error body (e.g. `paths` for proposal_stale) */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** R3-1: a proposal accept holds the project; other board mutators and accepts fail with 409 busy. */
export class BusyError extends ServiceError {
  constructor() {
    super('Specboard is committing an accepted proposal; try again in a moment.', 'busy', 409);
  }
}

/** Errors after which a board write should be retried later instead of failing (off base, busy). */
export function isDeferrable(e: unknown): boolean {
  return e instanceof RepoStateError || e instanceof BusyError;
}

/** Who is creating a proposal (R3-3). For agents the ids come from the session, never from arguments. */
export interface ProposalCaller {
  actor: Actor;
  /** the entity whose session is calling (a REQ for the planner, a TASK for drift) */
  callerEntityId?: EntityId | null;
  /** the task whose session is calling (drift proposals) */
  callerTaskId?: EntityId | null;
}

export interface CreateProposalInput {
  request?: EntityId | null;
  originTask?: EntityId | null;
  title: string;
  summary: string;
  rationale: string;
  /** `base`: what the author saw (R3-4); computed from the checkout when omitted */
  files: { path: string; content: string | null; base?: string }[];
  /** resolved by the caller (the planner passes its worktree HEAD); createProposal runs no git */
  baseCommit?: string | null;
  /** M5 (R5-6): finish_planning's "Spec impact" text, written to the request in the same unit */
  specImpact?: string;
}

/** R5-14: "decisions/ADR-012-foo.md" → 12 (else null). */
export function adrNumber(p: string): number | null {
  const m = /^decisions\/ADR-(\d+)(?:-[^/]*)?\.md$/i.exec(p);
  return m ? Number(m[1]) : null;
}

/** A file in the snapshot taken before an accept writes anything (R3-2). */
interface SnapshotFile {
  abs: string;
  /** content before the accept (null = absent) */
  content: string | null;
  /** R5: contentHash of what the accept wrote (null = it deleted the file) */
  written?: string | null;
}

interface AcceptSnapshot {
  files: SnapshotFile[];
  /** directories the accept created (removed again on rollback), deepest first */
  dirs: string[];
  /** HEAD before the accept (null outside git) */
  headBefore: string | null;
  /** proposal id (the commit carries a `Specboard-Proposal: <id>` trailer, R10) */
  proposal: string;
  message: string;
  /** repo-relative paths passed to git add/commit */
  paths: string[];
  /** the accept commit, recorded as soon as it exists (R10) */
  commit?: string;
}

/** R10: trailer on every accept commit; recovery and non-pending diffs find the commit by it. */
export const PROPOSAL_TRAILER = 'Specboard-Proposal';

/** Internal: the accept commit landed although a git step reported failure. */
class LandedSignal extends Error {}

function readOrNull(abs: string): string | null {
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

export interface ProjectSummary {
  id: string;
  name: string;
  root: string;
  autoPickup: boolean;
  needsYou: number;
  running: number;
  /**
   * M13 (R13-4): the bundled demo project — when it was installed (entities created before that
   * are the demo's imported history, R13-10); null for normal projects
   */
  demo: { installedAt: string } | null;
}

export type RequestView = RequestDoc['frontmatter'] & {
  sections: Section[];
  column: Column | null;
  progress: { done: number; total: number };
  statusLine: string | null;
  needsYou: NeedsYouReason | null;
  /** M5: a clarifier/planner session is running for this request */
  running: boolean;
  queuePosition: number | null;
  /** M5 (R5-15): the latest agent session of the request (role, round, status) */
  session: { role: string; round: number; status: string } | null;
  /** M5: the request's planning round (bumped on reject, R5-4) */
  round: number;
  /**
   * M12 (R12-11): the plan review state of the planning round — `reviewing` (review n of N,
   * live or queued), `revising` (the planner revises after changes were requested); null otherwise.
   */
  planState: { state: 'reviewing' | 'revising'; review: number; rounds: number; revision: number } | null;
  /** M14 (§13): the latest verification run */
  verificationRun: { state: VerificationState; run: number; failedCriteria: number; commandsFailed: number } | null;
  /** M14 (§13): the confidence of the latest plan review vs the bar */
  planConfidence: { value: number; bar: number; belowBar: boolean } | null;
  /** M14 Addendum A (W13): the request's session waits for the usage limit */
  limitWaiting: boolean;
  /** M15 (§6): the structured plan header (null: no plan, or an old prose Plan) */
  planHeader: { goal: string; architecture: string; techStack: string; spec: string[]; constraints: string[]; approach: string } | null;
  /** M15 (§6, R15-6): review-focus items with the tasks whose test steps cover them */
  reviewFocus: { index: number; text: string; tasks: string[] }[];
  /** M15 (§4, R15-14): plan checks — clarifying / proposed requests only; errors show as warnings once proposed */
  planChecks: PlanCheck[];
  /** M15 (§6): the file map of the request's tasks */
  fileMap: FileMapEntry[];
};

/** M5 (R5-5): an open ask_user question as the UI shows it. */
export interface QuestionView {
  id: number;
  entityId: string;
  round: number;
  idx: number;
  text: string;
  options: string[] | null;
}

export type TaskView = TaskDoc['frontmatter'] & {
  sections: Section[];
  column: Column;
  statusLine: string | null;
  queuePosition: number | null;
  running: boolean;
  needsYou: NeedsYouReason | null;
  /** R13-10: a done/abandoned task whose branch does not exist in this checkout */
  branchMissing: boolean;
  /**
   * M14 (§13): the model the next launch uses (the frontmatter keeps `model` as the tier, so the
   * contract's `model: {tier, reason, setBy}` is the frontmatter's model/model_reason/model_set_by).
   */
  effectiveModel: { tier: string | null; id: string | null; source: string; level: number; pending: boolean; clamped: boolean; requestedTier: string | null };
  /** M14 Addendum A: the task's session waits for the usage limit */
  limitWaiting: boolean;
  /** M15 (§6): the no-tests reason (frontmatter no_tests) */
  noTests: string | null;
  /** M15 (§3, R15-3): what the latest task plan lacks from the template (null: complete or no plan) */
  planLint: string[] | null;
};

/** A PR merged on GitHub whose merge commit the local base branch does not contain yet. */
export interface BaseBehindEntry {
  taskId: string;
  prNumber: number;
  /** the PR's merge commit (prs.merged_sha) */
  sha: string;
  base: string;
}

/** M12 (R12-11): what the proposal dock shows about the plan review of a planning proposal. */
export interface ProposalPlanReview {
  /** the configured maximum reviews per planning round */
  rounds: number;
  /** reviews attached at propose time, oldest first */
  reviews: ReviewRow[];
  /** the last review requested changes (rounds used up, or the user proposed the last plan) */
  openFindings: boolean;
  /** the user skipped the plan review */
  skipped: boolean;
  /** draft tasks changed (PATCH) after the last review */
  editedAfterReview: string[];
  /** review #8: the plan differs from what the last reviewer was given (that review's round), else null */
  planChangedAfterReview: number | null;
  /** current draft tasks (finding targets link to them; deleted/renamed ones fall back to text) */
  drafts: { id: string; title: string }[];
  /** messages the user sent during the review (held; delivered to the clarifier if the plan is rejected) */
  heldMessages: string[];
  /** M14 (§4): the last review's confidence and the bar */
  confidence: { value: number; bar: number; belowBar: boolean } | null;
  /** M14 (R14-9): accepting needs acknowledgeBelowBar (below the bar, or a due review was skipped) */
  ackRequired: boolean;
}

/** Card note of a task auto pickup skips until the user pulls (base_behind). */
export const WAIT_PULL_PREFIX = 'Waiting for you to pull';

export interface BoardSnapshot {
  project: ProjectSummary;
  config: ProjectConfig;
  repoState: RepoState;
  /** PR merges missing from the local base branch ("base is behind origin", R9-11): pull to get them */
  baseBehind: BaseBehindEntry[];
  requests: RequestView[];
  tasks: TaskView[];
  proposals: { id: string; request: string; originTask: string | null; status: string; summary: string; files: number }[];
  needsYou: { entityId: string; reason: NeedsYouReason; detail: string; raisedAt: string }[];
  /** M5: open ask_user questions (all entities) */
  questions: QuestionView[];
  agents: { running: number; max: number };
  /** M14 Addendum A: the global usage-limit pause */
  limitPause: LimitPauseRow | null;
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
  stopProject?(projectId: string): void | Promise<void>;
  /** R13-7: removal finished (or failed): the project id may launch again */
  releaseProject?(projectId: string): void;
  /** the project's checkout returned to its base branch (retry queued work) */
  onBackOnBase?(projectId: string): void;
  /** M5: a request event was applied (the orchestrator starts/stops clarifier and planner sessions) */
  onRequestEvent?(projectId: string, requestId: string, event: RequestEvent, actor: Actor): void;
  /** M7/M8: a task event was applied (lead wake-ups R6-5, auto pickup R6-12) */
  onTaskEvent?(projectId: string, taskId: string, event: TaskEvent, actor: Actor, res: { from: TaskStatus; to: TaskStatus }): void;
  /** M7 (R6-5): a needs-you flag was raised (subtask errors/questions inform the lead) */
  onNeedsYou?(projectId: string, entityId: string, reason: NeedsYouReason, detail: string): void;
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
  /** M14 (§2): model tier, its reason, and who set it */
  model?: ModelTier | null;
  model_reason?: string | null;
  model_set_by?: ModelSetBy | null;
  /** M5: the task's Acceptance criteria section (planner) */
  acceptance?: string;
  /** M5 (R5-12): position among the request's tasks (1-based); default last */
  order?: number;
  /** M8 (R6-4): a TASK id reserved by a schedule run; creation is idempotent on it */
  id?: EntityId;
  /** M15 (§1.2): the planner's contract for the task */
  files?: PlanFile[];
  interfaces?: TaskInterfaces;
  steps?: PlanStep[];
  no_tests?: string;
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
  /** R3-1: set while an accept holds git.serial (pre-write reads → commit) */
  private acceptInFlight = false;
  /** an acceptProposal call is between its pre-check and its result */
  private accepting = false;
  /** PR merge commits known to be in the base branch (the base only moves forward) */
  private inBase = new Set<string>();
  /** PR merge commit → the base tip it was found missing from (re-checked when the base moves) */
  private missingAt = new Map<string, string>();
  /** M12 review #6: what setPlanReviewConfig last wrote to board/config.yml (its own pending change) */
  private lastConfigWrite: string | null = null;
  /** the last base-behind set computed (the HEAD watch re-pumps and refetches when it changes) */
  private lastBehindKey = '';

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
        // ORIG_HEAD / FETCH_HEAD / refs: a pull moves the base without touching HEAD (base-behind banner)
        if (f && !/^(HEAD|ORIG_HEAD|FETCH_HEAD|packed-refs|refs|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|SQUASH_MSG|rebase-merge|rebase-apply)$/.test(f)) return;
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
    // A pull that brought in PR merges: the banner goes away and tasks waiting for it can start.
    const seen = this.lastBehindKey;
    const behindChanged = this.baseBehindKey() !== seen;
    if (prev !== 'ok' || this.deferred.length) await this.backOnBase();
    else if (behindChanged) {
      this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [] });
      this.hooks.onBackOnBase?.(this.id);
    }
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
        if (isDeferrable(e)) return;
        process.stderr.write(`specboard: deferred "${op.what}" failed: ${e instanceof Error ? e.message : String(e)}\n`);
      }
      this.deferred.shift();
    }
  }

  // ------------------------------------------------------------------ reads

  config(): ProjectConfig {
    if (!this.configCache) this.configCache = this.adoptBaseBranch(this.repo.readConfig());
    return this.configCache;
  }

  /**
   * The configured base branch does not exist in this repo (e.g. config says "main" because branch
   * detection failed at init, but the repo's branch is "master"), and the checkout is on "main" or
   * "master": that branch is the real base. Adopt it and save it to board/config.yml, so the board
   * isn't read-only for a repo that simply uses the other default name. A configured base that
   * exists is never changed, and feature branches are never adopted.
   */
  private adoptBaseBranch(cfg: ProjectConfig): ProjectConfig {
    if (!this.gitDir) return cfg;
    const base = cfg.base_branch;
    if (git.branchTipSync(this.root, base, this.gitDir)) return cfg;
    const st = git.repoStateSync(this.root, base, this.gitDir);
    const cur = st.branch;
    if (st.state !== 'off_base' || (cur !== 'main' && cur !== 'master')) return cfg;
    if (!git.branchTipSync(this.root, cur, this.gitDir)) return cfg; // unborn branch: nothing to anchor on
    const next = { ...cfg, base_branch: cur };
    try {
      this.repo.writeConfig(next);
      // the committer may not exist yet when config() runs during construction
      this.committer?.touch(`base branch: ${base} → ${cur}`);
    } catch {
      /* read-only file: still use the right base in memory */
    }
    return next;
  }

  reloadConfig(): void {
    this.configCache = null;
  }

  repoState(): RepoState {
    return git.repoStateSync(this.root, this.config().base_branch, this.gitDir);
  }

  /**
   * PR merges (prs.merged_sha of done tasks) the local base branch does not contain yet — the
   * user's base is behind origin after a GitHub merge (R9-11, no auto-pull). Fetch-free:
   * `git merge-base --is-ancestor <mergedSha> <base>`; a commit not fetched yet counts as missing.
   * Synchronous (sync mutators use it); cached per base tip.
   */
  baseBehind(): BaseBehindEntry[] {
    const out = this.computeBaseBehind();
    this.lastBehindKey = out.map((b) => b.sha).join(',');
    return out;
  }

  /** The base-behind set as a comparable key (also remembered as the last one seen). */
  private baseBehindKey(): string {
    this.baseBehind();
    return this.lastBehindKey;
  }

  private computeBaseBehind(): BaseBehindEntry[] {
    if (!this.gitDir) return [];
    const base = this.config().base_branch;
    const rows = this.store.prs({ projectId: this.id }).filter((r) => r.mergedSha && r.base === base && !this.inBase.has(r.mergedSha));
    if (!rows.length) return [];
    const tip = git.branchTipSync(this.root, base, this.gitDir);
    if (!tip) return [];
    const out: BaseBehindEntry[] = [];
    for (const r of rows) {
      const sha = r.mergedSha!;
      if (this.repo.readTask(r.taskId)?.frontmatter.status !== 'done') continue;
      if (this.missingAt.get(sha) !== tip) {
        if (git.isAncestorSync(this.root, sha, tip)) {
          this.inBase.add(sha);
          this.missingAt.delete(sha);
          this.refreshMergedLine(r.taskId, r.number);
          continue;
        }
        this.missingAt.set(sha, tip);
      }
      out.push({ taskId: r.taskId, prNumber: r.number, sha, base });
    }
    return out;
  }

  /**
   * M12 extra: the PR merge is in the local base now (pulled) — the card's "your <base> is behind
   * origin; pull to update" note is stale: it becomes "Merged on GitHub (PR #n)".
   */
  private refreshMergedLine(taskId: string, prNumber: number): void {
    const head = `Merged on GitHub (PR #${prNumber})`;
    const cur = this.store.statusLines(this.id).get(taskId);
    if (cur && cur !== head && cur.startsWith(`${head} — `)) this.setStatusLine(taskId, head);
  }

  /** The dependencies of a task that were merged on GitHub but are not in the local base yet. */
  depsMissingFromBase(task: TaskDoc['frontmatter']): BaseBehindEntry[] {
    if (!task.depends_on.length) return [];
    const deps = new Set(task.depends_on);
    return this.baseBehind().filter((b) => deps.has(b.taskId));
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
      demo: p?.isDemo ? { installedAt: this.store.getDemoInstall(this.id)?.createdAt ?? p.createdAt } : null,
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
    // M14 (§13): one query of the project's escalation rows for every task view
    const escRows = this.store.projectEscalations(this.id);
    const waiting = new Set(this.store.limitWaitingSessions().filter((x) => x.projectId === this.id && x.entityId).map((x) => x.entityId!));
    const verifs = this.store.projectVerifications(this.id);
    const taskViews: TaskView[] = tasks.map((t) => ({
      ...t.frontmatter,
      sections: t.sections,
      column: taskColumn(t.frontmatter.status),
      statusLine: lines.get(t.frontmatter.id) ?? null,
      queuePosition: this.hooks.queuePosition(this.id, t.frontmatter.id),
      running: this.hooks.isRunning(this.id, t.frontmatter.id),
      needsYou: flag(t.frontmatter.id),
      branchMissing: this.branchMissing(t.frontmatter),
      effectiveModel: this.effectiveModel(t.frontmatter.id, escRows),
      limitWaiting: waiting.has(t.frontmatter.id),
      noTests: t.frontmatter.no_tests ?? null,
      planLint: PLAN_LINT_STATUSES.includes(t.frontmatter.status) ? this.planLint(t.frontmatter.id) : null,
    }));
    const requestViews: RequestView[] = requests.map((r) => {
      const ts = r.frontmatter.tasks.map((id) => byId.get(id)).filter((t): t is TaskDoc => !!t);
      const live = ts.filter((t) => t.frontmatter.status !== 'abandoned');
      const rid = r.frontmatter.id;
      const sess = this.store.latestSessionFor(this.id, rid);
      return {
        ...r.frontmatter,
        sections: r.sections,
        column: requestColumn(r.frontmatter.status),
        progress: { done: live.filter((t) => t.frontmatter.status === 'done').length, total: live.length },
        statusLine: lines.get(rid) ?? null,
        needsYou: flag(rid),
        running: this.hooks.isRunning(this.id, rid),
        queuePosition: this.hooks.queuePosition(this.id, rid),
        session: sess ? { role: sess.role, round: sess.round, status: sess.status } : null,
        round: this.store.requestRound(this.id, rid).round,
        planState: this.planStateView(r.frontmatter),
        verificationRun: verificationRunView(verifs.filter((v) => v.requestId === rid).at(-1)),
        planConfidence: this.planConfidence(rid),
        limitWaiting: waiting.has(rid),
        ...this.planViews(r, ts),
      };
    });
    const summary = this.summary();
    summary.running = taskViews.filter((t) => t.running).length;
    return {
      project: summary,
      config: this.config(),
      repoState: this.repoState(),
      baseBehind: this.baseBehind(),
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
      questions: this.store.openQuestions(this.id).map(questionView),
      agents: { running: this.hooks.runningCount(), max: this.hooks.maxAgents() },
      limitPause: this.store.getLimitPause(),
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * R13-10: a finished task whose branch this checkout does not have (deleted after the merge, or
   * an imported board). Reads ref files only (loose, then packed-refs); no git process.
   */
  private branchMissing(fm: TaskDoc['frontmatter']): boolean {
    if (!fm.branch || (fm.status !== 'done' && fm.status !== 'abandoned') || !this.gitDir) return false;
    let common = this.gitDir;
    try {
      common = path.resolve(this.gitDir, fs.readFileSync(path.join(this.gitDir, 'commondir'), 'utf8').trim());
    } catch {
      /* not a linked worktree */
    }
    if (fs.existsSync(path.join(common, 'reftable'))) return false; // reftable: cannot tell cheaply
    const ref = `refs/heads/${fm.branch}`;
    if (fs.existsSync(path.join(common, ...ref.split('/')))) return false;
    try {
      return !fs.readFileSync(path.join(common, 'packed-refs'), 'utf8').split(/\r?\n/).some((l) => l.trim().endsWith(` ${ref}`));
    } catch {
      return true;
    }
  }

  /**
   * M15 (§6, R15-14): the request's plan header, review focus, file map and checks. Checks are
   * computed for clarifying / proposed requests only; once proposed, error-level checks show as
   * warnings (a draft deleted after finish_planning never blocks Accept).
   */
  planViews(r: RequestDoc, tasks: TaskDoc[]): Pick<RequestView, 'planHeader' | 'reviewFocus' | 'planChecks' | 'fileMap'> {
    const st = r.frontmatter.status;
    const drafts = tasks.filter((t) => t.frontmatter.status === 'draft');
    const live = tasks.filter((t) => t.frontmatter.status !== 'abandoned');
    const planning = st === 'clarifying' || st === 'proposed' || (st === 'intake' && r.frontmatter.clarification_skipped === true);
    let checks: PlanCheck[] = [];
    if (planning && drafts.length && this.config().plans.structured) {
      try {
        checks = planChecks({ req: r, drafts, staged: this.stagedForChecks(r) });
        if (st === 'proposed') checks = checks.map((c) => (c.level === 'error' ? { ...c, level: 'warning' as const } : c));
      } catch {
        checks = [];
      }
    }
    return {
      planHeader: parsePlanHeader(getSection(r.sections, 'Plan')),
      reviewFocus: reviewFocusView(r, planning ? drafts : live),
      planChecks: checks,
      fileMap: fileMap(planning ? drafts : live),
    };
  }

  /** M15: the staged (or proposed) spec files with their accepted content, for the proportion check. */
  stagedForChecks(r: RequestDoc): { path: string; content: string | null; current: string | null }[] {
    const rid = r.frontmatter.id;
    let files: { path: string; content: string | null }[] = [];
    if (r.frontmatter.status === 'proposed' && r.frontmatter.proposal) files = this.repo.readProposal(r.frontmatter.proposal)?.files ?? [];
    else files = this.store.planningDraft(this.id, rid, this.store.requestRound(this.id, rid).round)?.files ?? [];
    return files.map((f) => ({ path: f.path, content: f.content, current: readSpecFile(this.repo.paths.spec, f.path) }));
  }

  /** M15 (§3): the lint of the task's latest plan message (null: none, or the plan was complete). */
  planLint(taskId: EntityId): string[] | null {
    const last = [...this.store.messagesFor(this.id, taskId)].reverse().find((m) => m.kind === 'plan');
    const lint = (last?.content as { lint?: unknown } | null)?.lint;
    return Array.isArray(lint) && lint.length ? lint.map(String) : null;
  }

  /** M12 (R12-11): the derived plan review state of a request (card, chips, filters). */
  planStateView(f: RequestDoc['frontmatter']): RequestView['planState'] {
    const being = f.status === 'clarifying' || (f.status === 'intake' && f.clarification_skipped === true);
    if (!being) return null;
    const rr = this.store.requestRound(this.id, f.id);
    if (rr.planState !== 'reviewing' && rr.planState !== 'revising') return null;
    const used = this.store.planReviewsUsed(this.id, f.id, rr.round, rr.planEpoch);
    const rounds = this.config().plan_review.rounds;
    return { state: rr.planState, review: rr.planState === 'reviewing' ? used + 1 : used, rounds, revision: rr.revision };
  }

  /**
   * M14 (§8, §13): write model / escalation / verify / plan_review.min_confidence keys of
   * board/config.yml (a board commit, like setPlanReviewConfig). Each entry is a key path and a
   * value; parseConfig validates the result (ModelError → 400 with the key path).
   */
  async setConfigKeys(entries: [string[], unknown][]): Promise<{ config: ProjectConfig; changed: boolean }> {
    this.assertWritable();
    if (!entries.length) return { config: this.config(), changed: false };
    if (this.gitDir) {
      const st = await git.read(this.root, ['status', '--porcelain', '--', 'board/config.yml']);
      if (st.code === 0 && /^.M|^M/m.test(st.stdout) && readOrNull(this.repo.paths.config) !== this.lastConfigWrite) {
        throw new ServiceError('board/config.yml has uncommitted changes; commit or discard them first.', 'config_dirty', 409);
      }
    }
    this.assertWritable();
    const file = this.repo.paths.config;
    const raw = fs.readFileSync(file, 'utf8');
    const doc = YAML.parseDocument(raw);
    for (const [k, v] of entries) doc.setIn(k, v);
    let text = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
    if (raw.includes('\r\n')) text = text.replace(/\r?\n/g, '\r\n');
    if (text === raw) return { config: this.config(), changed: false };
    try {
      parseConfig(text, file);
    } catch (e) {
      throw new ServiceError(e instanceof Error ? e.message.replace(/^.*?:\s(?=")/, '') : String(e), 'invalid', 400);
    }
    writeTextFile(file, text);
    this.lastConfigWrite = readOrNull(file);
    this.reloadConfig();
    this.changed([], 'model and quality settings');
    return { config: this.config(), changed: true };
  }

  /**
   * M12 (R12-9, R11 Settings): change the project's plan review settings in board/config.yml
   * (a board write: committed like any other board change).
   */
  async setPlanReviewConfig(patch: { rounds?: unknown; tasks?: unknown }): Promise<{ config: ProjectConfig; changed: boolean }> {
    this.assertWritable();
    const cur = this.config().plan_review;
    const next = { ...cur };
    if (patch.rounds !== undefined) {
      const r = patch.rounds;
      if (typeof r !== 'number' || !Number.isInteger(r) || r < 0 || r > 3) throw new ServiceError('plan_review.rounds must be an integer from 0 to 3.', 'invalid', 400);
      next.rounds = r;
    }
    if (patch.tasks !== undefined) {
      if (typeof patch.tasks !== 'boolean') throw new ServiceError('plan_review.tasks must be true or false.', 'invalid', 400);
      next.tasks = patch.tasks;
    }
    // review #6: nothing to change → no write
    if (next.rounds === cur.rounds && next.tasks === cur.tasks) return { config: this.config(), changed: false };
    // review #6: never mix this edit into the user's own uncommitted config.yml changes
    // (a pending board commit of our own previous write is not the user's change)
    if (this.gitDir) {
      const st = await git.read(this.root, ['status', '--porcelain', '--', 'board/config.yml']);
      // a committed config.yml changed by hand (an untracked or just-added one is Specboard's own init)
      if (st.code === 0 && /^.M|^M/m.test(st.stdout) && readOrNull(this.repo.paths.config) !== this.lastConfigWrite) {
        throw new ServiceError('board/config.yml has uncommitted changes; commit or discard them first.', 'config_dirty', 409);
      }
    }
    this.assertWritable();
    // review #6: edit only the plan_review node (comments, key order and unknown keys survive)
    const file = this.repo.paths.config;
    const raw = fs.readFileSync(file, 'utf8');
    const doc = YAML.parseDocument(raw);
    doc.setIn(['plan_review', 'rounds'], next.rounds);
    doc.setIn(['plan_review', 'tasks'], next.tasks);
    let text = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
    if (raw.includes('\r\n')) text = text.replace(/\r?\n/g, '\r\n');
    parseConfig(text, file); // still valid
    writeTextFile(file, text);
    this.lastConfigWrite = readOrNull(file);
    this.reloadConfig();
    this.changed([], 'plan review settings');
    return { config: this.config(), changed: true };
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
      reviewDue: this.reviewDue(task),
    };
  }

  /** R2-8 / A1: whether an AI review round is still due per stage (rounds used from the DB). */
  reviewDue(task: TaskDoc['frontmatter']): { plan: boolean; changes: boolean } {
    const due = (stage: ReviewStage) =>
      task.review_rounds > 0 && task.review_at.includes(stage) && this.store.reviewRoundsUsed(this.id, task.id, stage) < task.review_rounds;
    return { plan: due('plan'), changes: due('changes') };
  }

  // ------------------------------------------------------------------ guard

  private assertWritable(): void {
    if (this.acceptInFlight) throw new BusyError();
    this.assertOnBase();
  }

  /** The checkout guard alone (D-27, R2-6). */
  private assertOnBase(): void {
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

  /**
   * Save an image pasted into the New request dialog under board/attachments/ (committed with
   * the board, so agents in any worktree can open it). The bytes must really be the image type
   * claimed. Returns the repo-relative path the request text refers to.
   */
  saveAttachment(bytes: Buffer, mime: string): { path: string } {
    this.assertWritable();
    const ext = imageExt(bytes, mime);
    if (!ext) throw new ServiceError('Only PNG, JPEG, GIF or WebP images can be attached.', 'invalid', 400);
    if (bytes.length > ATTACHMENT_MAX_BYTES) throw new ServiceError(`Images are limited to ${ATTACHMENT_MAX_BYTES / 1024 / 1024} MB.`, 'invalid', 413);
    const dir = path.join(this.repo.paths.board, 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const name = `${stamp}-${createHash('sha256').update(bytes).digest('hex').slice(0, 8)}.${ext}`;
    fs.writeFileSync(path.join(dir, name), bytes);
    const rel = `board/attachments/${name}`;
    this.changed([], `add ${rel}`);
    return { path: rel };
  }

  createRequest(actor: Actor, input: { text: string; title?: string; taskDefaults?: TaskDefaults; terminalLabel?: string }): RequestDoc {
    this.assertWritable();
    const text = input.text.trim();
    if (!text) throw new ServiceError('A request needs some text.', 'invalid', 400);
    const firstLine = text.split(/\r?\n/)[0]!.trim();
    const title = (input.title?.trim() || firstLine).slice(0, 80);
    const id = this.repo.nextId('REQ');
    const doc = newRequest({ id, title, text });
    if (actor !== 'user') doc.frontmatter.created_by = actor;
    // M10 (R9-13): filed by a terminal client (created_by agent, no auto-clarify)
    if (input.terminalLabel !== undefined) {
      doc.frontmatter.created_by = 'agent';
      doc.frontmatter.created_via = 'terminal';
      doc.frontmatter.terminal_label = oneLine(input.terminalLabel).slice(0, 60);
    }
    if (input.taskDefaults) doc.frontmatter.task_defaults = input.taskDefaults;
    this.repo.writeRequest(doc);
    this.changed([id], `add ${id} ${title}`);
    return doc;
  }

  /**
   * Fire a request event. R3-5: `accept_proposal` / `reject_proposal` happen only through
   * acceptProposal / rejectProposal (`internal`), never from a route or another caller.
   */
  requestEvent(actor: Actor, requestId: EntityId, event: RequestEvent, opts: { internal?: boolean; callerEntityId?: EntityId | null } = {}): TransitionResult<RequestStatus> {
    this.assertWritable();
    const doc = this.getRequest(requestId);
    if ((event.type === 'accept_proposal' || event.type === 'reject_proposal') && !opts.internal) {
      return {
        ok: false,
        from: doc.frontmatter.status,
        code: 'forbidden_actor',
        reason: `"${event.type}" happens only by accepting or rejecting the proposal itself.`,
      };
    }
    const taskStatuses = doc.frontmatter.tasks
      .map((t) => this.repo.readTask(t)?.frontmatter.status)
      .filter((s): s is TaskStatus => !!s);
    const res = transitionRequest({ actor, request: doc.frontmatter, taskStatuses, threshold: this.config().confidence_threshold, callerEntityId: opts.callerEntityId ?? null }, event);
    if (!res.ok) return res;
    if (event.type === 'skip_clarification') {
      // review #10: skipping makes sense only while clarification is still open
      const f = doc.frontmatter;
      const why = f.clarification_skipped
        ? 'Clarification was already skipped.'
        : f.status === 'clarifying' && f.confidence !== null && f.confidence >= this.config().confidence_threshold
          ? 'Clarification is already complete; the planner takes over.'
          : this.plannerBusy(requestId)
            ? 'A planner is already working on this request.'
            : this.store.requestRound(this.id, requestId).planState !== 'planning'
              ? 'The plan is already written and under independent review.'
              : null;
      if (why) return { ok: false, from: res.from, code: 'guard_failed', reason: why };
    }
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
          this.store.closeQuestions(this.id, tid);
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
    // R5-11: these end the clarifier's questions; R5-12: and any staged planning proposal.
    if (['cancel', 'activate_direct', 'skip_clarification', 'reject_proposal'].includes(event.type)) this.closeQuestions(requestId);
    if (['cancel', 'activate_direct', 'reject_proposal'].includes(event.type)) this.store.deletePlanningDrafts(this.id, requestId);
    // M12 (R12-7): cancel / activate_direct end any plan review (a queued reviewer re-checks state)
    if (event.type === 'cancel' || event.type === 'activate_direct') this.store.setPlanState(this.id, requestId, { planState: 'planning', revision: 0, finishedRevision: null });
    // R5-4: a rejected plan starts a new round (the clarifier restarts fresh, the planner too).
    if (event.type === 'reject_proposal') this.store.bumpRequestRound(this.id, requestId);
    this.changed(touched, `${requestId} ${event.type.replace(/_/g, ' ')}`);
    this.hooks.onRequestEvent?.(this.id, requestId, event, actor);
    return res;
  }

  /** A planner session of the request is starting/running, or a planner is queued (review #10). */
  private plannerBusy(requestId: EntityId): boolean {
    const s = this.store.latestSessionFor(this.id, requestId);
    if (s?.role === 'planner' && (s.status === 'running' || s.status === 'starting')) return true;
    return this.store.queue().some((q) => q.projectId === this.id && q.entityId === requestId && q.role === 'planner');
  }

  /** R5-11: close an entity's open questions and clear its question flag. */
  closeQuestions(entityId: EntityId): number {
    const n = this.store.closeQuestions(this.id, entityId);
    this.clearNeedsYou(entityId, 'question');
    if (n) this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [entityId] });
    return n;
  }

  /** M5: open questions of an entity (D-29, R5-5). */
  openQuestions(entityId: EntityId): QuestionRow[] {
    return this.store.openQuestions(this.id, entityId);
  }

  /** Write one request section (agent text goes through normalizeEmbeddedMarkdown). */
  setRequestSection(requestId: EntityId, heading: (typeof REQUEST_SECTIONS)[number], markdown: string): RequestDoc {
    this.assertWritable();
    const doc = this.getRequest(requestId);
    doc.sections = setSection(doc.sections, heading, normalizeEmbeddedMarkdown(markdown, heading), REQUEST_SECTIONS);
    doc.frontmatter.updated = new Date().toISOString();
    this.repo.writeRequest(doc);
    this.changed([requestId], `${requestId} ${heading.toLowerCase()}`);
    return doc;
  }

  /** M15 (§1.2): set_plan — the Plan section under fixed headings, and review_focus in frontmatter. */
  setRequestPlan(requestId: EntityId, header: PlanHeader): RequestDoc {
    this.assertWritable();
    const doc = this.getRequest(requestId);
    doc.sections = setSection(doc.sections, 'Plan', renderPlanHeader(header), REQUEST_SECTIONS);
    if (header.review_focus.length) doc.frontmatter.review_focus = header.review_focus.map((x) => x.replace(/\s+/g, ' ').trim());
    else delete doc.frontmatter.review_focus;
    doc.frontmatter.updated = new Date().toISOString();
    this.repo.writeRequest(doc);
    this.changed([requestId], `${requestId} plan`);
    return doc;
  }

  /**
   * M15 (§1.2, R15-7): the planner's update_task — change a draft in place. Never the model fields
   * (set_task_model does that). Absent fields stay; no_tests "" clears the escape.
   */
  updateDraftTask(
    taskId: EntityId,
    patch: { title?: string; description?: string; acceptance?: string; spec_refs?: string[]; depends_on?: string[]; files?: PlanFile[]; interfaces?: TaskInterfaces; steps?: PlanStep[]; no_tests?: string },
  ): TaskDoc {
    this.assertWritable();
    const doc = this.getTask(taskId);
    if (doc.frontmatter.status !== 'draft') throw new ServiceError(`${taskId} is ${doc.frontmatter.status}, not a draft.`, 'not_draft', 409);
    const fm = doc.frontmatter;
    if (patch.title !== undefined) {
      const t = safeTaskTitle(patch.title);
      if (!t) throw new ServiceError('A task needs a title.', 'invalid', 400);
      fm.title = t;
      doc.preamble = `# ${t}`;
    }
    if (patch.description !== undefined) doc.sections = setSection(doc.sections, 'Description', normalizeEmbeddedMarkdown(patch.description, 'Description'), TASK_SECTION_ORDER);
    if (patch.acceptance !== undefined) doc.sections = setSection(doc.sections, 'Acceptance criteria', normalizeEmbeddedMarkdown(patch.acceptance, 'Acceptance criteria'), TASK_SECTION_ORDER);
    if (patch.spec_refs !== undefined) fm.spec_refs = [...patch.spec_refs];
    if (patch.depends_on !== undefined) fm.depends_on = [...new Set(patch.depends_on)];
    applyContract(doc, patch);
    fm.updated = new Date().toISOString();
    this.repo.writeTask(doc);
    this.changed([taskId], `${taskId} updated by the planner`);
    return doc;
  }

  /**
   * R5-10: record one clarification round — confidence, a log line, conflicts, assumptions
   * (deduped by text). Refuses a confidence at or above the threshold while questions are open.
   * Returns whether the threshold was reached (the caller then fires `clarified`).
   */
  recordClarification(
    requestId: EntityId,
    input: { confidence: number; summary: string; assumptions: string[]; conflicts: string[] },
  ): { round: number; reached: boolean; threshold: number } {
    this.assertWritable();
    const doc = this.getRequest(requestId);
    if (doc.frontmatter.status !== 'clarifying') throw new ServiceError(`${requestId} is ${doc.frontmatter.status}, not clarifying.`, 'invalid_state');
    const c = input.confidence;
    if (!Number.isInteger(c) || c < 0 || c > 100) throw new ServiceError('confidence must be an integer from 0 to 100.', 'invalid', 400);
    const threshold = this.config().confidence_threshold;
    if (c >= threshold && this.store.openQuestions(this.id, requestId).length) {
      throw new ServiceError(`Questions are still open; you can't reach ${threshold}% before they are answered.`, 'questions_open');
    }
    const summary = input.summary.replace(/\s+/g, ' ').trim();
    if (!summary) throw new ServiceError('round_summary is required.', 'invalid', 400);
    const log = getSection(doc.sections, 'Clarification log') ?? '';
    let round = 0;
    for (const m of log.matchAll(/^- Round (\d+)\b/gm)) round = Math.max(round, Number(m[1]));
    round++;
    const lines = [`- Round ${round} (${new Date().toISOString().slice(0, 10)}): ${summary} — confidence ${c}%`];
    for (const k of input.conflicts.map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean)) lines.push(`  - Conflict: ${k}`);
    doc.sections = setSection(doc.sections, 'Clarification log', normalizeEmbeddedMarkdown(`${log ? log + '\n' : ''}${lines.join('\n')}`, 'Clarification log'), REQUEST_SECTIONS);
    const prev = getSection(doc.sections, 'Assumptions') ?? '';
    const have = new Set(prev.split('\n').map((l) => l.replace(/^\s*[-*]\s+/, '').trim().toLowerCase()).filter(Boolean));
    const add: string[] = [];
    for (const a of input.assumptions.map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
      if (have.has(a.toLowerCase())) continue;
      have.add(a.toLowerCase());
      add.push(`- ${a}`);
    }
    if (add.length) doc.sections = setSection(doc.sections, 'Assumptions', normalizeEmbeddedMarkdown(`${prev ? prev + '\n' : ''}${add.join('\n')}`, 'Assumptions'), REQUEST_SECTIONS);
    doc.frontmatter.confidence = c;
    doc.frontmatter.updated = new Date().toISOString();
    this.repo.writeRequest(doc);
    this.changed([requestId], `${requestId} clarification round ${round}`);
    return { round, reached: c >= threshold, threshold };
  }

  /**
   * R5-12: a fresh planner launch starts from a clean slate — the request's draft tasks and its
   * staged planning proposal are deleted.
   */
  resetPlanning(requestId: EntityId): string[] {
    this.assertWritable();
    const doc = this.getRequest(requestId);
    this.store.deletePlanningDrafts(this.id, requestId);
    this.store.setFinishedRound(this.id, requestId, null);
    // M12 (R12-1): a fresh planner starts the round's plan_state machine over
    // M12 review #2: a new plan epoch — earlier reviews no longer count or attach
    this.store.setPlanState(this.id, requestId, { planState: 'planning', revision: 0, finishedRevision: null, baseCommit: null, bumpEpoch: true });
    const removed = this.deleteDraftTasks(doc, 'planner');
    if (removed.length) {
      doc.frontmatter.updated = new Date().toISOString();
      this.repo.writeRequest(doc);
      this.changed([requestId, ...removed], `${requestId} reset planning drafts`);
    }
    return removed;
  }

  /** Delete draft task files of a request and drop them from request.tasks (D-1). Caller writes the request. */
  private deleteDraftTasks(doc: RequestDoc, onlyVia?: CreatedVia): string[] {
    const removed: string[] = [];
    doc.frontmatter.tasks = doc.frontmatter.tasks.filter((tid) => {
      const t = this.repo.readTask(tid);
      if (t?.frontmatter.status !== 'draft') return true;
      if (onlyVia && t.frontmatter.created_via !== onlyVia) return true;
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
    // R6-4: a schedule run's reserved id that already exists means the task was created before
    let reservedId = input.id;
    if (reservedId) {
      const existing = this.repo.readTask(reservedId);
      // review fix #2: adopt only this schedule's own task; any other holder of the id → a fresh id
      if (existing && existing.frontmatter.created_via === 'schedule' && existing.frontmatter.parent === input.request) return existing;
      if (existing) reservedId = undefined;
    }
    // R6-3: the scheduler may add a task to a done request (tasks_changed then derives active)
    const scheduled = actor === 'system' && input.createdVia === 'schedule' && rs === 'done';
    if ((rs === 'done' && !scheduled) || rs === 'cancelled') {
      throw new ServiceError(`Request ${input.request} is ${rs}; it can't take new tasks.`, 'request_closed');
    }
    if (actor === 'user' && rs !== 'active' && rs !== 'verifying') {
      throw new ServiceError(`Request ${input.request} is ${rs}; activate it before adding tasks directly.`, 'request_not_active');
    }
    // R5-2: planner tasks only while the request is being planned (before the proposal).
    if (actor === 'agent' && input.createdVia === 'planner' && rs !== 'intake' && rs !== 'clarifying') {
      throw new ServiceError(`Request ${input.request} is ${rs}; planner tasks can only be created before the plan is proposed.`, 'request_not_planning');
    }
    const title = safeTaskTitle(input.title);
    if (!title) throw new ServiceError('A task needs a title.', 'invalid', 400);
    const createdVia: CreatedVia = input.createdVia ?? (actor === 'user' ? 'user' : 'todo');
    const td = req.frontmatter.task_defaults;
    const id = reservedId ?? this.nextTaskId();
    const doc = newTask({
      id,
      parent: input.request,
      title,
      description: normalizeEmbeddedMarkdown(input.description ?? '', 'Description'),
      order: input.order ?? req.frontmatter.tasks.length + 1,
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
      model: input.model ?? null,
      model_reason: input.model ? (input.model_reason ?? null) : null,
      model_set_by: input.model ? (input.model_set_by ?? (actor === 'user' ? 'user' : null)) : null,
    });
    if (rs === 'intake' || rs === 'clarifying' || rs === 'proposed') doc.frontmatter.status = 'draft';
    // M12 (R12-9): task plans are reviewed by another agent when plan_review.tasks is on (plan stage
    // only; the changes review stays as configured)
    if (this.config().plan_review.tasks && doc.frontmatter.plan_first) {
      // review #1: with AI review off (0 rounds) only the plan is reviewed — no changes review appears
      if (doc.frontmatter.review_rounds <= 0) doc.frontmatter.review_at = ['plan'];
      else if (!doc.frontmatter.review_at.includes('plan')) doc.frontmatter.review_at = ['plan', ...doc.frontmatter.review_at];
      doc.frontmatter.review_rounds = Math.max(doc.frontmatter.review_rounds, 1);
    }
    if (input.acceptance?.trim()) doc.sections = setSection(doc.sections, 'Acceptance criteria', normalizeEmbeddedMarkdown(input.acceptance, 'Acceptance criteria'));
    applyContract(doc, input);
    this.repo.writeTask(doc);
    req.frontmatter.tasks = [...req.frontmatter.tasks, id];
    const renumbered: string[] = [];
    if (input.order !== undefined && doc.frontmatter.status === 'draft') {
      // R5-12 / review #8: an ordered insert renumbers the request's drafts 1..n
      const drafts = req.frontmatter.tasks
        .filter((t) => t !== id)
        .map((t) => this.repo.readTask(t))
        .filter((t): t is TaskDoc => t?.frontmatter.status === 'draft')
        .sort((a, b) => a.frontmatter.order - b.frontmatter.order);
      const at = Math.max(0, Math.min(input.order - 1, drafts.length));
      const seq = [...drafts.slice(0, at), doc, ...drafts.slice(at)];
      seq.forEach((t, i) => {
        if (t === doc) {
          doc.frontmatter.order = i + 1;
          this.repo.writeTask(doc);
        } else if (t.frontmatter.order !== i + 1) {
          t.frontmatter.order = i + 1;
          t.frontmatter.updated = doc.frontmatter.created;
          this.repo.writeTask(t);
          renumbered.push(t.frontmatter.id);
        }
      });
      const rank = new Map(seq.map((t, i) => [t.frontmatter.id, i]));
      req.frontmatter.tasks = [...req.frontmatter.tasks].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
    }
    req.frontmatter.updated = doc.frontmatter.created;
    if (scheduled || rs === 'verifying') {
      // R6-3: the new task reopens the done request; M14 (§5.3): a task added while verifying → active
      const statuses = req.frontmatter.tasks.map((t) => (t === id ? doc.frontmatter.status : this.repo.readTask(t)?.frontmatter.status)).filter((x): x is TaskStatus => !!x);
      const rr = transitionRequest({ actor: 'system', request: req.frontmatter, taskStatuses: statuses }, { type: 'tasks_changed' });
      if (rr.ok) req.frontmatter.status = rr.to;
    }
    this.repo.writeRequest(req);
    this.changed([id, input.request, ...renumbered], `add ${id} ${title}`);
    // M14 (§5.3): a task added while verifying moves the request back to active — the open run is superseded
    if (rs === 'verifying') this.hooks.onRequestEvent?.(this.id, input.request, { type: 'tasks_changed' }, actor);
    return doc;
  }

  /** The next TASK id, skipping ids reserved by pending schedule runs (R6-4). */
  nextTaskId(): EntityId {
    const reserved = this.store.reservedTaskIds(this.id);
    const n = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);
    const fromRepo = this.repo.nextId('TASK');
    const max = Math.max(n(fromRepo) - 1, ...reserved.map(n));
    return `TASK-${String(max + 1).padStart(3, '0')}`;
  }

  taskEvent(actor: Actor, taskId: EntityId, event: TaskEvent, callerTaskId: EntityId | null = null): TransitionResult<TaskStatus> {
    this.assertWritable();
    const doc = this.getTask(taskId);
    const res = transitionTask(this.taskContext(actor, doc.frontmatter, callerTaskId), event);
    if (!res.ok) return res;
    if (event.type === 'start') {
      // A dependency merged on GitHub is not in the local base yet: the branch would be cut
      // without its code. Manual and auto starts wait until the user pulls.
      const missing = this.depsMissingFromBase(doc.frontmatter);
      if (missing.length) {
        const ids = missing.map((m) => m.taskId);
        const list = ids.length === 1 ? ids[0]! : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
        const one = ids.length === 1;
        return {
          ok: false,
          from: res.from,
          code: 'base_behind',
          reason: `${list} ${one ? 'was' : 'were'} merged on GitHub but your ${missing[0]!.base} doesn't have ${one ? 'it' : 'them'} yet — pull, then start.`,
        };
      }
    }
    const ts = new Date().toISOString();
    if (event.type === 'confirm_plan') doc.frontmatter.plan_confirmed_at = ts;
    if (event.type === 'revise_plan') doc.frontmatter.plan_confirmed_at = null;
    // R2-8: the plan count resets on revise_plan, the changes count on a user reply (R6-7: not an agent's)
    if (event.type === 'revise_plan') this.store.resetReviewRounds(this.id, taskId, 'plan');
    if (event.type === 'reply' && actor === 'user') this.store.resetReviewRounds(this.id, taskId, 'changes');
    // R6-12: a task the user stopped is not auto-picked until the user starts it again
    if (event.type === 'stop' && actor === 'user') this.store.setStoppedByUser(this.id, taskId, true);
    if (event.type === 'start' && actor === 'user') this.store.setStoppedByUser(this.id, taskId, false);
    doc.frontmatter.status = res.to;
    doc.frontmatter.updated = ts;
    this.repo.writeTask(doc);
    // review #5: a stopped, abandoned or finished task has nobody left to answer its questions
    if (event.type === 'stop' || res.to === 'abandoned' || res.to === 'done') this.closeQuestions(taskId);
    const touched = [taskId, doc.frontmatter.parent];
    const closed = (s: TaskStatus) => s === 'done' || s === 'abandoned';
    if (closed(res.from) !== closed(res.to)) {
      const req = this.repo.readRequest(doc.frontmatter.parent);
      if (req) {
        const statuses = req.frontmatter.tasks
          .map((t) => (t === taskId ? res.to : this.repo.readTask(t)?.frontmatter.status))
          .filter((s): s is TaskStatus => !!s);
        const verify = this.shouldVerify(req.frontmatter, new Map([[taskId, { status: res.to, updated: ts, created_via: doc.frontmatter.created_via }]]));
        const rr = transitionRequest({ actor: 'system', request: req.frontmatter, taskStatuses: statuses, verify }, { type: 'tasks_changed' });
        if (rr.ok && rr.to !== req.frontmatter.status) {
          req.frontmatter.status = rr.to;
          req.frontmatter.updated = ts;
          this.repo.writeRequest(req);
        }
      }
    }
    if (event.type === 'start' && this.store.statusLines(this.id).get(taskId)?.startsWith(WAIT_PULL_PREFIX)) this.setStatusLine(taskId, '');
    this.changed(touched, `${taskId} ${event.type.replace(/_/g, ' ')}`);
    this.hooks.onTaskEvent?.(this.id, taskId, event, actor, { from: res.from, to: res.to });
    return res;
  }

  // ------------------------------------------------------------------ M14: models, verification

  /**
   * M14 (§5.1, R14-7, D14-17): closing the last task verifies the request when verification is on,
   * the project is a git repo, and a non-schedule task closed as done after the request was last
   * done (its last verdict, or the newest schedule run that reopened it).
   */
  shouldVerify(req: RequestDoc['frontmatter'], overrides: Map<string, { status: TaskStatus; updated: string; created_via: CreatedVia }> = new Map()): boolean {
    const cfg = this.config();
    if (!cfg.verify.enabled || !this.gitDir) return false;
    const tasks = req.tasks
      .map((id) => {
        const o = overrides.get(id);
        if (o) return { id, ...o };
        const t = this.repo.readTask(id)?.frontmatter;
        return t ? { id, status: t.status, updated: t.updated, created_via: t.created_via, created: t.created } : null;
      })
      .filter((x): x is { id: string; status: TaskStatus; updated: string; created_via: CreatedVia; created?: string } => !!x);
    let lastDone = req.verification?.at ?? '';
    for (const t of tasks) if (t.created_via === 'schedule') {
      const c = (t as { created?: string }).created ?? this.repo.readTask(t.id)?.frontmatter.created ?? '';
      if (c > lastDone) lastDone = c;
    }
    return tasks.some((t) => t.status === 'done' && t.created_via !== 'schedule' && t.updated > lastDone);
  }

  /** M14 (§13): the model the task's next implementer launch uses. */
  effectiveModel(taskId: string, rows?: ReturnType<Store['projectEscalations']>): TaskView['effectiveModel'] {
    try {
      const lv = entityLevel(this.store, this, taskId, 'implementer', rows?.filter((r) => r.entityId === taskId));
      const level = lv.pending ? lv.pending.level : lv.level;
      const r = resolveFor(this.store, this, { role: 'implementer', entityId: taskId, level });
      return { tier: r.tier, id: r.model, source: r.source, level: r.level, pending: !!lv.pending, clamped: r.clamped, requestedTier: r.requestedTier };
    } catch {
      return { tier: null, id: null, source: 'cli_default', level: 0, pending: false, clamped: false, requestedTier: null };
    }
  }

  /** M14 (§13): the latest plan review's confidence vs the bar (current epoch, else the proposal's). */
  planConfidence(rid: string): RequestView['planConfidence'] {
    const bar = this.config().plan_review.min_confidence;
    const req = this.repo.readRequest(rid);
    const fromProposal = req?.frontmatter.proposal ? this.store.reviewsForProposal(this.id, req.frontmatter.proposal) : [];
    const last = this.store.currentPlanReviews(this.id, rid).at(-1) ?? fromProposal.at(-1);
    if (!last || last.confidence === null) return null;
    return { value: last.confidence, bar, belowBar: last.belowBar };
  }

  /**
   * M14 (R14-9): accepting a planning proposal needs acknowledgeBelowBar when its last review was
   * below the bar, or when the user skipped a due review. rounds 0 / min_confidence 0: never.
   */
  proposalNeedsAck(pid: string): boolean {
    const cfg = this.config().plan_review;
    if (cfg.rounds <= 0 || cfg.min_confidence <= 0) return false;
    const p = this.repo.readProposal(pid);
    if (!p || p.frontmatter.origin_task !== null) return false;
    const reviews = this.store.reviewsForProposal(this.id, pid);
    if (reviews.at(-1)?.belowBar) return true;
    const rid = p.frontmatter.request;
    return this.store.messagesFor(this.id, rid).some((m) => {
      const c = m.content as { audit?: string; proposal?: string } | null;
      return c?.audit === 'plan_review_skipped' && c.proposal === pid;
    });
  }

  /**
   * M14 (§2.4): the user changes a task's tier (null = inherit). Any open status; resets escalation
   * (§3.4). The planner's reason is kept as "planner suggested X: …". Takes effect at the next launch.
   */
  setTaskModel(taskId: EntityId, tier: ModelTier | null): TaskDoc {
    this.assertWritable();
    if (tier !== null && !(MODEL_TIERS as readonly string[]).includes(tier)) throw new ServiceError('tier must be haiku, sonnet, opus or null.', 'invalid', 400);
    const doc = this.getTask(taskId);
    const fm = doc.frontmatter;
    if (fm.status === 'done' || fm.status === 'abandoned') throw new ServiceError(`Task ${taskId} is ${fm.status}; its model can't change.`, 'not_editable', 409);
    const prevBy = fm.model_set_by ?? null;
    const prevReason = fm.model_reason ?? null;
    if (tier === null) {
      fm.model = null;
      fm.model_reason = null;
      fm.model_set_by = null;
    } else {
      const kept = prevBy && prevBy !== 'user' && fm.model ? `${prevBy} suggested ${fm.model}${prevReason ? `: ${prevReason}` : ''}` : prevReason;
      fm.model = tier;
      fm.model_reason = kept ? kept.replace(/[\r\n]+/g, ' ').slice(0, 200) : null;
      fm.model_set_by = 'user';
    }
    fm.updated = new Date().toISOString();
    this.repo.writeTask(doc);
    resetEscalation(this.store, this, taskId, 'implementer', 'user_model_change');
    this.appendMessage({ entityId: taskId, role: 'system', kind: 'status', content: { text: tier ? `Model set to ${tierLabel(tier)} by you; it applies from the next launch.` : 'Model set to inherit; it applies from the next launch.', modelChange: { tier } } });
    this.changed([taskId], `${taskId} model ${tier ?? 'inherit'}`);
    return doc;
  }

  /** M14 (D14-22): the planner's set_task_model (a draft of the request being planned). */
  setDraftTaskModel(taskId: EntityId, tier: ModelTier, reason: string, by: ModelSetBy = 'planner'): TaskDoc {
    this.assertWritable();
    const doc = this.getTask(taskId);
    if (doc.frontmatter.model_set_by === 'user' && by !== 'user') throw new ServiceError(`The user set ${taskId}'s model; it can't be changed by the ${by}.`, 'user_choice', 409);
    doc.frontmatter.model = tier;
    doc.frontmatter.model_reason = reason.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
    doc.frontmatter.model_set_by = by;
    doc.frontmatter.updated = new Date().toISOString();
    this.repo.writeTask(doc);
    this.changed([taskId], `${taskId} model ${tier}`);
    return doc;
  }

  /**
   * M14 (§5.2): record a verification outcome on the request (frontmatter `verification`) and, on
   * pass / override, move verifying → done. Synchronous; throws RepoStateError off base.
   */
  recordVerification(rid: EntityId, v: RequestVerification, event: 'verification_passed' | 'override_verification' | null, actor: Actor = 'system'): TransitionResult<RequestStatus> | null {
    this.assertWritable();
    const req = this.getRequest(rid);
    let res: TransitionResult<RequestStatus> | null = null;
    if (event) {
      const taskStatuses = req.frontmatter.tasks.map((t) => this.repo.readTask(t)?.frontmatter.status).filter((x): x is TaskStatus => !!x);
      res = transitionRequest({ actor, request: req.frontmatter, taskStatuses }, event === 'verification_passed' ? { type: 'verification_passed' } : { type: 'override_verification', reason: v.reason ?? '' });
      if (!res.ok) return res;
      req.frontmatter.status = res.to;
    }
    req.frontmatter.verification = v;
    req.frontmatter.updated = new Date().toISOString();
    this.repo.writeRequest(req);
    this.changed([rid], `${rid} verification ${v.result}`);
    if (event && res?.ok) this.hooks.onRequestEvent?.(this.id, rid, event === 'verification_passed' ? { type: 'verification_passed' } : { type: 'override_verification', reason: v.reason ?? '' }, actor);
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
      const t = safeTaskTitle(patch.title);
      if (!t) throw new ServiceError('A task needs a title.', 'invalid', 400);
      fm.title = t;
      doc.preamble = `# ${t}`;
    }
    if (patch.description !== undefined) doc.sections = setSection(doc.sections, 'Description', normalizeEmbeddedMarkdown(patch.description, 'Description'));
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

  // ------------------------------------------------------------------ proposals (M3)

  /**
   * M12 review #8: a hash of the plan as a reviewer sees it — acceptance criteria, plan, Spec impact,
   * the draft tasks (no timestamps) and the proposed spec files. Equal plans hash equally whether
   * the files come from the staged draft or from the proposal made of it.
   */
  planHash(rid: EntityId, files: readonly { path: string; content: string | null }[]): string {
    const req = this.repo.readRequest(rid);
    if (!req) return '';
    const sec = (h: string) => (getSection(req.sections, h) ?? '').replace(/\r\n/g, '\n').trim();
    const drafts = req.frontmatter.tasks
      .map((t) => this.repo.readTask(t))
      .filter((t): t is TaskDoc => t?.frontmatter.status === 'draft')
      .map((t) => {
        const f = t.frontmatter;
        const base: unknown[] = [f.id, f.order, f.title, f.depends_on, f.spec_refs, getSection(t.sections, 'Description') ?? '', getSection(t.sections, 'Acceptance criteria') ?? ''];
        // M15 (R15-7): the contract fields count too — only when set, so an M14 plan keeps its hash
        if (f.files !== undefined || f.interfaces !== undefined || f.no_tests !== undefined || f.steps !== undefined) base.push(f.files ?? null, f.interfaces ?? null, f.no_tests ?? null, f.steps ?? null);
        return base;
      });
    const fl = [...files].map((f) => [f.path.toLowerCase(), f.content === null ? null : f.content.replace(/\r\n/g, '\n')]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const parts: unknown[] = [sec('Acceptance criteria'), sec('Plan'), sec('Spec impact'), drafts, fl];
    if (req.frontmatter.review_focus !== undefined) parts.push(req.frontmatter.review_focus);
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  }

  /** M12 (R12-6, R12-7, R12-11): the plan review attached to a planning proposal (null: drift / none). */
  proposalPlanReview(p: ProposalDoc): ProposalPlanReview | null {
    if (p.frontmatter.origin_task !== null) return null;
    const pid = p.frontmatter.id;
    const rid = p.frontmatter.request;
    const reviews = this.store.reviewsForProposal(this.id, pid);
    const msgs = this.store.messagesFor(this.id, rid);
    const skipped = msgs.some((m) => (m.content as { audit?: string; proposal?: string } | null)?.audit === 'plan_review_skipped' && (m.content as { proposal?: string }).proposal === pid);
    const held = this.store
      .queuedMessages(this.id, rid)
      .filter((m) => (m.content as { held?: boolean } | null)?.held === true)
      .map((m) => String((m.content as { text?: string }).text ?? ''))
      .filter(Boolean);
    if (!reviews.length && !skipped && !held.length) return null;
    const bar = this.config().plan_review.min_confidence;
    const lastR = reviews.at(-1);
    const req = this.repo.readRequest(rid);
    const drafts = (req?.frontmatter.tasks ?? []).map((t) => this.repo.readTask(t)).filter((t): t is TaskDoc => t?.frontmatter.status === 'draft');
    const last = reviews.at(-1);
    // edits after the last review started (its reviewer may have read the older text)
    const after = last ? Date.parse((last.sessionId ? this.store.getSession(last.sessionId)?.createdAt : undefined) ?? last.createdAt) : NaN;
    return {
      rounds: this.config().plan_review.rounds,
      reviews,
      openFindings: !!last && last.verdict !== 'approve',
      skipped,
      editedAfterReview: Number.isFinite(after) ? drafts.filter((t) => Date.parse(t.frontmatter.updated) > after).map((t) => t.frontmatter.id) : [],
      planChangedAfterReview: last?.planHash && last.planHash !== this.planHash(rid, p.files) ? last.round : null,
      drafts: drafts.map((t) => ({ id: t.frontmatter.id, title: t.frontmatter.title })),
      heldMessages: held,
      confidence: lastR && lastR.confidence !== null ? { value: lastR.confidence, bar, belowBar: lastR.belowBar } : null,
      ackRequired: this.proposalNeedsAck(pid),
    };
  }

  getProposal(id: EntityId): ProposalDoc {
    const p = this.repo.readProposal(id);
    if (!p) throw new ServiceError(`Proposal ${id} not found.`, 'not_found', 404);
    return p;
  }

  /** R3-9: needs-you detail for a proposal flag ("PROP-007: <title>"). */
  static proposalFlagDetail(p: Pick<ProposalFrontmatter, 'id' | 'title'>): string {
    return `${p.id}: ${p.title}`;
  }

  /**
   * Check one proposed file path (D-15, R3-8) against the checkout. Returns the current content
   * (null when absent). Throws ServiceError for unsafe paths, collisions and symlinks.
   */
  private checkProposedPath(p: string): string | null {
    const problem = proposalPathProblem(p);
    if (problem) throw new ServiceError(`Invalid spec path "${p}": ${problem}.`, 'invalid_path', 400);
    const lower = p.toLowerCase();
    if (lower === 'index.md' || lower === 'changelog.md') {
      throw new ServiceError(`spec/${p} is maintained by Specboard and can't be proposed.`, 'invalid_path', 400);
    }
    const collision = caseCollision(this.repo.paths.spec, p);
    if (collision !== null) {
      throw new ServiceError(`spec/${p} differs only in case from the existing spec/${collision}; propose the exact path.`, 'case_collision', 400);
    }
    try {
      return readSpecFile(this.repo.paths.spec, p);
    } catch (e) {
      if (e instanceof SpecPathError) throw new ServiceError(e.message, 'unsafe_path', 400);
      throw e;
    }
  }

  /**
   * Validate proposed files (D-15, R3-4, R3-8) without writing anything: paths, duplicates,
   * deletions of existing files only, base markers (required for agents).
   */
  validateProposalFiles(actor: Actor, input: { path: string; content: string | null; base?: string }[]): ProposedFile[] {
    const seen = new Set<string>();
    const files: ProposedFile[] = [];
    for (const f of input) {
      if (typeof f?.path !== 'string') throw new ServiceError('Every proposed file needs a path.', 'invalid', 400);
      const key = f.path.toLowerCase();
      if (seen.has(key)) throw new ServiceError(`spec/${f.path} is proposed twice (paths are compared case-insensitively).`, 'invalid', 400);
      seen.add(key);
      const current = this.checkProposedPath(f.path);
      if (f.content === null) {
        if (current === null) throw new ServiceError(`spec/${f.path} does not exist, so it can't be deleted.`, 'invalid', 400);
      } else if (typeof f.content !== 'string') {
        throw new ServiceError(`spec/${f.path} needs content (or null to delete it).`, 'invalid', 400);
      }
      if (f.base !== undefined && !isBaseMarker(f.base)) throw new ServiceError(`Invalid base for spec/${f.path}.`, 'invalid', 400);
      // R3-4: the base is what the author saw. Agents must send it (read_spec returns it);
      // for user/system callers a missing base stays unknown (stale unless forced). It is
      // never filled in from the checkout here — that would hide concurrent spec changes.
      if (f.base === undefined && actor === 'agent') {
        throw new ServiceError(`spec/${f.path} needs a base (the hash read_spec returned, or "absent").`, 'invalid', 400);
      }
      const pf: ProposedFile = { path: f.path, content: f.content };
      if (f.base !== undefined) pf.base = f.base;
      files.push(pf);
    }
    return files;
  }

  /**
   * R5-14: a new `decisions/ADR-nnn-*.md` must not reuse a number held by an existing spec file
   * or by a new ADR in another pending proposal or staged planning draft. Returns messages.
   */
  adrConflicts(files: readonly ProposedFile[], opts: { requestId?: string | null; proposalId?: string | null; pending?: boolean } = {}): string[] {
    const fresh = files.filter((f) => f.content !== null && adrNumber(f.path) !== null);
    if (!fresh.length) return [];
    const existing = listSpecPaths(this.repo.paths.spec).filter((p) => adrNumber(p) !== null);
    const out: string[] = [];
    for (const f of fresh) {
      const n = adrNumber(f.path)!;
      const clash = existing.find((p) => adrNumber(p) === n && p.toLowerCase() !== f.path.toLowerCase());
      if (clash) {
        out.push(`ADR number ${n} in spec/${f.path} is already used by spec/${clash}; use the next free number.`);
        continue;
      }
      if (opts.pending === false) continue;
      for (const p of this.repo.listProposals()) {
        if (p.frontmatter.status !== 'pending' || p.frontmatter.id === opts.proposalId) continue;
        if (opts.requestId && p.frontmatter.request === opts.requestId && p.frontmatter.origin_task === null) continue;
        const other = p.files.find((g) => g.content !== null && adrNumber(g.path) === n && !existing.includes(g.path));
        if (other) out.push(`ADR number ${n} in spec/${f.path} is already taken by spec/${other.path} in pending ${p.frontmatter.id}; use the next free number.`);
      }
      for (const d of this.store.planningDrafts(this.id)) {
        if (d.requestId === opts.requestId) continue;
        const other = d.files.find((g) => g.content !== null && adrNumber(g.path) === n);
        if (other) out.push(`ADR number ${n} in spec/${f.path} is already taken by spec/${other.path} in the plan being drafted for ${d.requestId}; use the next free number.`);
      }
    }
    return out;
  }

  /** R5-14: the next ADR number free in the spec, pending proposals and staged drafts. */
  nextAdrNumber(opts: { excludeRequestDraft?: string | null } = {}): number {
    let max = 0;
    for (const p of listSpecPaths(this.repo.paths.spec)) max = Math.max(max, adrNumber(p) ?? 0);
    for (const p of this.repo.listProposals()) if (p.frontmatter.status === 'pending') for (const f of p.files) max = Math.max(max, adrNumber(f.path) ?? 0);
    // review #9: a request's own staged draft does not push its own next number up
    for (const d of this.store.planningDrafts(this.id)) if (d.requestId !== opts.excludeRequestDraft) for (const f of d.files) max = Math.max(max, adrNumber(f.path) ?? 0);
    return max + 1;
  }

  /**
   * Create a proposal (m3-contracts §2, R3-3). Planning proposal (no origin task): fires request
   * `propose` and raises needs-you `approve`. Drift proposal: raises needs-you `proposal` on the
   * request; the request status is unchanged. Synchronous; runs no git.
   */
  createProposal(caller: ProposalCaller, input: CreateProposalInput): ProposalDoc {
    this.assertWritable();
    const actor = caller.actor;
    let requestId = input.request ?? null;
    let originTask = input.originTask ?? null;
    if (actor === 'agent') {
      // R3-3: derive from the session; disagreeing arguments are rejected.
      const callerTask = caller.callerTaskId ?? (caller.callerEntityId?.startsWith('TASK-') ? caller.callerEntityId : null);
      if (callerTask) {
        const t = this.getTask(callerTask);
        if ((originTask !== null && originTask !== callerTask) || (requestId !== null && requestId !== t.frontmatter.parent)) {
          throw new ServiceError('An agent may only propose spec changes for its own task and request.', 'forbidden', 403);
        }
        originTask = callerTask;
        requestId = t.frontmatter.parent;
      } else if (caller.callerEntityId?.startsWith('REQ-')) {
        if ((requestId !== null && requestId !== caller.callerEntityId) || originTask !== null) {
          throw new ServiceError('An agent may only propose for the request its session belongs to.', 'forbidden', 403);
        }
        requestId = caller.callerEntityId;
      } else {
        throw new ServiceError('An agent proposal needs the calling session.', 'forbidden', 403);
      }
    }
    if (!requestId) throw new ServiceError('A proposal needs a request.', 'invalid', 400);
    const req = this.getRequest(requestId);
    const title = oneLine(input.title ?? '');
    if (!title) throw new ServiceError('A proposal needs a short title.', 'invalid', 400);
    if (title.length > PROPOSAL_TITLE_MAX) throw new ServiceError(`A proposal title is at most ${PROPOSAL_TITLE_MAX} characters.`, 'invalid', 400);
    if (!input.summary?.trim()) throw new ServiceError('A proposal needs a summary.', 'invalid', 400);
    // R5-6: a planning proposal may have no files ("No spec changes": it approves the plan only).
    if (!Array.isArray(input.files) || (input.files.length === 0 && originTask !== null)) throw new ServiceError('A proposal needs at least one file.', 'invalid', 400);
    const files = this.validateProposalFiles(actor, input.files);
    const adr = this.adrConflicts(files, { requestId });
    if (adr.length) throw new ServiceError(adr.join(' '), 'adr_conflict', 409);

    const id = this.repo.nextId('PROP');
    let next: TransitionResult<RequestStatus> | null = null;
    if (originTask === null) {
      const taskStatuses = req.frontmatter.tasks.map((t) => this.repo.readTask(t)?.frontmatter.status).filter((s): s is TaskStatus => !!s);
      next = transitionRequest(
        { actor, request: req.frontmatter, taskStatuses, callerEntityId: caller.callerEntityId ?? null, threshold: this.config().confidence_threshold },
        { type: 'propose', proposal: id },
      );
      if (!next.ok) throw new ServiceError(next.reason, next.code);
    } else {
      const t = this.getTask(originTask);
      if (t.frontmatter.parent !== requestId) throw new ServiceError(`${originTask} does not belong to ${requestId}.`, 'invalid', 400);
      if (req.frontmatter.status === 'cancelled') throw new ServiceError(`Request ${requestId} is cancelled.`, 'request_closed');
    }

    let doc: ProposalDoc;
    try {
      doc = newProposal({ id, request: requestId, originTask, title, summary: input.summary, rationale: input.rationale ?? '', files, baseCommit: input.baseCommit });
    } catch (e) {
      if (e instanceof ModelError) throw new ServiceError(e.message, 'invalid', 400);
      throw e;
    }
    this.repo.writeProposal(doc);
    if (next?.ok) {
      if (input.specImpact !== undefined) req.sections = setSection(req.sections, 'Spec impact', normalizeEmbeddedMarkdown(input.specImpact, 'Spec impact'), REQUEST_SECTIONS);
      req.frontmatter.status = next.to;
      req.frontmatter.proposal = id;
      req.frontmatter.updated = doc.frontmatter.created;
      this.repo.writeRequest(req);
    }
    this.changed([id, requestId], `propose ${id} ${title}`);
    this.raiseNeedsYou(requestId, originTask === null ? 'approve' : 'proposal', ProjectService.proposalFlagDetail(doc.frontmatter), id);
    return doc;
  }

  /**
   * Reject a proposal (m3-contracts §2): planning proposal → request `reject_proposal` (D-10 side
   * effects); drift proposal → the reason goes to the origin task's conversation.
   */
  rejectProposal(actor: Actor, id: EntityId, reason: string): ProposalDoc {
    this.assertWritable();
    const p = this.getProposal(id);
    const why = (reason ?? '').trim();
    if (!why) throw new ServiceError('Rejecting a proposal needs a reason.', 'invalid', 400);
    const pr = transitionProposal({ actor, proposal: p.frontmatter }, { type: 'reject', reason: why });
    if (!pr.ok) throw new ServiceError(pr.reason, pr.code);
    const rid = p.frontmatter.request;
    const req = this.getRequest(rid);
    const planning = p.frontmatter.origin_task === null;
    const fireRequest = planning && req.frontmatter.status === 'proposed' && req.frontmatter.proposal === id;
    if (fireRequest) {
      // R2-7: every transition is evaluated before anything is written.
      const taskStatuses = req.frontmatter.tasks.map((t) => this.repo.readTask(t)?.frontmatter.status).filter((s): s is TaskStatus => !!s);
      const rr = transitionRequest({ actor, request: req.frontmatter, taskStatuses }, { type: 'reject_proposal', reason: why });
      if (!rr.ok) throw new ServiceError(`${rid}: ${rr.reason}`, rr.code);
      const done = this.requestEvent(actor, rid, { type: 'reject_proposal', reason: why }, { internal: true });
      if (!done.ok) throw new ServiceError(`${rid}: ${done.reason}`, done.code);
    }
    p.frontmatter.status = pr.to;
    p.frontmatter.rejection_reason = why;
    p.frontmatter.updated = new Date().toISOString();
    this.repo.writeProposal(p);
    if (!planning && p.frontmatter.origin_task) {
      this.appendMessage({
        entityId: p.frontmatter.origin_task,
        role: 'system',
        kind: 'text',
        content: { text: `Spec proposal ${id} (${p.frontmatter.title}) was rejected: ${why}` },
      });
    }
    this.changed([id, rid], `reject ${id}`);
    this.clearProposalFlags(p);
    return p;
  }

  /** R3-9: clear the flags of one proposal (and, for a planning proposal, the request's approve flag). */
  private clearProposalFlags(p: ProposalDoc): void {
    const rid = p.frontmatter.request;
    let n = this.store.clearNeedsYouKeyed(this.id, rid, p.frontmatter.id);
    if (p.frontmatter.origin_task === null) n += this.store.clearNeedsYou(this.id, rid, 'approve');
    if (n > 0) {
      this.bus.emit({ type: 'needs_you', projectId: this.id, entityId: rid, reason: null, detail: '', count: this.needsYouCount() });
      this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [rid] });
    }
  }

  /** Paths of a proposal that changed since its author saw them (R3-4); unknown bases count. */
  staleFiles(p: ProposalDoc): string[] {
    const out: string[] = [];
    for (const f of p.files) {
      let current: string | null;
      try {
        current = readSpecFile(this.repo.paths.spec, f.path);
      } catch {
        out.push(f.path);
        continue;
      }
      if (f.base === undefined || f.base !== baseMarker(current)) out.push(f.path);
    }
    return out;
  }

  /**
   * Evaluate an accept without writing (R2-7, R3-1): every transition, path safety (R3-8) and
   * staleness (R3-4). `force` lists the stale paths the user saw and accepted anyway (R7): the
   * accept is refused unless every currently stale path is in it.
   */
  private evaluateAccept(actor: Actor, id: EntityId, force: readonly string[]) {
    const p = this.getProposal(id);
    const pr = transitionProposal({ actor, proposal: p.frontmatter }, { type: 'accept' });
    if (!pr.ok) throw new ServiceError(`${id}: ${pr.reason}`, pr.code);
    const req = this.getRequest(p.frontmatter.request);
    const planning = p.frontmatter.origin_task === null;
    const drafts: TaskDoc[] = [];
    let requestTo: RequestStatus | null = null;
    if (planning) {
      if (req.frontmatter.proposal !== id) {
        throw new ServiceError(`${id} is not the current planning proposal of ${req.frontmatter.id}.`, 'invalid_transition');
      }
      const tasks = req.frontmatter.tasks.map((t) => this.repo.readTask(t)).filter((t): t is TaskDoc => !!t);
      const rr = transitionRequest(
        { actor, request: req.frontmatter, taskStatuses: tasks.map((t) => t.frontmatter.status) },
        { type: 'accept_proposal' },
      );
      if (!rr.ok) throw new ServiceError(`${req.frontmatter.id}: ${rr.reason}`, rr.code);
      requestTo = rr.to;
      for (const t of tasks) {
        if (t.frontmatter.status !== 'draft') continue;
        const tr = transitionTask(this.taskContext('system', t.frontmatter), { type: 'approve' });
        if (!tr.ok) throw new ServiceError(`${t.frontmatter.id}: ${tr.reason}`, tr.code);
        drafts.push(t);
      }
    }
    const files: { path: string; content: string | null; current: string | null }[] = [];
    const stale: string[] = [];
    for (const f of p.files) {
      const current = this.checkProposedPath(f.path);
      if (f.base === undefined || f.base !== baseMarker(current)) stale.push(f.path);
      files.push({ path: f.path, content: f.content, current });
    }
    // R5-14: a new ADR whose number was taken meanwhile is stale (not forceable).
    const adr = this.adrConflicts(p.files, { proposalId: id, pending: false });
    if (adr.length) throw new ServiceError(`${adr.join(' ')} Reject ${id} with that reason so the plan is redone.`, 'adr_conflict', 409);
    const unconfirmed = stale.filter((s) => !force.includes(s));
    if (unconfirmed.length) {
      throw new ServiceError(
        `The spec changed since ${id} was written: ${stale.map((s) => `spec/${s}`).join(', ')}. Review it again, or accept anyway.`,
        'proposal_stale',
        409,
        { paths: stale },
      );
    }
    return { proposal: p, request: req, planning, requestTo, drafts, files, accepted: pr.to };
  }

  /** True while an accept is between its pre-check and its result (R3-1); the orchestrator waits. */
  get busy(): boolean {
    return this.accepting || this.acceptInFlight;
  }

  /**
   * Accept a proposal (m3-contracts §2 as amended by R3-1, R3-2, R3-4, R3-6, R3-7, R3-12).
   * An async coordinator: advisory pre-check → flush board commits (outside git.serial) →
   * in git.serial: async reads, one synchronous apply, git add/commit. Rolls back on failure.
   * `force`: the stale paths the user confirmed (R7).
   */
  async acceptProposal(actor: Actor, id: EntityId, opts: { force?: readonly string[]; acknowledgeBelowBar?: boolean } = {}): Promise<{ commit: string | null }> {
    if (this.busy) throw new BusyError();
    // M14 (§4, R14-9): a plan below the bar (or with a skipped due review) needs the acknowledgement
    if (actor === 'user' && opts.acknowledgeBelowBar !== true && this.proposalNeedsAck(id)) {
      throw new ServiceError(`${id} was rated below the ${this.config().plan_review.min_confidence}% bar (or its review was skipped): accept with acknowledgeBelowBar.`, 'below_bar_ack_required', 409);
    }
    const force = Array.isArray(opts.force) ? opts.force.filter((x): x is string => typeof x === 'string') : [];
    this.accepting = true;
    try {
      // (a) advisory pre-check: fail fast without touching git
      this.assertOnBase();
      this.evaluateAccept(actor, id, force);
      const isGit = this.gitDir !== null;
      // (b) flush pending board commits OUTSIDE git.serial (the committer queues itself)
      if (isGit) await this.committer.flush();
      // (c) one serialized unit: async reads, synchronous apply, commit
      const unit = async (): Promise<{ commit: string | null; proposal: ProposalDoc }> => {
        this.acceptInFlight = true;
        try {
          let headBefore: string | null = null;
          if (isGit) {
            const prefix = (await git.out(this.root, ['rev-parse', '--show-prefix'])).replace(/\\/g, '/');
            const st = await git.read(this.root, ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', 'spec/']);
            if (st.code !== 0) throw new ServiceError(`git status failed: ${st.stderr.trim()}`, 'git_failed', 500);
            const dirty = dirtySpecPaths(st.stdout, prefix);
            // M15 fix: an init that never committed its scaffold left pristine spec/*.md untracked;
            // commit those first ("specboard: add the spec scaffold") instead of refusing
            if (dirty.length && !(await this.healSpecScaffold(dirty, st.stdout, prefix))) {
              throw new ServiceError(
                `spec/ has uncommitted changes: ${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}. Commit them in your repo (they look like your own edits), or discard them, then accept again.`,
                'spec_dirty',
                409,
                { paths: dirty },
              );
            }
            const h = await git.read(this.root, ['rev-parse', '-q', '--verify', 'HEAD']);
            headBefore = h.code === 0 && COMMIT_ID_RE.test(h.stdout.trim()) ? h.stdout.trim() : null;
          }
          // ---- the single synchronous apply (authoritative checks + every write) ----
          const applied = this.applyAcceptedProposal(actor, id, force, headBefore);
          if (!isGit || applied.snapshot.paths.length === 0) {
            // non-git, or a plan-only accept with board autocommit off (R5-6): nothing to commit
            this.store.deletePendingOp(applied.opId);
            return { commit: null, proposal: applied.proposal };
          }
          const sha = await this.commitAccept(applied.opId, applied.snapshot);
          return { commit: sha, proposal: applied.proposal };
        } finally {
          this.acceptInFlight = false;
        }
      };
      const res = isGit ? await git.serial(this.root, unit) : await unit();
      this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [id, res.proposal.frontmatter.request] });
      this.clearProposalFlags(res.proposal);
      // M12 review #11: a planning proposal was accepted (the orchestrator delivers held messages)
      if (res.proposal.frontmatter.origin_task === null) this.hooks.onRequestEvent?.(this.id, res.proposal.frontmatter.request, { type: 'accept_proposal' }, actor);
      return { commit: res.commit };
    } finally {
      this.accepting = false;
      // R2: whatever the outcome, work that hit the latch is retried and the queue re-pumped.
      try {
        this.retryDeferred();
      } catch (e) {
        process.stderr.write(`specboard: retrying deferred work failed: ${e instanceof Error ? e.message : String(e)}\n`);
      }
      this.hooks.onBackOnBase?.(this.id);
    }
  }

  /**
   * M15 fix (self-heal): when EVERY offending spec path is untracked and byte-identical to its init
   * template, commit them as "specboard: add the spec scaffold" (bookkeeping: hooks off, identity
   * fallback, only those paths) and report true. Anything else (an edited or tracked file) → false.
   * Runs inside git.serial (the accept unit).
   */
  private async healSpecScaffold(dirty: string[], statusZ: string, prefix: string): Promise<boolean> {
    const untracked = untrackedPaths(statusZ, prefix);
    const cfg = this.config();
    const ctx = { name: cfg.name, baseBranch: cfg.base_branch };
    for (const rel of dirty) {
      if (!untracked.has(rel)) return false;
      let content: string;
      try {
        content = fs.readFileSync(path.join(this.root, ...rel.split('/')), 'utf8');
      } catch {
        return false;
      }
      if (!isPristineScaffold(rel, content, ctx)) return false;
    }
    if (this.repoState().state !== 'ok') return false;
    const add = await git.read(this.root, ['--literal-pathspecs', 'add', '--', ...dirty]);
    if (add.code !== 0) return false;
    const c = await git.read(this.root, [...(await bookkeepingArgs(this.root)), '-c', 'commit.gpgsign=false', '--literal-pathspecs', 'commit', '--no-verify', '-q', '-m', SCAFFOLD_COMMIT_MESSAGE, '--only', '--', ...dirty]);
    if (c.code !== 0) {
      await git.read(this.root, ['--literal-pathspecs', 'reset', '-q', '--', ...dirty]);
      return false;
    }
    return true;
  }

  /**
   * git add + commit of an applied accept (R3-2, R8, R10). Rolls back and throws on any
   * failure unless the commit demonstrably landed. Returns the commit sha.
   */
  private async commitAccept(opId: number, snapshot: AcceptSnapshot): Promise<string> {
    const timeoutMs = Math.max(1, Number(this.store.getSettings().accept_commit_timeout_s) || 60) * 1000;
    const fail = async (message: string, timedOut = false): Promise<never> => {
      // A commit that landed despite an error (e.g. a slow post-commit hook) stands.
      const landed = await this.acceptCommitLanded(snapshot);
      if (landed) throw new LandedSignal();
      if (timedOut) {
        // Our killed git may have left its lock behind; nobody else can hold it inside git.serial.
        if (this.gitDir) fs.rmSync(path.join(this.gitDir, 'index.lock'), { force: true });
      }
      await this.rollbackAccept(snapshot);
      this.store.deletePendingOp(opId);
      throw new ServiceError(`Committing ${snapshot.proposal} failed; nothing was changed. ${message}`, 'git_failed', 500);
    };
    const ident = await bookkeepingArgs(this.root); // R13-10 identity fallback; M15: hooks off (bookkeeping commit)
    try {
      const add = await git.run(this.root, ['--literal-pathspecs', 'add', '-A', '--', ...snapshot.paths], timeoutMs);
      if (add.code !== 0) await fail(add.stderr.trim() || add.stdout.trim() || 'git add failed', add.timedOut);
      // R8: HEAD may have moved while we waited; never commit onto another branch.
      const st = this.repoState();
      if (st.state === 'off_base' || st.state === 'mid_op') {
        await this.rollbackAccept(snapshot);
        this.store.deletePendingOp(opId);
        throw new RepoStateError(st, this.config().base_branch);
      }
      const c = await git.run(
        this.root,
        [
          ...ident,
          '-c',
          'commit.gpgsign=false',
          '--literal-pathspecs',
          'commit',
          '--no-verify',
          '-q',
          '-m',
          snapshot.message,
          '-m',
          `${PROPOSAL_TRAILER}: ${snapshot.proposal}`,
          '--',
          ...snapshot.paths,
        ],
        timeoutMs,
      );
      if (c.code !== 0) await fail(c.stderr.trim() || c.stdout.trim() || 'git commit failed', c.timedOut);
    } catch (e) {
      if (!(e instanceof LandedSignal)) throw e;
    }
    const head = (await git.read(this.root, ['rev-parse', 'HEAD'])).stdout.trim();
    // R10: record the sha before dropping the op, so recovery can tell the commit landed.
    if (COMMIT_ID_RE.test(head)) this.store.updatePendingOp(opId, { ...snapshot, commit: head });
    this.store.deletePendingOp(opId);
    return head;
  }

  /**
   * Did the accept described by `s` commit? true/false, or null when git could not tell (R5).
   * Matches the recorded sha, else the `Specboard-Proposal:` trailer after `headBefore`.
   */
  private async acceptCommitLanded(s: AcceptSnapshot): Promise<boolean | null> {
    if (!this.gitDir) return false;
    if (s.commit && COMMIT_ID_RE.test(s.commit)) {
      const r = await git.read(this.root, ['merge-base', '--is-ancestor', s.commit, 'HEAD']);
      if (r.code === 0) return true;
      if (r.code !== 1) return null;
    }
    const range = s.headBefore && COMMIT_ID_RE.test(s.headBefore) ? [`${s.headBefore}..HEAD`] : ['-n', '500', 'HEAD'];
    const log = await git.read(this.root, ['log', '--format=%H', '--fixed-strings', `--grep=${PROPOSAL_TRAILER}: ${s.proposal}`, ...range]);
    if (log.code !== 0) return null;
    return log.stdout.trim().length > 0;
  }

  /**
   * R3-1 (c): re-read every document, re-run the guard and every transition, then write spec
   * files, index, changelog and board documents with no await in between. Records the pre-write
   * snapshot (and the hash of everything written) in pending_ops (R3-2, R5); restores it itself
   * if a write throws.
   */
  private applyAcceptedProposal(actor: Actor, id: EntityId, force: readonly string[], headBefore: string | null) {
    this.assertOnBase();
    const plan = this.evaluateAccept(actor, id, force);
    const { proposal: p, request: req } = plan;
    const specDir = this.repo.paths.spec;
    const ts = new Date().toISOString();
    const cfg = this.config();
    const commitBoard = this.gitDir !== null && cfg.board_autocommit;
    const safe = (rel: string): string => {
      try {
        return safeSpecTarget(specDir, rel);
      } catch (e) {
        if (e instanceof SpecPathError) throw new ServiceError(e.message, 'unsafe_path', 409);
        throw e;
      }
    };

    // ---- compute every new content first ----
    const writes: { abs: string; rel: string; content: string | null }[] = [];
    const created: { path: string; content: string }[] = [];
    const deleted: string[] = [];
    const changes: { path: string; change: 'added' | 'changed' | 'deleted' }[] = [];
    for (const f of plan.files) {
      const abs = safe(f.path);
      if (f.content === null) {
        if (f.current === null) continue;
        writes.push({ abs, rel: `spec/${f.path}`, content: null });
        deleted.push(f.path);
        changes.push({ path: f.path, change: 'deleted' });
      } else {
        writes.push({ abs, rel: `spec/${f.path}`, content: toLf(f.content) });
        if (f.current === null) created.push({ path: f.path, content: f.content });
        changes.push({ path: f.path, change: f.current === null ? 'added' : 'changed' });
      }
    }
    // R5-6: a zero-file planning proposal approves the plan only (no spec/index/changelog writes).
    const planOnly = p.files.length === 0;
    // R3: index.md and changelog.md go through the same realpath/symlink checks.
    const indexAbs = safe('index.md');
    const indexNow = readSpecFile(specDir, 'index.md');
    if (!planOnly && indexNow !== null && (created.length || deleted.length)) {
      let text = indexNow;
      for (const c of created) text = addIndexEntry(text, c.path, specPurpose(c.content, p.summary));
      for (const d of deleted) {
        const r = removeIndexEntry(text, d);
        text = r.text;
        if (!r.removed && indexLists(text, d)) {
          process.stderr.write(`specboard: spec/index.md still lists spec/${d} (not in the generated format); left as is\n`);
        }
      }
      if (text !== indexNow) writes.push({ abs: indexAbs, rel: 'spec/index.md', content: text });
    }
    const changelogAbs = safe('changelog.md');
    const changelogNow = readSpecFile(specDir, 'changelog.md');
    if (!planOnly) writes.push({
      abs: changelogAbs,
      rel: 'spec/changelog.md',
      content: insertChangelogEntry(changelogNow ?? '# Spec changelog\n', {
        date: localDate(),
        proposalId: id,
        title: p.frontmatter.title,
        requestId: req.frontmatter.id,
        requestTitle: req.frontmatter.title,
        files: changes,
      }),
    });

    // board documents (serialized up front so the snapshot can record what is written)
    const boardDocs: { abs: string; rel: string; content: string }[] = [];
    const propFile = this.repo.findFile(id)!;
    p.frontmatter.status = plan.accepted;
    p.frontmatter.updated = ts;
    boardDocs.push({ abs: propFile.absPath, rel: propFile.relPath, content: serializeProposal(p) });
    if (plan.planning && plan.requestTo) {
      const reqFile = this.repo.findFile(req.frontmatter.id)!;
      req.frontmatter.status = plan.requestTo;
      req.frontmatter.updated = ts;
      boardDocs.push({ abs: reqFile.absPath, rel: reqFile.relPath, content: serializeRequest(req) });
      for (const t of plan.drafts) {
        const tf = this.repo.findFile(t.frontmatter.id)!;
        t.frontmatter.status = 'planned';
        t.frontmatter.updated = ts;
        boardDocs.push({ abs: tf.absPath, rel: tf.relPath, content: serializeTask(t) });
      }
    }
    for (const b of boardDocs) {
      if (fs.lstatSync(b.abs).isSymbolicLink()) throw new ServiceError(`${b.rel} is a symbolic link.`, 'unsafe_path', 409);
    }

    // ---- snapshot (R3-2, R5) ----
    const dirs: string[] = [];
    for (const w of writes) {
      if (w.content === null) continue;
      let d = path.dirname(w.abs);
      const missing: string[] = [];
      while (!fs.existsSync(d)) {
        missing.push(d);
        d = path.dirname(d);
      }
      for (const m of missing) if (!dirs.includes(m)) dirs.push(m);
    }
    dirs.sort((a, b) => b.length - a.length);
    const snapshot: AcceptSnapshot = {
      files: [
        ...writes.map((w) => ({ abs: w.abs, content: readOrNull(w.abs), written: w.content === null ? null : contentHash(w.content) })),
        ...boardDocs.map((b) => ({ abs: b.abs, content: readOrNull(b.abs), written: contentHash(b.content) })),
      ],
      dirs,
      headBefore,
      proposal: id,
      message: planOnly ? planOnlyCommitMessage(p.frontmatter) : proposalCommitMessage(p.frontmatter),
      paths: [...writes.map((w) => w.rel), ...(commitBoard ? boardDocs.map((b) => b.rel) : [])],
    };
    const opId = this.store.addPendingOp(this.id, 'accept', id, snapshot);

    // ---- write (no await from here to the end) ----
    try {
      for (const w of writes) {
        if (w.content === null) fs.rmSync(w.abs, { force: true });
        else {
          fs.mkdirSync(path.dirname(w.abs), { recursive: true });
          fs.writeFileSync(w.abs, w.content, 'utf8');
        }
      }
      for (const b of boardDocs) writeTextFile(b.abs, b.content);
    } catch (e) {
      this.restoreSnapshot(snapshot);
      this.store.deletePendingOp(opId);
      throw e;
    }
    return { opId, snapshot, proposal: p };
  }

  /** Undo an accept that failed after writing (R3-2): unstage, restore files, remove new dirs. */
  private async rollbackAccept(s: AcceptSnapshot): Promise<void> {
    if (this.gitDir && s.paths.length) {
      await git.read(this.root, ['--literal-pathspecs', 'reset', '-q', '--', ...s.paths]).catch(() => undefined);
    }
    this.restoreSnapshot(s);
  }

  /**
   * Restore a snapshot (R3-2, R3, R5). A file is restored only while it still holds what the
   * accept wrote (hash match; for deletions: still absent), never through a symlink and never
   * outside the checkout. Created directories are removed when empty.
   */
  private restoreSnapshot(s: AcceptSnapshot): void {
    const rootReal = fs.realpathSync.native(this.root);
    const specDir = this.repo.paths.spec;
    for (const f of s.files) {
      try {
        const relToSpec = path.relative(specDir, f.abs);
        const inSpec = !relToSpec.startsWith('..') && !path.isAbsolute(relToSpec) && !/^_proposals[\\/]/i.test(relToSpec);
        if (inSpec) {
          safeSpecTarget(specDir, relToSpec.split(path.sep).join('/'));
        } else {
          let st: fs.Stats | null = null;
          try {
            st = fs.lstatSync(f.abs);
          } catch {
            st = null;
          }
          if (st?.isSymbolicLink()) throw new Error('is a symbolic link');
          const parentReal = fs.realpathSync.native(path.dirname(f.abs));
          const rel = path.relative(rootReal.toLowerCase(), parentReal.toLowerCase());
          if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('is outside the project');
        }
        const now = readOrNull(f.abs);
        const untouched = f.written === undefined ? true : f.written === null ? now === null : now !== null && contentHash(now) === f.written;
        if (!untouched) {
          process.stderr.write(`specboard: ${f.abs} changed after the interrupted accept; left as is\n`);
          continue;
        }
        if (f.content === null) fs.rmSync(f.abs, { force: true });
        else {
          fs.mkdirSync(path.dirname(f.abs), { recursive: true });
          fs.writeFileSync(f.abs, f.content, 'utf8');
        }
      } catch (e) {
        process.stderr.write(`specboard: could not restore ${f.abs}: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    }
    for (const d of s.dirs) {
      try {
        fs.rmdirSync(d);
      } catch {
        /* not empty or already gone */
      }
    }
  }

  /**
   * Startup recovery (R3-2, R5): an accept recorded in pending_ops whose commit is not in
   * history is rolled back from its snapshot. Ops are kept (and retried at the next start)
   * while the checkout is off base or when git can't tell whether the commit landed.
   */
  async recoverPendingOps(): Promise<number> {
    // M9: merge ops (R9-3) are reconciled by TaskGitOps; only accepts are restored here
    const ops = this.store.pendingOps(this.id).filter((o) => o.kind === 'accept');
    if (!ops.length) return 0;
    const st = this.repoState().state;
    if (st === 'off_base' || st === 'mid_op') {
      process.stderr.write(`specboard: ${ops.length} interrupted accept(s) in ${this.root} wait until the checkout is back on its base branch\n`);
      return 0;
    }
    let restored = 0;
    for (const op of ops) {
      const s = op.snapshot as AcceptSnapshot;
      const committed = await this.acceptCommitLanded(s);
      if (committed === null) {
        process.stderr.write(`specboard: could not tell whether the accept of ${op.proposal} was committed; kept for the next start\n`);
        continue;
      }
      if (!committed) {
        await this.rollbackAccept(s);
        restored++;
        process.stderr.write(`specboard: rolled back an interrupted accept of ${op.proposal} in ${this.root}\n`);
      }
      this.store.deletePendingOp(op.id);
    }
    if (restored) this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [] });
    return restored;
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

  /** key (R3-9): one flag per key, carried as the "<key>: " detail prefix (proposal flags). */
  raiseNeedsYou(entityId: string, reason: NeedsYouReason, detail = '', key?: string): void {
    this.store.raiseNeedsYou(this.id, entityId, reason, detail, key);
    this.bus.emit({ type: 'needs_you', projectId: this.id, entityId, reason, detail, count: this.needsYouCount() });
    this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [entityId] });
    this.hooks.onNeedsYou?.(this.id, entityId, reason, detail);
  }

  clearNeedsYou(entityId: string, reason?: NeedsYouReason): number {
    const n = this.store.clearNeedsYou(this.id, entityId, reason);
    if (n > 0) {
      this.bus.emit({ type: 'needs_you', projectId: this.id, entityId, reason: null, detail: '', count: this.needsYouCount() });
      this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [entityId] });
    }
    return this.needsYouCount();
  }

  /** R11: clear an entity's flags except proposal flags ("PROP-nnn: …"), e.g. when its card is opened. */
  clearNeedsYouUnkeyed(entityId: string): number {
    const n = this.store.clearNeedsYouUnkeyed(this.id, entityId);
    if (n > 0) {
      this.bus.emit({ type: 'needs_you', projectId: this.id, entityId, reason: null, detail: '', count: this.needsYouCount() });
      this.bus.emit({ type: 'board_changed', projectId: this.id, entityIds: [entityId] });
    }
    return this.needsYouCount();
  }

  /** R3-9: clear one proposal's flag on `entityId` (detail prefix "<key>:"). */
  clearNeedsYouKeyed(entityId: string, key: string): number {
    const n = this.store.clearNeedsYouKeyed(this.id, entityId, key);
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

/**
 * Paths under spec/ (outside spec/_proposals/) reported by git status --porcelain=v1 -z (R3-12).
 * prefix is git rev-parse --show-prefix (porcelain paths are repo-root relative).
 */
export function dirtySpecPaths(z: string, prefix: string): string[] {
  const parts = z.split('\0');
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    const paths = [e.slice(3)];
    if (xy[0] === 'R' || xy[0] === 'C') paths.push(parts[++i] ?? '');
    for (const q of paths) {
      const rel = prefix && q.startsWith(prefix) ? q.slice(prefix.length) : q;
      const low = rel.toLowerCase();
      if (!low.startsWith('spec/') || low.startsWith('spec/_proposals/')) continue;
      out.push(rel);
    }
  }
  return [...new Set(out)];
}

/** M15: statuses whose Plan tab shows the plan lint. */
const PLAN_LINT_STATUSES: readonly TaskStatus[] = ['planning', 'awaiting_plan_confirm', 'ai_review_plan', 'in_progress'];
const TASK_SECTION_ORDER = ['Description', 'Acceptance criteria', 'Steps', 'Plan', 'Completion summary'] as const;

/** M15: write the planner's contract fields onto a task (paths normalised; empty no_tests clears). */
function applyContract(doc: TaskDoc, c: { files?: PlanFile[]; interfaces?: TaskInterfaces; steps?: PlanStep[]; no_tests?: string }): void {
  const fm = doc.frontmatter;
  if (c.files !== undefined) {
    if (c.files.length) fm.files = c.files.map((f) => ({ path: normalizePlanPath(f.path), action: f.action, role: f.role.replace(/\s+/g, ' ').trim() }));
    else delete fm.files;
  }
  if (c.interfaces !== undefined) {
    if (c.interfaces.consumes.length || c.interfaces.produces.length) fm.interfaces = { consumes: c.interfaces.consumes.map((x) => ({ ...x })), produces: c.interfaces.produces.map((x) => ({ ...x })) };
    else delete fm.interfaces;
  }
  if (c.steps !== undefined) {
    if (c.steps.length) fm.steps = c.steps.map((x) => ({ ...x }));
    else delete fm.steps;
  }
  if (c.no_tests !== undefined) {
    if (c.no_tests.trim()) fm.no_tests = c.no_tests.replace(/\s+/g, ' ').trim();
    else delete fm.no_tests;
  }
  // no steps and no no-tests reason left: the regenerated `## Steps` section goes too
  if ((c.steps !== undefined || c.no_tests !== undefined) && !fm.steps && fm.no_tests === undefined) doc.sections = doc.sections.filter((s) => s.heading !== 'Steps');
}

function questionView(q: QuestionRow): QuestionView {
  return { id: q.id, entityId: q.entityId, round: q.round, idx: q.idx, text: q.text, options: q.options };
}

/** M14 (§13): the RequestView summary of a verification run. */
function verificationRunView(v: import('../db/store.js').VerificationRow | undefined): RequestView['verificationRun'] {
  if (!v) return null;
  return {
    state: v.state,
    run: v.run,
    failedCriteria: (v.criteria ?? []).filter((c) => c.status === 'not_met').length,
    commandsFailed: (v.results ?? []).filter((r) => r.binding && (r.exit !== 0 || r.timedOut)).length,
  };
}

/** Pasted images: the largest one accepted, in bytes. */
export const ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;

/** The file extension for an image whose bytes match the claimed type, else null. */
export function imageExt(b: Buffer, mime: string): string | null {
  const is = (sig: number[], at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
  switch (mime.toLowerCase().split(';')[0]!.trim()) {
    case 'image/png':
      return is([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) ? 'png' : null;
    case 'image/jpeg':
      return is([0xff, 0xd8, 0xff]) ? 'jpg' : null;
    case 'image/gif':
      return is([0x47, 0x49, 0x46, 0x38]) ? 'gif' : null;
    case 'image/webp':
      return is([0x52, 0x49, 0x46, 0x46]) && is([0x57, 0x45, 0x42, 0x50], 8) ? 'webp' : null;
    default:
      return null;
  }
}
