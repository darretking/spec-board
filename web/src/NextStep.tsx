// M14 Addendum E: "Your next step" first. A card above the tabs of every request and task panel
// holds the action itself (E-1); J / Shift+J focus it (E-2). E-6: every section below it is a
// remembered <details> (per section kind, per browser).
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ChevronRight } from 'lucide-preact';
import { api, type BoardSnapshot, type MessageView, type RequestView, type TaskView, type VerificationRow } from './api';
import { Icon } from './Icon';
import { QuestionCards, type RetryOpts } from './Dock';
import { planSummaryLine, taskPlanSummary } from './PlanViews';

type Run = (fn: () => Promise<unknown>, ok?: string) => Promise<void>;

/** E-6: remembered open/closed state per section kind (localStorage, try/catch). */
export function sectionOpen(kind: string, dflt: boolean): boolean {
  try {
    const v = localStorage.getItem(`sb.section.${kind}`);
    return v === null ? dflt : v === '1';
  } catch {
    return dflt;
  }
}
function rememberSection(kind: string, open: boolean): void {
  try {
    localStorage.setItem(`sb.section.${kind}`, open ? '1' : '0');
  } catch {
    /* per session only */
  }
}

/** E-6: every section starts closed; a section the user opens or closes is remembered per browser. */
export const SECTION_DEFAULTS: Record<string, boolean> = { fields: false, banner: false, usage: false, earlier_reviews: false, plan: false, summary: false, plan_header: false, plan_checks: false, file_map: false, task_structure: false };

export function Section({ kind, summary, children, open }: { kind: string; summary: ComponentChildren; children: ComponentChildren; open?: boolean }) {
  const dflt = SECTION_DEFAULTS[kind] ?? false;
  const [isOpen, setOpen] = useState(open === true ? true : sectionOpen(kind, dflt));
  // W12: a section forced open later (a plan that now awaits confirmation) opens; when the force
  // ends it returns to the remembered state
  useEffect(() => {
    setOpen(open === true ? true : sectionOpen(kind, dflt));
  }, [open, kind]);
  return (
    <details
      class={`section-collapse sec-${kind}`}
      open={isOpen}
      onToggle={(e) => {
        const o = (e.currentTarget as HTMLDetailsElement).open;
        setOpen(o);
        // W12: a forced open is not the user's choice — only user toggles are remembered
        if (open === true && o) return;
        rememberSection(kind, o);
      }}
    >
      <summary>
        <Icon icon={ChevronRight} size={14} class="chev" />
        {summary}
      </summary>
      {children}
    </details>
  );
}

/** E-6: a long agent message shows its first lines plus "Show more". */
export function LongText({ text, lines = 12, children }: { text: string; lines?: number; children: (t: string) => ComponentChildren }) {
  const all = text.split('\n');
  const [more, setMore] = useState(false);
  if (all.length <= lines || more) return <>{children(text)}</>;
  return (
    <>
      {children(all.slice(0, lines).join('\n'))}
      <button class="link-btn" onClick={() => setMore(true)}>
        Show more ({all.length - lines} lines)
      </button>
    </>
  );
}

/** E-2: focus the next-step card's first control (after J / Shift+J opened the item). */
export function focusNextStep(): void {
  setTimeout(() => (document.querySelector('.next-step button, .next-step input, .next-step textarea, .next-step select') as HTMLElement | null)?.focus(), 60);
}

/**
 * The card sticks to the top of the dock. Once the reader scrolls past where it sits, it shrinks
 * to its title and buttons ("stuck") so the action stays one click away; clicking the title then
 * scrolls the dock back to the top. A zero-height sentinel just above the card tells us when.
 * Shrinking keeps the card's full height as bottom margin, so the content below never jumps.
 * A card with no buttons to keep at hand (questions) or one taller than a third of the dock never
 * sticks: a pinned card taller than the dock would hide whatever it cannot show.
 */
