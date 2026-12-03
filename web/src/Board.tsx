import { useState } from 'preact/hooks';
import type { BoardSnapshot, RequestView, TaskView } from './api';
import { COLUMNS, type Column, type TaskContext, type TaskStatus } from '../../src/model/types';
import { dragEvent } from '../../src/state/machine';
import { nextStepHint } from './next-hint';
import { Check, CircleAlert, Hand, LoaderCircle } from 'lucide-preact';
import { Icon } from './Icon';

export const COLUMN_LABEL: Record<Column, string> = {
  intake: 'Intake',
  clarifying: 'Clarifying',
  planned: 'Planned',
  in_progress: 'In Progress',
  review: 'Review',
  done: 'Done',
};

const REQUEST_RANK: Record<string, number> = { active: 0, proposed: 1, clarifying: 2, intake: 3, done: 4, cancelled: 5 };

export type Selection = { kind: 'task' | 'request'; id: string } | null;
/** 'open' (the default) hides done and cancelled requests; 'done' / 'cancelled' show only those. */
export type Filter = { kind: 'open' } | { kind: 'all' } | { kind: 'done' } | { kind: 'cancelled' } | { kind: 'needs' } | { kind: 'reviewing' } | { kind: 'request'; id: string };

const shortDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};
const isToday = (iso: string) => new Date(iso).toDateString() === new Date().toDateString();

const NEEDS_TEXT: Record<string, string> = {
  plan: 'Plan ready — needs your OK',
  review: 'Needs your OK',
  question: 'Question for you',
  approve: 'Awaiting approval',
  proposal: 'Spec proposal for you',
  error: 'Error — needs you',
  verify: 'Verification failed — needs you',
};

/** M14 Addendum A (A-7): "15:00" — when a paused session resumes (resetsAt + 2 min). */
export function resumeTime(resetsAt: string): string {
  const t = new Date(Date.parse(resetsAt) + 2 * 60_000);
  return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
}

export function taskContextFor(snap: BoardSnapshot, t: TaskView): TaskContext {
  const byId = new Map(snap.tasks.map((x) => [x.id, x]));
  const req = snap.requests.find((r) => r.id === t.parent);
  const dependencyStatuses: Record<string, TaskStatus> = {};
  for (const d of t.depends_on) {
    const dt = byId.get(d);
    if (dt) dependencyStatuses[d] = dt.status;
  }
  const lead = t.parent_task ? byId.get(t.parent_task) : undefined;
  return {
    actor: 'user',
    task: t,
    dependencyStatuses,
    requestStatus: req?.status ?? 'cancelled',
    subtaskStatuses: snap.tasks.filter((x) => x.parent_task === t.id).map((x) => x.status),
    mergeTarget: lead ? (lead.branch ?? '') : snap.config.base_branch,
    callerTaskId: null,
  };
}

export function taskNote(t: TaskView, snap: BoardSnapshot): { text: string; kind: 'live' | 'wait' | '' } {
  // M14 Addendum A (A-7): a session waiting for the usage limit
  if (t.limitWaiting) return { text: snap.limitPause ? `Paused · resumes ${resumeTime(snap.limitPause.resetsAt)}` : 'Paused · usage limit', kind: 'wait' };
  // M14 E-4: the card's next step in one line
  if (t.needsYou) return { text: nextStepHint(t.needsYou, snap, t.id), kind: 'wait' };
  if (t.queuePosition) return { text: `Queued #${t.queuePosition}`, kind: '' };
  if (t.running) return { text: t.statusLine ?? 'Claude working…', kind: 'live' };
  // M7 (B2): a lead's note — "waiting on TASK-x" or "n of m subtasks done"
  const subs = t.lead ? snap.tasks.filter((s) => s.parent_task === t.id) : [];
  if (subs.length && t.status !== 'done' && t.status !== 'abandoned') {
    if (t.statusLine?.startsWith('Waiting on')) return { text: t.statusLine, kind: '' };
    const done = subs.filter((s) => s.status === 'done').length;
    return { text: `${done} of ${subs.length} subtasks done`, kind: '' };
  }
  if (t.status === 'in_progress' && t.statusLine) return { text: t.statusLine, kind: 'live' };
  if (t.status === 'done') return { text: shortDate(t.updated), kind: '' };
  if (t.status === 'abandoned') return { text: 'Abandoned', kind: '' };
  if (t.status === 'planned') {
    const blocked = t.depends_on.filter((d) => snap.tasks.find((x) => x.id === d)?.status !== 'done');
    if (blocked.length) {
      const abandoned = blocked.filter((d) => snap.tasks.find((x) => x.id === d)?.status === 'abandoned');
      return { text: abandoned.length ? `Blocked: ${abandoned.join(', ')} abandoned` : `Waits for ${blocked.join(', ')}`, kind: abandoned.length ? 'wait' : '' };
    }
    return { text: t.statusLine ?? t.spec_refs[0] ?? '', kind: '' };
  }
  return { text: t.statusLine ?? '', kind: '' };
}

