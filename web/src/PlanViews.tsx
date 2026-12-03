// M15 (§6, R15-11): structured plans in the request and task panels — the plan header, the file
// map, Specboard's plan checks, and each task's Files / Interfaces / Steps. Read-only (D15-8): the
// user changes a plan through Revise or by rejecting it. Never colour alone: every flag has text.
import { CircleCheck, TriangleAlert } from 'lucide-preact';
import type { RequestView, TaskView } from './api';
import { Icon } from './Icon';
import { Markdown } from './Markdown';
import { Section } from './NextStep';

type Step = NonNullable<TaskView['steps']>[number];

const KIND_LABEL: Record<string, string> = { test: 'Test', run: 'Run', implement: 'Implement', other: 'Step' };
const ACTION_LABEL: Record<string, string> = { create: 'create', modify: 'modify', test: 'test', delete: 'delete' };

/** A task has a planner contract (structured fields) to show. */
export function hasStructure(t: TaskView): boolean {
  return !!(t.files?.length || t.steps?.length || t.noTests || t.interfaces?.consumes.length || t.interfaces?.produces.length);
}

function TaskChip({ id, onOpen }: { id: string; onOpen?: (id: string) => void }) {
  return onOpen ? (
    <button class="chip task-chip" onClick={() => onOpen(id)} title={`Open ${id}`}>
      {id}
    </button>
  ) : (
    <span class="chip task-chip">{id}</span>
  );
}

