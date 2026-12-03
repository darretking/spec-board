// M10 UI (B2, R9-1, R9-14): the "Outside the board" row, the outside-session dock (Continue /
// Continue as task) and the dock of a continued (adopted) session. Session titles, prompts and
// activity are untrusted transcript text: rendered as text only (D-36) and never stored.
import { useState } from 'preact/hooks';
import { api, ApiError, type AdoptedView, type BoardSnapshot, type MessageView, type OutsideView } from './api';
import { Conversation } from './Dock';
import { X } from 'lucide-preact';
import { Icon } from './Icon';

type Toast = (msg: string, error?: boolean) => void;
export type OutsideSel = { kind: 'outside' | 'adopted'; id: string } | null;
const errMsg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const tokens = (u: OutsideView['usage']) => (u ? `${(u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens).toLocaleString()} tokens` : 'usage not recorded');

/** The board row: one read-only card per recent outside session, then the sessions continued here. */
export function OutsideRow({ data, selected, onOpen }: { data: { sessions: OutsideView[]; adopted: AdoptedView[] } | null; selected: OutsideSel; onOpen: (s: OutsideSel) => void }) {
  if (!data || (!data.sessions.length && !data.adopted.length)) return null;
  return (
    <section class="outside-row" aria-label="Outside the board">
      <div class="outside-head">
        <span class="lane-title">Outside the board</span>
        <span class="hint">Claude Code sessions you ran in this project's folder (last 7 days). Read-only until you continue one.</span>
      </div>
      <div class="outside-cards">
        {data.adopted.map((a) => (
          <button key={a.entityId} class={`card${a.running ? ' live' : ''}${selected?.id === a.entityId ? ' selected' : ''}`} onClick={() => onOpen({ kind: 'adopted', id: a.entityId })}>
            <span class="card-id">{a.entityId} · continued here</span>
            <span class="card-title">{a.title}</span>
            <span class="card-note">{a.running ? 'Claude is answering…' : a.queued ? 'Queued' : `Runs in your checkout · ${ago(a.updated)}`}</span>
          </button>
        ))}
        {data.sessions.map((s) => (
          <button key={s.id} class={`card${selected?.id === s.id ? ' selected' : ''}`} onClick={() => onOpen({ kind: 'outside', id: s.id })} title={s.cwd ?? ''}>
            <span class="card-id">{s.idle ? ago(s.lastActivity) : 'active now'}</span>
            <span class="card-title">{s.title}</span>
            <span class="card-note">{s.doing ?? tokens(s.usage)}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

export function OutsideDock({
  pid,
  session,
  snap,
  onClose,
  onContinued,
  toast,
}: {
  pid: string;
  session: OutsideView;
  snap: BoardSnapshot;
  onClose: () => void;
  onContinued: (sel: { kind: 'adopted' | 'task'; id: string }) => void;
  toast: Toast;
}) {
  const [text, setText] = useState('');
  const [fork, setFork] = useState(false);
  const [title, setTitle] = useState(session.title.slice(0, 100));
  const [request, setRequest] = useState('');
  const [busy, setBusy] = useState(false);
  const active = snap.requests.filter((r) => r.status === 'active');
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast(errMsg(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <aside class="dock" aria-label="Outside session">
      <div class="dock-top">
        <span class="tag">Outside the board</span>
        <div class="grow" />
        <button class="icon-btn" aria-label="Close panel" title="Close panel" onClick={onClose}>
          <Icon icon={X} />
        </button>
      </div>
      <span class="dock-sub mono">{session.id}</span>
      <h2>{session.title}</h2>
      <dl class="kv">
        <dt>Last activity</dt>
        <dd>
          {new Date(session.lastActivity).toLocaleString()} {session.idle ? '' : '(active in the last 2 minutes)'}
        </dd>
        {session.cwd && (
          <>
            <dt>Folder</dt>
            <dd class="mono">{session.cwd}</dd>
          </>
        )}
        {session.branch && (
          <>
            <dt>Branch</dt>
            <dd class="mono">{session.branch}</dd>
          </>
        )}
        <dt>Doing</dt>
        <dd>{session.doing ?? '—'}</dd>
        <dt>Usage</dt>
        <dd>{tokens(session.usage)}</dd>
      </dl>
      {session.firstPrompt && (
        <div class="section">
          <h3>First prompt</h3>
          <p class="pre">{session.firstPrompt}</p>
        </div>
      )}
      <form
        class="section"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const r = await api.continueOutside(pid, session.id, text.trim(), fork);
            toast(r.forked ? 'Continued as a fork' : 'Continued');
            onContinued({ kind: 'adopted', id: r.entityId });
          });
        }}
      >
        <h3>Continue</h3>
        <p class="hint">Runs in your checkout, read-only: Claude can read and answer here but not change files. Use "Continue as task" to let it work in its own worktree.</p>
        {!session.idle && (
          <div class="banner" role="alert">
            This session was active in the last 2 minutes — it may still be running in your terminal. Continuing it from here forks it into a new session.
            <label class="toggle">
              <input type="checkbox" checked={fork} onChange={(e) => setFork((e.target as HTMLInputElement).checked)} /> Continue as a fork
            </label>
          </div>
        )}
        <label class="sr-only" for="outside-reply">
          Your message
        </label>
        <textarea id="outside-reply" placeholder="Ask or tell the session something…" value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
        <div class="actions">
          <button class="btn primary" type="submit" disabled={busy || !text.trim() || (!session.idle && !fork)}>
            Continue
          </button>
        </div>
      </form>
      <form
        class="section"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const r = await api.continueAsTask(pid, session.id, { text: text.trim(), title: title.trim(), request: request || null });
            toast(`${r.taskId} created under ${r.requestId}`);
            onContinued({ kind: 'task', id: r.taskId });
          });
        }}
      >
        <h3>Continue as task</h3>
        <p class="hint">Forks this conversation into a new task with its own worktree and branch; the message above becomes its first instruction.</p>
        <label class="field">
          <span>Task title</span>
          <input value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
        </label>
        <label class="field">
          <span>Request</span>
          <select value={request} onChange={(e) => setRequest((e.target as HTMLSelectElement).value)}>
            <option value="">A new request</option>
            {active.map((r) => (
              <option key={r.id} value={r.id}>
                {r.id} {r.title}
              </option>
            ))}
          </select>
        </label>
        <div class="actions">
          <button class="btn" type="submit" disabled={busy || !title.trim()}>
            Continue as task
          </button>
        </div>
      </form>
    </aside>
  );
}

