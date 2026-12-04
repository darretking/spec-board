import { useEffect, useRef, useState } from 'preact/hooks';
import { Fragment } from 'preact';
import { api, ApiError, type BoardSnapshot, type MessageView, type QuestionView, type RequestView, type TaskView, type TurnRow, type VerificationRow } from './api';
import { Markdown } from './Markdown';
import { allowedTaskEvents } from '../../src/state/machine';
import { taskContextFor } from './Board';
import { ReviewTab } from './Review';
import { ChangesTab, cleanup, GitActions } from './GitTabs';
import { askConfirm } from './ConfirmDialog';
import { isTurnBoundary } from './live';
import { dialogDefaults } from './defaults';
import { CircleAlert, CircleCheck, FileDiff, Eye, Plus, MessageSquare, Pencil, Trash2, Wrench, X, ChartColumn, ListChecks } from 'lucide-preact';
import { BusyLabel, Icon } from './Icon';
import { Banner } from './Banner';
import { LongText, RequestNextStep, Section, TaskNextStep } from './NextStep';
import { FileMapSection, PlanChecksSection, PlanHeaderSection, TaskStructure, TaskStructureRow, hasStructure } from './PlanViews';
import { ActionRow, buildConvoRows, ExploreRow, loadConvoView, saveConvoView, type ConvoView } from './Activity';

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

const TAB_ICON = { conversation: MessageSquare, plan: ListChecks, changes: FileDiff, review: Eye, usage: ChartColumn, overview: ListChecks } as const;

/** R13-10: the one-line notice on the demo's pre-made (imported) history */
export const IMPORTED_DEMO_NOTICE = 'This demo was imported — its agent conversations aren’t included.';

