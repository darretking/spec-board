// M9 UI: the Changes tab (diff with per-hunk / whole-file Revert) and the git task actions
// (Merge with Resolve with agent, Open / Update PR, Open in editor / terminal, Clean up).
// Every path and line here is repo-derived text: rendered through text interpolation only (D-36).
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, type ChangesView, type FileChange, type PrInfo, type TaskView } from './api';
import { askConfirm } from './ConfirmDialog';
import { Code, FolderX, GitMerge, GitPullRequest, SquareArrowOutUpRight, SquareTerminal, Undo2 } from 'lucide-preact';
import { BusyLabel, Icon } from './Icon';
import { Banner } from './Banner';
import { Skeleton } from './Skeleton';

type Toast = (msg: string, error?: boolean) => void;

const errMsg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

export function ChangesTab({ pid, task, refreshKey, toast, proposals = [] }: { pid: string; task: TaskView; refreshKey: string; toast: Toast; proposals?: string[] }) {
  const [view, setView] = useState<ChangesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expand, setExpand] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [gen, setGen] = useState(0);
  useEffect(() => {
    let live = true;
    api
      .changes(pid, task.id, expand)
      .then((v) => {
        if (!live) return;
        setView(v);
        setError(null);
      })
      .catch((e) => live && setError(errMsg(e)));
    return () => {
      live = false;
    };
  }, [pid, task.id, refreshKey, expand.join('\u0000'), gen]);

  if (error) return <div class="placeholder">Could not load the changes: {error}</div>;
  if (!view) return <Skeleton lines={5} label="Loading changes…" />;
  if (view.source === 'none') return <div class="placeholder">No changes yet — the task has no branch or commits.</div>;
  // R13-10: the branch is not in this checkout (deleted after the merge, or an imported board)
  if (view.source === 'missing')
    return (
      <Banner tone="info" label="Branch not in this checkout">
        <span class="mono">{view.branch}</span> does not exist here, and no merge commit of {task.id} was found on {view.base}.
      </Banner>
    );
  // M14 fix: a task whose result is a summary and spec proposals, not code — its work is not lost
  if (!view.files.length)
    return (
      <Banner tone="info" class="no-file-changes" label="No file changes">
        This task didn't change any files. Its result is in the Conversation (summary){proposals.length ? <> and the spec proposals it made: {proposals.map((id, i) => <span key={id}>{i ? ', ' : ''}<span class="mono">{id}</span></span>)}</> : ' and any spec proposals it made'}.
      </Banner>
    );

  const canRevert = view.worktree && !task.running && task.queuePosition === null && !['done', 'abandoned', 'draft'].includes(task.status);
  const revertWhy = !view.worktree ? 'The worktree is gone; Revert needs it.' : task.running || task.queuePosition !== null ? 'Stop the agent first.' : '';
  const adds = view.files.reduce((a, f) => a + f.additions, 0);
  const dels = view.files.reduce((a, f) => a + f.deletions, 0);
  const blocked = view.files.filter((f) => f.blocked);

  const revert = async (f: FileChange, hunkIndex: number | null) => {
    const what = hunkIndex === null ? `all changes to ${f.path}` : `this change in ${f.path}`;
    if (!(await askConfirm({ title: `Revert ${what}?`, message: 'A new commit removes it from the branch (Undo turn takes it back).', confirmLabel: 'Revert', destructive: true }))) return;
    setBusy(true);
    try {
      await api.revertChange(pid, task.id, { path: f.path, hunkIndex, headSha: view.head! });
      toast('Change reverted');
    } catch (e) {
      toast(errMsg(e), true);
    } finally {
      setBusy(false);
      setGen((g) => g + 1);
    }
  };

  return (
    <div class="section changes">
      <span class="hint">
        {view.files.length} file{view.files.length === 1 ? '' : 's'} · <span class="add-count">+{adds}</span> <span class="del-count">−{dels}</span> · against{' '}
        <span class="mono">{view.base}</span> at <span class="mono">{view.mergeBase?.slice(0, 10)}</span>
        {view.source === 'branch' ? ' · from the branch (worktree removed)' : ''}
        {view.source === 'merged' ? ` · the merge commit ${view.mergedCommit?.slice(0, 10)} (branch not in this checkout)` : ''}
      </span>
      {blocked.length > 0 && (
        <div class="banner" role="alert">
          Merge blocked: this branch changes {blocked.map((f) => f.path).join(', ')}. spec/ and board/ change only through Specboard.
        </div>
      )}
      <ul class="file-list">
        {view.files.map((f) => (
          <li key={f.path}>
            <a class="mono" href={`#diff-${encodeURIComponent(f.path)}`}>
              {f.oldPath ? `${f.oldPath} → ` : ''}
              {f.path}
            </a>{' '}
            <span class="add-count">+{f.additions}</span> <span class="del-count">−{f.deletions}</span>
            {f.blocked && <span class="chip chip-changes"> Merge blocked</span>}
          </li>
        ))}
      </ul>
      {view.files.map((f) => (
        <div class="diff" key={f.path} id={`diff-${encodeURIComponent(f.path)}`} role="region" aria-label={`Changes to ${f.path}`}>
          <div class="diff-head diff-file-head">
            <span class="mono">
              {f.change === 'renamed' && f.oldPath ? `${f.oldPath} → ${f.path}` : f.path} · {f.change}
              {f.note ? ` · ${f.note}` : ''}
            </span>
            <span class="grow" />
            {f.blocked && <span class="chip chip-changes">Merge blocked</span>}
            <button class="btn small" disabled={busy || !canRevert} title={revertWhy || 'Revert every change to this file'} onClick={() => void revert(f, null)}>
              <Icon icon={Undo2} size={14} />
              Revert file
            </button>
          </div>
          {f.binary && <div class="diff-row ctx">Binary file changed (whole-file revert only).</div>}
          {f.large && f.hunks.length === 0 && (
            <div class="diff-row ctx">
              Large diff ({f.additions + f.deletions} changed lines).{' '}
              <button class="link-btn" onClick={() => setExpand((x) => [...x, f.path])}>
                Show anyway
              </button>
            </div>
          )}
          {!f.binary && !f.large && f.hunks.length === 0 && <div class="diff-row ctx">{f.note ? `${f.note} only` : 'No text changes.'}</div>}
          {f.hunks.map((h) => (
            <div class="hunk" key={h.index}>
              <div class="diff-row gap hunk-head">
                <span class="diff-sign">⋯</span>
                <span class="diff-text">{h.header}</span>
                {!f.wholeFileOnly && (
                  <button class="btn small hunk-revert" disabled={busy || !canRevert} title={revertWhy || 'Revert just this change (a new commit)'} onClick={() => void revert(f, h.index)}>
                    Revert
                  </button>
                )}
              </div>
              {h.lines.map((l, i) => (
                <div key={i} class={`diff-row ${l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx'}`}>
                  <span class="diff-sign" aria-label={l.t === '+' ? 'added' : l.t === '-' ? 'removed' : undefined}>
                    {l.t === '\\' ? '' : l.t === ' ' ? '' : l.t === '-' ? '−' : '+'}
                  </span>
                  <span class="diff-text">{l.t === '\\' ? '\\ No newline at end of file' : l.text}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** The git task actions (A2–A5). */
export function GitActions({ pid, task, target, refreshKey, toast }: { pid: string; task: TaskView; target: string; refreshKey: string; toast: Toast }) {
  const [pr, setPr] = useState<PrInfo | null>(null);
  const [busy, setBusy] = useState(false);
  /** the running action: merge or pr (the button shows its verb in progress) */
  const [act, setAct] = useState<'merge' | 'pr' | null>(null);
  const [first, setFirst] = useState(true);
  useEffect(() => {
    let live = true;
    // A3: opening the dock also checks the PR state (refresh=1 the first time)
    api
      .prInfo(pid, task.id, first)
      .then((p) => live && setPr(p))
      .catch(() => live && setPr(null));
    setFirst(false);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid, task.id, refreshKey]);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) toast(ok);
    } catch (e) {
      toast(errMsg(e), true);
    } finally {
      setBusy(false);
    }
  };

  const idle = !task.running && task.queuePosition === null;
  const canMerge = task.status === 'review' && idle;
  // M14 fix: a branch with no file changes against its target — Merge marks it done; no PR possible
  const [empty, setEmpty] = useState(false);
  useEffect(() => {
    let live = true;
    if (task.status !== 'review') {
      setEmpty(false);
      return;
    }
    api
      .changes(pid, task.id)
      .then((v) => live && setEmpty((v.source === 'worktree' || v.source === 'branch') && v.files.length === 0))
      .catch(() => live && setEmpty(false));
    return () => {
      live = false;
    };
  }, [pid, task.id, task.status, refreshKey]);
  const open = pr?.pr && (pr.pr.state === 'open' || pr.pr.state === 'merged_pending');
  const hasWorktree = !['draft', 'planned'].includes(task.status) || !!task.branch;
  // R13-10: a finished task whose branch this checkout does not have — no branch actions
  if (task.branchMissing)
    return (
      <Banner tone="info" class="branch-missing" label="Branch not in this checkout" title={task.branch ?? undefined}>
        Merged or removed; branch actions are not available here.
      </Banner>
    );

  const merge = async () => {
    if (!(await askConfirm(empty ? { title: `Mark ${task.id} done?`, message: `It changed no files, so nothing is merged into ${target}.`, confirmLabel: 'Mark done' } : { title: `Merge ${task.id} into ${target}?`, confirmLabel: 'Merge' }))) return;
    setBusy(true);
    setAct('merge');
    try {
      const r = await api.merge(pid, task.id);
      toast(`Merged into ${r.target} (${r.strategy})${r.notes.length ? ` — ${r.notes.join(' ')}` : ''}`);
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'merge_conflict' || e.code === 'rebase_conflict')) {
        if (
          await askConfirm({
            title: 'Resolve with agent?',
            message: `${e.message}\n\nSpecboard merges ${target} into the task branch and asks the agent to resolve the conflicts.`,
            confirmLabel: 'Resolve with agent',
          })
        ) {
          await run(async () => {
            const r = await api.resolveConflicts(pid, task.id);
            toast(r.started ? `The agent is resolving ${r.conflicts.join(', ')}` : 'Merged without conflicts; try Merge again.');
          });
        }
      } else if (e instanceof ApiError && e.code === 'checkout_conflict') {
        const paths = (e.data?.paths as { path: string; why: string }[] | undefined) ?? [];
        await askConfirm({
          title: 'Merge refused',
          message: 'Your checkout has local files the merge would overwrite. Commit, stash or move them, then merge again.',
          items: paths.map((p) => `${p.path} (${p.why})`),
          confirmLabel: 'OK',
          cancelLabel: null,
        });
      } else toast(errMsg(e), true);
    } finally {
      setBusy(false);
      setAct(null);
    }
  };

  const prDisabled = !pr ? 'Checking gh…' : open ? (pr.gh.available ? null : (pr.gh.reason ?? 'gh is not available')) : empty ? 'GitHub refuses a pull request with no commits: this task changed no files (use Mark done)' : pr.disabled;
  return (
    <>
      <button class={`btn${task.status === 'review' ? ' primary' : ''}`} disabled={busy || !canMerge} aria-busy={act === 'merge' ? 'true' : undefined} title={!canMerge ? 'Merge is available in Review while no agent runs' : empty ? 'No file changes to merge' : `Merge into ${target}`} onClick={() => void merge()}>
        <BusyLabel busy={act === 'merge'} label={<><Icon icon={GitMerge} />{empty ? 'Mark done' : 'Merge'}</>} busyLabel={empty ? 'Marking done…' : 'Merging…'} />
      </button>
      <button
        class="btn"
        disabled={busy || !!prDisabled || !idle}
        title={prDisabled ?? (open ? 'Push again and append an update to the PR description' : 'Push the branch and open a pull request')}
        aria-busy={act === 'pr' ? 'true' : undefined}
        onClick={() => {
          setAct('pr');
          void run(() => (open ? api.updatePr(pid, task.id) : api.openPr(pid, task.id)), open ? 'PR updated' : 'PR opened').finally(() => setAct(null));
        }}
      >
        <BusyLabel busy={act === 'pr'} label={<><Icon icon={GitPullRequest} />{open ? 'Update PR' : 'Open PR'}</>} busyLabel={open ? 'Pushing…' : 'Opening PR…'} />
      </button>
      {pr?.pr && (
        <a class="btn link" href={pr.pr.url} target="_blank" rel="noopener noreferrer" title={pr.pr.note ?? `PR #${pr.pr.number} (${pr.pr.state})`}>
          PR #{pr.pr.number} · {pr.pr.state === 'merged_pending' ? 'merged' : pr.pr.state}
          <Icon icon={SquareArrowOutUpRight} size={14} />
        </a>
      )}
      <button class="btn" disabled={busy || !hasWorktree} onClick={() => run(() => api.openIn(pid, task.id, 'editor'))}>
        <Icon icon={Code} />
        Open in editor
      </button>
      <button class="btn" disabled={busy || !hasWorktree} onClick={() => run(() => api.openIn(pid, task.id, 'terminal'))}>
        <Icon icon={SquareTerminal} />
        Open in terminal
      </button>
      {(task.status === 'done' || task.status === 'abandoned') && task.branch && (
        <button class="btn" disabled={busy} onClick={() => void cleanup(pid, task, toast, setBusy)}>
          <Icon icon={FolderX} />
          Clean up…
        </button>
      )}
    </>
  );
}

/** A5: remove the worktree; for an abandoned task ask about the unmerged branch (default keep). */
export async function cleanup(pid: string, task: TaskView, toast: Toast, setBusy: (b: boolean) => void = () => undefined): Promise<void> {
  const delBranch =
    task.status === 'abandoned' && !!task.branch
      ? await askConfirm({
          title: `Delete the unmerged branch ${task.branch} too?`,
          message: 'The worktree is removed either way; keeping the branch keeps its commits.',
          confirmLabel: 'Delete branch',
          cancelLabel: 'Keep branch',
          destructive: true,
        })
      : false;
  setBusy(true);
  try {
    let r;
    try {
      r = await api.cleanupTask(pid, task.id, delBranch);
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'dirty_worktree') throw e;
      if (!(await askConfirm({ title: 'Remove the worktree anyway?', message: `${e.message}\n\nIts uncommitted changes are lost.`, confirmLabel: 'Remove worktree', destructive: true }))) return;
      r = await api.cleanupTask(pid, task.id, delBranch, true);
    }
    toast(`${r.removedWorktree ? 'Worktree removed' : 'No worktree to remove'}${r.deletedBranch ? '; branch deleted' : ''}`);
  } catch (e) {
    toast(errMsg(e), true);
  } finally {
    setBusy(false);
  }
}
