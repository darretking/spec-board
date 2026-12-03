import { useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError, type BoardSnapshot, type MessageView, type RequestView, type TaskView, type TurnRow } from './api';
import { Markdown } from './Markdown';
import { allowedTaskEvents } from '../../src/state/machine';
import { taskContextFor } from './Board';

type Toast = (msg: string, error?: boolean) => void;

const STATUS_LABEL: Record<string, string> = {
  draft: 'draft',
  planned: 'planned',
  queued: 'queued',
  planning: 'planning',
  awaiting_plan_confirm: 'plan ready',
  in_progress: 'in progress',
  ai_review_plan: 'AI review (plan)',
  ai_review_changes: 'AI review (changes)',
  review: 'review',
  done: 'done',
  abandoned: 'abandoned',
  intake: 'intake',
  clarifying: 'clarifying',
  proposed: 'proposed',
  active: 'active',
  cancelled: 'cancelled',
};

function section(sections: { heading: string; content: string }[], h: string): string {
  return sections.find((s) => s.heading === h)?.content ?? '';
}

function errMsg(e: unknown): string {
  return e instanceof ApiError || e instanceof Error ? e.message : String(e);
}

// ------------------------------------------------------------------ task

export function TaskDetail({
  pid,
  task,
  snap,
  liveMessages,
  reconnect = 0,
  onClose,
  onOpenSpec,
  toast,
}: {
  pid: string;
  task: TaskView;
  snap: BoardSnapshot;
  liveMessages: MessageView[];
  /** SSE connection generation: refetch the conversation after every reconnect (D-37) */
  reconnect?: number;
  onClose: () => void;
  /** open the Spec view at a file (and section) */
  onOpenSpec?: (path: string, section: string | null) => void;
  toast: Toast;
}) {
  const [tab, setTab] = useState<'conversation' | 'plan' | 'changes' | 'review' | 'usage'>(
    task.status === 'awaiting_plan_confirm' ? 'plan' : 'conversation',
  );
  const [history, setHistory] = useState<MessageView[]>([]);
  const [turns, setTurns] = useState<TurnRow[]>([]);
  const [reply, setReply] = useState('');
  const [revise, setRevise] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let off = false;
    api.messages(pid, task.id).then((m) => !off && setHistory(m)).catch(() => undefined);
    return () => {
      off = true;
    };
  }, [pid, task.id, reconnect]);
  useEffect(() => {
    if (tab === 'usage') api.turns(pid, task.id).then(setTurns).catch(() => undefined);
  }, [tab, pid, task.id, task.updated]);

  // merge live messages (by id) into history
  const messages = mergeMessages(history, liveMessages.filter((m) => m.entityId === task.id));
  useEffect(() => endRef.current?.scrollIntoView({ block: 'end' }), [messages.length]);

  const ctx = taskContextFor(snap, task);
  const allowed = new Set(allowedTaskEvents(ctx));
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
  const ev = (type: string, extra: Record<string, unknown> = {}, ok?: string) => run(() => api.taskEvent(pid, task.id, { type, ...extra }), ok);

  const plan = section(task.sections, 'Plan');
  const canReply = !['done', 'abandoned', 'draft'].includes(task.status);
  const req = snap.requests.find((r) => r.id === task.parent);

  return (
    <aside class="dock" aria-label={`Task ${task.id}`}>
      <div class="dock-top">
        <span class={`tag${task.needsYou ? ' wait' : task.running ? ' live' : ''}`}>
          {task.id} · {STATUS_LABEL[task.status] ?? task.status}
        </span>
        <div class="grow" />
        <button class="icon-btn" aria-label="Close panel" onClick={onClose}>
          ✕
        </button>
      </div>
      <span class="dock-sub">
        For {task.parent} {req?.title ?? ''}
        {task.branch ? (
          <>
            {' · '}
            <span class="mono">{task.branch}</span>
          </>
        ) : null}
      </span>
      <h2>{task.title}</h2>
      {task.statusLine && <p>{task.statusLine}</p>}

      <div class="actions">
        {allowed.has('start') && (
          <button class="btn primary" disabled={busy} onClick={() => ev('start', {}, `${task.id} queued`)}>
            Start
          </button>
        )}
        {allowed.has('stop') && (
          <button class="btn" disabled={busy} onClick={() => ev('stop', {}, `${task.id} stopped`)}>
            Stop
          </button>
        )}
        <button class="btn" disabled title="Merge arrives in milestone 9">
          Merge
        </button>
        <button class="btn" disabled title="Open PR arrives in milestone 9">
          Open PR
        </button>
        {allowed.has('abandon') && (
          <button
            class="btn danger"
            disabled={busy}
            onClick={() => {
              if (confirm(`Abandon ${task.id}? Its session stops and the task moves to Done as abandoned.`)) void ev('abandon', {}, `${task.id} abandoned`);
            }}
          >
            Abandon
          </button>
        )}
      </div>

      <div class="tabs" role="tablist">
        {(['conversation', 'plan', 'changes', 'review', 'usage'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} class={`tab${tab === t ? ' active' : ''}`} onClick={() => setTab(t)}>
            {t[0]!.toUpperCase() + t.slice(1)}
            {t === 'plan' && task.status === 'awaiting_plan_confirm' ? ' •' : ''}
          </button>
        ))}
      </div>

      {tab === 'conversation' && (
        <>
          <div class="convo" aria-live="polite">
            {messages.length === 0 && <div class="placeholder">No conversation yet. Start the task to run its agent.</div>}
            {messages.map((m) => (
              <Message key={m.id} m={m} />
            ))}
            <div ref={endRef} />
          </div>
          {canReply && (
            <form
              class="reply"
              onSubmit={(e) => {
                e.preventDefault();
                const text = reply.trim();
                if (!text) return;
                void run(async () => {
                  const r = await api.sendMessage(pid, task.id, text);
                  setReply('');
                  toast(r.delivery === 'delivered' ? 'Delivered to the agent' : 'Queued for the agent');
                });
              }}
            >
              <label class="sr-only" for="reply-box">
                Reply to the agent
              </label>
              <textarea
                id="reply-box"
                placeholder={task.running ? 'Type to the agent while it works…' : 'Reply or ask for more…'}
                value={reply}
                onInput={(e) => setReply((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) (e.currentTarget.form as HTMLFormElement | null)?.requestSubmit();
                }}
              />
              <div class="actions">
                <button class="btn primary" type="submit" disabled={busy || !reply.trim()}>
                  Send
                </button>
              </div>
            </form>
          )}
        </>
      )}

      {tab === 'plan' && (
        <div class="section">
          {plan ? <Markdown text={plan} /> : <div class="placeholder">No plan yet.{task.plan_first ? ' It appears after the plan turn.' : ' This task does not plan first.'}</div>}
          {task.plan_confirmed_at && <span class="hint">Confirmed {new Date(task.plan_confirmed_at).toLocaleString()}</span>}
          {task.status === 'awaiting_plan_confirm' && revise === null && (
            <div class="actions">
              <button class="btn primary big" disabled={busy} onClick={() => ev('confirm_plan', {}, 'Plan confirmed')}>
                Confirm plan
              </button>
              <button class="btn big" disabled={busy} onClick={() => setRevise('')}>
                Revise…
              </button>
            </div>
          )}
          {revise !== null && (
            <form
              class="section"
              onSubmit={(e) => {
                e.preventDefault();
                void ev('revise_plan', { feedback: revise }, 'Sent back for revision').then(() => setRevise(null));
              }}
            >
              <label for="revise-box">What should change?</label>
              <textarea id="revise-box" value={revise} onInput={(e) => setRevise((e.target as HTMLTextAreaElement).value)} />
              <div class="actions">
                <button class="btn primary" type="submit" disabled={busy || !revise.trim()}>
                  Send revision
                </button>
                <button class="btn" type="button" onClick={() => setRevise(null)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {tab === 'changes' && <div class="placeholder">The Changes tab (diff with per-change Revert) arrives in milestone 9.</div>}
      {tab === 'review' && <div class="placeholder">AI review rounds arrive in milestone 6.</div>}
      {tab === 'usage' && <UsageTable turns={turns} />}

      <dl class="kv">
        <dt>Plan first</dt>
        <dd>{task.plan_first ? 'yes' : 'no'}</dd>
        <dt>AI review</dt>
        <dd>{task.review_rounds ? `${task.review_rounds} round(s) at ${task.review_at.join(' + ')}` : 'off'}</dd>
        {task.depends_on.length > 0 && (
          <>
            <dt>Depends on</dt>
            <dd>{task.depends_on.join(', ')}</dd>
          </>
        )}
        {task.spec_refs.length > 0 && (
          <>
            <dt>Spec</dt>
            <dd>
              {task.spec_refs.map((s, i) => {
                const [p, frag] = s.split('#') as [string, string | undefined];
                return (
                  <span key={s}>
                    {i > 0 ? ', ' : ''}
                    {onOpenSpec ? (
                      <button class="link-btn mono" onClick={() => onOpenSpec(p, frag ?? null)}>
                        spec/{s}
                      </button>
                    ) : (
                      <span class="mono">spec/{s}</span>
                    )}
                  </span>
                );
              })}
            </dd>
          </>
        )}
        <dt>Created via</dt>
        <dd>{task.created_via}</dd>
      </dl>
    </aside>
  );
}

function mergeMessages(a: MessageView[], b: MessageView[]): MessageView[] {
  const m = new Map<number, MessageView>();
  for (const x of a) m.set(x.id, x);
  for (const x of b) m.set(x.id, x);
  return [...m.values()].sort((x, y) => x.id - y.id);
}

function Message({ m }: { m: MessageView }) {
  const c = (m.content ?? {}) as { text?: string; name?: string; input?: Record<string, unknown>; ok?: boolean; summary?: string | null };
  const time = new Date(m.createdAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (m.kind === 'tool') {
    const target = c.input ? String(c.input.file_path ?? c.input.path ?? c.input.command ?? c.input.pattern ?? '') : '';
    return (
      <div class="msg tool">
        → {c.name} {target}
      </div>
    );
  }
  if (m.kind === 'tool_result')
    return (
      <div class="msg tool">
        {c.ok ? '✓' : '✗'} {c.name}
        {c.summary ? ` — ${c.summary}` : ''}
      </div>
    );
  if (m.kind === 'status') return <div class="msg status">{c.text}</div>;
  const cls = m.kind === 'error' ? 'error' : m.kind === 'plan' ? 'plan' : m.role === 'user' ? 'user' : '';
  return (
    <div class={`msg ${cls}`}>
      <div class="msg-meta">
        <span>{m.role === 'user' ? 'You' : m.kind === 'plan' ? 'Plan' : m.role === 'system' ? 'Specboard' : 'Claude'}</span>
        <span>{time}</span>
        {m.delivery && <span class={`chip ${m.delivery}`}>{m.delivery}</span>}
      </div>
      {m.kind === 'plan' ? <Markdown text={c.text ?? ''} /> : <div style={{ whiteSpace: 'pre-wrap' }}>{c.text}</div>}
    </div>
  );
}

function UsageTable({ turns }: { turns: TurnRow[] }) {
  if (!turns.length) return <div class="placeholder">No turns yet.</div>;
  const tot = turns.reduce(
    (a, t) => ({ i: a.i + t.inputTokens, o: a.o + t.outputTokens, c: a.c + (t.costUsd ?? 0) }),
    { i: 0, o: 0, c: 0 },
  );
  return (
    <div class="section">
      <dl class="kv">
        <dt>Turns</dt>
        <dd>{turns.length}</dd>
        <dt>Input tokens</dt>
        <dd>{tot.i.toLocaleString()}</dd>
        <dt>Output tokens</dt>
        <dd>{tot.o.toLocaleString()}</dd>
        <dt>Cost (est.)</dt>
        <dd>${tot.c.toFixed(3)}</dd>
      </dl>
      <span class="hint">Usage roll-ups per request and project arrive in milestone 8.</span>
    </div>
  );
}

// ------------------------------------------------------------------ request

export function RequestDetail({
  pid,
  request,
  snap,
  onClose,
  onSelectTask,
  onOpenProposal,
  toast,
}: {
  pid: string;
  request: RequestView;
  snap: BoardSnapshot;
  onClose: () => void;
  onSelectTask: (id: string) => void;
  onOpenProposal: (id: string) => void;
  toast: Toast;
}) {
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const tasks = snap.tasks.filter((t) => t.parent === request.id).sort((a, b) => a.order - b.order);
  const drafts = tasks.filter((t) => t.status === 'draft');
  const proposal = snap.proposals.find((p) => p.id === request.proposal);
  // pending proposals of this request other than the one reviewed above (e.g. spec drift)
  const otherProposals = snap.proposals.filter(
    (p) => p.request === request.id && p.status === 'pending' && !(request.status === 'proposed' && p.id === request.proposal),
  );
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
  const open = request.status !== 'done' && request.status !== 'cancelled';
  const canActivate = request.status === 'intake' || request.status === 'clarifying';

  return (
    <aside class="dock" aria-label={`Request ${request.id}`}>
      <div class="dock-top">
        <span class={`tag${request.needsYou || request.status === 'proposed' ? ' wait' : ''}`}>
          {request.id} · {STATUS_LABEL[request.status]}
        </span>
        <div class="grow" />
        <button class="icon-btn" aria-label="Close panel" onClick={onClose}>
          ✕
        </button>
      </div>
      <span class="dock-sub">
        {request.progress.total ? `${request.progress.done} of ${request.progress.total} tasks done` : 'No tasks yet'}
        {request.confidence !== null ? ` · ${request.confidence}% confidence` : ''}
      </span>
      <h2>{request.title}</h2>

      {request.status === 'proposed' && proposal && (
        <div class="section">
          <h3>Proposal {proposal.id}</h3>
          <p>{proposal.summary}</p>
          <div class="actions">
            <button class="btn primary" onClick={() => onOpenProposal(proposal.id)}>
              Review {proposal.id}…
            </button>
          </div>
        </div>
      )}
      {otherProposals.length > 0 && (
        <div class="section">
          <h3>Spec proposals</h3>
          {otherProposals.map((p) => (
            <button key={p.id} class="card wait" onClick={() => onOpenProposal(p.id)}>
              <span class="card-id">
                {p.id} · {p.originTask ? `from ${p.originTask}` : 'pending'}
              </span>
              <span class="card-title">{p.summary}</span>
            </button>
          ))}
        </div>
      )}

      <div class="actions">
        {canActivate && (
          <button class="btn primary" disabled={busy} onClick={() => setAdding(true)}>
            Add tasks directly…
          </button>
        )}
        {request.status === 'active' && (
          <button class="btn" disabled={busy} onClick={() => setAdding(true)}>
            + Add task
          </button>
        )}
        {open && (
          <button
            class="btn danger"
            disabled={busy}
            onClick={() => {
              if (confirm(`Cancel ${request.id}? Its open tasks are stopped and abandoned, and drafts are deleted.`))
                void run(() => api.requestEvent(pid, request.id, { type: 'cancel' }), `${request.id} cancelled`);
            }}
          >
            Cancel request
          </button>
        )}
      </div>
      {canActivate && <span class="hint">Clarifying and planning with Claude arrive in milestone 5. Until then you can add tasks yourself.</span>}

      {adding && (
        <AddTaskForm
          busy={busy}
          onCancel={() => setAdding(false)}
          onSubmit={(t) =>
            run(async () => {
              if (canActivate) await api.requestEvent(pid, request.id, { type: 'activate_direct', reason: 'Tasks added directly by the user' });
              await api.createTask(pid, { request: request.id, ...t });
              setAdding(false);
            }, 'Task added')
          }
        />
      )}

      {tasks.length > 0 && (
        <div class="section">
          <h3>Tasks</h3>
          {tasks.map((t) => (
            <div key={t.id} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button class="card" style={{ flex: 1 }} onClick={() => onSelectTask(t.id)}>
                <span class="card-id">
                  {t.id} · {STATUS_LABEL[t.status]}
                </span>
                <span class="card-title">{t.title}</span>
              </button>
              {t.status === 'draft' && drafts.length > 0 && (
                <button
                  class="icon-btn"
                  aria-label={`Delete draft ${t.id}`}
                  disabled={busy}
                  onClick={() => run(() => api.deleteTask(pid, t.id), `${t.id} deleted`)}
                >
                  🗑
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {request.sections
        .filter((s) => s.content.trim())
        .map((s) => (
          <div class="section" key={s.heading}>
            <h3>{s.heading}</h3>
            <Markdown text={s.content} />
          </div>
        ))}
    </aside>
  );
}

function AddTaskForm({
  busy,
  onSubmit,
  onCancel,
}: {
  busy: boolean;
  onSubmit: (t: { title: string; description: string; planFirst: boolean; startNow: boolean }) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [planFirst, setPlanFirst] = useState(true);
  const [startNow, setStartNow] = useState(false);
  return (
    <form
      class="section"
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim()) onSubmit({ title, description: desc, planFirst, startNow });
      }}
    >
      <h3>New task</h3>
      <label class="sr-only" for="nt-title">
        Title
      </label>
      <input id="nt-title" placeholder="Title" value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
      <label class="sr-only" for="nt-desc">
        Description
      </label>
      <textarea id="nt-desc" placeholder="Description" value={desc} onInput={(e) => setDesc((e.target as HTMLTextAreaElement).value)} />
      <label class="toggle">
        <input type="checkbox" checked={planFirst} onChange={(e) => setPlanFirst((e.target as HTMLInputElement).checked)} /> Plan first
      </label>
      <label class="toggle">
        <input type="checkbox" checked={startNow} onChange={(e) => setStartNow((e.target as HTMLInputElement).checked)} /> Start now
      </label>
      <div class="actions">
        <button class="btn primary" type="submit" disabled={busy || !title.trim()}>
          Add task
        </button>
        <button class="btn" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