/** R13-10: an entity of the demo that was created before the demo was installed (imported). */
export function importedDemo(snap: BoardSnapshot, created: string): boolean {
  const d = snap.project.demo;
  return !!d && created < d.installedAt;
}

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
  const [turns, setTurns] = useState<TurnRow[]>([]);
  const [revise, setRevise] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** which action is running (the Start button shows "Starting…") */
  const [act, setAct] = useState<string | null>(null);

  // turns: usage tab and undone-turn styling (refetched when the task file or the convo changes)
  // Refetch at turn boundaries and state changes, not on every streamed message (dry-run fix #5).
  const turnMarks = liveMessages.filter((m) => m.entityId === task.id && isTurnBoundary(m)).length;
  useEffect(() => {
    api.turns(pid, task.id).then(setTurns).catch(() => undefined);
  }, [tab, pid, task.id, task.updated, task.status, task.running, reconnect, turnMarks]);

  const undone = new Set(turns.filter((t) => t.status === 'undone').map((t) => t.id));
  const canUndo = task.status === 'review' && !task.running && turns.some((t) => t.status === 'done' && t.commitBefore);
  const questions = snap.questions.filter((q) => q.entityId === task.id);

  const ctx = taskContextFor(snap, task);
  const allowed = new Set(allowedTaskEvents(ctx));
  const run = async (fn: () => Promise<unknown>, ok?: string, action: string | null = null) => {
    setBusy(true);
    setAct(action);
    try {
      await fn();
      if (ok) toast(ok);
    } catch (e) {
      toast(errMsg(e), true);
    } finally {
      setBusy(false);
      setAct(null);
    }
  };
  const ev = (type: string, extra: Record<string, unknown> = {}, ok?: string) => run(() => api.taskEvent(pid, task.id, { type, ...extra }), ok, type);

  const plan = section(task.sections, 'Plan');
  const canReply = !['done', 'abandoned', 'draft'].includes(task.status);
  /** W19: the next-step card carries Confirm plan / Revise while the plan awaits confirmation */
  const nextStepShowsPlan = task.status === 'awaiting_plan_confirm' && !snap.questions.some((q) => q.entityId === task.id) && (!task.needsYou || task.needsYou === 'plan');
  /** One retry handler for error messages and the next-step card (W1) */
  const retryFor = (g: MessageView) =>
    retryAction(g, task.status, (kind, o) =>
      run(
        async () => {
          if (kind === 'setup') return api.retrySetup(pid, task.id);
          if (o?.sonnet) await api.setTaskModel(pid, task.id, 'sonnet');
          return api.restartSession(pid, task.id, o?.escalate !== false);
        },
        kind === 'setup' ? 'Setup restarted' : 'Session restarted',
      ),
    );
  const req = snap.requests.find((r) => r.id === task.parent);

  return (
    <aside class="dock" aria-label={`Task ${task.id}`}>
      <div class="dock-top">
        <span class={`tag${task.needsYou ? ' wait' : task.running ? ' live' : ''}`}>
          {task.id} · {STATUS_LABEL[task.status] ?? task.status}
        </span>
        <div class="grow" />
        <button class="icon-btn" aria-label="Close panel" title="Close panel" onClick={onClose}>
          <Icon icon={X} />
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
      <TaskNextStep
        pid={pid}
        task={task}
        snap={snap}
        run={run}
        ev={ev}
        onTab={(t) => setTab(t)}
        onRevise={() => {
          setTab('plan');
          setRevise('');
        }}
        retryFor={retryFor}
        busy={busy}
        gitActions={<GitActions pid={pid} task={task} target={ctx.mergeTarget} refreshKey={`${task.updated}:${task.status}:${reconnect}`} toast={toast} />}
        toast={toast}
      />
      <ModelLine pid={pid} task={task} busy={busy} run={run} />

      <div class="actions">
        {allowed.has('start') && (
          <button class="btn primary" disabled={busy} aria-busy={act === 'start' ? 'true' : undefined} onClick={() => ev('start', {}, `${task.id} queued`)}>
            <BusyLabel busy={act === 'start'} label="Start" busyLabel="Starting…" />
          </button>
        )}
        {allowed.has('stop') && (
          <button class="btn" disabled={busy} onClick={() => ev('stop', {}, `${task.id} stopped`)}>
            Stop
          </button>
        )}
        {task.needsYou !== 'review' && <GitActions pid={pid} task={task} target={ctx.mergeTarget} refreshKey={`${task.updated}:${task.status}:${reconnect}`} toast={toast} />}
        {task.status === 'review' && (
          <button
            class="btn undo"
            disabled={busy || !canUndo}
            title={canUndo ? 'Reset the worktree to before the last turn' : 'No finished turn to undo'}
            onClick={async () => {
              if (await askConfirm({ title: 'Undo the last turn?', message: UNDO_WARNING, confirmLabel: 'Undo turn', destructive: true })) void run(() => api.undoTurn(pid, task.id), 'Last turn undone');
            }}
          >
            Undo turn
          </button>
        )}
        {allowed.has('abandon') && (
          <button
            class="btn danger"
            disabled={busy}
            onClick={async () => {
              if (!(await askConfirm({ title: `Abandon ${task.id}?`, message: 'Its session stops and the task moves to Done as abandoned.', confirmLabel: 'Abandon', destructive: true }))) return;
              void run(async () => {
                try {
                  await api.abandonTask(pid, task.id);
                } catch (e) {
                  // R6-11: a lead with open subtasks — confirm the list, then abandon them all
                  if (!(e instanceof ApiError) || e.code !== 'has_open_subtasks') throw e;
                  const list = (e.data?.subtasks as { id: string; title: string }[] | undefined) ?? [];
                  const ok = await askConfirm({
                    title: `${task.id} has open subtasks`,
                    message: 'Abandoning it also abandons:',
                    items: list.map((x) => `${x.id} ${x.title}`),
                    confirmLabel: 'Abandon all',
                    destructive: true,
                  });
                  if (!ok) return;
                  await api.abandonTask(pid, task.id, list.map((x) => x.id));
                }
                // A5: abandoned work — offer to clean up (the unmerged branch is kept unless confirmed)
                if (task.branch && (await askConfirm({ title: `Remove ${task.id}'s worktree now?`, confirmLabel: 'Remove worktree', cancelLabel: 'Keep it', destructive: true })))
                  await cleanup(pid, { ...task, status: 'abandoned' }, toast);
              }, `${task.id} abandoned`);
            }}
          >
            Abandon
          </button>
        )}
      </div>


      <div class="tabs" role="tablist">
        {(['conversation', 'plan', 'changes', 'review', 'usage'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} class={`tab${tab === t ? ' active' : ''}`} onClick={() => setTab(t)}>
            <Icon icon={TAB_ICON[t]} />
            {t[0]!.toUpperCase() + t.slice(1)}
            {t === 'plan' && task.status === 'awaiting_plan_confirm' && <>
                <span class="tab-dot review" aria-hidden="true" />
                <span class="sr-only">(needs you)</span>
              </>}
          </button>
        ))}
      </div>

      {questions.length > 0 && task.needsYou !== 'question' && <QuestionCards pid={pid} entityId={task.id} questions={questions} running={task.running || task.queuePosition !== null} toast={toast} />}

      {(tab === 'conversation' || tab === 'review' || tab === 'usage') && importedDemo(snap, task.created) && turns.length === 0 && !task.running && (
        <Section kind="banner" summary="Imported demo">
          <Banner tone="info" role="note" class="imported-note" label="Imported demo">
            {IMPORTED_DEMO_NOTICE}
          </Banner>
        </Section>
      )}

      {tab === 'conversation' && (
        <Conversation
          pid={pid}
          entityId={task.id}
          liveMessages={liveMessages}
          reconnect={reconnect}
          running={task.running}
          canReply={canReply}
          empty="No conversation yet. Start the task to run its agent."
          undone={undone}
          retryFor={retryFor}
          send={(text) => api.sendMessage(pid, task.id, text)}
          root={snap.project.root}
          toast={toast}
        />
      )}

      {tab === 'plan' && (
        <div class="section">
          {/* M15 (§6): the task contract first (open while the plan waits for confirmation) */}
          {hasStructure(task) && (
            <Section kind="task_structure" summary="Task contract (from the request plan)" open={task.status === 'awaiting_plan_confirm' ? true : undefined}>
              <TaskStructure task={task} />
            </Section>
          )}
          {task.planLint?.length ? (
            <Banner tone="warning" role="status" label="Plan template incomplete:">
              {task.planLint.join('; ')}
            </Banner>
          ) : null}
          {plan ? (
            <Section kind="plan" summary="Plan" open={task.status === 'awaiting_plan_confirm' ? true : undefined}>
              <Markdown text={plan} />
            </Section>
          ) : <div class="placeholder">No plan yet.{task.plan_first ? ' It appears after the plan turn.' : ' This task does not plan first.'}</div>}
          {task.plan_confirmed_at && <span class="hint">Confirmed {new Date(task.plan_confirmed_at).toLocaleString()}</span>}
          {task.status === 'awaiting_plan_confirm' && (
            <div class="implements-on">
              <span>
                Implements on: <strong>{tierName(task.effectiveModel.tier) || 'Claude Code default'}</strong>
                {task.model_reason ? ` — ${task.model_reason}` : ''}
              </span>
              <TierSelect pid={pid} task={task} run={run} label="Change" />
            </div>
          )}
          {task.status === 'awaiting_plan_confirm' && revise === null && !nextStepShowsPlan && (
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

      {tab === 'changes' && <ChangesTab pid={pid} task={task} refreshKey={`${task.updated}:${task.running}:${reconnect}:${turnMarks}`} toast={toast} proposals={snap.proposals.filter((x) => x.originTask === task.id).map((x) => x.id)} />}
      {tab === 'review' && <ReviewTab pid={pid} taskId={task.id} statusLine={task.statusLine} refreshKey={`${task.updated}:${task.status}:${task.running}:${reconnect}:${turnMarks}`} />}
      {tab === 'usage' && <UsageTable turns={turns} />}

      <Section kind="fields" summary={`Details · ${task.plan_first ? 'plan first' : 'no plan step'}${task.model ? ` · ${task.model}` : ''}`}>
      <dl class="kv">
        <dt>Model</dt>
        <dd>{task.model ? `${tierName(task.model)}${task.model_reason ? ` — ${task.model_reason}` : ''}` : 'inherit'}</dd>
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
      </Section>
    </aside>
  );
}

function mergeMessages(a: MessageView[], b: MessageView[]): MessageView[] {
  const m = new Map<number, MessageView>();
  for (const x of a) m.set(x.id, x);
  for (const x of b) m.set(x.id, x);
  return [...m.values()].sort((x, y) => x.id - y.id);
}

// ------------------------------------------------------------------ shared: conversation (R5-15)

/** The conversation of a task or request: history + live messages, round boundaries, reply box. */
export function Conversation({
  pid,
  entityId,
  liveMessages,
  reconnect = 0,
  running,
  canReply,
  empty,
  undone,
  retryFor,
  send,
  toast,
  threshold,
  root,
}: {
  pid: string;
  entityId: string;
  liveMessages: MessageView[];
  reconnect?: number;
  running: boolean;
  canReply: boolean;
  empty: string;
  undone?: Set<number>;
  retryFor?: (m: MessageView) => ((o?: RetryOpts) => void) | undefined;
  send: (text: string) => Promise<{ delivery: 'queued' | 'delivered' }>;
  toast: Toast;
  /** M14 Addendum D: the clarifier threshold for the "60% sure (needs 90%)" sentences */
  threshold?: number;
  /** D-4: the project root (absolute paths under it are shown relative) */
  root?: string;
}) {
  const [history, setHistory] = useState<MessageView[]>([]);
  const [view, setView] = useState<ConvoView>(loadConvoView());
  const pickView = (v: ConvoView) => {
    setView(v);
    saveConvoView(v);
  };
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let off = false;
    api.messages(pid, entityId).then((m) => !off && setHistory(m)).catch(() => undefined);
    return () => {
      off = true;
    };
  }, [pid, entityId, reconnect]);
  const messages = mergeMessages(
    history,
    liveMessages.filter((m) => m.entityId === entityId),
  );
  useEffect(() => endRef.current?.scrollIntoView({ block: 'end' }), [messages.length]);
  const id = `reply-${entityId}`;
  const built = buildConvoRows(messages, { threshold: threshold ?? 90, root });
  return (
    <>
      <div class="convo-view" role="group" aria-label="Conversation view">
        <label class="toggle">
          <input type="checkbox" checked={view !== 'dialogue'} onChange={(e) => pickView((e.target as HTMLInputElement).checked ? 'activity' : 'dialogue')} /> <span>Show agent activity (<span class="mono" data-testid="activity-count">{built.activity}</span>)</span>
        </label>
        {view !== 'dialogue' && (
          <label class="toggle">
            <input type="checkbox" checked={view === 'raw'} onChange={(e) => pickView((e.target as HTMLInputElement).checked ? 'raw' : 'activity')} /> Show raw activity
          </label>
        )}
      </div>
      <div class="convo" aria-live="polite">
        {messages.length === 0 && <div class="placeholder">{empty}</div>}
        {view === 'raw'
          ? groupSetupLogs(messages).map((g) =>
              Array.isArray(g) ? (
                <SetupLog key={`setup-${g[0]!.id}`} items={g} />
              ) : (
                <Fragment key={g.id}>
                  <Message m={g} undone={!!undone && g.turnId !== null && undone.has(g.turnId)} onRetry={retryFor?.(g)} />
                  {g.kind === 'tool_result' && (g.content as { images?: string[] } | null)?.images?.length ? <Shots pid={pid} name={(g.content as { name: string }).name} files={(g.content as { images: string[] }).images} /> : null}
                </Fragment>
              ),
            )
          : built.rows.map((r) =>
              r.kind === 'msg' ? (
                <Message key={r.m.id} m={r.m} undone={!!undone && r.m.turnId !== null && undone.has(r.m.turnId)} onRetry={retryFor?.(r.m)} />
              ) : r.kind === 'milestone' ? (
                <div key={r.id} class="msg milestone" title={r.text}>
                  {r.text}
                </div>
              ) : r.kind === 'shots' ? (
                <Shots key={`shots-${r.id}`} pid={pid} name={r.name} files={r.files} />
              ) : view === 'dialogue' ? null : r.kind === 'setup' ? (
                <SetupLog key={`setup-${r.id}`} items={r.items} />
              ) : r.kind === 'explore' ? (
                <ExploreRow key={r.id} calls={r.calls} />
              ) : (
                <ActionRow key={r.id} name={r.name} target={r.target} ok={r.ok} summary={r.summary} />
              ),
            )}
        <div ref={endRef} />
      </div>
      {canReply && (
        <form
          class="reply"
          onSubmit={(e) => {
            e.preventDefault();
            const text = reply.trim();
            if (!text) return;
            setBusy(true);
            send(text)
              .then((r) => {
                setReply('');
                toast(r.delivery === 'delivered' ? 'Delivered to the agent' : 'Queued for the agent');
              })
              .catch((err) => toast(errMsg(err), true))
              .finally(() => setBusy(false));
          }}
        >
          <label class="sr-only" for={id}>
            Reply to the agent
          </label>
          <textarea
            id={id}
            placeholder={running ? 'Type to the agent while it works…' : 'Reply or ask for more…'}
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
  );
}

/**
 * Question cards (brief §9, R5-5): the open round's questions with option buttons and a free-text
 * answer; "Send answers" is enabled when every question is answered and the session is idle.
 */
export function QuestionCards({
  pid,
  entityId,
  questions,
  running,
  toast,
}: {
  pid: string;
  entityId: string;
  questions: QuestionView[];
  running: boolean;
  toast: Toast;
}) {
  const round = Math.min(...questions.map((q) => q.round));
  const batch = questions.filter((q) => q.round === round).sort((a, b) => a.idx - b.idx);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => setAnswers({}), [entityId, round]);
  const complete = batch.every((q) => (answers[q.id] ?? '').trim());
  const set = (id: number, v: string) => setAnswers((a) => ({ ...a, [id]: v }));
  return (
    <section class="section questions" aria-label={`Questions, round ${round}`}>
      <h3>
        {batch.length} question{batch.length === 1 ? '' : 's'} for you · Round {round}
      </h3>
      {batch.map((q, i) => {
        const v = answers[q.id] ?? '';
        const picked = q.options?.includes(v) ? v : null;
        return (
          <div class="question-card" key={q.id}>
            <p class="question-text">
              <span class="mono">{i + 1}.</span> {q.text}
            </p>
            {q.options && q.options.length > 0 && (
              <div class="question-options" role="group" aria-label={`Options for question ${i + 1}`}>
                {q.options.map((o) => (
                  <button key={o} type="button" class={`btn option${picked === o ? ' picked' : ''}`} aria-pressed={picked === o} onClick={() => set(q.id, o)}>
                    {o}
                  </button>
                ))}
              </div>
            )}
            <label class="sr-only" for={`answer-${q.id}`}>
              Answer to question {i + 1}
            </label>
            <input
              id={`answer-${q.id}`}
              placeholder={q.options?.length ? 'Or type your own answer…' : 'Your answer…'}
              value={picked ? '' : v}
              onInput={(e) => set(q.id, (e.target as HTMLInputElement).value)}
            />
          </div>
        );
      })}
      <div class="actions">
        <button
          class="btn primary"
          disabled={busy || !complete || running}
          title={running ? 'The agent is still working; answer when its turn ends.' : complete ? '' : 'Answer every question first.'}
          onClick={() => {
            setBusy(true);
            api
              .submitAnswers(
                pid,
                entityId,
                batch.map((q) => ({ id: q.id, answer: answers[q.id]!.trim() })),
              )
              .then(() => {
                setAnswers({});
                toast('Answers sent');
              })
              .catch((e) => toast(errMsg(e), true))
              .finally(() => setBusy(false));
          }}
        >
          Send answers
        </button>
        {running && <span class="hint">The agent is still finishing its turn…</span>}
      </div>
    </section>
  );
}

/** Confidence meter with the threshold marked (§5). */
function ConfidenceMeter({ value, threshold }: { value: number | null; threshold: number }) {
  const v = value ?? 0;
  return (
    <div class="confidence">
      <div class="meter" role="meter" aria-label="Clarifier confidence" aria-valuemin={0} aria-valuemax={100} aria-valuenow={v}>
        <div class="meter-fill" style={{ width: `${v}%` }} />
        <div class="meter-mark" style={{ left: `${threshold}%` }} title={`Threshold ${threshold}%`} />
      </div>
      <span class="hint">{value === null ? `Not rated yet · needs ${threshold}%` : `${value}% sure · needs ${threshold}%`}</span>
    </div>
  );
}

/** Which request session should run now (mirrors Orchestrator.requestRoleFor). */
export function requestRole(r: RequestView, threshold: number): 'clarifier' | 'planner' | null {
  if (r.status === 'clarifying') return r.clarification_skipped || (r.confidence ?? -1) >= threshold ? 'planner' : 'clarifier';
  if (r.status === 'intake' && r.clarification_skipped) return 'planner';
  return null;
}

export const UNDO_WARNING =
  'Undo the last turn? The worktree is reset to before that turn and the agent continues from the end of the previous turn.\n\n' +
  'Anything the agent did outside its worktree (installed packages, files elsewhere, network calls) is not undone. ' +
  'Specboard side effects (proposals, todos, plan text, status) are not undone either.';

/** Consecutive setup_log messages form one collapsed block (§7). */
export function groupSetupLogs(ms: MessageView[]): (MessageView | MessageView[])[] {
  const out: (MessageView | MessageView[])[] = [];
  for (const m of ms) {
    const last = out[out.length - 1];
    if (m.kind === 'setup_log') {
      if (Array.isArray(last)) last.push(m);
      else out.push([m]);
    } else out.push(m);
  }
  return out;
}

/** M14 (§3.2, R14-11): Retry on the escalated tier, without escalating, or on Sonnet. */
export interface RetryOpts {
  escalate?: boolean;
  sonnet?: boolean;
}

function retryAction(m: MessageView, status: string, fn: (kind: 'setup' | 'session', o?: RetryOpts) => void): ((o?: RetryOpts) => void) | undefined {
  const retry = (m.content as { retry?: string } | null)?.retry;
  if (m.kind !== 'error' || (retry !== 'setup' && retry !== 'session')) return undefined;
  if (!['planning', 'in_progress', 'ai_review_plan', 'ai_review_changes'].includes(status)) return undefined;
  return (o?: RetryOpts) => fn(retry, o);
}

function SetupLog({ items }: { items: MessageView[] }) {
  const lines = items.flatMap((m) => String((m.content as { text?: string } | null)?.text ?? '').split('\n'));
  return (
    <details class="msg setup-log">
      <summary>Setup output ({lines.length} line{lines.length === 1 ? '' : 's'})</summary>
      <pre class="mono">{lines.join('\n')}</pre>
    </details>
  );
}

/** Images an agent's tool returned (screenshots), as thumbnails that open full size. */
export function Shots({ pid, name, files }: { pid: string; name: string; files: string[] }) {
  return (
    <div class="msg shots" aria-label={`Images from ${name}`}>
      {files.map((f) => {
        const url = api.shotUrl(pid, f);
        return (
          <a key={f} href={url} target="_blank" rel="noopener noreferrer" title={`${name}: ${f} (opens full size)`}>
            <img src={url} alt={`Image from ${name}`} loading="lazy" />
          </a>
        );
      })}
    </div>
  );
}

function Message({ m, undone = false, onRetry }: { m: MessageView; undone?: boolean; onRetry?: (o?: RetryOpts) => void }) {
  const c = (m.content ?? {}) as { text?: string; name?: string; input?: Record<string, unknown>; ok?: boolean; summary?: string | null; retry?: string; warning?: boolean; escalateTo?: string; retryOnSonnet?: boolean };
  const time = new Date(m.createdAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const dim = undone ? ' undone' : '';
  const chip = undone ? <span class="chip undone">undone</span> : null;
  if (m.kind === 'tool') {
    const target = c.input ? String(c.input.file_path ?? c.input.path ?? c.input.command ?? c.input.pattern ?? '') : '';
    return (
      <div class={`msg tool${dim}`}>
        <Icon icon={Wrench} size={14} />
        <span class="tool-name">{c.name}</span> <span class="tool-target">{target}</span> {chip}
      </div>
    );
  }
  if (m.kind === 'tool_result')
    return (
      <div class={`msg tool${dim}${c.ok ? '' : ' failed'}`}>
        <Icon icon={c.ok ? CircleCheck : CircleAlert} size={14} />
        <span class="sr-only">{c.ok ? 'Succeeded:' : 'Failed:'}</span>
        <span class="tool-name">{c.name}</span>
        {c.summary ? ` — ${c.summary}` : ''} {chip}
      </div>
    );
  if (m.kind === 'status' && (m.content as { boundary?: unknown } | null)?.boundary)
    return (
      <div class="msg boundary" role="separator">
        <span>{c.text}</span>
      </div>
    );
  if (m.kind === 'status') return <div class={`msg status${c.warning ? ' warn' : ''}${dim}`}>{c.text}</div>;
  if (m.kind === 'review' && (m.content as { stage?: string } | null)?.stage === 'request_plan') {
    // M12: an independent review of the request plan
    const r = m.content as { round?: number; rounds?: number; verdict?: string; summary?: string; findings?: { severity: string; area?: string; target?: string; text: string }[] };
    return (
      <div class={`msg status plan-review${dim}`}>
        Plan review {r.round}/{r.rounds}:{' '}
        <span class={`chip ${r.verdict === 'approve' ? 'chip-approve' : 'chip-changes'}`}>{r.verdict === 'approve' ? 'Approved' : 'Changes requested'}</span> {r.summary}
        {r.findings?.length ? (
          <ul class="findings">
            {r.findings.map((f, i) => (
              <li key={i}>
                <span class={`sev sev-${f.severity}`}>{f.severity}</span> {f.area ? <span class="hint">{f.area}</span> : null} {f.target ? <code>{f.target}</code> : null} {f.text}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }
  if (m.kind === 'review') {
    const r = m.content as { stage?: string; round?: number; rounds?: number; verdict?: string; summary?: string };
    return (
      <div class={`msg status${dim}`}>
        AI review ({r.stage}) round {r.round}/{r.rounds}:{' '}
        <span class={`chip ${r.verdict === 'approve' ? 'chip-approve' : 'chip-changes'}`}>{r.verdict === 'approve' ? 'Approved' : 'Changes requested'}</span> {r.summary}
      </div>
    );
  }
  if (m.kind === 'question') {
    const q = m.content as { round?: number; questions?: { id: number; text: string; options: string[] | null }[] };
    return (
      <div class={`msg question${dim}`}>
        <div class="msg-meta">
          <span>Claude asks · round {q.round ?? '?'}</span>
          <span>{time}</span>
        </div>
        <ol>
          {(q.questions ?? []).map((x) => (
            <li key={x.id}>
              {x.text}
              {x.options?.length ? <span class="hint"> ({x.options.join(' / ')})</span> : null}
            </li>
          ))}
        </ol>
      </div>
    );
  }
  const cls = m.kind === 'error' ? 'error' : m.kind === 'plan' ? 'plan' : m.role === 'user' ? 'user' : '';
  return (
    <div class={`msg ${cls}${dim}`}>
      <div class="msg-meta">
        <span>{m.kind === 'answer' ? 'Your answers' : m.role === 'user' ? 'You' : m.kind === 'plan' ? 'Plan' : m.role === 'system' ? 'Specboard' : 'Claude'}</span>
        <span>{time}</span>
        {m.delivery && <span class={`chip ${m.delivery}`}>{m.delivery}</span>}
        {chip}
      </div>
      {m.kind === 'plan' ? <Markdown text={c.text ?? ''} /> : <LongText text={String(c.text ?? '')} lines={m.role === 'assistant' ? 12 : 1e9}>{(t) => <div style={{ whiteSpace: 'pre-wrap' }}>{t}</div>}</LongText>}
      {onRetry && c.escalateTo && (
        <div class="actions">
          <button class="btn" onClick={() => onRetry({ escalate: true })}>
            Retry on {tierName(c.escalateTo)}
          </button>
          <button class="btn" onClick={() => onRetry({ escalate: false })}>
            Retry without escalating
          </button>
        </div>
      )}
      {onRetry && !c.escalateTo && (
        <div class="actions">
          {c.retryOnSonnet && (
            <button class="btn" onClick={() => onRetry({ sonnet: true, escalate: false })}>
              Retry on Sonnet
            </button>
          )}
          <button class="btn" onClick={() => onRetry()}>
            {c.retry === 'setup'
              ? 'Retry setup'
              : c.retry === 'planning'
                ? 'Retry planning'
                : c.retry === 'plan_review'
                  ? 'Retry plan review'
                  : c.retry === 'plan_revision'
                    ? 'Retry review'
                    : c.retry === 'request'
                      ? 'Retry'
                      : 'Restart session'}
          </button>
        </div>
      )}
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
      <table class="turns-table" aria-label="Turns">
        <thead>
          <tr>
            <th>Turn</th>
            <th>Model</th>
            <th>Status</th>
            <th>Tokens in / out</th>
            <th>Cost</th>
          </tr>
        </thead>
        <tbody>
          {turns.map((t, i) => (
            <tr key={t.id}>
              <td>{i + 1}</td>
              <td class="mono">{t.model ?? '—'}</td>
              <td>{t.status}</td>
              <td>
                {t.inputTokens.toLocaleString()} / {t.outputTokens.toLocaleString()}
              </td>
              <td>{t.costUsd === null ? '—' : `$${t.costUsd.toFixed(3)}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <span class="hint">Cost is the SDK's estimate. Per-request and per-project roll-ups are in the Usage view.</span>
    </div>
  );
}

/** M14: "Haiku" / "Sonnet" / "Opus" for a tier ('' for none). */
export function tierName(t: string | null | undefined): string {
  return t ? t[0]!.toUpperCase() + t.slice(1) : '';
}

/** M14 (§14): a tier chip ("Sonnet", "Opus ↑2"); the reason / source is the tooltip. */
export function TierChip({ tier, level = 0, title, capped = false }: { tier: string | null; level?: number; title?: string; capped?: boolean }) {
  if (!tier) return null;
  return (
    <span class={`chip tier tier-${tier}`} title={title}>
      {tierName(tier)}
      {level > 0 ? ` ↑${level}` : ''}
      {capped ? ' · capped' : ''}
    </span>
  );
}

/** M14 (§2.4): change a task's tier (Inherit / Haiku / Sonnet / Opus); resets escalation. */
export function TierSelect({ pid, task, run, label = 'Model' }: { pid: string; task: TaskView; run: (fn: () => Promise<unknown>, ok?: string) => Promise<void>; label?: string }) {
  const open = task.status !== 'done' && task.status !== 'abandoned';
  return (
    <select
      class="btn tier-select"
      aria-label={`${label} model for ${task.id}`}
      disabled={!open}
      value={task.model ?? ''}
      onChange={(e) => {
        const v = (e.target as HTMLSelectElement).value;
        void run(() => api.setTaskModel(pid, task.id, (v || null) as 'haiku' | 'sonnet' | 'opus' | null), v ? `${task.id} now runs on ${tierName(v)}` : `${task.id} inherits its model`);
      }}
    >
      <option value="">Inherit</option>
      <option value="haiku">Haiku</option>
      <option value="sonnet">Sonnet</option>
      <option value="opus">Opus</option>
    </select>
  );
}

/** M14 (§14): the effective model of a task's next launch, with Reset model after an escalation. */
export function ModelLine({ pid, task, busy, run }: { pid: string; task: TaskView; busy: boolean; run: (fn: () => Promise<unknown>, ok?: string) => Promise<void> }) {
  const em = task.effectiveModel;
  if (!em) return null;
  const src = em.source === 'task' ? `task tier (${task.model_set_by ?? 'set'})` : em.source.replace(/_/g, ' ');
  const tip = [task.model_reason, `decided by: ${src}`, em.pending ? 'escalation applies at the next launch' : '', em.clamped && em.requestedTier ? `${tierName(em.requestedTier)} requested, capped at ${tierName(em.tier)}` : ''].filter(Boolean).join(' · ');
  return (
    <div class="model-line" aria-label="Model">
      <span class="hint">Model</span>
      {em.tier ? <TierChip tier={em.tier} level={em.level} title={tip} capped={em.clamped} /> : <span class="chip" title={tip}>Claude Code default</span>}
      {em.id && <span class="mono hint">{em.id}</span>}
      {em.level > 0 && (
        <button class="btn small" disabled={busy} onClick={() => void run(() => api.resetEscalation(pid, task.id), 'Model reset')}>
          Reset model
        </button>
      )}
      {task.limitWaiting && <span class="chip wait">Paused · usage limit</span>}
    </div>
  );
}

// ------------------------------------------------------------------ request

export function RequestDetail({
  pid,
  request,
  snap,
  liveMessages = [],
  reconnect = 0,
  onClose,
  onSelectTask,
  onOpenProposal,
  onOpenSpec,
  toast,
}: {
  pid: string;
  request: RequestView;
  snap: BoardSnapshot;
  liveMessages?: MessageView[];
  reconnect?: number;
  onClose: () => void;
  onSelectTask: (id: string) => void;
  onOpenProposal: (id: string) => void;
  /** M15: the plan header's spec links */
  onOpenSpec?: (path: string, section: string | null) => void;
  toast: Toast;
}) {
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [skipping, setSkipping] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; title: string; description: string } | null>(null);
  const questions = snap.questions.filter((q) => q.entityId === request.id);
  const [tab, setTab] = useState<'overview' | 'conversation'>(request.session ? 'conversation' : 'overview');
  useEffect(() => setTab(request.session ? 'conversation' : 'overview'), [request.id]);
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
  const threshold = snap.config.confidence_threshold ?? 90;
  const open = request.status !== 'done' && request.status !== 'cancelled';
  const canActivate = request.status === 'intake' || request.status === 'clarifying';
  const role = requestRole(request, threshold);
  const active = request.running || request.queuePosition !== null;
  const errored = request.needsYou === 'error' || (!!request.session && ['interrupted', 'error'].includes(request.session.status));
  // M12 (R12-7, R12-11): the plan review of this round
  const ps = request.planState ?? null;
  const reviewStuck = !active && ps?.state === 'reviewing' && request.needsYou === 'error';
  const revisionStuck = !active && ps?.state === 'revising' && request.needsYou === 'error';
  const planningFailed = !ps && !active && role === 'planner' && request.session?.role === 'planner' && request.session.round === request.round && request.needsYou === 'error';
  const canRetry = !active && role !== null && questions.length === 0 && errored && ps?.state !== 'reviewing';
  const retryPlanReview = () => run(() => api.retryPlanReview(pid, request.id), 'Plan review restarted');
  const skipPlanReview = async () => {
    const ok = await askConfirm({
      title: 'Skip the plan review?',
      message: 'The plan goes to you as it is now, without an independent review. The conversation logs that you skipped it.',
      confirmLabel: 'Skip plan review',
    });
    if (ok) void run(() => api.skipPlanReview(pid, request.id), 'Plan review skipped; the plan is proposed');
  };
  const proposeLastPlan = async () => {
    const ok = await askConfirm({
      title: 'Propose the current plan?',
      message: "The plan goes to you as it is now, including any changes the unfinished revision already made. The reviewer's open findings are shown with it.",
      confirmLabel: 'Propose current plan',
    });
    if (ok) void run(() => api.proposeLastPlan(pid, request.id), 'The plan is proposed');
  };
  const canSkip = canActivate && !request.clarification_skipped && role !== 'planner';
  const retry = () => run(() => api.retryRequest(pid, request.id), role === 'planner' ? 'Planning restarted' : 'Clarifier restarted');

  return (
    <aside class="dock" aria-label={`Request ${request.id}`}>
      <div class="dock-top">
        <span class={`tag${request.needsYou || request.status === 'proposed' ? ' wait' : request.running ? ' live' : ''}`}>
          {request.id} · {STATUS_LABEL[request.status]}
        </span>
        <div class="grow" />
        <button class="icon-btn" aria-label="Close panel" title="Close panel" onClick={onClose}>
          <Icon icon={X} />
        </button>
      </div>
      <span class="dock-sub">
        {request.progress.total ? `${request.progress.done} of ${request.progress.total} tasks done` : 'No tasks yet'}
        {request.session ? ` · ${request.session.role} · round ${request.session.round + 1}` : ''}
        {request.queuePosition ? ` · queued #${request.queuePosition}` : ''}
      </span>
      <h2>{request.title}</h2>
      {request.statusLine && <p>{request.statusLine}</p>}
      <RequestNextStep pid={pid} request={request} snap={snap} run={run} retry={() => void retry()} onOpenProposal={onOpenProposal} toast={toast} />
      {(request.status === 'clarifying' || request.confidence !== null) && open && <ConfidenceMeter value={request.confidence} threshold={threshold} />}

      {planningFailed && (
        <div class="banner" role="alert">
          Planning failed: the planner ended without submitting a plan.{' '}
          <button class="btn" disabled={busy} onClick={() => void retry()}>
            Retry planning
          </button>
        </div>
      )}

      {ps && (
        <div class={`banner${request.needsYou === 'error' ? '' : ' info'}`} role={request.needsYou === 'error' ? 'alert' : 'status'}>
          {ps.state === 'reviewing'
            ? reviewStuck
              ? `The plan review (round ${ps.review}/${ps.rounds}) stopped without a verdict.`
              : `Reviewing the plan · round ${ps.review}/${ps.rounds}: an independent agent checks it before you see it.`
            : revisionStuck
              ? 'The planner did not finish revising the plan.'
              : `Revising the plan: review ${ps.review}/${ps.rounds} requested changes.`}{' '}
          {reviewStuck && (
            <button class="btn" disabled={busy} onClick={() => void retryPlanReview()}>
              Retry plan review
            </button>
          )}
          {revisionStuck && (
            <button class="btn" disabled={busy} onClick={() => void proposeLastPlan()}>
              Propose current plan
            </button>
          )}
          {revisionStuck && <span class="hint"> The current plan may include part of the unfinished revision.</span>}
          {revisionStuck && (
            <button class="btn" disabled={busy} onClick={() => void retryPlanReview()}>
              Retry review
            </button>
          )}
          {ps.state === 'reviewing' && (
            <button class="btn" disabled={busy} onClick={() => void skipPlanReview()}>
              Skip plan review
            </button>
          )}
        </div>
      )}

      <div class="actions">
        {request.status === 'intake' && !request.clarification_skipped && (
          <button class="btn primary" disabled={busy || active} onClick={() => run(() => api.requestEvent(pid, request.id, { type: 'start_clarifying' }), 'Clarifying started')}>
            Start clarifying
          </button>
        )}
        {canSkip && skipping === null && (
          <button class="btn" disabled={busy} onClick={() => setSkipping('')}>
            Skip clarification…
          </button>
        )}
        {request.running && (
          <button class="btn" disabled={busy} onClick={() => run(() => api.stopRequest(pid, request.id), `${request.id} stopped`)}>
            Stop
          </button>
        )}
        {canRetry && !planningFailed && (
          <button class="btn" disabled={busy} onClick={() => void retry()}>
            {ps?.state === 'revising' ? 'Retry revision' : role === 'planner' ? 'Retry planning' : 'Retry'}
          </button>
        )}
        {canActivate && (
          <button class="btn" disabled={busy} onClick={() => setAdding(true)}>
            Add tasks directly…
          </button>
        )}
        {(request.status === 'active' || request.status === 'verifying') && (
          <button class="btn" disabled={busy} onClick={() => setAdding(true)}>
            <Icon icon={Plus} />
            Add task
          </button>
        )}
        {open && (
          <button
            class="btn danger"
            disabled={busy}
            onClick={async () => {
              const ok = await askConfirm({
                title: `Cancel ${request.id}?`,
                message: 'Its open tasks are stopped and abandoned, and drafts are deleted.',
                confirmLabel: 'Cancel request',
                cancelLabel: 'Keep it',
                destructive: true,
              });
              if (ok) void run(() => api.requestEvent(pid, request.id, { type: 'cancel' }), `${request.id} cancelled`);
            }}
          >
            Cancel request
          </button>
        )}
      </div>

      {skipping !== null && (
        <form
          class="section"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api.requestEvent(pid, request.id, { type: 'skip_clarification', reason: skipping.trim() }), 'Clarification skipped; planning next').then(() => setSkipping(null));
          }}
        >
          <label for="skip-reason">Why can this request skip clarification?</label>
          <textarea id="skip-reason" value={skipping} onInput={(e) => setSkipping((e.target as HTMLTextAreaElement).value)} />
          <div class="actions">
            <button class="btn primary" type="submit" disabled={busy || !skipping.trim()}>
              Skip and plan
            </button>
            <button class="btn" type="button" onClick={() => setSkipping(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {adding && (
        <AddTaskForm
          busy={busy}
          config={snap.config}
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

      {questions.length > 0 && request.needsYou !== 'question' && <QuestionCards pid={pid} entityId={request.id} questions={questions} running={active} toast={toast} />}

      <div class="tabs" role="tablist">
        {(['overview', 'conversation'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} class={`tab${tab === t ? ' active' : ''}`} onClick={() => setTab(t)}>
            <Icon icon={TAB_ICON[t]} />
            {t === 'overview' ? 'Overview' : 'Conversation'}
            {t === 'conversation' && request.running && <>
                <span class="tab-dot live" aria-hidden="true" />
                <span class="sr-only">(running)</span>
              </>}
          </button>
        ))}
      </div>

      {tab === 'conversation' && importedDemo(snap, request.created) && !request.session && (
        <Banner tone="info" role="note" class="imported-note" label="Imported demo">
          {IMPORTED_DEMO_NOTICE}
        </Banner>
      )}
      {tab === 'conversation' && (
        <Conversation
          pid={pid}
          entityId={request.id}
          liveMessages={liveMessages}
          reconnect={reconnect}
          running={request.running}
          canReply={role !== null}
          empty={request.status === 'intake' ? 'No conversation yet. Start clarifying to run the clarifier.' : 'No agent conversation for this request.'}
          retryFor={(m) => {
            const kind = (m.content as { retry?: string } | null)?.retry;
            if (m.kind === 'error' && kind === 'plan_review' && reviewStuck) return () => void retryPlanReview();
            if (m.kind === 'error' && kind === 'plan_revision' && revisionStuck) return () => void retryPlanReview();
            if (m.kind !== 'error' || (kind !== 'request' && kind !== 'planning') || !canRetry) return undefined;
            return () => void retry();
          }}
          root={snap.project.root}
          send={(text) => api.requestMessage(pid, request.id, text)}
          toast={toast}
        />
      )}

      {tab === 'overview' && (
        <>
          {importedDemo(snap, request.created) && !request.session && (
            <Banner tone="info" role="note" class="imported-note" label="Imported demo">
              {IMPORTED_DEMO_NOTICE}
            </Banner>
          )}
          <Section kind="usage" summary="Usage">
            <RequestUsageLine pid={pid} requestId={request.id} refreshKey={requestUsageKey(request, tasks, reconnect)} />
          </Section>
          {(request.status === 'verifying' || request.verificationRun || request.verification) && (
            <VerificationSection pid={pid} request={request} refreshKey={`${request.updated}:${request.statusLine ?? ''}:${request.needsYou ?? ''}:${reconnect}`} toast={toast} />
          )}
          {request.status === 'proposed' && proposal && (
            <div class="section">
              <h3>Proposal {proposal.id}</h3>
              <p>{proposal.files === 0 ? `No spec changes. ${proposal.summary}` : proposal.summary}</p>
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

          {/* M15 (§6, R15-11): the structured plan lives here, not in the proposal dock */}
          <PlanHeaderSection request={request} onOpenTask={onSelectTask} onOpenSpec={onOpenSpec} />
          <PlanChecksSection request={request} />
          <FileMapSection request={request} onOpenTask={onSelectTask} />
          {tasks.length > 0 && (
            <div class="section">
              <h3>{drafts.length === tasks.length ? `Draft tasks (${drafts.length})` : 'Tasks'}</h3>
              {drafts.length > 0 && <p class="hint models-summary">{modelsSummary(drafts)}</p>}
              {tasks.map((t) =>
                editing?.id === t.id ? (
                  <form
                    key={t.id}
                    class="section"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void run(() => api.patchTask(pid, t.id, { title: editing.title, description: editing.description }), `${t.id} saved`).then(() => setEditing(null));
                    }}
                  >
                    <label class="sr-only" for="edit-title">
                      Title
                    </label>
                    <input id="edit-title" value={editing.title} onInput={(e) => setEditing({ ...editing, title: (e.target as HTMLInputElement).value })} />
                    <label class="sr-only" for="edit-desc">
                      Description
                    </label>
                    <textarea id="edit-desc" value={editing.description} onInput={(e) => setEditing({ ...editing, description: (e.target as HTMLTextAreaElement).value })} />
                    <div class="actions">
                      <button class="btn primary" type="submit" disabled={busy || !editing.title.trim()}>
                        Save
                      </button>
                      <button class="btn" type="button" onClick={() => setEditing(null)}>
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : (
                  <div key={t.id} class={`task-row${hasStructure(t) ? ' has-structure' : ''}`}>
                    <button class={`card ${t.status === 'done' ? 'rail-done done' : t.needsYou === 'error' ? 'rail-red' : t.needsYou ? 'rail-amber' : ''}`} onClick={() => onSelectTask(t.id)}>
                      <span class="card-id">
                        {t.id} · {STATUS_LABEL[t.status]}
                        {t.depends_on.length ? ` · after ${t.depends_on.join(', ')}` : ''}
                      </span>
                      <span class="card-title">{t.title}</span>
                    </button>
                    {t.status === 'draft' && (
                      <>
                        <TierChip tier={t.model ?? null} title={t.model_reason ?? undefined} capped={t.effectiveModel?.clamped} />
                        <TierSelect pid={pid} task={t} run={run} />
                        <button
                          class="icon-btn"
                          title={`Edit draft ${t.id}`}
                          aria-label={`Edit draft ${t.id}`}
                          disabled={busy}
                          onClick={() => setEditing({ id: t.id, title: t.title, description: section(t.sections, 'Description') })}
                        >
                          <Icon icon={Pencil} />
                        </button>
                        <button
                          class="icon-btn danger"
                          title={`Delete draft ${t.id}`}
                          aria-label={`Delete draft ${t.id}`}
                          disabled={busy}
                          onClick={async () => {
                            if (await askConfirm({ title: `Delete draft ${t.id}?`, message: t.title, confirmLabel: 'Delete draft', destructive: true })) void run(() => api.deleteTask(pid, t.id), `${t.id} deleted`);
                          }}
                        >
                          <Icon icon={Trash2} />
                        </button>
                      </>
                    )}
                    <TaskStructureRow task={t} onOpenTask={onSelectTask} />
                  </div>
                ),
              )}
            </div>
          )}

          {request.sections
            .filter((s) => s.content.trim())
            // M15: a structured Plan renders above (plan_header); an old prose Plan stays markdown
            .filter((s) => !(s.heading === 'Plan' && request.planHeader))
            .map((s) => (
              <Section key={s.heading} kind={`req_${s.heading.toLowerCase().replace(/\s+/g, '_')}`} summary={s.heading}>
                {s.heading === 'Clarification log' ? <ClarificationLog text={s.content} /> : <Markdown text={s.content} />}
              </Section>
            ))}
        </>
      )}
    </aside>
  );
}

/** The Clarification log with a visible boundary before every round and rejection (R5-15). */
function ClarificationLog({ text }: { text: string }) {
  const blocks: string[] = [];
  for (const line of text.split('\n')) {
    if (/^- (Round \d+|\d{4}-\d{2}-\d{2} — Rejected:)/.test(line) || !blocks.length) blocks.push(line);
    else blocks[blocks.length - 1] += `\n${line}`;
  }
  return (
    <div class="clarification-log">
      {blocks.map((b, i) => (
        <div key={i} class={`log-round${/Rejected:/.test(b.split('\n')[0]!) ? ' rejected' : ''}`}>
          <Markdown text={b} />
        </div>
      ))}
    </div>
  );
}

function AddTaskForm({
  busy,
  config,
  onSubmit,
  onCancel,
}: {
  busy: boolean;
  /** M12 (R12-9): prefill from the project config */
  config?: BoardSnapshot['config'];
  onSubmit: (t: { title: string; description: string; planFirst: boolean; startNow: boolean; model: 'haiku' | 'sonnet' | 'opus' | null }) => void;
  onCancel: () => void;
}) {
  const d0 = dialogDefaults(config);
  const [model, setModel] = useState<'' | 'haiku' | 'sonnet' | 'opus'>('');
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [planFirst, setPlanFirst] = useState(d0.planFirst);
  const [startNow, setStartNow] = useState(false);
  return (
    <form
      class="section"
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim()) onSubmit({ title, description: desc, planFirst, startNow, model: model || null });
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
      <label class="field">
        <span>Model</span>
        <select class="btn" aria-label="Model" value={model} onChange={(e) => setModel((e.target as HTMLSelectElement).value as '' | 'haiku' | 'sonnet' | 'opus')}>
          <option value="">Inherit</option>
          <option value="haiku">Haiku</option>
          <option value="sonnet">Sonnet</option>
          <option value="opus">Opus</option>
        </select>
      </label>
      {d0.taskPlanReview && planFirst && <span class="hint">Its plan gets an AI plan review (project setting).</span>}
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

/**
 * What changes when a turn of the request or of one of its tasks ends: the request file, its
 * session (clarifier/planner turn end → status/round/running), and each task's status/running.
 */
export function requestUsageKey(request: RequestView, tasks: TaskView[], reconnect: number): string {
  const sess = request.session ? `${request.session.role}/${request.session.round}/${request.session.status}` : '-';
  return [request.updated, request.running, sess, request.needsYou ?? '-', reconnect, ...tasks.map((t) => `${t.id}:${t.updated}:${t.status}:${t.running}`)].join('|');
}

/**
 * M8 (C3): the request detail's usage line — the request's own clarifier/planner sessions plus
 * its tasks' turns (GET /requests/:rid/usage).
 */
export function RequestUsageLine({ pid, requestId, refreshKey }: { pid: string; requestId: string; refreshKey: string }) {
  const [line, setLine] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .requestUsage(pid, requestId)
      .then((u) => {
        if (!live) return;
        const r = u.totals;
        // M12 (R12-10): plan review rounds roll up into the request's usage
        const pr = u.planReview;
        const review = pr && pr.reviews ? ` · ${pr.reviews} plan review${pr.reviews === 1 ? '' : 's'} ($${pr.costUsd.toFixed(2)})` : '';
        const vf = u.verification;
        const verify = vf && vf.turns ? ` · verification $${vf.costUsd.toFixed(2)}` : '';
        setLine(r.turns ? `Usage: ${(r.inputTokens + r.outputTokens).toLocaleString()} tokens · $${r.costUsd.toFixed(2)} est. · ${r.turns} turn${r.turns === 1 ? '' : 's'}${review}${verify}` : 'Usage: no turns yet');
      })
      .catch(() => live && setLine(null));
    return () => {
      live = false;
    };
  }, [pid, requestId, refreshKey]);
  return line ? <p class="hint usage-line">{line}</p> : null;
}

/** M14 (§14): "Models: 2 × Haiku · 3 × Sonnet · 1 × Opus" over draft tasks. */
export function modelsSummary(tasks: TaskView[]): string {
  const n = (t: string | null) => tasks.filter((x) => (x.model ?? null) === t).length;
  const parts = (['haiku', 'sonnet', 'opus'] as const).filter((t) => n(t)).map((t) => `${n(t)} × ${tierName(t)}`);
  if (n(null)) parts.push(`${n(null)} × inherit`);
  return `Models: ${parts.join(' · ')}`;
}

/** M14 (§5.3, §14): the request's verification runs — commands, criteria, follow-ups and actions. */
export function VerificationSection({ pid, request, refreshKey, toast }: { pid: string; request: RequestView; refreshKey: string; toast: Toast }) {
  const [runs, setRuns] = useState<VerificationRow[] | null>(null);
  const [pick, setPick] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(request.status === 'verifying');
  useEffect(() => {
    let live = true;
    api
      .verification(pid, request.id)
      .then((v) => live && setRuns(v.runs))
      .catch(() => live && setRuns([]));
    return () => {
      live = false;
    };
  }, [pid, request.id, refreshKey]);
  const run = runs?.at(-1) ?? null;
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast(ok);
      setRuns((await api.verification(pid, request.id)).runs);
    } catch (e) {
      toast(errMsg(e), true);
    } finally {
      setBusy(false);
    }
  };
  const [reason, setReason] = useState<string | null>(null);
  const openRun = run && ['waiting_base', 'queued', 'preparing', 'testing', 'reviewing'].includes(run.state);
  const followups = run?.followups ?? [];
  return (
    <div class="section verification" aria-label="Verification">
      <h3>
        <button class="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          Verification{run ? ` · run ${run.run} · ${VERIFY_STATE[run.state] ?? run.state}` : ''}
        </button>
      </h3>
      {open && (
        <>
          {!run && <p class="hint">{request.status === 'verifying' ? 'Waiting for the first run…' : 'Not verified (this request finished before verification).'}</p>}
          {run && (
            <>
              <dl class="kv">
                <dt>Base commit</dt>
                <dd class="mono">{run.baseCommit ? run.baseCommit.slice(0, 10) : '—'}</dd>
                {run.summary && (
                  <>
                    <dt>Verdict</dt>
                    <dd>
                      {run.verdict === 'pass' ? 'Pass' : run.verdict === 'fail' ? 'Fail' : '—'} — {run.summary}
                    </dd>
                  </>
                )}
                {run.overrideReason && (
                  <>
                    <dt>Marked done</dt>
                    <dd>{run.overrideReason}</dd>
                  </>
                )}
                {run.error && (
                  <>
                    <dt>Error</dt>
                    <dd>{run.error}</dd>
                  </>
                )}
              </dl>
              <table class="verify-commands" aria-label="Test commands">
                <thead>
                  <tr>
                    <th>Command</th>
                    <th>Source</th>
                    <th>Exit</th>
                    <th>Duration</th>
                  </tr>
                </thead>
                <tbody>
                  {(run.results ?? []).map((r, i) => (
                    <tr key={i} class={r.timedOut || r.exit !== 0 ? 'failed' : ''}>
                      <td>
                        <details>
                          <summary class="mono">{r.cmd}</summary>
                          <pre class="mono output-tail">{r.outputTail || '(no output)'}</pre>
                        </details>
                      </td>
                      <td>{r.source === 'config' ? 'config' : 'detected (may be environment)'}</td>
                      <td>{r.timedOut ? 'timed out' : r.exit}</td>
                      <td>{Math.round(r.durationMs / 1000)} s</td>
                    </tr>
                  ))}
                  {!(run.results ?? []).length && (
                    <tr>
                      <td colSpan={4} class="hint">
                        No tests ran.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              {(run.criteria ?? []).length > 0 && (
                <table class="verify-criteria" aria-label="Acceptance criteria">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Criterion</th>
                      <th>Result</th>
                      <th>Evidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(run.criteria ?? []).map((c) => (
                      <tr key={c.index} class={c.status === 'not_met' ? 'failed' : ''}>
                        <td>{c.index}</td>
                        <td>{c.text}</td>
                        <td>{c.status === 'met' ? 'Met' : c.status === 'not_met' ? 'Not met' : 'Unverifiable'}</td>
                        <td>{c.evidence}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {followups.length > 0 && (
                <div class="followups">
                  <h4>Proposed follow-ups</h4>
                  {followups.map((f, i) => (
                    <label class="toggle followup" key={i}>
                      <input
                        type="checkbox"
                        aria-label={`Follow-up ${f.title}`}
                        disabled={!!f.created_task || busy}
                        checked={!!f.created_task || pick.has(i)}
                        onChange={(e) => {
                          const n = new Set(pick);
                          if ((e.target as HTMLInputElement).checked) n.add(i);
                          else n.delete(i);
                          setPick(n);
                        }}
                      />
                      <span>
                        <strong>{f.title}</strong> <TierChip tier={f.model} title={f.model_reason} />
                        {f.created_task ? <span class="chip">created {f.created_task}</span> : null}
                        <span class="hint"> {f.description}</span>
                      </span>
                    </label>
                  ))}
                  <div class="actions">
                    <button class="btn primary" disabled={busy || !pick.size} onClick={() => void act(() => api.createFollowups(pid, request.id, run.run, [...pick]).then(() => setPick(new Set())), 'Follow-up tasks created')}>
                      Create selected tasks
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
          {request.status === 'verifying' && (
            <div class="actions">
              <button class="btn" disabled={busy || !!openRun} onClick={() => void act(() => api.retryVerification(pid, request.id), 'Verification started')}>
                Re-run verification
              </button>
              <button class="btn" disabled={busy} onClick={() => setReason('')}>
                Mark done anyway…
              </button>
            </div>
          )}
          {reason !== null && (
            <form
              class="section"
              onSubmit={(e) => {
                e.preventDefault();
                void act(() => api.overrideVerification(pid, request.id, reason.trim()), `${request.id} marked done`).then(() => setReason(null));
              }}
            >
              <label for="override-reason">Why mark this request done without a passing verification?</label>
              <textarea id="override-reason" value={reason} onInput={(e) => setReason((e.target as HTMLTextAreaElement).value)} />
              <div class="actions">
                <button class="btn primary" type="submit" disabled={busy || !reason.trim()}>
                  Mark done
                </button>
                <button class="btn" type="button" onClick={() => setReason(null)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  );
}

const VERIFY_STATE: Record<string, string> = {
  waiting_base: 'waiting for you to pull',
  queued: 'queued',
  preparing: 'preparing',
  testing: 'running tests',
  reviewing: 'verifier checking',
  passed: 'passed',
  failed: 'failed',
  error: 'error',
  superseded: 'superseded',
  overridden: 'marked done',
};