function Card({ title, children, sticky = true }: { title: string; children: ComponentChildren; sticky?: boolean }) {
  const sentinel = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  const fullHeight = useRef(0);
  const [stuck, setStuck] = useState(false);
  const [canStick, setCanStick] = useState(false);
  useLayoutEffect(() => {
    const el = card.current;
    const dock = el?.closest('.dock') as HTMLElement | null;
    if (!el || !dock || !sticky) return setCanStick(false);
    if (!stuck) {
      fullHeight.current = el.offsetHeight;
      el.style.marginBottom = '';
      setCanStick(fullHeight.current > 0 && fullHeight.current <= dock.clientHeight / 3);
    } else {
      el.style.marginBottom = `${Math.max(0, fullHeight.current - el.offsetHeight)}px`;
    }
  });
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !canStick || typeof IntersectionObserver === 'undefined') return setStuck(false);
    const root = el.closest('.dock');
    const io = new IntersectionObserver(([e]) => setStuck(!!e && !e.isIntersecting && e.boundingClientRect.top < (e.rootBounds?.top ?? 0)), { root, threshold: 0 });
    io.observe(el);
    return () => io.disconnect();
  }, [canStick]);
  const toTop = () => sentinel.current?.closest('.dock')?.scrollTo({ top: 0, behavior: 'smooth' });
  return (
    <>
      <div ref={sentinel} class="next-step-sentinel" aria-hidden="true" />
      <section ref={card} class={`next-step needs${canStick ? ' sticky' : ''}${stuck ? ' stuck' : ''}`} aria-label="Your next step">
        <h3 onClick={stuck ? toTop : undefined} title={stuck ? 'Back to the top' : undefined}>
          Your next step: <span>{title}</span>
        </h3>
        {children}
      </section>
    </>
  );
}

function Muted({ text, skip }: { text: string; skip?: string | null }) {
  if (skip && text === skip) return null; // already shown as the status line above
  return (
    <p class="next-step muted hint" aria-label="Status">
      {text}
    </p>
  );
}

const firstLines = (t: string, n: number) =>
  t
    .split('\n')
    .filter((l) => l.trim())
    .slice(0, n)
    .join('\n');