export function AdoptedDock({
  pid,
  adopted,
  liveMessages,
  reconnect,
  onClose,
  toast,
}: {
  pid: string;
  adopted: AdoptedView;
  liveMessages: MessageView[];
  reconnect: number;
  onClose: () => void;
  toast: Toast;
}) {
  return (
    <aside class="dock" aria-label={`Continued session ${adopted.entityId}`}>
      <div class="dock-top">
        <span class={`tag${adopted.running ? ' live' : ''}`}>{adopted.entityId} · continued here</span>
        <div class="grow" />
        <button class="icon-btn" aria-label="Close panel" title="Close panel" onClick={onClose}>
          <Icon icon={X} />
        </button>
      </div>
      <span class="dock-sub">
        Runs in your checkout · read-only · <span class="mono">{adopted.cwd}</span>
        {adopted.forked ? ' · forked' : ''}
      </span>
      <h2>{adopted.title}</h2>
      {adopted.running && (
        <div class="actions">
          <button class="btn" onClick={() => void api.stopAdopted(pid, adopted.entityId).then(() => toast('Stopped')).catch((e) => toast(errMsg(e), true))}>
            Stop
          </button>
        </div>
      )}
      <Conversation
        pid={pid}
        entityId={adopted.entityId}
        liveMessages={liveMessages}
        reconnect={reconnect}
        running={adopted.running}
        canReply
        empty="No conversation yet."
        send={(t) => api.adoptedMessage(pid, adopted.entityId, t)}
        toast={toast}
      />
    </aside>
  );
}