function laneStatus(r: RequestView, snap: BoardSnapshot): { text: string; wait: boolean } {
  const tasks = snap.tasks.filter((t) => t.parent === r.id);
  switch (r.status) {
    case 'active': {
      const inReview = tasks.filter((t) => t.status === 'review').length;
      const base = r.progress.done === r.progress.total && r.progress.total > 0 ? 'All tasks done' : `${r.progress.done} of ${r.progress.total} tasks done`;
      return { text: inReview ? `${r.progress.done} of ${r.progress.total} done · ${inReview} in review` : base, wait: false };
    }
    case 'proposed':
      return { text: r.proposal ? `Reviewing ${r.proposal} →` : 'Awaiting approval', wait: true };
    case 'clarifying':
      return { text: `Clarifying${r.confidence !== null ? ` · ${r.confidence}% sure` : ''}`, wait: false };
    case 'intake':
      return { text: 'New', wait: false };
    case 'verifying':
      return { text: r.needsYou ? 'Verification needs you' : 'Verifying', wait: !!r.needsYou };
    case 'done':
      return { text: 'Done', wait: false };
    default:
      return { text: 'Cancelled', wait: false };
  }
}

export function requestCard(r: RequestView, snap: BoardSnapshot): { title: string; note: string; kind: 'live' | 'wait' | '' } {
  const c = requestCardBase(r, snap);
  // W13 (A-7): a request whose agent waits for the usage limit
  if (r.limitWaiting) return { ...c, note: snap.limitPause ? `Paused · resumes ${resumeTime(snap.limitPause.resetsAt)}` : 'Paused · usage limit', kind: 'wait' };
  // W10 (E-4): a card that needs you says its next step
  if (r.needsYou) return { ...c, note: nextStepHint(r.needsYou, snap, r.id), kind: 'wait' };
  return c;
}

function requestCardBase(r: RequestView, snap: BoardSnapshot): { title: string; note: string; kind: 'live' | 'wait' | '' } {
  const flag = snap.needsYou.find((n) => n.entityId === r.id);
  const drafts = snap.tasks.filter((t) => t.parent === r.id && t.status === 'draft').length;
  // M12 (R12-11): an independent review of the plan (or the planner's revision after it)
  const ps = r.planState;
  if (ps?.state === 'reviewing') {
    if (r.needsYou === 'error') return { title: 'Plan review needs you', note: r.statusLine ?? 'Retry or skip the plan review', kind: 'wait' };
    return {
      title: `Reviewing the plan · round ${ps.review}/${ps.rounds}`,
      note: r.running ? (r.statusLine ?? 'An independent reviewer checks the plan') : r.queuePosition ? `Queued #${r.queuePosition}` : (r.statusLine ?? 'Waiting for the reviewer'),
      kind: r.running ? 'live' : '',
    };
  }
  if (ps?.state === 'revising') {
    if (r.needsYou === 'error') return { title: 'Plan revision needs you', note: r.statusLine ?? 'Propose the current plan or review it again', kind: 'wait' };
    if (r.needsYou !== 'question') return { title: 'Revising the plan', note: r.statusLine ?? `Review ${ps.review}/${ps.rounds} requested changes`, kind: r.running ? 'live' : '' };
  }
  // review #11: only a planner of the current round (a rejected round's planner is history)
  const planning = r.session?.role === 'planner' && r.session.round === r.round && (r.status === 'clarifying' || r.status === 'intake');
  if (planning && r.needsYou === 'error') return { title: 'Planning failed', note: 'Retry planning from the request', kind: 'wait' };
  if (planning && r.needsYou !== 'question')
    return { title: 'Planning the request', note: r.statusLine ?? 'Planner is drafting tasks', kind: r.running ? 'live' : '' };
  switch (r.status) {
    case 'intake':
      return { title: r.title, note: isToday(r.created) ? 'Added today' : `Added ${shortDate(r.created)}`, kind: r.needsYou ? 'wait' : '' };
    case 'clarifying':
      if (r.needsYou === 'error') return { title: 'Clarifier needs you', note: r.statusLine ?? 'Retry from the request', kind: 'wait' };
      return r.needsYou === 'question'
        ? {
            title: (flag?.detail ?? '').replace(/\s*\(round \d+\)\.?$/i, '').replace(/\.$/, '') || 'Questions waiting for you',
            note: /\((round \d+)\)/i.exec(flag?.detail ?? '')?.[1]?.replace(/^r/, 'R') ?? 'Answer to continue',
            kind: 'wait',
          }
        : {
            title: 'Clarifying the request',
            note: r.confidence !== null ? `Clarifying · ${r.confidence}% sure` : (r.statusLine ?? (r.queuePosition ? `Queued #${r.queuePosition}` : 'Agent is reading the spec')),
            kind: r.needsYou ? 'wait' : r.running ? 'live' : '',
          };
    case 'proposed':
      return { title: `Plan + ${drafts} task${drafts === 1 ? '' : 's'} drafted`, note: 'Awaiting approval', kind: 'wait' };
    case 'verifying': {
      // M14 (§14): the request card in its row's Review column
      const base = snap.config.base_branch;
      if (r.needsYou === 'verify') return { title: 'Verification failed', note: 'Verification failed — needs you', kind: 'wait' };
      if (r.needsYou === 'error') return { title: 'Verification needs you', note: r.statusLine ?? 'Retry verification or mark done', kind: 'wait' };
      if (r.verificationRun?.state === 'waiting_base') return { title: 'Verifying', note: `Waiting for you to pull ${base}`, kind: 'wait' };
      return { title: 'Verifying', note: r.running ? (r.statusLine ?? `Verifying on ${base}…`) : `Verifying on ${base}…`, kind: r.running ? 'live' : '' };
    }
    default:
      return { title: r.title, note: r.status === 'cancelled' ? 'Cancelled' : shortDate(r.updated), kind: '' };
  }
}

