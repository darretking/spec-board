// M9 git & PR actions (m9-m10-contracts Part A as amended by R9-2 … R9-12): the Changes tab and
// Revert, Merge (squash / merge / rebase), Resolve with agent, subtask merge into the lead, Open /
// Update PR, the PR-merged poller, open in editor/terminal, worktree cleanup, and startup
// reconciliation of interrupted merges. Every action on a task holds its operation lock (R9-3).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, GitError, noHooksArgs, type GitResult } from '../git/git.js';
import { applyRevert, blockedPaths, diffFiles, toView, type FileChange } from '../git/changes.js';
import { buildPrBody, firstLines, GhService, withPushLock, TASK_TRAILER, updateSection, type GhStatus, type PrBodyInput } from '../git/gh.js';
import type { WorktreeManager } from '../git/worktree.js';
import type { Store, PrRow } from '../db/store.js';
import type { ProjectRegistry } from './registry.js';
import type { EventBus } from './bus.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import { RepoStateError, ServiceError, type ProjectService } from './project-service.js';
import { transitionTask } from '../state/machine.js';
import { getSection } from '../model/markdown.js';
import type { TaskDoc } from '../model/types.js';
import { spawnTool, substituteArgv } from '../util/spawn.js';

const LP = ['-c', 'core.longpaths=true'];
const g = (cwd: string, args: string[]): Promise<GitResult> => git.read(cwd, [...LP, ...args]);
async function gOk(cwd: string, args: string[]): Promise<string> {
  const r = await g(cwd, args);
  if (r.code !== 0) throw new GitError([...LP, ...args], r);
  return r.stdout;
}
const norm = (p: string) => {
  const r = path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
const tmpFile = (prefix: string, ext: string) => path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
const short = (s: string | null | undefined) => (s ? s.slice(0, 10) : '');

export interface ChangesView {
  /** the merge target (base branch, or the lead's branch for a subtask) */
  base: string;
  branch: string | null;
  head: string | null;
  mergeBase: string | null;
  /**
   * 'worktree' (computed in the task worktree) | 'branch' (worktree gone) | 'none' (no branch yet) |
   * 'merged' (R13-10: the branch is not in this checkout; the diff of the commit carrying the
   * Specboard-Task trailer on the target) | 'missing' (branch not in this checkout, no merge found)
   */
  source: 'worktree' | 'branch' | 'none' | 'merged' | 'missing';
  worktree: boolean;
  files: FileChange[];
  /** source 'merged': the merge commit shown */
  mergedCommit?: string;
}

export interface DirtyPath {
  path: string;
  why: string;
}

export interface MergeResult {
  ok: true;
  strategy: string;
  commit: string;
  target: string;
  notes: string[];
}

export interface PrInfo {
  gh: GhStatus;
  pr: (Omit<PrRow, 'body'> & { updates: number }) | null;
  /** why Open/Update PR is disabled (null = enabled) */
  disabled: string | null;
}

export interface StaleWorktree {
  projectId: string;
  entityId: string;
  path: string;
  size: number;
  reason: string;
  branch: string | null;
  /** review #4: uncommitted/untracked paths (or a note) — removing it needs an explicit force */
  dirty: string[];
}

export interface TaskGitOpsOptions {
  registry: ProjectRegistry;
  store: Store;
  orchestrator: Orchestrator;
  worktrees?: WorktreeManager;
  bus: EventBus;
  home: string;
  gh?: GhService;
  /** A4: launches the editor/terminal (test seam; default spawnTool) */
  spawn?: (argv: string[], opts: { cwd: string }) => Promise<void>;
  /** PR poll interval (default 60 s) */
  pollMs?: number;
}

interface MergeOpSnapshot {
  strategy: string;
  branchSha: string;
  target: string;
  headBefore: string | null;
  resultSha?: string | null;
}

export class TaskGitOps {
  readonly gh: GhService;
  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;

  constructor(private readonly o: TaskGitOpsOptions) {
    this.gh =
      o.gh ??
      new GhService({
        command: () => o.store.getSettings().gh_command,
        pushTimeoutS: () => o.store.getSettings().push_timeout_s,
      });
  }

  private get wm(): WorktreeManager {
    if (!this.o.worktrees) throw new ServiceError('Git actions need git worktrees (this server runs without them).', 'not_repo', 409);
    return this.o.worktrees;
  }

  private lock<T>(pid: string, tid: string, what: string, fn: () => Promise<T>): Promise<T> {
    return this.o.orchestrator.ops.run(pid, tid, what, fn);
  }

  private note(svc: ProjectService, entityId: string, text: string, extra: Record<string, unknown> = {}): void {
    try {
      svc.appendMessage({ entityId, role: 'system', kind: 'status', content: { text, ...extra } });
    } catch {
      /* project gone */
    }
  }

  /** The task, its repository and its merge target. */
  private async ctx(pid: string, tid: string) {
    const svc = this.o.registry.get(pid);
    const doc = svc.getTask(tid);
    const fm = doc.frontmatter;
    const info = await this.wm.repoInfo(svc.root);
    if (!info) throw new ServiceError(`${svc.root} is not a git repository.`, 'not_repo', 409);
    const target = svc.mergeTarget(fm);
    const row = this.o.store.getWorktree(pid, tid);
    const wtPath = row && fs.existsSync(path.join(row.path, '.git')) ? row.path : null;
    return { svc, doc, fm, top: info.top, prefix: info.prefix, target, wtPath, wtCwd: wtPath ? (info.prefix ? path.join(wtPath, info.prefix) : wtPath) : null };
  }

  private async tip(top: string, ref: string): Promise<string | null> {
    const r = await g(top, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  private async mergeBase(top: string, a: string, b: string): Promise<string | null> {
    const r = await g(top, ['merge-base', a, b]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** R9-7: changed paths of `target...sha` under `<prefix>spec/` or `<prefix>board/`. */
  private async blocked(top: string, prefix: string, target: string, sha: string): Promise<string[]> {
    const names = (await gOk(top, ['diff', '--name-only', '--no-renames', '-z', `${target}...${sha}`])).split('\0').filter(Boolean);
    return blockedPaths(names, prefix);
  }

  private mergeBlocked(paths: string[]): ServiceError {
    return new ServiceError(
      `Merge blocked: this branch changes ${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', …' : ''}. spec/ and board/ change only through Specboard (proposals and the board); ask the agent to revert those files.`,
      'merge_blocked',
      409,
      { paths },
    );
  }

  // ---------------------------------------------------------------- A1: Changes

  async changes(pid: string, tid: string, opts: { expand?: string[] } = {}): Promise<ChangesView> {
    const c = await this.ctx(pid, tid);
    const branch = c.fm.branch;
    const empty: ChangesView = { base: c.target, branch, head: null, mergeBase: null, source: 'none', worktree: !!c.wtPath, files: [] };
    if (!branch) return empty;
    const head = await this.tip(c.top, `refs/heads/${branch}`);
    const targetSha = await this.tip(c.top, c.target);
    if (!head && targetSha && (c.fm.status === 'done' || c.fm.status === 'abandoned')) {
      // R13-10: the branch is gone (deleted, or an imported board): show the merge commit instead
      const log = await g(c.top, ['log', '-n', '1', '--format=%H', '-E', `--grep=^${TASK_TRAILER}: ${tid}$`, targetSha]);
      const sha = log.code === 0 ? log.stdout.trim() : '';
      if (!/^[0-9a-f]{40,64}$/.test(sha)) return { ...empty, source: 'missing' };
      const parent = await this.tip(c.top, `${sha}^1`);
      if (!parent) return { ...empty, source: 'missing' };
      const files = await diffFiles(c.top, parent, sha);
      return { ...empty, head: sha, mergeBase: parent, source: 'merged', mergedCommit: sha, files: toView(files, c.prefix, opts.expand ?? []) };
    }
    if (!head || !targetSha) return empty;
    const mb = await this.mergeBase(c.top, targetSha, head);
    if (!mb) return { ...empty, head };
    const files = await diffFiles(c.wtPath ?? c.top, mb, head);
    return { base: c.target, branch, head, mergeBase: mb, source: c.wtPath ? 'worktree' : 'branch', worktree: !!c.wtPath, files: toView(files, c.prefix, opts.expand ?? []) };
  }

  /** A1 / R9-6: revert one hunk (or a whole file: hunkIndex null) as a new commit recorded as a turn. */
  async revert(pid: string, tid: string, input: { path: string; hunkIndex: number | null; headSha: string }): Promise<{ commit: string; turnId: number }> {
    return this.lock(pid, tid, 'revert', async () => {
      const c = await this.ctx(pid, tid);
      if (['done', 'abandoned', 'draft'].includes(c.fm.status)) throw new ServiceError(`${tid} is ${c.fm.status}; its changes can't be reverted.`, 'invalid_transition', 409);
      if (this.o.orchestrator.entityBusy(pid, tid)) throw new ServiceError('The agent is running; stop it before reverting a change.', 'busy', 409);
      if (!c.wtPath || !c.fm.branch) throw new ServiceError(`${tid} has no worktree any more; Revert needs it.`, 'no_worktree', 409);
      const wt = c.wtPath;
      if (await this.wm.isDirty(wt)) throw new ServiceError('The worktree has uncommitted changes; commit or discard them first.', 'dirty_worktree', 409);
      const head = await this.tip(wt, 'HEAD');
      const branchTip = await this.tip(c.top, `refs/heads/${c.fm.branch}`);
      if (!head || head !== branchTip || head !== input.headSha) {
        throw new ServiceError('The changes moved since you loaded them; reload the Changes tab and try again.', 'stale', 409, { head: branchTip });
      }
      const targetSha = await this.tip(c.top, c.target);
      const mb = targetSha ? await this.mergeBase(c.top, targetSha, head) : null;
      if (!mb) throw new ServiceError(`No merge base with ${c.target}.`, 'stale', 409);
      const files = await diffFiles(wt, mb, head);
      const f = files.find((x) => x.view.path === input.path);
      if (!f) throw new ServiceError(`${input.path} is not changed on this branch.`, 'not_found', 404);
      const hunk = input.hunkIndex;
      if (hunk !== null && (!Number.isInteger(hunk) || hunk < 0 || hunk >= f.rawHunks.length)) throw new ServiceError(`Hunk ${hunk} does not exist in ${input.path}.`, 'invalid', 400);
      if (hunk !== null && f.view.wholeFileOnly) throw new ServiceError(`${input.path} is a ${f.view.binary ? 'binary' : f.view.note ?? 'special'} change; only the whole file can be reverted.`, 'whole_file_only', 409);
      const label = hunk === null ? `revert ${input.path}` : `revert ${input.path} hunk ${hunk + 1}`;
      const commit = await git.serial(wt, async () => {
        const out = await applyRevert(wt, f, mb, hunk);
        if (!out.ok) throw new ServiceError(`The change could not be reverted cleanly: ${out.reason}`, 'revert_failed', 409);
        const staged = (await gOk(wt, ['diff', '--cached', '--name-only'])).trim();
        if (!staged) throw new ServiceError('Nothing to revert: the file already matches.', 'nothing_to_revert', 409);
        const ident = [...noHooksArgs(), ...(await this.identityFallback(wt))]; // M15: bookkeeping, hooks off
        await gOk(wt, [...ident, '-c', 'gc.auto=0', '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', `${tid}: ${label}`.slice(0, 200)]);
        return (await gOk(wt, ['rev-parse', 'HEAD'])).trim();
      });
      const turn = this.o.store.addRevertTurn({
        projectId: pid,
        entityId: tid,
        requestId: c.fm.parent,
        cwd: c.wtCwd ?? wt,
        commitBefore: head,
        commitAfter: commit,
        summary: label,
      });
      this.note(c.svc, tid, `Reverted ${hunk === null ? input.path : `hunk ${hunk + 1} of ${input.path}`} (${short(commit)}). Undo turn takes it back.`, { revertTurnId: turn.id });
      this.o.bus.emit({ type: 'board_changed', projectId: pid, entityIds: [tid] });
      return { commit, turnId: turn.id };
    });
  }

  /** R4-7: fallback identity only when none is configured. */
  private async identityFallback(cwd: string): Promise<string[]> {
    const ident: string[] = [];
    if ((await g(cwd, ['config', 'user.name'])).code !== 0) ident.push('-c', 'user.name=Specboard');
    if ((await g(cwd, ['config', 'user.email'])).code !== 0) ident.push('-c', 'user.email=specboard@localhost');
    return ident;
  }

  // ---------------------------------------------------------------- A2: Merge

  /**
   * R9-5: paths the merge would write that the user's checkout has modified, untracked or
   * ignored files at (case-insensitive under core.ignorecase).
   */
  async dirtyOverlap(top: string, changed: readonly string[]): Promise<DirtyPath[]> {
    await g(top, ['update-index', '-q', '--refresh']);
    const st = await gOk(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching']);
    const ic = (await g(top, ['config', '--bool', 'core.ignorecase'])).stdout.trim() === 'true';
    const eq = (a: string) => (ic ? a.toLowerCase() : a);
    const parts = st.split('\0');
    const entries: { path: string; why: string }[] = [];
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i]!;
      if (e.length < 4) continue;
      const xy = e.slice(0, 2);
      const p = e.slice(3);
      const why = xy === '??' ? 'untracked file in your checkout' : xy === '!!' ? 'ignored file in your checkout' : 'uncommitted changes in your checkout';
      entries.push({ path: p, why });
      if (xy[0] === 'R' || xy[0] === 'C') entries.push({ path: parts[++i] ?? '', why });
    }
    const out: DirtyPath[] = [];
    for (const c of changed) {
      const k = eq(c);
      const hit = entries.find((e) => {
        const ep = eq(e.path);
        return ep === k || (ep.endsWith('/') && k.startsWith(ep)) || k.startsWith(ep + '/');
      });
      if (hit) out.push({ path: c, why: hit.why });
    }
    return out;
  }

  async merge(pid: string, tid: string): Promise<MergeResult> {
    return this.lock(pid, tid, 'merge', async () => {
      const c = await this.ctx(pid, tid);
      if (c.fm.parent_task) return this.mergeSubtaskLocked(pid, tid);
      return this.mergeTopLevel(c);
    });
  }

  /** Shared preflight (R9-3): status, subtasks, sessions, transition, branch tip, merge-block. */
  private async preflight(c: Awaited<ReturnType<TaskGitOps['ctx']>>, pid: string, tid: string): Promise<{ sha: string; mb: string; targetSha: string }> {
    if (c.fm.status !== 'review') throw new ServiceError(`${tid} is ${c.fm.status}; only finished work (Review) can be merged.`, 'invalid_transition', 409);
    if (this.o.orchestrator.entityBusy(pid, tid)) throw new ServiceError('The agent is running or queued; stop it before merging.', 'busy', 409);
    if (c.svc.busy) throw new ServiceError('Specboard is committing an accepted proposal; try again in a moment.', 'busy', 409);
    const tr = transitionTask(c.svc.taskContext('user', c.fm), { type: 'merged', into: c.target });
    if (!tr.ok) throw new ServiceError(tr.reason, tr.code, 409);
    if (!c.fm.branch) throw new ServiceError(`${tid} has no branch.`, 'no_branch', 409);
    const sha = await this.tip(c.top, `refs/heads/${c.fm.branch}`);
    const targetSha = await this.tip(c.top, c.target);
    if (!sha || !targetSha) throw new ServiceError(`Could not resolve ${c.fm.branch} or ${c.target}.`, 'no_branch', 409);
    const mb = await this.mergeBase(c.top, targetSha, sha);
    if (!mb) throw new ServiceError(`${c.fm.branch} has no common history with ${c.target}.`, 'no_merge_base', 409);
    const blocked = await this.blocked(c.top, c.prefix, c.target, sha);
    if (blocked.length) throw this.mergeBlocked(blocked);
    return { sha, mb, targetSha };
  }

  private async mergeTopLevel(c: Awaited<ReturnType<TaskGitOps['ctx']>>): Promise<MergeResult> {
    const { svc, top, fm, target } = c;
    const pid = svc.id;
    const tid = fm.id;
    const strategy = svc.config().merge_strategy;
    const pre = await this.preflight(c, pid, tid);
    if (strategy === 'rebase' && (await gOk(top, ['rev-list', '--merges', `${pre.mb}..${pre.sha}`])).trim()) {
      throw new ServiceError(`${fm.branch} contains merge commits, which a rebase would flatten. Use the squash or merge strategy (board/config.yml merge_strategy).`, 'rebase_has_merges', 409);
    }
    const changed = (await gOk(top, ['diff', '--name-only', '--no-renames', '-z', pre.mb, pre.sha])).split('\0').filter(Boolean);
    // R9-2: flush board commits first, then one serialized unit: re-check → merge → commit-or-abort
    await svc.committer.flush().catch(() => undefined);
    const gitDir = svc.gitDir ?? (await gOk(top, ['rev-parse', '--absolute-git-dir'])).trim();
    const res = await git.serial(top, async () => {
      // R9-3: re-check inside the unit
      const st = git.repoStateSync(svc.root, svc.config().base_branch, svc.gitDir);
      if (st.state === 'off_base' || st.state === 'mid_op') throw new RepoStateError(st, svc.config().base_branch);
      if (svc.getTask(tid).frontmatter.status !== 'review') throw new ServiceError(`${tid} is no longer in review.`, 'invalid_transition', 409);
      if (this.o.orchestrator.entityBusy(pid, tid)) throw new ServiceError('The agent started meanwhile; stop it before merging.', 'busy', 409);
      if ((await this.tip(top, `refs/heads/${fm.branch}`)) !== pre.sha) throw new ServiceError(`${fm.branch} moved while merging; review the new changes and merge again.`, 'branch_moved', 409);
      if ((await this.blocked(top, c.prefix, target, pre.sha)).length) throw this.mergeBlocked(await this.blocked(top, c.prefix, target, pre.sha));
      // R9-2: the index must equal HEAD (the user's staged work is never committed with ours)
      if ((await g(top, ['diff', '--cached', '--quiet'])).code !== 0) {
        throw new ServiceError('Your checkout has staged changes. Commit or unstage them before merging.', 'index_dirty', 409);
      }
      // R9-5: dirty-checkout rule
      const dirty = await this.dirtyOverlap(top, changed);
      if (dirty.length) {
        throw new ServiceError(
          `Your checkout has local files the merge would overwrite: ${dirty
            .slice(0, 5)
            .map((d) => `${d.path} (${d.why})`)
            .join(', ')}${dirty.length > 5 ? ', …' : ''}. Commit, stash or move them first.`,
          'checkout_conflict',
          409,
          { paths: dirty },
        );
      }
      const headBefore = (await this.tip(top, 'HEAD')) ?? null;
      const snap: MergeOpSnapshot = { strategy, branchSha: pre.sha, target, headBefore };
      const opId = this.o.store.addPendingOp(pid, 'merge', tid, snap);
      try {
        const ident = await this.identityFallback(top);
        const summary = getSection(svc.getTask(tid).sections, 'Completion summary')?.trim() || this.lastSummary(pid, tid) || '';
        const msgFile = tmpFile('sb-merge-msg', '.txt');
        fs.writeFileSync(msgFile, `${tid}: ${fm.title}\n\n${summary ? `${summary}\n\n` : ''}${TASK_TRAILER}: ${tid}\n`);
        try {
          let commit: string | null;
          // The branch has no commits the target lacks: nothing to merge with any strategy.
          if ((await g(top, ['merge-base', '--is-ancestor', pre.sha, target])).code === 0) return { commit: null, opId };
          if (strategy === 'squash') {
            const m = await g(top, [...ident, 'merge', '--squash', pre.sha]);
            if (m.code !== 0) {
              const files = await this.unmerged(top);
              await this.abortSquash(top, gitDir, svc.root);
              throw this.conflict(files, m, target);
            }
            // The task changed no files (e.g. a check task whose result is a summary and spec
            // proposals): there is nothing to commit. Clear the squash state and finish without a
            // commit instead of failing with "nothing to commit".
            if ((await g(top, ['diff', '--cached', '--quiet'])).code === 0) {
              await this.abortSquash(top, gitDir, svc.root);
              return { commit: null, opId };
            }
            const cm = await g(top, [...ident, 'commit', '-q', '-F', msgFile]);
            if (cm.code !== 0) {
              await this.abortSquash(top, gitDir, svc.root);
              throw new ServiceError(`The squash commit failed; your checkout was left as it was. ${firstLines(cm.stderr || cm.stdout)}`, 'commit_failed', 409);
            }
            commit = (await gOk(top, ['rev-parse', 'HEAD'])).trim();
          } else if (strategy === 'merge') {
            const m = await g(top, [...ident, 'merge', '--no-ff', '--no-edit', '-F', msgFile, pre.sha]);
            if (m.code !== 0) {
              const files = await this.unmerged(top);
              if ((await g(top, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
                const ab = await g(top, ['merge', '--abort']);
                // review #1: never pretend the checkout was restored
                if (ab.code !== 0) throw abortFailed(svc.root, 'git merge --abort', ab);
              }
              if (files.length) throw this.conflict(files, m, target);
              throw new ServiceError(`The merge failed; your checkout was left as it was. ${firstLines(m.stderr || m.stdout)}`, 'merge_failed', 409);
            }
            commit = (await gOk(top, ['rev-parse', 'HEAD'])).trim();
          } else {
            // review #6: the target may have moved (e.g. the board flush) — rebase onto its tip now
            const targetNow = (await this.tip(top, target)) ?? pre.targetSha;
            const mbNow = (await this.mergeBase(top, targetNow, pre.sha)) ?? pre.mb;
            if ((await gOk(top, ['rev-list', '--merges', `${mbNow}..${pre.sha}`])).trim()) {
              throw new ServiceError(`${fm.branch} contains merge commits, which a rebase would flatten. Use the squash or merge strategy.`, 'rebase_has_merges', 409);
            }
            const r = await this.rebaseCopy(top, { sha: pre.sha, mb: mbNow, targetSha: targetNow }, fm.branch!);
            snap.resultSha = r;
            this.o.store.updatePendingOp(opId, snap);
            const ff = await g(top, ['merge', '--ff-only', r]);
            if (ff.code !== 0) throw new ServiceError(`Fast-forwarding ${target} failed; your checkout was left as it was. ${firstLines(ff.stderr || ff.stdout)}`, 'merge_failed', 409);
            commit = r;
          }
          return { commit, opId };
        } finally {
          fs.rmSync(msgFile, { force: true });
        }
      } catch (e) {
        // review #1: an abort that failed leaves the checkout mid-merge — keep the op (and SQUASH_MSG)
        if (!(e instanceof ServiceError && e.code === 'abort_failed')) this.o.store.deletePendingOp(opId);
        throw e;
      }
    });
    const notes: string[] = [];
    this.o.store.recordMerge({ projectId: pid, taskId: tid, strategy, mergedSha: pre.sha, resultSha: res.commit, target });
    this.finishMerged(svc, tid, target, res.opId);
    notes.push(...(await this.cleanupAfterMerge(svc, tid, pre.sha)));
    this.note(
      svc,
      tid,
      `${res.commit ? `Merged into ${target} (${strategy}, ${short(res.commit)}).` : `Done: no file changes to merge into ${target}.`}${notes.length ? ` ${notes.join(' ')}` : ''}`,
    );
    // no commit was made: report the branch tip. The target already contains it when the branch had
    // no commits of its own; after a squash whose changes cancel out it is NOT on the target (only
    // its net-empty content is) — the sha only identifies what was "merged".
    return { ok: true, strategy, commit: res.commit ?? pre.sha, target, notes };
  }

  /** Fire `merged` (user, into = target) and drop the pending op; deferred when the checkout moved. */
  private finishMerged(svc: ProjectService, tid: string, target: string, opId: number | null): void {
    const fire = () => {
      const r = svc.taskEvent('user', tid, { type: 'merged', into: target });
      if (!r.ok) {
        svc.raiseNeedsYou(tid, 'error', `Merged into ${target}, but ${tid} could not be marked done: ${r.reason}`);
      } else {
        svc.clearNeedsYou(tid);
        svc.setStatusLine(tid, `Merged into ${target}`);
      }
      if (opId !== null) this.o.store.deletePendingOp(opId);
    };
    try {
      fire();
    } catch (e) {
      if (!(e instanceof RepoStateError)) throw e;
      svc.defer(`${tid} merged`, fire);
    }
  }

  private lastSummary(pid: string, tid: string): string | null {
    const t = [...this.o.store.turnsForEntity(pid, tid)].reverse().find((x) => x.status === 'done' && x.summary && x.kind === 'agent');
    return t?.summary ?? null;
  }

  private async unmerged(dir: string): Promise<string[]> {
    return (await g(dir, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean);
  }

  /**
   * R9-2 / review #1: abort a squash with `git reset --merge` (checked). When it fails (e.g. a hook
   * edited a squashed file), nothing more is attempted — the user's edits are never destroyed —
   * SQUASH_MSG stays (the board is read-only: mid-op) and a 409 `abort_failed` says what to run.
   */
  private async abortSquash(top: string, gitDir: string, root: string): Promise<void> {
    const r = await g(top, ['reset', '-q', '--merge']);
    if (r.code !== 0) throw abortFailed(root, 'git reset --merge', r);
    fs.rmSync(path.join(gitDir, 'SQUASH_MSG'), { force: true });
  }

  private conflict(files: string[], r: GitResult, target: string): ServiceError {
    return new ServiceError(
      files.length
        ? `Merging into ${target} conflicts in ${files.slice(0, 5).join(', ')}${files.length > 5 ? ', …' : ''}. Your checkout was left as it was. Use "Resolve with agent" to merge ${target} into the task branch and let the agent resolve it.`
        : `The merge failed; your checkout was left as it was. ${firstLines(r.stderr || r.stdout)}`,
      files.length ? 'merge_conflict' : 'merge_failed',
      409,
      { files },
    );
  }

  /**
   * R9-4: rebase a detached copy of the branch in a temporary worktree (the task branch is never
   * rewritten); returns the rebased sha. A conflict aborts and suggests merge/squash.
   */
  private async rebaseCopy(top: string, pre: { sha: string; mb: string; targetSha: string }, branch: string): Promise<string> {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-rebase-'));
    fs.rmSync(tmp, { recursive: true, force: true });
    const add = await g(top, ['worktree', 'add', '--detach', tmp, pre.sha]);
    if (add.code !== 0) throw new ServiceError(`Could not prepare the rebase: ${firstLines(add.stderr)}`, 'merge_failed', 409);
    try {
      const ident = await this.identityFallback(tmp);
      const r = await g(tmp, [...ident, '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', 'rebase', '--no-autostash', '--onto', pre.targetSha, pre.mb]);
      if (r.code !== 0) {
        const files = await this.unmerged(tmp);
        await g(tmp, ['rebase', '--abort']);
        throw new ServiceError(
          `Rebasing ${branch} onto the base branch conflicts${files.length ? ` in ${files.slice(0, 5).join(', ')}` : ''}. Nothing was changed. Use the merge or squash strategy instead (board/config.yml merge_strategy), or "Resolve with agent".`,
          'rebase_conflict',
          409,
          { files },
        );
      }
      return (await gOk(tmp, ['rev-parse', 'HEAD'])).trim();
    } finally {
      await g(top, ['worktree', 'remove', '--force', tmp]);
      fs.rmSync(tmp, { recursive: true, force: true });
      await g(top, ['worktree', 'prune']);
    }
  }

  /** R2-15b / A2: the user merges a finished subtask into its lead's branch, in the lead worktree. */
  private async mergeSubtaskLocked(pid: string, tid: string): Promise<MergeResult> {
    const c = await this.ctx(pid, tid);
    const leadId = c.fm.parent_task!;
    return this.o.orchestrator.ops.run(pid, leadId, `merge of ${tid}`, async () => {
      const pre = await this.preflight(c, pid, tid);
      const lead = c.svc.getTask(leadId).frontmatter;
      if (this.o.orchestrator.entityBusy(pid, leadId)) throw new ServiceError(`${leadId} (the lead) is running or queued; merge when it is idle.`, 'busy', 409);
      const leadRow = this.o.store.getWorktree(pid, leadId);
      if (!leadRow || !fs.existsSync(path.join(leadRow.path, '.git'))) throw new ServiceError(`${leadId} has no worktree to merge into.`, 'no_worktree', 409);
      const dir = leadRow.path;
      if (await this.wm.mergeInProgress(dir)) throw new ServiceError(`${leadId}'s worktree has a merge in progress.`, 'busy', 409);
      if (await this.wm.isDirty(dir)) throw new ServiceError(`${leadId}'s worktree has uncommitted changes.`, 'dirty_worktree', 409);
      if ((await this.tip(dir, 'HEAD')) !== pre.targetSha) throw new ServiceError(`${leadId}'s worktree is not at the tip of ${c.target}.`, 'branch_moved', 409);
      const res = await this.wm.mergeBranch(dir, pre.sha, `${leadId}: merge ${tid} (${c.fm.title})`);
      if (!res.ok) {
        if (await this.wm.mergeInProgress(dir)) {
          const ab = await g(dir, ['merge', '--abort']);
          if (ab.code !== 0) throw abortFailed(dir, 'git merge --abort', ab); // review #1
        }
        throw new ServiceError(
          res.conflicts.length ? `Merging ${tid} into ${lead.branch} conflicts in ${res.conflicts.slice(0, 5).join(', ')}. Nothing was changed.` : `The merge failed: ${res.error ?? 'unknown git error'}`,
          res.conflicts.length ? 'merge_conflict' : 'merge_failed',
          409,
          { files: res.conflicts },
        );
      }
      if (!(await this.wm.isAncestor(dir, pre.sha, res.head))) throw new ServiceError('The merge commit does not contain the subtask tip.', 'merge_failed', 409);
      this.o.store.addSubtaskMerge({ projectId: pid, leadTask: leadId, subtask: tid, kind: 'merge', mergeSha: res.head, turnId: null });
      this.o.store.recordMerge({ projectId: pid, taskId: tid, strategy: 'merge', mergedSha: pre.sha, resultSha: res.head, target: c.target });
      this.finishMerged(c.svc, tid, c.target, null);
      // R6-8: the subtask branch is kept; its worktree goes
      const notes: string[] = [];
      if (c.wtPath) notes.push(...(await this.removeWorktreeIfClean(c.svc, tid)));
      this.note(c.svc, tid, `Merged into ${leadId}'s branch ${c.target} (${short(res.head)}).`);
      this.note(c.svc, leadId, `${tid} was merged into this branch by the user (${short(res.head)}).`);
      return { ok: true, strategy: 'merge', commit: res.head, target: c.target, notes };
    });
  }

  /**
   * A2.4: "Resolve with agent" — merge the target into the task branch in its worktree leaving the
   * conflicts, then start an implementer turn to resolve them (R6-8 mechanics conclude the merge).
   */
  async resolveWithAgent(pid: string, tid: string): Promise<{ conflicts: string[]; started: boolean }> {
    return this.lock(pid, tid, 'resolve', async () => {
      const c = await this.ctx(pid, tid);
      if (c.fm.status !== 'review') throw new ServiceError(`${tid} is ${c.fm.status}; Resolve with agent works from Review.`, 'invalid_transition', 409);
      if (this.o.orchestrator.entityBusy(pid, tid)) throw new ServiceError('The agent is running or queued.', 'busy', 409);
      if (!c.wtPath) throw new ServiceError(`${tid} has no worktree any more.`, 'no_worktree', 409);
      const wt = c.wtPath;
      if (await this.wm.mergeInProgress(wt)) throw new ServiceError('A merge is already in progress in the worktree.', 'busy', 409);
      if (await this.wm.isDirty(wt)) throw new ServiceError('The worktree has uncommitted changes.', 'dirty_worktree', 409);
      const targetSha = await this.tip(c.top, c.target);
      if (!targetSha) throw new ServiceError(`Could not resolve ${c.target}.`, 'no_branch', 409);
      const out = await git.serial(wt, async () => {
        const ident = [...noHooksArgs(), ...(await this.identityFallback(wt))]; // M15: worktree bookkeeping, hooks off
        const r = await g(wt, [...ident, '-c', 'gc.auto=0', '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', '--no-verify', '-m', `${tid}: merge ${c.target} into ${c.fm.branch}`, targetSha]);
        if (r.code === 0) return { conflicts: [] as string[], error: null as string | null };
        const conflicts = await this.unmerged(wt);
        if (!conflicts.length) {
          if ((await g(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) await g(wt, ['merge', '--abort']);
          return { conflicts, error: firstLines(r.stderr || r.stdout) };
        }
        return { conflicts, error: null };
      });
      if (out.error) throw new ServiceError(`Merging ${c.target} into the branch failed: ${out.error}`, 'merge_failed', 409);
      if (!out.conflicts.length) {
        this.note(c.svc, tid, `Merged ${c.target} into ${c.fm.branch} without conflicts; try Merge again.`);
        return { conflicts: [], started: false };
      }
      this.o.store.addSubtaskMerge({ projectId: pid, leadTask: tid, subtask: c.target, kind: 'base', mergeSha: null, turnId: null, conflictPaths: out.conflicts });
      const r = c.svc.taskEvent('user', tid, { type: 'reply' });
      if (!r.ok) throw new ServiceError(r.reason, r.code, 409);
      c.svc.clearNeedsYou(tid, 'review');
      c.svc.appendMessage({
        entityId: tid,
        role: 'user',
        kind: 'text',
        content: {
          text: `Merge ${c.target} into this branch and resolve the conflicts in ${out.conflicts.join(', ')}. Specboard already ran \`git merge ${c.target}\` in your worktree; the merge is in progress. Edit those files so no conflict markers remain and both sides' intent is kept. Do not run git commands; Specboard concludes the merge when your turn ends.`,
        },
        delivery: 'queued',
      });
      this.o.orchestrator.enqueue(pid, tid, 'implementer', 'resume');
      return { conflicts: out.conflicts, started: true };
    });
  }

  // ---------------------------------------------------------------- A3: pull requests

  private parseBody(pr: PrRow): PrBodyInput | null {
    try {
      return JSON.parse(pr.body) as PrBodyInput;
    } catch {
      return null;
    }
  }

  async prInfo(pid: string, tid: string, opts: { refresh?: boolean } = {}): Promise<PrInfo> {
    const svc = this.o.registry.get(pid);
    const fm = svc.getTask(tid).frontmatter;
    const pr = this.o.store.getPr(pid, tid) ?? null;
    if (opts.refresh && pr && (pr.state === 'open' || pr.state === 'merged_pending')) await this.pollPrs({ projectId: pid, taskId: tid }).catch(() => undefined);
    const fresh = this.o.store.getPr(pid, tid) ?? null;
    let gh: GhStatus;
    try {
      gh = await this.gh.status(svc.root);
    } catch (e) {
      gh = { available: false, reason: e instanceof Error ? e.message : String(e) };
    }
    let disabled: string | null = gh.available ? null : (gh.reason ?? 'gh is not available.');
    if (!disabled && fm.parent_task) disabled = `Subtasks merge into their lead (${fm.parent_task}); open a PR for the lead instead.`;
    if (!disabled && !fm.branch) disabled = 'The task has no branch yet.';
    if (!disabled && fm.status !== 'review' && !(fresh && fresh.state === 'open')) disabled = 'Open a PR from Review.';
    const view = fresh ? (({ body, ...rest }) => ({ ...rest, updates: this.parseBody({ ...rest, body } as PrRow)?.updates?.length ?? 0 }))(fresh) : null;
    return { gh, pr: view, disabled };
  }

  /** Data the PR body is built from (R9-12). */
  private async bodyInput(c: Awaited<ReturnType<TaskGitOps['ctx']>>, repo: { repo: string; host: string }, sha: string, mb: string): Promise<PrBodyInput> {
    const t = c.svc.getTask(c.fm.id) as TaskDoc;
    const req = c.svc.repo.readRequest(c.fm.parent);
    const asked = (req ? getSection(req.sections, 'Original request') : null) ?? '';
    const plan = getSection(t.sections, 'Plan') ?? '';
    const summary = getSection(t.sections, 'Completion summary')?.trim() || this.lastSummary(c.svc.id, c.fm.id) || '';
    const commits = (await gOk(c.top, ['log', '--no-color', '--format=%h %s', '-n', '100', `${mb}..${sha}`])).trim().split('\n').filter(Boolean);
    const baseSha = (await this.tip(c.top, c.target)) ?? mb;
    const specLinks = c.fm.spec_refs.map((ref) => {
      const p = ref.split('#')[0]!;
      const frag = ref.includes('#') ? `#${ref.split('#')[1]}` : '';
      return { path: ref, url: `https://${repo.host}/${repo.repo}/blob/${baseSha}/${c.prefix}spec/${p}${frag}` };
    });
    return { taskId: c.fm.id, title: c.fm.title, asked, plan, summary, commits, specLinks, updates: [] };
  }

  private writeBody(input: PrBodyInput): string {
    const f = tmpFile('sb-pr-body', '.md');
    fs.writeFileSync(f, buildPrBody(input));
    return f;
  }

  private async requireGh(root: string): Promise<GhStatus & { remote: NonNullable<GhStatus['remote']> }> {
    const st = await this.gh.status(root);
    if (!st.available || !st.remote) throw new ServiceError(st.reason ?? 'gh is not available.', 'gh_unavailable', 409);
    return st as GhStatus & { remote: NonNullable<GhStatus['remote']> };
  }

  async openPr(pid: string, tid: string): Promise<PrRow> {
    return this.lock(pid, tid, 'open PR', async () => {
      const c = await this.ctx(pid, tid);
      if (c.fm.parent_task) throw new ServiceError(`Subtasks merge into their lead (${c.fm.parent_task}); open a PR for the lead.`, 'invalid', 409);
      if (c.fm.status !== 'review') throw new ServiceError(`${tid} is ${c.fm.status}; open a PR from Review.`, 'invalid_transition', 409);
      if (this.o.orchestrator.entityBusy(pid, tid)) throw new ServiceError('The agent is running or queued.', 'busy', 409);
      const existing = this.o.store.getPr(pid, tid);
      if (existing && (existing.state === 'open' || existing.state === 'merged_pending')) throw new ServiceError(`PR #${existing.number} is already open; use Update PR.`, 'pr_exists', 409);
      const st = await this.requireGh(c.svc.root);
      const sha = await this.tip(c.top, `refs/heads/${c.fm.branch}`);
      const targetSha = await this.tip(c.top, c.target);
      if (!sha || !targetSha) throw new ServiceError('The task has no branch to push.', 'no_branch', 409);
      const mb = (await this.mergeBase(c.top, targetSha, sha)) ?? targetSha;
      // R9-7: merge-block on every PR push
      const blocked = await this.blocked(c.top, c.prefix, c.target, sha);
      if (blocked.length) throw this.mergeBlocked(blocked);
      const repo = await this.gh.resolveRepo(c.svc.root, st.remote);
      const branch = c.fm.branch!;
      const push = await withPushLock(c.top, () => this.gh.push(c.wtPath ?? c.top, branch, { setUpstream: true }));
      if (push.code !== 0) throw new ServiceError(`git push failed: ${firstLines(push.stderr || push.stdout)}`, 'push_failed', 409);
      const input = await this.bodyInput(c, repo, sha, mb);
      const bodyFile = this.writeBody(input);
      let created: { number: number; url: string };
      try {
        created = await this.gh.createPr(c.svc.root, repo, { head: repo.fork ? `${repo.headOwner}:${branch}` : branch, base: c.target, title: `${tid}: ${c.fm.title}`, bodyFile });
      } catch (e) {
        throw new ServiceError(e instanceof Error ? e.message : String(e), 'gh_failed', 409);
      } finally {
        fs.rmSync(bodyFile, { force: true });
      }
      const row = this.o.store.upsertPr({
        projectId: pid,
        taskId: tid,
        number: created.number,
        url: created.url,
        repo: repo.repo,
        host: repo.host,
        headRef: repo.fork ? `${repo.headOwner}:${branch}` : branch,
        base: c.target,
        headSha: sha, // R9-9: recorded only after the successful push
        state: 'open',
        body: JSON.stringify(input),
      });
      this.note(c.svc, tid, `Opened PR #${created.number}: ${created.url}`, { prUrl: created.url });
      c.svc.setStatusLine(tid, `PR #${created.number} open`);
      this.o.bus.emit({ type: 'board_changed', projectId: pid, entityIds: [tid] });
      this.schedulePoll();
      return row;
    });
  }

  async updatePr(pid: string, tid: string): Promise<PrRow> {
    return this.lock(pid, tid, 'update PR', async () => {
      const c = await this.ctx(pid, tid);
      const pr = this.o.store.getPr(pid, tid);
      if (!pr || pr.state !== 'open') throw new ServiceError('There is no open PR for this task.', 'no_pr', 409);
      if (this.o.orchestrator.entityBusy(pid, tid)) throw new ServiceError('The agent is running or queued.', 'busy', 409);
      await this.requireGh(c.svc.root);
      const sha = await this.tip(c.top, `refs/heads/${c.fm.branch}`);
      if (!sha) throw new ServiceError('The task has no branch to push.', 'no_branch', 409);
      const blocked = await this.blocked(c.top, c.prefix, c.target, sha);
      if (blocked.length) throw this.mergeBlocked(blocked);
      const branch = c.fm.branch!;
      // R9-9: force-with-lease against the sha of our last push (a rewritten branch after Undo)
      const push = await withPushLock(c.top, () => this.gh.push(c.wtPath ?? c.top, branch, { lease: pr.headSha }));
      if (push.code !== 0) {
        const moved = /stale info|fetch first|non-fast-forward|\[rejected\]|rejected/i.test(push.stderr + push.stdout);
        throw new ServiceError(
          moved
            ? `The branch on the remote changed since Specboard last pushed it (${short(pr.headSha)}). Specboard does not overwrite other people's commits: bring the remote branch back in line (or merge it into the task branch), then Update PR again.`
            : `git push failed: ${firstLines(push.stderr || push.stdout)}`,
          moved ? 'remote_moved' : 'push_failed',
          409,
        );
      }
      const input = this.parseBody(pr) ?? (await this.bodyInput(c, pr, sha, sha));
      let commits: string[] = [];
      if (pr.headSha && pr.headSha !== sha) {
        const anc = (await g(c.top, ['merge-base', '--is-ancestor', pr.headSha, sha])).code === 0;
        const range = anc ? `${pr.headSha}..${sha}` : `${(await this.mergeBase(c.top, c.target, sha)) ?? sha}..${sha}`;
        commits = (await gOk(c.top, ['log', '--no-color', '--format=%h %s', '-n', '100', range])).trim().split('\n').filter(Boolean);
        if (!anc) commits.unshift('(the branch was rewritten — e.g. a turn was undone — so this lists every commit)');
      }
      const summary = getSection(c.svc.getTask(tid).sections, 'Completion summary')?.trim() || this.lastSummary(pid, tid) || '';
      input.updates = [...(input.updates ?? []), updateSection(new Date().toISOString().slice(0, 10), commits, summary)];
      const bodyFile = this.writeBody(input);
      try {
        await this.gh.editPrBody(c.svc.root, pr, pr.number, bodyFile);
      } catch (e) {
        // the push landed: record its sha even though the description update failed
        this.o.store.updatePr(pid, tid, { headSha: sha });
        throw new ServiceError(e instanceof Error ? e.message : String(e), 'gh_failed', 409);
      } finally {
        fs.rmSync(bodyFile, { force: true });
      }
      this.o.store.updatePr(pid, tid, { headSha: sha, body: JSON.stringify(input) });
      this.note(c.svc, tid, `Updated PR #${pr.number} (${commits.length} new commit${commits.length === 1 ? '' : 's'}).`);
      return this.o.store.getPr(pid, tid)!;
    });
  }

  /** A3 / R9-10: start the 60 s PR poller (runs only while some PR is open). */
  startPoller(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.o.store.prs({ states: ['open', 'merged_pending'] }).length) void this.pollPrs().catch(() => undefined);
    }, this.o.pollMs ?? 60_000);
    this.timer.unref?.();
    if (this.o.store.prs({ states: ['open', 'merged_pending'] }).length) void this.pollPrs().catch(() => undefined);
  }

  /** R13-7: wait for a PR poll in flight (the removed project's PR rows are deleted afterwards). */
  async quiesce(): Promise<void> {
    await this.polling?.catch(() => undefined);
  }

  stopPoller(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private schedulePoll(): void {
    /* the interval picks the new PR up; nothing else to do */
  }

  /** Poll open PRs, batched per repository (R9-10). */
  async pollPrs(filter: { projectId?: string; taskId?: string } = {}): Promise<void> {
    if (this.polling) return this.polling;
    this.polling = (async () => {
      const rows = this.o.store.prs({ states: ['open', 'merged_pending'], projectId: filter.projectId }).filter((r) => !filter.taskId || r.taskId === filter.taskId);
      const groups = new Map<string, PrRow[]>();
      for (const r of rows) {
        const k = `${r.host}/${r.repo}`;
        groups.set(k, [...(groups.get(k) ?? []), r]);
      }
      for (const list of groups.values()) {
        let svc: ProjectService;
        try {
          svc = this.o.registry.get(list[0]!.projectId);
        } catch {
          continue;
        }
        let entries;
        try {
          entries = await this.gh.listPrs(svc.root, list[0]!);
        } catch (e) {
          process.stderr.write(`specboard: PR poll failed for ${list[0]!.repo}: ${e instanceof Error ? e.message : String(e)}\n`);
          continue;
        }
        const byNum = new Map(entries.map((e) => [e.number, e]));
        for (const row of list) {
          // review #5: a tracked PR the batched listing left out is read on its own
          const e = byNum.get(row.number) ?? (await this.gh.viewPr(svc.root, row, row.number).catch(() => null));
          if (!e) continue;
          try {
            await this.applyPrState(row, e);
          } catch (err) {
            process.stderr.write(`specboard: PR #${row.number} of ${row.taskId}: ${err instanceof Error ? err.message : String(err)}\n`);
          }
        }
      }
    })().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async applyPrState(row: PrRow, e: { state: string; headRefOid: string; baseRefName: string; mergeCommit: { oid: string } | null }): Promise<void> {
    const state = e.state.toUpperCase();
    const pid = row.projectId;
    const tid = row.taskId;
    const svc = this.o.registry.get(pid);
    if (state === 'CLOSED') {
      this.o.store.updatePr(pid, tid, { state: 'closed', note: `PR #${row.number} was closed without merging.` });
      svc.setStatusLine(tid, `PR #${row.number} closed without merging`);
      this.note(svc, tid, `PR #${row.number} was closed without merging.`);
      this.o.bus.emit({ type: 'board_changed', projectId: pid, entityIds: [tid] });
      return;
    }
    if (state !== 'MERGED') return;
    const c = await this.ctx(pid, tid);
    const target = c.target;
    // R9-10: only a merge into the task's merge target counts
    if (e.baseRefName !== target) {
      const note = `PR #${row.number} was merged into ${e.baseRefName}, not ${target}; ${tid} was not marked done.`;
      this.o.store.updatePr(pid, tid, { state: 'merged', note, mergedSha: e.mergeCommit?.oid ?? null });
      svc.raiseNeedsYou(tid, 'error', note);
      return;
    }
    const head = e.headRefOid;
    const known = (await g(c.top, ['cat-file', '-e', `${head}^{commit}`])).code === 0;
    // R9-7: the merged range touches spec/ or board/ → needs-you error instead of Done
    if (known) {
      const blocked = await this.blocked(c.top, c.prefix, target, head);
      if (blocked.length) {
        const note = `PR #${row.number} was merged, but its changes touch ${blocked.slice(0, 3).join(', ')} (spec/ and board/ change only through Specboard); ${tid} was not marked done.`;
        this.o.store.updatePr(pid, tid, { state: 'merged', note, mergedSha: e.mergeCommit?.oid ?? null });
        svc.raiseNeedsYou(tid, 'error', note);
        return;
      }
    }
    // R2-9: the branch has commits after the merged head → keep the status, needs-you error
    const tip = c.fm.branch ? await this.tip(c.top, `refs/heads/${c.fm.branch}`) : null;
    if (tip && tip !== head) {
      const n = known ? Number((await g(c.top, ['rev-list', '--count', `${head}..${tip}`])).stdout.trim() || '0') : null;
      const note = `PR #${row.number} merged; ${n ?? 'some'} newer commit${n === 1 ? ' is' : 's are'} not on ${target}. Open a new PR for them or abandon the task.`;
      this.o.store.updatePr(pid, tid, { state: 'merged', note, mergedSha: e.mergeCommit?.oid ?? null });
      svc.raiseNeedsYou(tid, 'error', note);
      this.note(svc, tid, note);
      return;
    }
    await this.o.orchestrator.stop(pid, tid).catch(() => undefined);
    // The merge commit is recorded before the transition: pr_merged may wake auto pickup at once,
    // and dependants must see that this merge is not in the local base yet (base_behind).
    if (e.mergeCommit?.oid) this.o.store.updatePr(pid, tid, { mergedSha: e.mergeCommit.oid });
    let r;
    try {
      r = svc.taskEvent('system', tid, { type: 'pr_merged', into: target, prNumber: row.number, headSha: head });
    } catch (err) {
      if (!(err instanceof RepoStateError)) throw err;
      this.o.store.updatePr(pid, tid, { state: 'merged_pending', note: 'Merged on GitHub; waiting for your checkout to return to the base branch.' });
      return;
    }
    if (!r.ok) {
      // e.g. a lead with open subtasks: re-evaluated on the next poll (R2-9)
      this.o.store.updatePr(pid, tid, { state: 'merged_pending', note: `Merged on GitHub; not marked done yet: ${r.reason}` });
      return;
    }
    this.o.store.updatePr(pid, tid, { state: 'merged', mergedSha: e.mergeCommit?.oid ?? null, note: null });
    this.o.store.recordMerge({ projectId: pid, taskId: tid, strategy: 'pr', mergedSha: head, resultSha: e.mergeCommit?.oid ?? null, target });
    svc.clearNeedsYou(tid);
    const notes = await this.cleanupAfterMerge(svc, tid, head);
    // R9-11: no auto-pull — the user's base branch is behind origin now
    svc.setStatusLine(tid, `Merged on GitHub (PR #${row.number}) — your ${target} is behind origin; pull to update.`);
    this.note(svc, tid, `PR #${row.number} was merged on GitHub. Your local ${target} branch is behind origin; pull when convenient.${notes.length ? ` ${notes.join(' ')}` : ''}`);
  }

  // ---------------------------------------------------------------- A4: open in editor / terminal

  async open(pid: string, tid: string, what: 'editor' | 'terminal'): Promise<{ argv: string[]; path: string }> {
    const svc = this.o.registry.get(pid);
    svc.getTask(tid);
    const row = this.o.store.getWorktree(pid, tid);
    if (!row || !fs.existsSync(row.path)) throw new ServiceError(`${tid} has no worktree.`, 'no_worktree', 409);
    const s = this.o.store.getSettings();
    const argv = substituteArgv(what === 'editor' ? s.editor_command : s.terminal_command, { path: row.path });
    try {
      await (this.o.spawn ?? ((a, o) => spawnTool(a, o)))(argv, { cwd: row.path });
    } catch (e) {
      throw new ServiceError(`Could not start ${argv[0]}: ${e instanceof Error ? e.message : String(e)}. Check the ${what} command in Settings.`, 'spawn_failed', 409);
    }
    return { argv, path: row.path };
  }

  // ---------------------------------------------------------------- A5: cleanup (R9-11)

  /** Uncommitted paths of a worktree, ignoring the copied (ignored) files. */
  private async dirtyPaths(svc: ProjectService, entityId: string, dir: string): Promise<string[]> {
    const copies = this.o.store.worktreeCopies(svc.id, entityId);
    const r = await g(dir, ['status', '--porcelain', '-z']);
    if (r.code !== 0) return [];
    return r.stdout
      .split('\0')
      .filter((e) => e.length > 3)
      .map((e) => e.slice(3))
      .filter((p) => !copies.some((c) => (c.endsWith('/') ? p.startsWith(c) : p === c)));
  }

  private async removeWorktreeIfClean(svc: ProjectService, entityId: string): Promise<string[]> {
    const row = this.o.store.getWorktree(svc.id, entityId);
    if (!row || !fs.existsSync(row.path)) {
      if (row) this.o.store.deleteWorktree(svc.id, entityId);
      return [];
    }
    const dirty = await this.dirtyPaths(svc, entityId, row.path);
    if (dirty.length) return [`The worktree was kept: it has uncommitted changes (${dirty.slice(0, 3).join(', ')}).`];
    await this.wm.removeWorktree(svc, entityId, { deleteBranch: false });
    return [];
  }

  /** After a merge / PR merge: remove the worktree; delete the branch only when its tip is the merged sha. */
  private async cleanupAfterMerge(svc: ProjectService, tid: string, mergedSha: string): Promise<string[]> {
    const notes: string[] = [];
    try {
      notes.push(...(await this.removeWorktreeIfClean(svc, tid)));
      const fm = svc.getTask(tid).frontmatter;
      const info = await this.wm.repoInfo(svc.root);
      if (fm.branch && info && !notes.length) {
        const tip = await this.tip(info.top, `refs/heads/${fm.branch}`);
        if (tip === mergedSha) {
          const d = await git.serial(info.top, () => g(info.top, ['branch', '-D', fm.branch!]));
          if (d.code !== 0) notes.push(`The branch ${fm.branch} was kept (${firstLines(d.stderr)}).`);
        } else if (tip) notes.push(`The branch ${fm.branch} was kept: it has commits that were not merged.`);
      }
    } catch (e) {
      notes.push(`Cleanup failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return notes;
  }

  /** A5: clean up a done/abandoned task (the UI asked whether to delete an unmerged branch). */
  async cleanupTask(pid: string, tid: string, opts: { deleteBranch?: boolean; force?: boolean } = {}): Promise<{ removedWorktree: boolean; deletedBranch: boolean }> {
    return this.lock(pid, tid, 'cleanup', async () => {
      const c = await this.ctx(pid, tid);
      if (c.fm.status !== 'done' && c.fm.status !== 'abandoned') throw new ServiceError(`${tid} is ${c.fm.status}; clean up done or abandoned tasks only.`, 'invalid_transition', 409);
      if (this.o.orchestrator.entityBusy(pid, tid)) throw new ServiceError('The agent is still running.', 'busy', 409);
      let removedWorktree = false;
      const row = this.o.store.getWorktree(pid, tid);
      if (row && fs.existsSync(row.path)) {
        const dirty = await this.dirtyPaths(c.svc, tid, row.path);
        if (dirty.length && !opts.force) throw new ServiceError(`The worktree has uncommitted changes (${dirty.slice(0, 5).join(', ')}).`, 'dirty_worktree', 409, { paths: dirty });
        await this.wm.removeWorktree(c.svc, tid, { deleteBranch: false });
        removedWorktree = true;
      } else if (row) this.o.store.deleteWorktree(pid, tid);
      let deletedBranch = false;
      if (opts.deleteBranch && c.fm.branch) {
        const pr = this.o.store.getPr(pid, tid);
        if (pr && (pr.state === 'open' || pr.state === 'merged_pending')) throw new ServiceError(`PR #${pr.number} is still open on ${c.fm.branch}; close it first.`, 'pr_open', 409);
        // R9-11: never when a merged PR left newer commits behind (R2-9 keeps them for the user)
        if (pr && pr.state === 'merged' && pr.note && /newer commit/.test(pr.note)) throw new ServiceError(`${c.fm.branch} has commits that are not merged (PR #${pr.number}); it was kept.`, 'branch_has_unmerged', 409);
        const d = await git.serial(c.top, () => g(c.top, ['branch', '-D', c.fm.branch!]));
        deletedBranch = d.code === 0;
      }
      this.o.bus.emit({ type: 'board_changed', projectId: pid, entityIds: [tid] });
      return { removedWorktree, deletedBranch };
    });
  }

  /** A5 / R9-11: stale worktrees of registered projects (task done/abandoned or gone), with sizes. */
  async staleWorktrees(): Promise<StaleWorktree[]> {
    const out: StaleWorktree[] = [];
    for (const p of this.o.registry.list()) {
      let svc: ProjectService;
      try {
        svc = this.o.registry.get(p.id);
      } catch {
        continue;
      }
      const dir = path.join(this.o.home, 'worktrees', p.id);
      const rows = this.o.store.db
        .all<{ entity_id: string; path: string; branch: string | null }>('SELECT entity_id, path, branch FROM worktrees WHERE project_id = ?', p.id)
        .map((r) => ({ entityId: r.entity_id, path: r.path, branch: r.branch }));
      const seen = new Set<string>();
      for (const r of rows) {
        seen.add(norm(r.path));
        const reason = this.staleReason(svc, r.entityId);
        if (!reason) continue;
        out.push({ projectId: p.id, entityId: r.entityId, path: r.path, size: dirSize(r.path), reason, branch: r.branch, dirty: await this.staleDirty(svc, r.entityId, r.path) });
      }
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        names = [];
      }
      for (const n of names) {
        if (n.startsWith('.') || n.includes('.stale-')) continue; // R9-11
        const full = path.join(dir, n);
        if (seen.has(norm(full))) continue;
        try {
          if (!fs.statSync(full).isDirectory()) continue;
        } catch {
          continue;
        }
        const reason = this.staleReason(svc, n) ?? (this.o.orchestrator.entityBusy(p.id, n) ? null : 'no longer tracked');
        if (!reason) continue;
        out.push({ projectId: p.id, entityId: n, path: full, size: dirSize(full), reason, branch: null, dirty: await this.staleDirty(svc, n, full) });
      }
    }
    return out;
  }

  /** Review #4: what removing a stale worktree would lose (a non-worktree folder loses everything). */
  private async staleDirty(svc: ProjectService, entityId: string, dir: string): Promise<string[]> {
    if (!fs.existsSync(dir)) return [];
    if (!fs.existsSync(path.join(dir, '.git'))) return ['(not a git worktree — every file in it would be deleted)'];
    const r = await g(dir, ['status', '--porcelain', '-z']);
    if (r.code !== 0) return ['(git status failed — its contents are unknown)'];
    return this.dirtyPaths(svc, entityId, dir);
  }

  private staleReason(svc: ProjectService, entityId: string): string | null {
    if (this.o.orchestrator.entityBusy(svc.id, entityId)) return null;
    if (entityId.startsWith('TASK-')) {
      const t = svc.repo.readTask(entityId);
      if (!t) return 'task no longer exists';
      if (t.frontmatter.status === 'done') return 'task done';
      if (t.frontmatter.status === 'abandoned') return 'task abandoned';
      return null;
    }
    if (entityId.startsWith('REQ-')) {
      const r = svc.repo.readRequest(entityId);
      if (!r) return 'request no longer exists';
      if (['active', 'done', 'cancelled'].includes(r.frontmatter.status)) return `request ${r.frontmatter.status}`;
      return null;
    }
    return null;
  }

  /** Remove listed stale worktrees (branches are kept unless asked and safe). */
  async cleanStale(items: { projectId: string; entityId: string; force?: boolean }[]): Promise<{ removed: string[]; failed: { entityId: string; error: string }[] }> {
    const stale = await this.staleWorktrees();
    const removed: string[] = [];
    const failed: { entityId: string; error: string }[] = [];
    for (const it of items) {
      const s = stale.find((x) => x.projectId === it.projectId && x.entityId === it.entityId);
      if (!s) {
        failed.push({ entityId: it.entityId, error: 'not a stale worktree' });
        continue;
      }
      // review #4: anything that would be lost needs an explicit per-item force
      if (s.dirty.length && it.force !== true) {
        failed.push({ entityId: s.entityId, error: `has uncommitted or untracked files (${s.dirty.slice(0, 5).join(', ')}); confirm removing it anyway` });
        continue;
      }
      try {
        const svc = this.o.registry.get(s.projectId);
        if (this.o.store.getWorktree(s.projectId, s.entityId) && fs.existsSync(path.join(s.path, '.git'))) await this.wm.removeWorktree(svc, s.entityId, { deleteBranch: false });
        else {
          const info = await this.wm.repoInfo(svc.root);
          let gone = false;
          if (info && fs.existsSync(path.join(s.path, '.git')))
            await git.serial(info.top, async () => {
              gone = (await g(info.top, ['worktree', 'remove', ...(it.force ? ['--force'] : []), s.path])).code === 0;
              await g(info.top, ['worktree', 'prune']);
            });
          // never rm -rf a folder git did not remove unless the user forced it
          if (!gone && fs.existsSync(s.path)) {
            if (it.force !== true) throw new Error('git could not remove it; confirm removing it anyway');
            fs.rmSync(s.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
          }
          if (this.o.store.getWorktree(s.projectId, s.entityId)) this.o.store.deleteWorktree(s.projectId, s.entityId);
        }
        removed.push(s.entityId);
      } catch (e) {
        failed.push({ entityId: s.entityId, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { removed, failed };
  }

  // ---------------------------------------------------------------- R9-3: startup reconciliation

  /** Interrupted merges: landed (trailer / rebased sha on the target) → mark merged; else drop. */
  async reconcile(): Promise<{ merged: string[]; dropped: string[] }> {
    const merged: string[] = [];
    const dropped: string[] = [];
    for (const p of this.o.registry.list()) {
      let svc: ProjectService;
      try {
        svc = this.o.registry.get(p.id);
      } catch {
        continue;
      }
      for (const op of this.o.store.pendingOps(p.id).filter((o) => o.kind === 'merge')) {
        const tid = op.proposal;
        const s = op.snapshot as MergeOpSnapshot;
        try {
          const info = this.o.worktrees ? await this.o.worktrees.repoInfo(svc.root) : null;
          if (!info) {
            this.o.store.deletePendingOp(op.id);
            continue;
          }
          let landed = false;
          if (s.resultSha) landed = (await g(info.top, ['merge-base', '--is-ancestor', s.resultSha, s.target])).code === 0;
          if (!landed) {
            const range = s.headBefore ? [`${s.headBefore}..${s.target}`] : ['-n', '200', s.target];
            // review #12: anchored, so TASK-100 never matches TASK-1000
            const log = await g(info.top, ['log', '--format=%H', '-E', `--grep=^${TASK_TRAILER}: ${tid}$`, ...range]);
            landed = log.code === 0 && log.stdout.trim().length > 0;
          }
          const task = svc.repo.readTask(tid)?.frontmatter;
          if (landed && task && task.status === 'review') {
            this.o.store.recordMerge({ projectId: p.id, taskId: tid, strategy: s.strategy, mergedSha: s.branchSha, resultSha: s.resultSha ?? null, target: s.target });
            this.finishMerged(svc, tid, s.target, op.id);
            merged.push(tid);
            process.stderr.write(`specboard: an interrupted merge of ${tid} had landed; marked it merged\n`);
          } else {
            // review #8: a squash interrupted before its commit leaves SQUASH_MSG and a staged index
            const gitDir = svc.gitDir;
            if (!landed && gitDir && fs.existsSync(path.join(gitDir, 'SQUASH_MSG')) && s.headBefore && (await this.tip(info.top, 'HEAD')) === s.headBefore) {
              const r = await git.serial(info.top, () => g(info.top, ['reset', '-q', '--merge']));
              if (r.code === 0) fs.rmSync(path.join(gitDir, 'SQUASH_MSG'), { force: true });
              else if (svc.repo.readTask(tid)) {
                try {
                  svc.raiseNeedsYou(tid, 'error', abortFailed(svc.root, 'git reset --merge', r).message.slice(0, 500));
                } catch {
                  /* board read-only */
                }
              }
            }
            this.o.store.deletePendingOp(op.id);
            dropped.push(tid);
            if (!landed) process.stderr.write(`specboard: an interrupted merge of ${tid} did not land; check your checkout (git status) before merging again\n`);
          }
        } catch (e) {
          process.stderr.write(`specboard: reconciling the merge of ${tid} failed: ${e instanceof Error ? e.message : String(e)}\n`);
        }
      }
    }
    return { merged, dropped };
  }
}

/** Review #1: the abort of a failed merge did not work; tell the user exactly what to run. */
export function abortFailed(root: string, cmd: string, r: GitResult): ServiceError {
  return new ServiceError(
    `The merge failed and Specboard could not undo it in your checkout (${cmd}: ${firstLines(r.stderr || r.stdout)}). ` +
      `Your files were left as they are. In ${root.replace(/\\/g, '/')}, keep any edits you want with \`git stash\`, then run \`${cmd}\` to restore the checkout.`,
    'abort_failed',
    409,
    { command: cmd },
  );
}

/** Recursive size in bytes (symlinks not followed; capped walk). */
export function dirSize(dir: string, cap = 200_000): number {
  let total = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length && seen < cap) {
    const d = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      seen++;
      const full = path.join(d, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          /* gone */
        }
      }
    }
  }
  return total;
}