/** §6: Goal, Architecture, Tech stack, Spec links, Global constraints and Review focus. */
export function PlanHeaderSection({ request, onOpenTask, onOpenSpec }: { request: RequestView; onOpenTask?: (id: string) => void; onOpenSpec?: (path: string, section: string | null) => void }) {
  const h = request.planHeader;
  if (!h) return null;
  return (
    <Section kind="plan_header" summary="Plan" open={request.status === 'proposed' ? true : undefined}>
      <div class="plan-header">
        <p class="plan-goal">
          <strong>Goal:</strong> {h.goal}
        </p>
        {h.architecture && <p class="plan-arch">{h.architecture}</p>}
        {h.techStack && (
          <p class="plan-stack">
            <span class="hint">Tech stack</span> <code>{h.techStack}</code>
          </p>
        )}
        {h.spec.length > 0 && (
          <p class="plan-spec">
            <span class="hint">Spec</span>{' '}
            {h.spec.map((s, i) => {
              const [p, frag] = s.split('#');
              return (
                <span key={s}>
                  {i > 0 && ' · '}
                  {onOpenSpec ? (
                    <button class="link-btn mono" onClick={() => onOpenSpec(p!, frag ?? null)}>
                      spec/{s}
                    </button>
                  ) : (
                    <code>spec/{s}</code>
                  )}
                </span>
              );
            })}
          </p>
        )}
        {h.constraints.length > 0 && (
          <>
            <h4 class="hint">Global constraints</h4>
            <ul class="plan-constraints">
              {h.constraints.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </>
        )}
        {(request.reviewFocus ?? []).length > 0 && (
          <>
            <h4 class="hint">Review focus</h4>
            <ol class="review-focus">
              {(request.reviewFocus ?? []).map((f) => (
                <li key={f.index}>
                  <span>{f.text}</span>{' '}
                  {f.tasks.map((t) => (
                    <TaskChip key={t} id={t} onOpen={onOpenTask} />
                  ))}{' '}
                  {f.tasks.length ? (
                    <span class="focus-ok" title="A test step covers this item">
                      <Icon icon={CircleCheck} size={14} /> test
                    </span>
                  ) : (
                    <span class="chip warn-chip">
                      <Icon icon={TriangleAlert} size={14} /> no test
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </>
        )}
        {h.approach && (
          <>
            <h4 class="hint">Approach</h4>
            <Markdown text={h.approach} />
          </>
        )}
      </div>
    </Section>
  );
}

/** "14 files · 3 tasks share files" */
export function fileMapSummary(map: RequestView['fileMap']): string {
  const shared = new Set<string>();
  for (const e of map) if (e.overlap) for (const u of e.uses) shared.add(u.task);
  const n = map.length;
  return `${n} file${n === 1 ? '' : 's'}${shared.size ? ` · ${shared.size} task${shared.size === 1 ? '' : 's'} share files` : ''}`;
}

/** §6: the file map — path, action, responsibility, task; overlaps flagged with their text. */
export function FileMapSection({ request, onOpenTask }: { request: RequestView; onOpenTask?: (id: string) => void }) {
  const map = request.fileMap ?? [];
  if (!map.length) return null;
  return (
    <Section kind="file_map" summary={<>File map <span class="hint">· {fileMapSummary(map)}</span></>}>
      <table class="file-map">
        <thead>
          <tr>
            <th>Path</th>
            <th>Action</th>
            <th>Responsibility</th>
            <th>Task</th>
          </tr>
        </thead>
        <tbody>
          {map.flatMap((e) =>
            e.uses.map((u, i) => (
              <tr key={`${e.path}:${u.task}:${i}`} class={e.overlap ? 'overlap' : ''}>
                {i === 0 && (
                  <td class="mono" rowSpan={e.uses.length}>
                    {e.path}
                    {e.overlap && (
                      <span class="overlap-note">
                        <Icon icon={TriangleAlert} size={14} /> Overlap: {e.overlap}
                      </span>
                    )}
                  </td>
                )}
                <td>
                  <span class={`chip action-${u.action}`}>{ACTION_LABEL[u.action] ?? u.action}</span>
                </td>
                <td>{u.role}</td>
                <td>
                  <TaskChip id={u.task} onOpen={onOpenTask} />
                </td>
              </tr>
            )),
          )}
        </tbody>
      </table>
    </Section>
  );
}

/** §6: Specboard's plan checks, one line each (open when there are warnings). */
export function PlanChecksSection({ request }: { request: RequestView }) {
  const checks = request.planChecks ?? [];
  if (!checks.length) return null;
  return (
    <Section kind="plan_checks" summary={<>Plan checks <span class="hint">· {checks.length}</span></>} open={checks.some((c) => c.level === 'warning') ? true : undefined}>
      <ul class="plan-checks">
        {checks.map((c, i) => (
          <li key={i} class={`check-${c.level}`}>
            <Icon icon={TriangleAlert} size={14} /> <strong>{c.level === 'error' ? 'Error' : 'Warning'}:</strong> {c.text}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function StepRow({ s, i }: { s: Step; i: number }) {
  return (
    <li class={`plan-step step-${s.kind}`}>
      <span class="step-kind">
        {i + 1}. {KIND_LABEL[s.kind] ?? s.kind}
      </span>{' '}
      <span class="step-text">{s.text}</span>
      {s.focus?.length ? <span class="hint"> · review focus {s.focus.join(', ')}</span> : null}
      {s.command && (
        <div class="step-cmd">
          <code>{s.command}</code>
          {s.expect && <span class={`chip expect-${s.expect}`}>Expected: {s.expect.toUpperCase()}</span>}
        </div>
      )}
      {!s.command && s.expect && <span class={`chip expect-${s.expect}`}>Expected: {s.expect.toUpperCase()}</span>}
      {s.code && <pre class="step-code">{s.code}</pre>}
    </li>
  );
}

/** §6: a task's Files, Interfaces (Consumes with "from TASK-n", Produces) and Steps. */
export function TaskStructure({ task, onOpenTask }: { task: TaskView; onOpenTask?: (id: string) => void }) {
  const i = task.interfaces;
  return (
    <div class="task-structure">
      {task.files?.length ? (
        <>
          <h4 class="hint">Files</h4>
          <ul class="ts-files">
            {task.files.map((f) => (
              <li key={`${f.action}:${f.path}`}>
                <span class={`chip action-${f.action}`}>{ACTION_LABEL[f.action] ?? f.action}</span> <code>{f.path}</code> — {f.role}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {i && (i.consumes.length > 0 || i.produces.length > 0) && (
        <>
          <h4 class="hint">Interfaces</h4>
          {i.consumes.length > 0 && (
            <ul class="ts-consumes">
              {i.consumes.map((c) => (
                <li key={`${c.name}:${c.from}`}>
                  Consumes <code>{c.signature}</code> from {c.from === 'existing' ? 'existing code' : <TaskChip id={c.from} onOpen={onOpenTask} />}
                </li>
              ))}
            </ul>
          )}
          {i.produces.length > 0 && (
            <ul class="ts-produces">
              {i.produces.map((p) => (
                <li key={p.name}>
                  Produces <code>{p.signature}</code>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {task.steps?.length ? (
        <>
          <h4 class="hint">Steps</h4>
          <ol class="ts-steps">
            {task.steps.map((s, n) => (
              <StepRow key={n} s={s} i={n} />
            ))}
          </ol>
        </>
      ) : null}
      {task.noTests && <span class="chip no-tests">No tests: {task.noTests}</span>}
    </div>
  );
}

/** A task row's collapsible contract (§6: kind task_structure, collapsed). */
export function TaskStructureRow({ task, onOpenTask, open }: { task: TaskView; onOpenTask?: (id: string) => void; open?: boolean }) {
  if (!hasStructure(task)) return null;
  const files = task.files?.length ?? 0;
  const steps = task.steps?.length ?? 0;
  return (
    <Section kind="task_structure" open={open} summary={<span class="hint">{task.id} contract · Files {files} · Steps {steps}{task.noTests ? ' · no tests' : ''}</span>}>
      <TaskStructure task={task} onOpenTask={onOpenTask} />
    </Section>
  );
}

/** E-1 (§6): "Goal: … · 6 tasks · 14 files · 5 review-focus items" (from the planner's contract). */
export function planSummaryLine(request: RequestView, tasks: TaskView[]): string | null {
  const h = request.planHeader;
  if (!h) return null;
  const n = tasks.filter((t) => t.parent === request.id && t.status !== 'abandoned').length;
  const f = (request.fileMap ?? []).length;
  const rf = (request.reviewFocus ?? []).length;
  return [`Goal: ${h.goal}`, `${n} task${n === 1 ? '' : 's'}`, `${f} file${f === 1 ? '' : 's'}`, rf ? `${rf} review-focus item${rf === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
}

/** E-1 (§6): "<first Steps lines> · Files 4 · Steps 7 · test-first" (or "no tests: <reason>"). */
export function taskPlanSummary(task: TaskView): string | null {
  if (!hasStructure(task)) return null;
  const steps = task.steps ?? [];
  const first = steps
    .slice(0, 2)
    .map((s) => s.text)
    .join(' → ');
  const cycle = task.noTests ? `no tests: ${task.noTests}` : steps.some((s) => s.kind === 'run' && s.expect === 'fail') ? 'test-first' : '';
  return [first, `Files ${task.files?.length ?? 0}`, `Steps ${steps.length}`, cycle].filter(Boolean).join(' · ');
}