/**
 * The card's status rail and state classes (worked out at render): red (`rail-red`) for errors,
 * failed planning or a blocked note; amber (`rail-amber`) when it waits for you; a grey rail and
 * the faded `done` class when done; neutral otherwise (a running card is `.live`, blue).
 * Green stays the colour of actions and buttons.
 */
export function cardRail(o: { needsYou?: string | null; title?: string; note: string; kind: 'live' | 'wait' | ''; done?: boolean }): 'rail-red' | 'rail-amber' | 'rail-done done' | '' {
  if (o.needsYou === 'error' || o.title === 'Planning failed' || o.note.startsWith('Blocked')) return 'rail-red';
  if (o.kind === 'wait') return 'rail-amber';
  if (o.done) return 'rail-done done';
  return '';
}

export type CardState = 'error' | 'live' | 'needs' | 'done' | '';
/** The state the card note shows an icon for (error first, then running, needs you, done). */
export function cardState(rail: string, kind: 'live' | 'wait' | ''): CardState {
  if (rail === 'rail-red') return 'error';
  if (kind === 'live') return 'live';
  if (kind === 'wait' || rail === 'rail-amber') return 'needs';
  if (rail.startsWith('rail-done')) return 'done';
  return '';
}

const STATE_ICON = { error: CircleAlert, needs: Hand, done: Check } as const;

/**
 * The card's one-line status, always with an icon besides the colour: running shows the spinning
 * loader and "Running · status"; needs you a hand before the next-step hint; done a check; failed
 * an alert circle.
 */
export function CardNote({ text, kind, rail = '' }: { text: string; kind: 'live' | 'wait' | ''; rail?: string }) {
  const st = cardState(rail, kind);
  if (st === 'live')
    return (
      <span class="card-note state-live">
        <Icon icon={LoaderCircle} size={14} class="spin" />
        Running{text ? ` · ${text}` : ''}
      </span>
    );
  if (st === 'done')
    return (
      <span class="card-note state-done">
        <Icon icon={STATE_ICON.done} size={14} />
        {text || 'Done'}
      </span>
    );
  if (!text) return null;
  if (st === 'needs' || st === 'error')
    return (
      <span class={`card-note state-${st}`}>
        <Icon icon={STATE_ICON[st]} size={14} />
        {text}
      </span>
    );
  return <span class="card-note">{text}</span>;
}

interface BoardProps {
  snap: BoardSnapshot;
  filter: Filter;
  selected: Selection;
  onSelect: (s: Selection) => void;
  onDropTask: (task: TaskView, event: { type: string }) => void;
  /** open the proposal review dock (the card of a proposed request) */
  onOpenProposal: (id: string) => void;
  /** request whose proposal is open in the dock: its lane is highlighted (R3-10) */
  highlightRequest: string | null;
}

