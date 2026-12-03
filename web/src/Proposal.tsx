// Proposal review dock (m3-contracts §4, R3-10): matches docs/design/mockup (right panel).
// All proposal and spec text renders as text; nothing here renders HTML.
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, type ProposalDetail } from './api';
import { askConfirm, askConfirmChoice } from './ConfirmDialog';
import { Banner } from './Banner';
import { Check, X } from 'lucide-preact';
import { BusyLabel, Icon } from './Icon';
import { Skeleton } from './Skeleton';
import { MdFormatted, MdViewToggle, defaultMdView, isMarkdownPath, rememberMdView, type MdView } from './MdDiff';
import { planSummaryLine } from './PlanViews';
import type { BoardSnapshot } from './api';

/** M15 (R15-11): the proposal dock's one-line plan summary (the plan itself is in the request panel). */
export function proposalPlanLine(snap: BoardSnapshot | null | undefined, proposalId: string): { request: string; line: string } | null {
  const prop = snap?.proposals.find((p) => p.id === proposalId);
  if (!snap || !prop || prop.originTask) return null;
  const req = snap.requests.find((r) => r.id === prop.request);
  if (!req) return null;
  const line = planSummaryLine(req, snap.tasks);
  return line ? { request: req.id, line } : null;
}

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
  onOpenTask,
  planLine,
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
  /** M12: a plan review finding's target opens its draft task */
  onOpenTask?: (id: string) => void;
  /** M15 (R15-11): one line about the structured plan; its link opens the request panel */
  planLine?: { request: string; line: string } | null;
  toast: Toast;
}) {
  const [detail, setDetail] = useState<ProposalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState(0);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** the accept request is in flight (the button shows "Accepting…") */
  const [accepting, setAccepting] = useState(false);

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
          <button class="icon-btn" aria-label="Close review panel" title="Close review panel" onClick={onClose}>
            <Icon icon={X} />
          </button>
        </div>
        {error ? <div class="placeholder">{error}</div> : <Skeleton lines={6} label="Loading proposal…" />}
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
    // M14 (§4, R14-9): a plan below the bar, or with a skipped due review, needs the acknowledgement
    const pr0 = detail?.planReview;
    let ack = false;
    if (pr0?.ackRequired) {
      const c = pr0.confidence;
      const what = c ? `a plan rated ${c.value}%, below the ${c.bar}% bar` : 'a plan whose independent review was skipped';
      const r0 = await askConfirmChoice({
        title: `Accept ${fm.id}?`,
        message: c ? `The reviewer rates this plan below the bar (${c.value}% — bar ${c.bar}%).` : 'The independent plan review was skipped.',
        confirmLabel: 'Accept',
        checkbox: { label: `I accept ${what}`, checked: false },
      });
      if (!r0.ok) return;
      if (!r0.checked) {
        toast('Tick the box to accept a plan below the bar.', true);
        return;
      }
      ack = true;
    }
    setBusy(true);
    setAccepting(true);
    try {
      const r = await api.acceptProposal(pid, fm.id, confirmed, ack);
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
      setAccepting(false);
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
        <button class="icon-btn" aria-label="Close review panel" title="Close review panel" onClick={onClose}>
          <Icon icon={X} />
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
      {planning && planLine && (
        <p class="plan-line">
          {planLine.line}
          {onOpenTask && (
            <>
              {' · '}
              <button class="link-btn" onClick={() => onOpenTask(planLine.request)}>
                Open the plan in {planLine.request}
              </button>
            </>
          )}
        </p>
      )}

      {planning && detail.planReview && (
        <PlanReviewSection
          pr={detail.planReview}
          files={detail.files.map((f) => f.path)}
          onFile={(i) => setTab(i)}
          onTask={onOpenTask}
        />
      )}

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
        <div class="placeholder">
          {detail.frontmatter.base_commit
            ? 'Diff unavailable: the commit this proposal was written against is not in this repository.'
            : 'Diff unavailable (no base recorded).'}
        </div>
      ) : (
        file && <FileView key={file.path} file={file} />
      )}

      {pending && rejecting === null && (
        <div class="actions">
          <button class="btn primary big" disabled={busy} aria-busy={accepting ? 'true' : undefined} onClick={() => void accept()}>
            <BusyLabel busy={accepting} label={<><Icon icon={Check} />{stale.length ? 'Accept anyway…' : planOnly ? 'Accept plan' : 'Accept and commit'}</>} busyLabel="Accepting…" />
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

type PlanReview = NonNullable<ProposalDetail['planReview']>;
type Finding = PlanReview['reviews'][number]['findings'][number];
const AREA_ORDER = ['criteria', 'tasks', 'dependencies', 'interfaces', 'files', 'tests', 'placeholders', 'proportion', 'spec', 'scope', 'risk'] as const;
const AREA_LABEL: Record<string, string> = {
  criteria: 'Acceptance criteria',
  tasks: 'Tasks',
  dependencies: 'Dependencies',
  spec: 'Spec',
  scope: 'Scope',
  risk: 'Risks',
  models: 'Model tiers',
  interfaces: 'Interfaces',
  files: 'Files',
  tests: 'Tests',
  placeholders: 'Placeholders',
  proportion: 'Proportion',
  other: 'Other',
};

/** Findings grouped by area (R12-11), in a fixed order. */
export function groupFindings(findings: readonly Finding[]): { area: string; items: Finding[] }[] {
  const by = new Map<string, Finding[]>();
  for (const f of findings) {
    const a = f.area && (AREA_ORDER as readonly string[]).includes(f.area) ? f.area : 'other';
    by.set(a, [...(by.get(a) ?? []), f]);
  }
  return [...AREA_ORDER, 'other'].filter((a) => by.has(a)).map((a) => ({ area: a, items: by.get(a)! }));
}

/**
 * A finding target: a draft task (opens it), a file of this proposal (shows its diff), else plain
 * text — deleted or renamed drafts and unknown paths fall back to text (R12-11).
 */
export function findingTarget(target: string, drafts: readonly { id: string }[], files: readonly string[]): { kind: 'task'; id: string } | { kind: 'file'; index: number } | { kind: 'text' } {
  const t = target.trim();
  if (/^TASK-\d+$/.test(t)) return drafts.some((d) => d.id === t) ? { kind: 'task', id: t } : { kind: 'text' };
  const rel = t.replace(/^spec\//, '').toLowerCase();
  const i = files.findIndex((f) => f.toLowerCase() === rel);
  return i >= 0 ? { kind: 'file', index: i } : { kind: 'text' };
}

/** M12 (§3, R12-11): the proposal dock's "Plan review" section. */
function PlanReviewSection({ pr, files, onFile, onTask }: { pr: PlanReview; files: string[]; onFile: (i: number) => void; onTask?: (id: string) => void }) {
  const last = pr.reviews.at(-1);
  const verdict = pr.skipped && !last ? 'Skipped' : last?.verdict === 'approve' ? 'Approved' : last ? 'Changes requested' : 'Not reviewed';
  const earlier = pr.reviews.slice(0, -1);
  const target = (t: string) => {
    const x = findingTarget(t, pr.drafts, files);
    if (x.kind === 'task' && onTask)
      return (
        <button class="link-btn mono" onClick={() => onTask(x.id)}>
          {t}
        </button>
      );
    if (x.kind === 'file')
      return (
        <button class="link-btn mono" onClick={() => onFile(x.index)}>
          {t}
        </button>
      );
    return <code>{t}</code>;
  };
  return (
    <section class={`plan-review-section${pr.openFindings ? ' open-findings' : ''}`} aria-label="Plan review">
      <h3>
        Plan review
        <span class={`chip ${verdict === 'Approved' ? 'chip-approve' : 'chip-changes'}`}>{verdict}</span>
        {last && (
          <span class="hint">
            round {last.round}/{pr.rounds}
          </span>
        )}
      </h3>
      {pr.confidence && <PlanConfidenceMeter value={pr.confidence.value} bar={pr.confidence.bar} />}
      {pr.confidence?.belowBar && (
        <Banner tone="warning" label={`Plan review: ${pr.confidence.value}% — below the ${pr.confidence.bar}% bar`}>
          The reviewer rates this plan below the bar. Accepting asks you to acknowledge it.
        </Banner>
      )}
      {pr.openFindings && <p class="warn">The plan reviewer still requested changes. Decide with its open findings in view.</p>}
      {pr.skipped && <p class="hint">You skipped the independent plan review{last ? ' after an earlier review' : ''}.</p>}
      {last && <p>{last.summary}</p>}
      {last &&
        groupFindings(last.findings).map((g) => (
          <div key={g.area}>
            <h4 class="hint">{AREA_LABEL[g.area] ?? g.area}</h4>
            <ul class="findings">
              {g.items.map((f, i) => (
                <li key={i}>
                  <span class={`sev sev-${f.severity}`}>{f.severity}</span> {f.target ? target(f.target) : null} {f.text}
                </li>
              ))}
            </ul>
          </div>
        ))}
      {pr.planChangedAfterReview !== null && pr.planChangedAfterReview !== undefined && (
        <p class="warn" role="note">
          Plan changed after review {pr.planChangedAfterReview}: what you see is not exactly what the reviewer checked.
        </p>
      )}
      {pr.editedAfterReview.length > 0 && (
        <p class="warn" role="note">
          Drafts edited after review: {pr.editedAfterReview.join(', ')}
        </p>
      )}
      {pr.heldMessages.length > 0 && (
        <div>
          <h4 class="hint">Your messages during the review</h4>
          <ul class="findings">
            {pr.heldMessages.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
          <span class="hint">If you reject the plan, they go to the clarifier.</span>
        </div>
      )}
      {earlier.length > 0 && (
        <details>
          <summary class="hint">Earlier reviews ({earlier.length})</summary>
          <ul class="findings">
            {earlier.map((r) => (
              <li key={r.id}>
                Round {r.round}: {r.verdict === 'approve' ? 'approved' : 'changes requested'} — {r.summary}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/**
 * M15 addition: one proposed file with its Formatted / Changes toggle. Formatted needs the full
 * texts (absent when the diff is unavailable); Changes is the line diff, unchanged.
 */
export function FileView({ file }: { file: FileDiff }) {
  const canFormat = file.change !== 'unknown' && (file.newText != null || file.oldText != null);
  const size = (file.newText ?? file.oldText ?? '').length;
  const [view, setView] = useState<MdView>(() => (canFormat ? defaultMdView(file.path, size) : 'changes'));
  if (!canFormat) return <DiffBox file={file} />;
  const choose = (v: MdView) => {
    setView(v);
    if (isMarkdownPath(file.path)) rememberMdView(v);
  };
  return (
    <div class="file-view">
      <div class="file-view-bar">
        <MdViewToggle view={view} onChange={choose} />
      </div>
      {view === 'changes' ? (
        <DiffBox file={file} />
      ) : (
        <div class="diff formatted" role="region" aria-label={`Formatted spec/${file.path}`}>
          <div class="diff-head">spec/{file.path}</div>
          <MdFormatted change={file.change} oldText={file.oldText ?? null} newText={file.newText ?? null} />
        </div>
      )}
    </div>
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

/** M14 (§14): the plan reviewer's confidence with the bar marked ("82% — bar 90%"). */
export function PlanConfidenceMeter({ value, bar }: { value: number; bar: number }) {
  return (
    <div class="confidence">
      <div class="meter" role="meter" aria-label="Plan review confidence" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
        <div class="meter-fill" style={{ width: `${value}%` }} />
        {bar > 0 && <div class="meter-mark" style={{ left: `${bar}%` }} title={`Bar ${bar}%`} />}
      </div>
      <span class="hint">{bar > 0 ? `${value}% — bar ${bar}%` : `${value}%`}</span>
    </div>
  );
}
