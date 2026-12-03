// M15 addition: the Requests view — every request of the project (done and cancelled too), with
// status / search filters. Rows open the request in the dock, like a board card. Snapshot data only.
import { useState } from 'preact/hooks';
import { Inbox, LoaderCircle, Plus, Search } from 'lucide-preact';
import type { BoardSnapshot, RequestView } from './api';
import { Icon } from './Icon';
import { nextStepHint } from './next-hint';

export type RequestFilter = 'open' | 'done' | 'cancelled' | 'all';
const FILTERS: { id: RequestFilter; label: string }[] = [
  { id: 'open', label: 'Open' },
  { id: 'done', label: 'Done' },
  { id: 'cancelled', label: 'Cancelled' },
  { id: 'all', label: 'All' },
];

const STATUS_LABEL: Record<string, string> = {
  intake: 'intake',
  clarifying: 'clarifying',
  proposed: 'proposed',
  active: 'active',
  verifying: 'verifying',
  done: 'done',
  cancelled: 'cancelled',
};

/** Relative time ("just now", "5 min ago", "3 h ago", "2 d ago"). */
export function relativeTime(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

/** The numeric part of an id ("REQ-1000" → 1000), so ids sort by number, not as strings. */
export function idNumber(id: string): number {
  return Number(/\d+/.exec(id)?.[0] ?? 0);
}

export function matchesFilter(r: RequestView, f: RequestFilter): boolean {
  if (f === 'all') return true;
  if (f === 'done') return r.status === 'done';
  if (f === 'cancelled') return r.status === 'cancelled';
  return r.status !== 'done' && r.status !== 'cancelled';
}

export function matchesSearch(r: RequestView, q: string): boolean {
  const t = q.trim().toLowerCase();
  return !t || r.id.toLowerCase().includes(t) || r.title.toLowerCase().includes(t);
}

/** The board card's next-step hint for a request, or null when nothing needs the user. */
export function requestHint(r: RequestView, snap: BoardSnapshot): string | null {
  const flag = snap.needsYou.find((n) => n.entityId === r.id)?.reason;
  const reason = flag ?? (snap.questions.some((q) => q.entityId === r.id) ? 'question' : r.status === 'proposed' ? 'approve' : r.status === 'verifying' && r.verificationRun?.state === 'failed' ? 'verify' : null);
  return reason ? nextStepHint(reason, snap, r.id) : null;
}

export function RequestsView({
  snap,
  selected,
  onOpen,
  onNew,
  now = Date.now(),
}: {
  snap: BoardSnapshot;
  selected: string | null;
  onOpen: (id: string) => void;
  onNew: () => void;
  now?: number;
}) {
  const [filter, setFilter] = useState<RequestFilter>('open');
  const [q, setQ] = useState('');
  const all = [...snap.requests].sort((a, b) => idNumber(b.id) - idNumber(a.id));
  const rows = all.filter((r) => matchesFilter(r, filter) && matchesSearch(r, q));
  return (
    <>
      <div class="header">
        <h1>Requests</h1>
        <span class="summary">Every request of this project, including done and cancelled ones.</span>
      </div>
      {all.length === 0 ? (
        <div class="placeholder empty">
          <Icon icon={Inbox} size={20} />
          <span>No requests yet.</span>
          <button class="btn primary" onClick={onNew}>
            <Icon icon={Plus} />
            New request
          </button>
        </div>
      ) : (
        <>
          <div class="requests-filters">
            <div class="tabs" role="tablist" aria-label="Request status">
              {FILTERS.map((f) => (
                <button key={f.id} role="tab" aria-selected={filter === f.id} class={`tab${filter === f.id ? ' active' : ''}`} onClick={() => setFilter(f.id)}>
                  {f.label}
                  <span class="nav-count">{all.filter((r) => matchesFilter(r, f.id)).length}</span>
                </button>
              ))}
            </div>
            <label class="search-field">
              <Icon icon={Search} size={14} />
              <span class="sr-only">Search requests</span>
              <input type="search" placeholder="Search ID or title" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
            </label>
          </div>
          {rows.length === 0 ? (
            <div class="placeholder">No matching requests.</div>
          ) : (
            <div class="table-wrap">
              <table class="list-table requests-table">
                <thead>
                  <tr>
                    <th scope="col">ID</th>
                    <th scope="col">Title</th>
                    <th scope="col">Status</th>
                    <th scope="col" class="num-col">Tasks</th>
                    <th scope="col">Needs you</th>
                    <th scope="col">Created</th>
                    <th scope="col">Updated</th>
                    <th scope="col">Verification</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const hint = requestHint(r, snap);
                    return (
                      <tr key={r.id} class={`request-row${selected === r.id ? ' selected' : ''}`} onClick={() => onOpen(r.id)}>
                        <td>
                          <button
                            class="link-btn mono"
                            aria-label={`Open ${r.id} ${r.title}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpen(r.id);
                            }}
                          >
                            {r.id}
                          </button>
                        </td>
                        <td>{r.title}</td>
                        <td>
                          <span class={`status-chip req-${r.status}`}>{STATUS_LABEL[r.status] ?? r.status}</span>
                          {r.running && (
                            <span class="run-badge">
                              <Icon icon={LoaderCircle} size={14} class="spin" /> running
                            </span>
                          )}
                        </td>
                        <td class="num">
                          {r.progress.done} / {r.progress.total}
                        </td>
                        <td>{hint ? <span class="needs-hint">{hint}</span> : <span class="hint">—</span>}</td>
                        <td title={r.created}>{relativeTime(r.created, now)}</td>
                        <td title={r.updated}>{relativeTime(r.updated, now)}</td>
                        <td>{r.verification ? <span class={`status-chip verify-${r.verification.result}`}>{r.verification.result}</span> : <span class="hint">—</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </>
  );
}