export function Board({ snap, filter, selected, onSelect, onDropTask, onOpenProposal, highlightRequest }: BoardProps) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overCell, setOverCell] = useState<string | null>(null);
  const dragTask = dragId ? snap.tasks.find((t) => t.id === dragId) : undefined;

  const needsIds = new Set(snap.needsYou.map((n) => n.entityId));
  let requests = [...snap.requests].sort((a, b) => (REQUEST_RANK[a.status] ?? 9) - (REQUEST_RANK[b.status] ?? 9) || b.id.localeCompare(a.id));
  if (filter.kind === 'request') requests = requests.filter((r) => r.id === filter.id);
  if (filter.kind === 'open') requests = requests.filter((r) => r.status !== 'done' && r.status !== 'cancelled');
  if (filter.kind === 'done' || filter.kind === 'cancelled') requests = requests.filter((r) => r.status === filter.kind);
  if (filter.kind === 'needs')
    requests = requests.filter((r) => needsIds.has(r.id) || snap.tasks.some((t) => t.parent === r.id && needsIds.has(t.id)));
  if (filter.kind === 'reviewing') requests = requests.filter((r) => !!r.planState);

  const canDrop = (t: TaskView | undefined, col: Column) => (t ? dragEvent(taskContextFor(snap, t), col) : null);

  return (
    <div class="board" role="region" aria-label="Board">
      <div class="board-inner">
        <div class="grid board-head" role="row">
          <div role="columnheader">Request</div>
          {COLUMNS.map((c) => (
            <div role="columnheader" key={c}>
              {COLUMN_LABEL[c]}
            </div>
          ))}
        </div>
        {requests.length === 0 && (
          <div class="placeholder" style={{ margin: 16 }}>
            {filter.kind === 'needs'
              ? 'Nothing needs you right now.'
              : filter.kind === 'reviewing'
                ? 'No plan is being reviewed right now.'
                : filter.kind === 'done'
                  ? 'No done requests.'
                  : filter.kind === 'cancelled'
                    ? 'No cancelled requests.'
                    : filter.kind === 'open' && snap.requests.length
                      ? 'No open requests. Pick “All”, “Done” or “Cancelled” in the filter to see the rest.'
                      : 'No requests yet. Use “New request” to add one.'}
          </div>
        )}
        {requests.map((r) => {
          const ls = laneStatus(r, snap);
          // R3-10: the lane of the request whose proposal is open in the dock (mockup: REQ-013).
          const laneWait = highlightRequest === r.id;
          const pct = r.progress.total ? Math.round((100 * r.progress.done) / r.progress.total) : 0;
          const tasks = snap.tasks.filter(
            (t) => t.parent === r.id && t.status !== 'draft' && !t.parent_task && (filter.kind !== 'needs' || needsIds.has(t.id) || snap.tasks.some((s) => s.parent_task === t.id && needsIds.has(s.id))),
          );
          const rc = r.column ? requestCard(r, snap) : null;
          const reqRail = rc ? cardRail({ needsYou: r.needsYou, title: rc.title, note: rc.note, kind: rc.kind, done: r.status === 'done' }) : '';
          const isSel = selected?.kind === 'request' && selected.id === r.id;
          return (
            <div class={`grid lane${laneWait ? ' wait' : ''}${isSel ? ' highlight' : ''}`} key={r.id} role="row">
              <button class="lane-head" onClick={() => onSelect({ kind: 'request', id: r.id })} aria-label={`Open request ${r.id} ${r.title}`}>
                <span class="lane-id">{r.id}</span>
                <span class="lane-title">{r.title}</span>
                <div class="progress" aria-hidden="true">
                  <div style={{ width: `${pct}%` }} />
                </div>
                <span class={`lane-status${ls.wait ? ' wait' : ''}`}>{ls.text}</span>
              </button>
              {COLUMNS.map((col) => {
                const cellKey = `${r.id}:${col}`;
                const cellTasks = tasks.filter((t) => t.column === col).sort((a, b) => a.order - b.order);
                const dropEvent = dragTask && dragTask.parent === r.id ? canDrop(dragTask, col) : null;
                return (
                  <div
                    key={col}
                    class={`cell${overCell === cellKey && dropEvent ? ' drop-ok' : ''}`}
                    role="cell"
                    onDragOver={(e) => {
                      if (dropEvent) {
                        e.preventDefault();
                        setOverCell(cellKey);
                      }
                    }}
                    onDragLeave={() => setOverCell((c) => (c === cellKey ? null : c))}
                    onDrop={(e) => {
                      e.preventDefault();
                      setOverCell(null);
                      if (dragTask && dropEvent) onDropTask(dragTask, dropEvent);
                      setDragId(null);
                    }}
                  >
                    {rc && r.column === col && (
                      <button
                        class={`card ${rc.kind} ${reqRail}${r.needsYou ? ' needs' : ''}${isSel ? ' selected' : ''}`}
                        onClick={() => (r.status === 'proposed' && r.proposal ? onOpenProposal(r.proposal) : onSelect({ kind: 'request', id: r.id }))}
                        aria-label={r.status === 'proposed' && r.proposal ? `Review ${r.proposal} for ${r.id} ${r.title}` : undefined}
                      >
                        <span class="card-id">
                          {r.needsYou && <span class="needs-dot" aria-hidden="true" />}
                          {r.id}
                        </span>
                        <span class="card-title">{rc.title}</span>
                        <CardNote text={rc.note} kind={rc.kind} rail={reqRail} />
                      </button>
                    )}
                    {cellTasks.map((t) => (
                      <TaskCard
                        key={t.id}
                        t={t}
                        snap={snap}
                        selected={selected}
                        onSelect={onSelect}
                        onDragStart={() => setDragId(t.id)}
                        onDragEnd={() => {
                          setDragId(null);
                          setOverCell(null);
                        }}
                        dragging={dragId === t.id}
                      />
                    ))}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function TaskCard({
  t,
  snap,
  selected,
  onSelect,
  onDragStart,
  onDragEnd,
  dragging,
}: {
  t: TaskView;
  snap: BoardSnapshot;
  selected: Selection;
  onSelect: (s: Selection) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  dragging: boolean;
}) {
  const note = taskNote(t, snap);
  const subs = snap.tasks.filter((s) => s.parent_task === t.id).sort((a, b) => a.order - b.order);
  const isSel = selected?.kind === 'task' && selected.id === t.id;
  const rail = cardRail({ needsYou: t.needsYou, note: note.text, kind: note.kind, done: t.status === 'done' });
  const draggable = t.column === 'planned' || t.column === 'in_progress';
  return (
    <>
      <button
        class={`card ${note.kind} ${rail}${t.needsYou ? ' needs' : ''}${isSel ? ' selected' : ''}${dragging ? ' dragging' : ''}`}
        title={t.branch ? `Branch: ${t.branch}` : 'No branch yet'}
        draggable={draggable}
        onDragStart={(e) => {
          e.dataTransfer?.setData('text/plain', t.id);
          onDragStart();
        }}
        onDragEnd={onDragEnd}
        onClick={() => onSelect({ kind: 'task', id: t.id })}
        aria-label={`${t.id} ${t.title}${note.text ? ` — ${note.text}` : ''}`}
      >
        <span class="card-id">
          {t.needsYou && <span class="needs-dot" aria-hidden="true" />}
          {t.id}
          {t.lead ? ' · lead' : ''}
          {t.model && (
            <span class={`chip tier tier-${t.model}`} title={t.model_reason ?? undefined}>
              {t.model[0]!.toUpperCase() + t.model.slice(1)}
            </span>
          )}
          {t.effectiveModel?.level > 0 && (
            <span class="chip tier escalated" title={`Escalated ${t.effectiveModel.level} tier(s)`} aria-label="escalated">
              ↑
            </span>
          )}
        </span>
        <span class="card-title">{t.title}</span>
        <CardNote text={note.text} kind={note.kind} rail={rail} />
      </button>
      {subs.length > 0 && (
        <div class="subtasks" aria-label={`Subtasks of ${t.id}`}>
          {subs.map((s) => {
            const n = taskNote(s, snap);
            const sRail = cardRail({ needsYou: s.needsYou, note: n.text, kind: n.kind, done: s.status === 'done' });
            return (
              <button
                key={s.id}
                class={`card ${n.kind} ${sRail}${s.needsYou ? ' needs' : ''}${selected?.kind === 'task' && selected.id === s.id ? ' selected' : ''}`}
                onClick={() => onSelect({ kind: 'task', id: s.id })}
              >
                <span class="card-id">
                  {s.needsYou && <span class="needs-dot" aria-hidden="true" />}
                  {s.id}
                </span>
                <span class="card-title">{s.title}</span>
                <CardNote text={n.text} kind={n.kind} rail={sRail} />
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
