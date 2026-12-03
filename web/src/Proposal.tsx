// Proposal review dock (m3-contracts §4, R3-10): matches docs/design/mockup (right panel).
// All proposal and spec text renders as text; nothing here renders HTML.
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, type ProposalDetail } from './api';
import { askConfirm } from './ConfirmDialog';

type Toast = (msg: string, error?: boolean) => void;
type FileDiff = ProposalDetail['files'][number];

/** R3-10 tab labels: `name · +a −d` (zero parts omitted), `name · new`, `name · deleted`. */
export function fileTabLabel(f: Pick<FileDiff, 'path' | 'change' | 'additions' | 'deletions'>): string {
  if (f.change === 'unknown') return f.path;
  if (f.change === 'new') return `${f.path} · new`;
  if (f.change === 'deleted') return `${f.path} · deleted`;
  const parts = [f.additions ? `+${f.additions}` : '', f.deletions ? `−${f.deletions}` : ''].filter(Boolean);
  return parts.length ? `${f.path} · ${parts.join(' ')}` : f.path;
}

export function ProposalDock({
  pid,
  id,
  status,
  refreshKey,
  onClose,
  onResolved,
  toast,
}: {
  pid: string;
  id: string;
  /** the proposal's status on the board snapshot: a change (e.g. via SSE) refetches the detail */
  status?: string | null;
  /** changes when the event stream reconnects (refetch) */
  refreshKey: string;
  onClose: () => void;
  /** this dock accepted or rejected the proposal: the app closes the dock (and clears the lane highlight) */
  onResolved?: (r: { id: string; request: string; status: 'accepted' | 'rejected' }) => void;
  toast: Toast;
}) {
  const [detail, setDetail] = useState<ProposalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState(0);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let off = false;
    api
      .proposal(pid, id)
      .then((d) => {
        if (off) return;
        setDetail(d);
        setError(null);
      })
      .catch((e) => !off && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      off = true;
    };
  }, [pid, id, refreshKey, status]);
  useEffect(() => {
    setTab(0);
    setRejecting(null);
  }, [id]);

  if (!detail) {
    return (
      <aside class="dock" aria-label={`Proposal ${id}`}>
        <div class="dock-top">
          <span class="tag">{id}</span>
          <div class="grow" />
          <button class="icon-btn" aria-label="Close review panel" onClick={onClose}>
            ✕
          </button>
        </div>
        <div class="placeholder">{error ?? 'Loading proposal…'}</div>
      </aside>
    );
  }

  const fm = detail.frontmatter;
  // read-only as soon as the board says it is no longer pending (the refetch follows)
  const pending = fm.status === 'pending' && (status == null || status === 'pending');
  const planning = fm.origin_task === null;
  const stale = detail.stale;
  const file = detail.files[Math.min(tab, detail.files.length - 1)];
  const n = detail.files.length;

  const accept = async () => {
    let confirmed: string[] = [];
    if (stale.length) {
      // R7: refetch right before asking, and send exactly the stale paths that were shown.
      let fresh: ProposalDetail;
      try {
        fresh = await api.proposal(pid, fm.id);
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e), true);
        return;
      }
      setDetail(fresh);
      if (fresh.frontmatter.status !== 'pending') return;
      confirmed = fresh.stale;
      if (confirmed.length) {
        const ok = await askConfirm({
          title: `Accept ${fm.id} anyway?`,
          message: `The spec changed since ${fm.id} was written. Accepting overwrites these files with the proposed content:`,
          items: confirmed.map((s) => `spec/${s}`),
          confirmLabel: 'Accept anyway',
          destructive: true,
        });
        if (!ok) return;
      }
    }
    setBusy(true);
    try {
      const r = await api.acceptProposal(pid, fm.id, confirmed);
      toast(r.commit ? `${fm.id} accepted · committed ${r.commit.slice(0, 7)}` : `${fm.id} accepted`);
      if (onResolved) onResolved({ id: fm.id, request: fm.request, status: 'accepted' });
      else setDetail(await api.proposal(pid, fm.id));
    } catch (e) {
      if (e instanceof ApiError && e.code === 'proposal_stale') {
        // It went stale after we loaded it: show the banner and the confirm button.
        setDetail(await api.proposal(pid, fm.id).catch(() => detail));
      }
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusy(false);
    }
  };

  const reject = async () => {
    const reason = (rejecting ?? '').trim();
    if (!reason) return;
    setBusy(true);
    try {
      await api.rejectProposal(pid, fm.id, reason);
      toast(`${fm.id} rejected`);
      setRejecting(null);
      if (onResolved) onResolved({ id: fm.id, request: fm.request, status: 'rejected' });
      else setDetail(await api.proposal(pid, fm.id));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusy(false);
    }
  };

  const why = detail.rationale.trim();
  const planOnly = planning && n === 0;
  const plan =
    planning && pending && detail.draftTasks > 0
      ? `${planOnly ? 'Accept approves the plan' : 'Accepting approves the plan'} and moves ${detail.draftTasks} task${detail.draftTasks === 1 ? '' : 's'} to Planned.`
      : '';

  return (
    <aside class="dock proposal-dock" aria-label="Proposal review">
      <div class="dock-top">
        <span class={`tag${pending ? ' wait' : ''}`}>
          {fm.id} · {fm.status}
        </span>
        <div class="grow" />
        <button class="icon-btn" aria-label="Close review panel" onClick={onClose}>
          ✕
        </button>
      </div>
      <span class="dock-sub">
        For {fm.request} {detail.requestTitle}
        {fm.origin_task ? ` · from ${fm.origin_task}` : ''} · {n} spec file{n === 1 ? '' : 's'}
      </span>
      <h2>{detail.summary || fm.title}</h2>
      {(why || plan) && (
        <p class="why">
          Why: {why}
          {why && plan ? ' ' : ''}
          {plan}
        </p>
      )}
      {fm.status === 'rejected' && fm.rejection_reason && <p class="note-ok">Rejected: {fm.rejection_reason}</p>}

      {pending && stale.length > 0 && (
        <div class="banner" role="status">
          The spec changed since this proposal was written: {stale.map((s) => `spec/${s}`).join(', ')}. Review the diffs again before accepting.
        </div>
      )}

      {planOnly && (
        <div class="section no-spec" role="note">
          <h3>No spec changes</h3>
          <p>The planner found no spec impact. Accepting approves the plan only; nothing under spec/ changes.</p>
        </div>
      )}

      <div class="tabs" role="tablist" aria-label="Files">
        {detail.files.map((f, i) => (
          <button key={f.path} role="tab" aria-selected={i === tab} class={`tab${i === tab ? ' active' : ''}`} onClick={() => setTab(i)}>
            {fileTabLabel(f)}
          </button>
        ))}
      </div>

      {detail.diffUnavailable ? (
        <div class="placeholder">Diff unavailable (no base recorded).</div>
      ) : (
        file && <DiffBox file={file} />
      )}

      {pending && rejecting === null && (
        <div class="actions">
          <button class="btn primary big" disabled={busy} onClick={() => void accept()}>
            {stale.length ? 'Accept anyway…' : planOnly ? 'Accept plan' : 'Accept and commit'}
          </button>
          <button class="btn danger big" disabled={busy} onClick={() => setRejecting('')}>
            Reject with reason…
          </button>
        </div>
      )}
      {pending && rejecting !== null && (
        <form
          class="section"
          onSubmit={(e) => {
            e.preventDefault();
            void reject();
          }}
        >
          <label for="reject-reason">Why are you rejecting {fm.id}?</label>
          <textarea
            id="reject-reason"
            value={rejecting}
            placeholder={planning ? 'The request goes back to Clarifying with this reason.' : 'The reason is sent to the task’s agent.'}
            onInput={(e) => setRejecting((e.target as HTMLTextAreaElement).value)}
          />
          <div class="actions">
            <button class="btn danger big" type="submit" disabled={busy || !rejecting.trim()}>
              Reject {fm.id}
            </button>
            <button class="btn big" type="button" onClick={() => setRejecting(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <span class="commit-preview">
        {pending ? 'commit: ' : 'commit message: '}
        {detail.commitMessage}
      </span>
    </aside>
  );
}

function DiffBox({ file }: { file: FileDiff }) {
  return (
    <div class="diff" role="region" aria-label={`Changes to spec/${file.path}`}>
      <div class="diff-head">spec/{file.path}</div>
      {file.hunks.length === 0 && <div class="diff-row ctx">(no changes)</div>}
      {file.hunks.map((h, hi) => (
        <div key={hi}>
          {hi > 0 && (
            <div class="diff-row gap" aria-hidden="true">
              <span class="diff-sign">⋯</span>
              <span class="diff-text" />
            </div>
          )}
          {h.lines.map((l, li) => (
            <div key={li} class={`diff-row ${l.kind}`}>
              <span class="diff-sign" aria-label={l.kind === 'add' ? 'added' : l.kind === 'del' ? 'removed' : undefined}>
                {l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}
              </span>
              <span class="diff-text">{l.text}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