/** E-1 for a task. Reuses the panel's handlers (run, ev, retry, tab switch). */
export function TaskNextStep({
  pid,
  task,
  snap,
  run,
  ev,
  onTab,
  onRevise,
  retryFor,
  gitActions,
  toast,
  busy = false,
}: {
  pid: string;
  task: TaskView;
  snap: BoardSnapshot;
  run: Run;
  ev: (type: string, extra?: Record<string, unknown>, ok?: string) => Promise<void>;
  onTab: (t: 'plan' | 'changes' | 'conversation') => void;
  onRevise: () => void;
  /** W1: the panel's retry handler for an error message (same buttons as the Conversation) */
  retryFor: (m: MessageView) => ((o?: RetryOpts) => void) | undefined;
  gitActions: ComponentChildren;
  toast: (m: string, e?: boolean) => void;
  /** W14: an action is running */
  busy?: boolean;
}) {
  // E-1: the step follows the flag, or the item's own state (opening a card clears its flag, R11)
  const flag0 = snap.needsYou.find((n) => n.entityId === task.id);
  const qs0 = snap.questions.filter((q) => q.entityId === task.id);
  const reason = flag0?.reason ?? (qs0.length ? 'question' : task.status === 'awaiting_plan_confirm' ? 'plan' : task.status === 'review' ? 'review' : null);
  const flag = reason ? { reason, detail: flag0?.detail ?? (reason === 'plan' ? 'A plan is ready for you to confirm.' : reason === 'review' ? 'Finished work is ready for your review.' : '') } : undefined;
  const qs = snap.questions.filter((q) => q.entityId === task.id);
  const [lastError, setLastError] = useState<MessageView | null>(null);
  useEffect(() => {
    if (flag?.reason !== 'error') return;
    let live = true;
    api
      .messages(pid, task.id)
      .then((ms) => live && setLastError([...ms].reverse().find((m) => m.kind === 'error') ?? null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [pid, task.id, flag?.reason, task.updated]);
  if (task.limitWaiting)
    return (
      <Card title="Usage limit">
        <p>Claude's usage limit stopped this task; it resumes {snap.limitPause ? 'automatically when the window resets' : 'when you resume'}.</p>
        <div class="actions">
          <button class="btn primary" onClick={() => void run(() => api.resumeLimit(), 'Resuming')}>
            Resume now
          </button>
        </div>
      </Card>
    );
  if (!flag) {
    const text = task.running ? `Agent is working — ${task.statusLine ?? task.status.replace(/_/g, ' ')}` : task.queuePosition ? `Queued #${task.queuePosition}` : task.statusLine || 'Nothing needs you here.';
    return <Muted text={text} skip={task.statusLine} />;
  }
  switch (flag.reason) {
    case 'question':
      return (
        <Card sticky={false} title={`Answer ${qs.length} question${qs.length === 1 ? '' : 's'}`}>
          <QuestionCards pid={pid} entityId={task.id} questions={qs} running={task.running || task.queuePosition !== null} toast={toast} />
        </Card>
      );
    case 'plan': {
      const plan = task.sections.find((s) => s.heading === 'Plan')?.content ?? '';
      // M15 (§6, R15-11): counts from the planner's contract; otherwise the plan's first lines
      const contract = taskPlanSummary(task);
      return (
        <Card title="Confirm plan">
          {contract ? <p class="plan-summary">{contract}</p> : plan && <div class="plan-summary">{firstLines(plan, 5)}</div>}
          {task.planLint?.length ? <p class="hint">Plan template incomplete: {task.planLint.join('; ')}</p> : null}
          <p class="hint">{flag.detail}</p>
          <div class="actions">
            <button class="btn primary" disabled={busy} onClick={() => void ev('confirm_plan', {}, 'Plan confirmed')}>
              Confirm plan
            </button>
            <button class="btn" disabled={busy} onClick={onRevise}>
              Revise…
            </button>
            <button class="btn" onClick={() => onTab('plan')}>
              Open full plan
            </button>
          </div>
        </Card>
      );
    }
    case 'review': {
      const sum = task.sections.find((s) => s.heading === 'Completion summary')?.content ?? task.statusLine ?? '';
      return (
        <Card title="Review & merge">
          {sum && <p>{firstLines(sum, 3)}</p>}
          <div class="actions">
            {gitActions}
            <button class="btn" onClick={() => onTab('changes')}>
              View changes
            </button>
          </div>
        </Card>
      );
    }
    case 'error': {
      // W1: the latest error message's own retry (setup / session, escalation, Sonnet), via retryFor
      const c = (lastError?.content ?? {}) as { retry?: string; escalateTo?: string; retryOnSonnet?: boolean };
      const onRetry = lastError ? retryFor(lastError) : undefined;
      const tier = c.escalateTo ? c.escalateTo[0]!.toUpperCase() + c.escalateTo.slice(1) : null;
      return (
        <Card title={/usage limit/i.test(flag.detail) ? 'Fix: usage limit' : 'Fix: error'}>
          <p>{flag.detail}</p>
          <div class="actions">
            {onRetry && tier && (
              <>
                <button class="btn primary" disabled={busy} onClick={() => onRetry({ escalate: true })}>
                  Retry on {tier}
                </button>
                <button class="btn" disabled={busy} onClick={() => onRetry({ escalate: false })}>
                  Retry without escalating
                </button>
              </>
            )}
            {onRetry && !tier && (
              <>
                <button class="btn primary" disabled={busy} onClick={() => onRetry()}>
                  {c.retry === 'setup' ? 'Retry setup' : 'Retry'}
                </button>
                {c.retryOnSonnet && (
                  <button class="btn" disabled={busy} onClick={() => onRetry({ sonnet: true, escalate: false })}>
                    Retry on Sonnet
                  </button>
                )}
              </>
            )}
            <button class="btn" onClick={() => onTab('conversation')}>
              Open conversation
            </button>
          </div>
        </Card>
      );
    }
    default:
      return (
        <Card title="Needs you">
          <p>{flag.detail}</p>
        </Card>
      );
  }
}

/** E-1 for a request. */
export function RequestNextStep({
  pid,
  request,
  snap,
  run,
  retry,
  onOpenProposal,
  toast,
}: {
  pid: string;
  request: RequestView;
  snap: BoardSnapshot;
  run: Run;
  retry: () => void;
  onOpenProposal: (id: string) => void;
  toast: (m: string, e?: boolean) => void;
}) {
  const flag0 = snap.needsYou.find((n) => n.entityId === request.id);
  const qs0 = snap.questions.filter((q) => q.entityId === request.id);
  const step = flag0?.reason ?? (qs0.length ? 'question' : request.status === 'proposed' ? 'approve' : request.status === 'verifying' && request.verificationRun?.state === 'failed' ? 'verify' : null);
  const flag = step ? { reason: step, detail: flag0?.detail ?? (step === 'approve' ? 'The plan and its spec proposal wait for your approval.' : step === 'verify' ? 'Verification failed.' : '') } : undefined;
  const qs = snap.questions.filter((q) => q.entityId === request.id);
  const [vrun, setVrun] = useState<VerificationRow | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  useEffect(() => {
    if (flag?.reason !== 'verify') return;
    let live = true;
    api
      .verification(pid, request.id)
      .then((v) => live && setVrun(v.runs.at(-1) ?? null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [pid, request.id, flag?.reason, request.updated]);
  if (request.limitWaiting)
    return (
      <Card title="Usage limit">
        <p>Claude's usage limit stopped this request's agent; it resumes {snap.limitPause && !snap.limitPause.hold ? 'automatically when the window resets' : 'when you resume'}.</p>
        <div class="actions">
          <button class="btn primary" onClick={() => void run(() => api.resumeLimit(), 'Resuming')}>
            Resume now
          </button>
        </div>
      </Card>
    );
  if (!flag) {
    const text = request.running ? `Agent is working — ${request.statusLine ?? request.status}` : request.queuePosition ? `Queued #${request.queuePosition}` : request.statusLine || 'Nothing needs you here.';
    return <Muted text={text} skip={request.statusLine} />;
  }
  switch (flag.reason) {
    case 'question':
      return (
        <Card sticky={false} title={`Answer ${qs.length} question${qs.length === 1 ? '' : 's'}`}>
          <QuestionCards pid={pid} entityId={request.id} questions={qs} running={request.running || request.queuePosition !== null} toast={toast} />
        </Card>
      );
    case 'approve': {
      const prop = snap.proposals.find((p) => p.id === request.proposal);
      const c = request.planConfidence;
      const line = planSummaryLine(request, snap.tasks);
      return (
        <Card title="Accept plan">
          {line ? <p class="plan-summary">{line}</p> : (() => {
            const plan = request.sections.find((x) => x.heading === 'Plan')?.content ?? '';
            return plan ? <div class="plan-summary">{firstLines(plan, 3)}</div> : null;
          })()}
          {prop && <p>{prop.summary}</p>}
          {c && <p class="hint">Plan review: {c.value}%{c.bar ? ` — bar ${c.bar}%${c.belowBar ? ' (below the bar)' : ''}` : ''}</p>}
          <div class="actions">
            {request.proposal && (
              <button class="btn primary" onClick={() => onOpenProposal(request.proposal!)}>
                Review &amp; accept {request.proposal}…
              </button>
            )}
          </div>
        </Card>
      );
    }
    case 'proposal': {
      // W9: spec proposals of this request waiting for the user
      const props = snap.proposals.filter((p) => p.request === request.id && p.status === 'pending');
      return (
        <Card title="Review spec proposal">
          <p>{flag.detail}</p>
          <div class="actions">
            {props.map((p, i) => (
              <button key={p.id} class={`btn${i === 0 ? ' primary' : ''}`} onClick={() => onOpenProposal(p.id)}>
                Open {p.id}
              </button>
            ))}
          </div>
        </Card>
      );
    }
    case 'verify': {
      const failed = (vrun?.criteria ?? []).filter((x) => x.status === 'not_met');
      const open = (vrun?.followups ?? []).map((f, i) => ({ f, i })).filter((x) => !x.f.created_task);
      return (
        <Card title="Verification failed">
          <p>{flag.detail}</p>
          {failed.length > 0 && (
            <ul>
              {failed.map((x) => (
                <li key={x.index}>
                  {x.index}. {x.text}
                </li>
              ))}
            </ul>
          )}
          <div class="actions">
            {vrun && open.length > 0 && (
              <button class="btn primary" onClick={() => void run(() => api.createFollowups(pid, request.id, vrun.run, open.map((x) => x.i)), 'Follow-up tasks created')}>
                Create follow-ups ({open.length})
              </button>
            )}
            <button class="btn" onClick={() => setReason('')}>
              Mark done anyway…
            </button>
          </div>
          {reason !== null && (
            <form
              class="section"
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => api.overrideVerification(pid, request.id, reason.trim()), `${request.id} marked done`).then(() => setReason(null));
              }}
            >
              <label for="ns-reason">Why mark it done without a passing verification?</label>
              <textarea id="ns-reason" value={reason} onInput={(e) => setReason((e.target as HTMLTextAreaElement).value)} />
              <div class="actions">
                <button class="btn primary" type="submit" disabled={!reason.trim()}>
                  Mark done
                </button>
              </div>
            </form>
          )}
        </Card>
      );
    }
    case 'error':
      return (
        <Card title="Fix: error">
          <p>{flag.detail}</p>
          <div class="actions">
            <button class="btn primary" onClick={retry}>
              Retry
            </button>
          </div>
        </Card>
      );
    default:
      return (
        <Card title="Needs you">
          <p>{flag.detail}</p>
        </Card>
      );
  }
}

export { nextStepHint } from './next-hint';
