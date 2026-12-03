// @vitest-environment happy-dom
/** @jsxImportSource preact */
// M14 UI: Settings "Models" (tier map, role table, suggested settings, effective preview, quality per
// project), tier chips and the draft-list select, the effective-model line and Reset, the plan
// confidence meter, the Verification section, Usage by model, the verifying request card, the
// no-file-changes fixes, the header fix, the limit-pause banner, and Addenda D and E.
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/preact';
import { ModelsSection, QualitySection, escalationStatus, effectivePreview } from '../web/src/ModelsSettings';
import { ModelLine, TierChip, TierSelect, VerificationSection, modelsSummary, Conversation } from '../web/src/Dock';
import { PlanConfidenceMeter } from '../web/src/Proposal';
import { ChangesTab, GitActions } from '../web/src/GitTabs';
import { UsageBody } from '../web/src/UsageView';
import { requestCard, taskNote } from '../web/src/Board';
import { LimitPauseBanner } from '../web/src/App';
import { buildConvoRows, exploreSummary, relPath, specboardSentence } from '../web/src/Activity';
import { RequestNextStep, Section, TaskNextStep } from '../web/src/NextStep';
import { nextStepHint } from '../web/src/next-hint';
import { SEARCH_HYGIENE, rolePrompt } from '../src/agent/roles';
import { defaultSettings } from '../src/db/store';
import type { BoardSnapshot, MessageView, RequestView, Settings, TaskView, UsageReport, VerificationRow } from '../web/src/api';

afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 30));
  document.querySelectorAll('[data-confirm-host]').forEach((n) => n.remove());
  vi.unstubAllGlobals();
  try {
    localStorage.clear();
  } catch {
    /* none */
  }
});

function stubFetch(routes: Record<string, (body: unknown) => unknown>) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const key = Object.keys(routes)
      .filter((k) => `${method} ${url}`.startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    const data = key ? routes[key]!(body) : {};
    return { ok: true, status: 200, json: async () => data } as unknown as Response;
  });
  return calls;
}

const cfg = (o: Record<string, unknown> = {}) => ({
  name: 'P',
  base_branch: 'main',
  plan_review: { rounds: 2, tasks: true, min_confidence: 90 },
  models: { per_task: true, default: null, max_tier: 'opus' },
  escalation: { on_error: true, after_changes_requested: 1 },
  verify: { enabled: true, commands: [], command_timeout_s: 900 },
  auto: { confirm_plans: true, confirm_unreviewed_plans: false },
  plans: { structured: true },
  ...o,
});
const em = { tier: 'sonnet', id: 'sonnet', source: 'task', level: 0, pending: false, clamped: false, requestedTier: null };
const mkTask = (o: Partial<TaskView> = {}): TaskView =>
  ({ id: 'TASK-001', parent: 'REQ-001', title: 'Add it', status: 'draft', sections: [], model: 'haiku', model_reason: 'mechanical', model_set_by: 'planner', effectiveModel: em, needsYou: null, running: false, queuePosition: null, statusLine: null, limitWaiting: false, depends_on: [], spec_refs: [], updated: 'u', ...o }) as unknown as TaskView;

// ------------------------------------------------------------------ Settings "Models"

describe('Settings: Models (user request) and quality per project', () => {
  const settings = (o: Partial<Settings> = {}): Settings => ({ ...defaultSettings(), ...o }) as Settings;

  it('the role selects save the global role setting; the preview follows the precedence', async () => {
    stubFetch({ 'GET /api/projects/p/board': () => ({ config: cfg() }) });
    const save = vi.fn(async () => undefined);
    const { rerender } = render(<ModelsSection s={settings()} save={save} projects={[]} toast={() => undefined} />);
    expect(screen.getByTestId('preview-planner').textContent).toBe('opus'); // suggested (built-in)
    expect(screen.getByTestId('preview-plan_reviewer').textContent).toBe('opus');
    expect(screen.getByTestId('preview-verifier').textContent).toBe('sonnet');
    expect(screen.getByTestId('preview-clarifier').textContent).toBe('sonnet'); // W17: the suggested model
    fireEvent.change(screen.getByLabelText('Model for the planner'), { target: { value: 'haiku' } });
    expect(save).toHaveBeenCalledWith({ model_planner: 'haiku' });
    fireEvent.change(screen.getByLabelText('Model for the reviewer'), { target: { value: 'default' } });
    expect(save).toHaveBeenCalledWith({ model_reviewer: 'default' });
    rerender(<ModelsSection s={settings({ model_planner: 'haiku', model: 'sonnet', model_tiers: { haiku: 'claude-haiku-x', sonnet: 'claude-sonnet-x', opus: 'claude-opus-x' } })} save={save} projects={[]} toast={() => undefined} />);
    expect(screen.getByTestId('preview-planner').textContent).toBe('claude-haiku-x');
    expect(screen.getByTestId('preview-clarifier').textContent).toBe('claude-sonnet-x'); // W17: the suggested Sonnet, through the tier map
    expect(screen.getByTestId('preview-plan_reviewer').textContent).toBe('claude-opus-x');
    expect(effectivePreview(settings(), 'plan_reviewer', { per_task: true, default: null, max_tier: 'sonnet' }).id).toBe('sonnet');
    expect(screen.getByText(/Opus uses your plan's weekly window faster/)).toBeTruthy();
  });

  it('"Use suggested settings" resets every role after a confirm', async () => {
    const save = vi.fn(async () => undefined);
    render(<ModelsSection s={settings({ model_planner: 'haiku', model_verifier: 'opus' })} save={save} projects={[]} toast={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use suggested settings' }));
    const dlg = await screen.findByRole('alertdialog');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Use suggested' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ model_clarifier: null, model_planner: null, model_plan_reviewer: null, model_implementer: null, model_reviewer: null, model_verifier: null }));
  });

  it('quality per project: escalation status "inactive" when rounds can never reach K (R14-1); edits PATCH the project', async () => {
    expect(escalationStatus(1, 1)).toBe('inactive');
    expect(escalationStatus(1, 2)).toBe('active');
    expect(escalationStatus(0, 3)).toBe('off');
    const calls = stubFetch({ 'GET /api/projects/p/board': () => ({ config: cfg({ plan_review: { rounds: 1, tasks: true, min_confidence: 90 } }) }), 'PATCH /api/projects/p': () => ({}) });
    render(<QualitySection projects={[{ id: 'p', name: 'P' } as never]} toast={() => undefined} />);
    expect((await screen.findByTestId('escalation-status-p')).textContent).toMatch(/^Inactive/);
    expect(screen.getByText(/With 1 review round the bar cannot trigger a revision/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Max tier for P'), { target: { value: 'sonnet' } });
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH' && JSON.stringify(c.body) === JSON.stringify({ models: { maxTier: 'sonnet' } }))).toBe(true));
  });
});

// ------------------------------------------------------------------ tiers, model line, meter

describe('tiers in the dock (§14)', () => {
  it('tier chips, the models summary and the tier select (POST …/model)', async () => {
    const calls = stubFetch({ 'POST /api/projects/p/tasks/TASK-001/model': () => mkTask({ model: 'opus' }) });
    render(
      <div>
        <TierChip tier="opus" level={2} title="risky" />
        <TierSelect pid="p" task={mkTask()} run={async (fn) => void (await fn())} />
      </div>,
    );
    expect(screen.getByText('Opus ↑2').getAttribute('title')).toBe('risky');
    fireEvent.change(screen.getByLabelText('Model model for TASK-001'), { target: { value: 'opus' } });
    await waitFor(() => expect(calls[0]).toMatchObject({ method: 'POST', body: { tier: 'opus' } }));
    expect(modelsSummary([mkTask(), mkTask({ id: 'TASK-002', model: 'sonnet' }), mkTask({ id: 'TASK-003', model: 'sonnet' }), mkTask({ id: 'TASK-004', model: null })])).toBe('Models: 1 × Haiku · 2 × Sonnet · 1 × inherit');
  });

  it('the effective-model line shows the escalation and Reset model', async () => {
    const calls = stubFetch({ 'POST /api/projects/p/tasks/TASK-001/escalation/reset': () => ({ level: 0 }) });
    render(<ModelLine pid="p" task={mkTask({ status: 'in_progress', effectiveModel: { ...em, tier: 'opus', id: 'opus', level: 2 } as never })} busy={false} run={async (fn) => void (await fn())} />);
    expect(screen.getByText('Opus ↑2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset model' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/escalation/reset'))).toBe(true));
  });

  it('the plan confidence meter marks the bar', () => {
    render(<PlanConfidenceMeter value={82} bar={90} />);
    expect(screen.getByText('82% — bar 90%')).toBeTruthy();
    expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('82');
  });
});

// ------------------------------------------------------------------ verification, usage, board

const run: VerificationRow = {
  id: 1,
  projectId: 'p',
  requestId: 'REQ-001',
  run: 1,
  attempt: 1,
  state: 'failed',
  baseCommit: 'abcdef1234567890',
  worktree: null,
  commands: [{ cmd: 'npm test', source: 'config' }],
  results: [{ cmd: 'npm test', source: 'config', exit: 1, timedOut: false, durationMs: 2000, outputTail: '1 failing', binding: true }],
  verdict: 'fail',
  summary: 'Tests fail',
  criteria: [{ index: 1, text: 'returns ok', status: 'not_met', evidence: 'test fails' }],
  followups: [{ title: 'Fix the route', description: 'd', acceptance: '', model: 'sonnet', model_reason: 'normal' }],
  sessionId: null,
  decidedBy: 'agent',
  overrideReason: null,
  error: null,
  createdAt: 'c',
  updatedAt: 'u',
};

describe('the Verification section (§14)', () => {
  it('shows commands, criteria and follow-ups; creates the selected follow-ups; Mark done anyway needs a reason', async () => {
    const calls = stubFetch({
      'GET /api/projects/p/requests/REQ-001/verification': () => ({ state: 'verifying', runs: [run] }),
      'POST /api/projects/p/requests/REQ-001/verification/followups': () => ({ created: ['TASK-009'] }),
      'POST /api/projects/p/requests/REQ-001/verification/override': () => ({ ok: true }),
    });
    const req = { id: 'REQ-001', status: 'verifying', verificationRun: null, verification: null } as unknown as RequestView;
    render(<VerificationSection pid="p" request={req} refreshKey="1" toast={() => undefined} />);
    expect(await screen.findByText('npm test')).toBeTruthy();
    expect(screen.getByText('Not met')).toBeTruthy();
    expect(screen.getByText('test fails')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Follow-up Fix the route'));
    fireEvent.click(screen.getByRole('button', { name: 'Create selected tasks' }));
    await waitFor(() => expect(calls.find((c) => c.url.endsWith('/followups'))!.body).toEqual({ run: 1, items: [{ index: 0 }] }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Mark done anyway…' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Mark done anyway…' }));
    const submit = screen.getByRole('button', { name: 'Mark done' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.input(screen.getByLabelText(/Why mark this request done/), { target: { value: 'Checked by hand' } });
    fireEvent.click(submit);
    await waitFor(() => expect(calls.find((c) => c.url.endsWith('/override'))!.body).toEqual({ reason: 'Checked by hand' }));
  });

  it('Usage by model and the verifying request card', () => {
    const z = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5, turns: 1, costUnknownTurns: 0 };
    const u = { from: null, to: null, totals: z, byRequest: [], byTask: [], byDay: [], outside: { ...z, turns: 0 }, byModel: [{ ...z, model: 'claude-opus-5-5', tier: 'opus' }], limits: { available: false }, generatedAt: 'g' } as unknown as UsageReport;
    render(<UsageBody u={u} />);
    expect(screen.getByText('By model')).toBeTruthy();
    expect(screen.getByText('claude-opus-5-5')).toBeTruthy();
    const snap = { config: { base_branch: 'main' }, needsYou: [], tasks: [], questions: [] } as unknown as BoardSnapshot;
    const r = (o: Partial<RequestView>) => ({ id: 'REQ-001', title: 'R', status: 'verifying', running: false, needsYou: null, planState: null, session: null, verificationRun: { state: 'testing', run: 1, failedCriteria: 0, commandsFailed: 0 }, ...o }) as unknown as RequestView;
    expect(requestCard(r({}), snap)).toMatchObject({ title: 'Verifying', note: 'Verifying on main…' });
    expect(requestCard(r({ verificationRun: { state: 'waiting_base', run: 1, failedCriteria: 0, commandsFailed: 0 } }), snap).note).toBe('Waiting for you to pull main');
    expect(requestCard(r({ needsYou: 'verify' }), snap)).toMatchObject({ note: 'Verification failed — create follow-ups', kind: 'wait' }); // W10
  });

  it('the usage chart leaves room for the last x-axis label; the header never shrinks (UI fixes)', () => {
    const z = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turns: 1, costUnknownTurns: 0 };
    const days = Array.from({ length: 30 }, (_, i) => ({ ...z, day: `2026-12-${String(i + 1).padStart(2, '0')}` }));
    const u = { from: null, to: null, totals: z, byRequest: [], byTask: [], byDay: days, outside: { ...z, turns: 0 }, byModel: [], limits: { available: false }, generatedAt: 'g' } as unknown as UsageReport;
    const { container } = render(<UsageBody u={u} />);
    const labels = [...container.querySelectorAll('text.axis-label')];
    const last = labels.at(-1)!;
    expect(last.textContent).toBe('12-30');
    expect(last.getAttribute('text-anchor')).toBe('end');
    expect(Number(last.getAttribute('x'))).toBeLessThanOrEqual(600);
    const css = fs.readFileSync(path.join(__dirname, '..', 'web', 'src', 'styles.css'), 'utf8');
    const rule = /\n\.header \{([^}]*)\}/.exec(css)![1]!;
    expect(rule).toMatch(/flex-shrink: 0/);
  });
});

// ------------------------------------------------------------------ no file changes; limit banner

describe('a task that changed no files (user fix) and the usage-limit banner', () => {
  const t = { id: 'TASK-001', status: 'review', running: false, queuePosition: null, updated: 'x', branch: 'specboard/TASK-001-x', branchMissing: false } as unknown as TaskView;
  const empty = { base: 'main', branch: 'specboard/TASK-001-x', head: 'h', mergeBase: 'h', source: 'worktree', worktree: true, files: [] };
  it('the Changes tab explains the empty branch and lists the task’s proposals', async () => {
    stubFetch({ 'GET /api/projects/p/tasks/TASK-001/changes': () => empty });
    render(<ChangesTab pid="p" task={t} refreshKey="1" toast={() => undefined} proposals={['PROP-004']} />);
    expect(await screen.findByText(/This task didn't change any files/)).toBeTruthy();
    expect(screen.getByText('PROP-004')).toBeTruthy();
  });
  it('Merge reads "Mark done" with a tooltip; Open PR is disabled with a reason', async () => {
    stubFetch({ 'GET /api/projects/p/tasks/TASK-001/changes': () => empty, 'GET /api/projects/p/tasks/TASK-001/pr': () => ({ gh: { available: true }, pr: null, disabled: null }) });
    render(<GitActions pid="p" task={t} target="main" refreshKey="1" toast={() => undefined} />);
    const btn = await screen.findByRole('button', { name: 'Mark done' });
    expect(btn.getAttribute('title')).toBe('No file changes to merge');
    const pr = screen.getByRole('button', { name: 'Open PR' }) as HTMLButtonElement;
    await waitFor(() => expect(pr.getAttribute('title')).toMatch(/refuses a pull request with no commits/));
    expect(pr.disabled).toBe(true);
  });
  it('the limit banner offers Resume now and Don’t auto-resume', async () => {
    const calls = stubFetch({ 'POST /api/limits/resume': () => ({ ok: true }), 'POST /api/limits/hold': () => ({ ok: true }) });
    const pause = { window: 'five_hour', opusOnly: false, resetsAt: new Date(Date.now() + 3600_000).toISOString(), estimated: false, probeSession: null, hold: false, createdAt: 'c', updatedAt: 'u' };
    render(<LimitPauseBanner pause={pause} toast={() => undefined} />);
    expect(screen.getByText(/Work resumes automatically at \d\d:\d\d/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resume now' }));
    fireEvent.click(screen.getByRole('button', { name: /auto-resume/ }));
    await waitFor(() => expect(calls.map((c) => c.url)).toEqual(['/api/limits/resume', '/api/limits/hold']));
    const snap = { limitPause: pause, needsYou: [], tasks: [], questions: [] } as unknown as BoardSnapshot;
    expect(taskNote(mkTask({ limitWaiting: true }), snap).text).toMatch(/^Paused · resumes \d\d:\d\d$/);
  });
});

// ------------------------------------------------------------------ Addendum D

const msg = (id: number, kind: string, content: unknown, role = 'tool'): MessageView => ({ id, entityId: 'REQ-001', sessionId: 's', turnId: 1, role, kind, content, delivery: null, createdAt: '2026-12-03T10:00:00Z' }) as unknown as MessageView;
const MSGS: MessageView[] = [
  msg(1, 'text', { text: 'Let me look.' }, 'assistant'),
  msg(2, 'tool', { name: 'Glob', input: { pattern: '**/*.ts' } }),
  msg(3, 'tool_result', { name: 'Glob', ok: true, summary: '12 files' }),
  msg(4, 'tool', { name: 'Read', input: { file_path: 'C:/Users/x/.specboard/worktrees/p/REQ-001/src/a.ts' } }),
  msg(5, 'tool_result', { name: 'Read', ok: true, summary: 'x' }),
  msg(6, 'tool', { name: 'Grep', input: { pattern: 'foo' } }),
  msg(7, 'tool_result', { name: 'Grep', ok: false, summary: 'error' }),
  msg(8, 'tool', { name: 'mcp__specboard__record_clarification', input: { confidence: 60 } }),
  msg(9, 'tool_result', { name: 'mcp__specboard__record_clarification', ok: true, summary: 'ok' }),
  msg(10, 'tool', { name: 'mcp__specboard__ask_user', input: { questions: [{}, {}, {}] } }),
  msg(11, 'tool', { name: 'Bash', input: { command: 'npm test' } }),
  msg(12, 'tool_result', { name: 'Bash', ok: false, summary: '1 failing' }),
];

describe('readable activity (Addendum D) and the dialogue-first conversation (E-3)', () => {
  it('groups read-only calls with counts and failures; Specboard tools become sentences; paths are relative', () => {
    const { rows, activity } = buildConvoRows(MSGS, { threshold: 90 });
    expect(activity).toBe(4);
    const ex = rows.find((r) => r.kind === 'explore') as Extract<(typeof rows)[number], { kind: 'explore' }>;
    expect(exploreSummary(ex.calls)).toEqual({ text: 'Looked at 1 file · 2 searches', failed: 1 });
    expect(ex.calls[1]!.target).toBe('src/a.ts');
    expect(rows.filter((r) => r.kind === 'milestone').map((r) => (r as { text: string }).text)).toEqual(['Round 1: 60% sure (needs 90%) — asking more questions', 'Asked you 3 questions']);
    expect(relPath('C:\\Users\\x\\.specboard\\worktrees\\p\\TASK-002\\src\\b.ts')).toBe('src/b.ts');
    expect(specboardSentence('mcp__specboard__new_thing', {}, { threshold: 90, round: 1 })).toBe('New thing');
  });

  it('hides activity by default with its count; the toggle persists; raw shows the full log; no mcp__specboard__ in the default view', async () => {
    stubFetch({ 'GET /api/projects/p/entities/REQ-001/messages': () => MSGS });
    const props = { pid: 'p', entityId: 'REQ-001', liveMessages: [], running: false, canReply: false, empty: 'none', send: async () => ({ delivery: 'queued' as const }), toast: () => undefined, threshold: 90 };
    const { container, unmount } = render(<Conversation {...props} />);
    await screen.findByText('Asked you 3 questions');
    expect(screen.getByTestId('activity-count').textContent).toBe('4');
    expect(container.textContent).not.toMatch(/mcp__specboard__/);
    expect(container.querySelector('.activity')).toBeNull();
    fireEvent.click(screen.getByLabelText(/Show agent activity/));
    expect(container.querySelector('.activity.explore')!.textContent).toMatch(/Looked at 1 file · 2 searches/);
    expect(container.textContent).toMatch(/Ran npm test — failed/);
    expect(container.textContent).not.toMatch(/mcp__specboard__/);
    unmount();
    const again = render(<Conversation {...props} />);
    await screen.findByText('Asked you 3 questions');
    expect((screen.getByLabelText(/Show agent activity/) as HTMLInputElement).checked).toBe(true); // persisted
    fireEvent.click(screen.getByLabelText('Show raw activity'));
    expect(again.container.textContent).toMatch(/mcp__specboard__ask_user/);
  });

  it('the read-only role prompts carry the search-hygiene rule (D-5)', () => {
    for (const r of ['clarifier', 'planner', 'reviewer', 'verifier'] as const) expect(rolePrompt(r)).toContain(SEARCH_HYGIENE);
    expect(rolePrompt('reviewer', { entityKind: 'request', requestId: 'REQ-001' })).toContain(SEARCH_HYGIENE);
    expect(SEARCH_HYGIENE).toMatch(/node_modules, dist, build, \.next, \.git, vendor, coverage, \.venv, target/);
  });
});

// ------------------------------------------------------------------ Addendum E

describe('"Your next step" (Addendum E)', () => {
  const snapFor = (o: Partial<BoardSnapshot>) => ({ needsYou: [], questions: [], proposals: [], limitPause: null, ...o }) as unknown as BoardSnapshot;
  const noop = async () => undefined;
  const taskStep = (task: TaskView, snap: BoardSnapshot, extra: Partial<Parameters<typeof TaskNextStep>[0]> = {}) =>
    render(<TaskNextStep pid="p" task={task} snap={snap} run={noop} ev={noop} onTab={() => undefined} onRevise={() => undefined} retryFor={() => undefined} gitActions={<button>Merge</button>} toast={() => undefined} {...extra} />);

  it('renders the action for each needs-you kind, as the first focusable control', () => {
    const ev = vi.fn(async () => undefined);
    const plan = taskStep(mkTask({ status: 'awaiting_plan_confirm', needsYou: 'plan', sections: [{ heading: 'Plan', content: '1. a\n2. b' }] }), snapFor({ needsYou: [{ entityId: 'TASK-001', reason: 'plan', detail: 'A plan is ready', raisedAt: '' }] }), { ev });
    const first = plan.container.querySelector('.next-step button') as HTMLButtonElement;
    expect(first.textContent).toBe('Confirm plan');
    fireEvent.click(first);
    expect(ev).toHaveBeenCalledWith('confirm_plan', {}, 'Plan confirmed');
    plan.unmount();
    const rv = taskStep(mkTask({ status: 'review', needsYou: 'review' }), snapFor({ needsYou: [{ entityId: 'TASK-001', reason: 'review', detail: 'd', raisedAt: '' }] }));
    expect(rv.getByText('Review & merge')).toBeTruthy();
    expect((rv.container.querySelector('.next-step button') as HTMLElement).textContent).toBe('Merge');
    rv.unmount();
    // the error case retries through retryFor (W1; covered in the review-fix tests); here: Open conversation
    stubFetch({ 'GET /api/projects/p/entities/TASK-001/messages': () => [] });
    const er = taskStep(mkTask({ status: 'in_progress', needsYou: 'error' }), snapFor({ needsYou: [{ entityId: 'TASK-001', reason: 'error', detail: 'It failed', raisedAt: '' }] }), { retryFor: () => undefined });
    expect(er.getByRole('button', { name: 'Open conversation' })).toBeTruthy();
    er.unmount();
  });

  it('a muted status line when nothing is needed; the request card for a failed verification', async () => {
    const t = taskStep(mkTask({ status: 'in_progress', running: true, statusLine: 'planning (2m)' }), snapFor({}));
    expect(t.getByLabelText('Status').textContent).toBe('Agent is working — planning (2m)');
    expect(t.container.querySelector('section.next-step')).toBeNull();
    t.unmount();
    stubFetch({ 'GET /api/projects/p/requests/REQ-001/verification': () => ({ runs: [run] }) });
    const req = { id: 'REQ-001', status: 'verifying', needsYou: 'verify', updated: 'u', running: false, queuePosition: null, statusLine: null } as unknown as RequestView;
    render(<RequestNextStep pid="p" request={req} snap={snapFor({ needsYou: [{ entityId: 'REQ-001', reason: 'verify', detail: 'Verification failed: 1 of 1 criteria not met', raisedAt: '' }] })} run={noop} retry={() => undefined} onOpenProposal={() => undefined} toast={() => undefined} />);
    expect(await screen.findByRole('button', { name: 'Create follow-ups (1)' })).toBeTruthy();
    expect(screen.getByText('1. returns ok')).toBeTruthy();
  });

  it('board card hints per kind (E-4)', () => {
    const snap = snapFor({ questions: [{ entityId: 'TASK-001' }, { entityId: 'TASK-001' }, { entityId: 'TASK-001' }] as never, needsYou: [{ entityId: 'TASK-002', reason: 'error', detail: 'Claude usage limit reached', raisedAt: '' }] });
    expect(nextStepHint('question', snap, 'TASK-001')).toBe('Answer 3 questions');
    expect(nextStepHint('plan', snap, 'x')).toBe('Confirm plan');
    expect(nextStepHint('approve', snap, 'x')).toBe('Accept plan');
    expect(nextStepHint('review', snap, 'x')).toBe('Review & merge');
    expect(nextStepHint('error', snap, 'TASK-002')).toBe('Fix: usage limit');
    expect(taskNote(mkTask({ needsYou: 'plan' }), snap).text).toBe('Confirm plan');
  });

  it('E-6: sections default closed or open, toggle, and remember their state per kind', () => {
    const a = render(
      <div>
        <Section kind="fields" summary="Details">
          <span>Plan first</span>
        </Section>
        <Section kind="plan" summary="Plan" open>
          <span>the plan</span>
        </Section>
      </div>,
    );
    const [fields, planSec] = [...a.container.querySelectorAll('details')] as HTMLDetailsElement[];
    expect(fields!.open).toBe(false);
    expect(planSec!.open).toBe(true);
    fields!.open = true;
    fireEvent(fields!, new Event('toggle'));
    a.unmount();
    const b = render(
      <Section kind="fields" summary="Details">
        <span>x</span>
      </Section>,
    );
    expect((b.container.querySelector('details') as HTMLDetailsElement).open).toBe(true);
    b.unmount();
    // the next-step card is never a <details>
    const t = taskStep(mkTask({ needsYou: 'plan', status: 'awaiting_plan_confirm' }), snapFor({ needsYou: [{ entityId: 'TASK-001', reason: 'plan', detail: 'd', raisedAt: '' }] }));
    expect(t.container.querySelector('.next-step')!.closest('details')).toBeNull();
  });
});

// ------------------------------------------------------------------ review fixes (W1–W14)

import { TaskDetail } from '../web/src/Dock';
import { escalationText } from '../web/src/ModelsSettings';
import { ProposalDock } from '../web/src/Proposal';

describe('M14 review fixes (web)', () => {
  const reviewTask = mkTask({ status: 'review', needsYou: 'review', branch: 'specboard/TASK-001-x', sections: [{ heading: 'Completion summary', content: 'Done it' }], plan_first: false, review_rounds: 0, review_at: [], created_via: 'user', parent_task: null, lead: false, branchMissing: false } as never);
  const detailSnap = (t: TaskView, o: Partial<BoardSnapshot> = {}) =>
    ({ project: { id: 'p', root: 'C:/proj' }, config: cfg(), requests: [{ id: 'REQ-001', title: 'R', status: 'active' }], tasks: [t], proposals: [], questions: [], needsYou: [{ entityId: t.id, reason: t.needsYou, detail: 'Finished work is ready', raisedAt: '' }], limitPause: null, ...o }) as unknown as BoardSnapshot;
  const detailRoutes = () =>
    stubFetch({
      'GET /api/projects/p/entities/TASK-001/turns': () => [],
      'GET /api/projects/p/entities/TASK-001/messages': () => [],
      'GET /api/projects/p/tasks/TASK-001/pr': () => ({ gh: { available: true }, pr: null, disabled: null }),
      'GET /api/projects/p/tasks/TASK-001/changes': () => ({ base: 'main', branch: 'b', head: 'h', mergeBase: 'm', source: 'worktree', worktree: true, files: [{ path: 'a.ts', status: 'M', additions: 1, deletions: 0 }] }),
    });

  it('W2/W3: one GitActions in review, and the next-step card holds the first focusable control after Close', async () => {
    detailRoutes();
    const { container } = render(<TaskDetail pid="p" task={reviewTask} snap={detailSnap(reviewTask)} liveMessages={[]} onClose={() => undefined} toast={() => undefined} />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Merge$/ })).toHaveLength(1));
    const focusables = [...container.querySelectorAll('button, input, select, textarea, a[href]')].filter((e) => !(e as HTMLButtonElement).disabled);
    expect(focusables[0]!.getAttribute('aria-label')).toBe('Close panel');
    expect(focusables[1]!.closest('.next-step')).toBeTruthy();
    const order = [...container.querySelectorAll('.next-step, .model-line, .actions')].map((e) => e.className.split(' ')[0]);
    expect(order[0]).toBe('next-step');
  });

  it('W1/W14: the card retries through the panel handler (escalation buttons) and Confirm plan is disabled while busy', async () => {
    stubFetch({ 'GET /api/projects/p/entities/TASK-001/messages': () => [msg(1, 'error', { text: 'failed', retry: 'session', escalateTo: 'opus' }, 'system')] });
    const calls: unknown[] = [];
    const retryFor = (m: MessageView) => (o?: unknown) => calls.push([m.id, o]);
    const t = mkTask({ status: 'in_progress', needsYou: 'error' });
    const snap = { needsYou: [{ entityId: 'TASK-001', reason: 'error', detail: 'It failed', raisedAt: '' }], questions: [], proposals: [], limitPause: null } as unknown as BoardSnapshot;
    const ui = render(<TaskNextStep pid="p" task={t} snap={snap} run={async () => undefined} ev={async () => undefined} onTab={() => undefined} onRevise={() => undefined} retryFor={retryFor as never} gitActions={null} toast={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry on Opus' }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry without escalating' }));
    expect(calls).toEqual([[1, { escalate: true }], [1, { escalate: false }]]);
    ui.unmount();
    const p = mkTask({ status: 'awaiting_plan_confirm', needsYou: 'plan' });
    const psnap = { needsYou: [{ entityId: 'TASK-001', reason: 'plan', detail: 'd', raisedAt: '' }], questions: [], proposals: [], limitPause: null } as unknown as BoardSnapshot;
    render(<TaskNextStep pid="p" task={p} snap={psnap} run={async () => undefined} ev={async () => undefined} onTab={() => undefined} onRevise={() => undefined} retryFor={() => undefined} gitActions={null} toast={() => undefined} busy />);
    expect((screen.getByRole('button', { name: 'Confirm plan' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('W4: the new banners carry no extra landmark role', async () => {
    const pause = { window: null, opusOnly: false, resetsAt: new Date(Date.now() + 60_000).toISOString(), estimated: false, probeSession: null, hold: false, createdAt: '', updatedAt: '' };
    const a = render(<LimitPauseBanner pause={pause} toast={() => undefined} />);
    expect(a.container.querySelector('.limit-pause')!.hasAttribute('role')).toBe(false);
    a.unmount();
    stubFetch({ 'GET /api/projects/p/tasks/TASK-001/changes': () => ({ base: 'main', branch: 'b', head: 'h', mergeBase: 'h', source: 'worktree', worktree: true, files: [] }) });
    const b = render(<ChangesTab pid="p" task={reviewTask} refreshKey="1" toast={() => undefined} />);
    await screen.findByText(/didn't change any files/);
    expect(b.container.querySelector('.no-file-changes')!.hasAttribute('role')).toBe(false);
    const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'src', 'Proposal.tsx'), 'utf8');
    expect(src).not.toMatch(/<Banner tone="warning" role="note" label=\{`Plan review/);
    void ProposalDock;
  });

  it('W5–W7: paths under the project root are relative; setup output is one counted activity row; groups keep their order around sentences', () => {
    const ms = [
      msg(1, 'tool', { name: 'Read', input: { file_path: 'C:\\proj\\src\\x.ts' } }),
      msg(2, 'tool', { name: 'mcp__specboard__ask_user', input: { questions: [{}] } }),
      msg(3, 'tool', { name: 'Glob', input: { pattern: '**/*.md' } }),
      msg(4, 'setup_log', { text: 'line 1' }, 'system'),
      msg(5, 'setup_log', { text: 'line 2' }, 'system'),
    ];
    const { rows, activity } = buildConvoRows(ms, { threshold: 90, root: 'C:/proj' });
    expect(rows.map((r) => r.kind)).toEqual(['explore', 'milestone', 'explore', 'setup']);
    expect((rows[0] as { calls: { target: string }[] }).calls[0]!.target).toBe('src/x.ts');
    expect((rows[3] as { items: unknown[] }).items).toHaveLength(2);
    expect(activity).toBe(3);
    expect(relPath('C:/proj/a/b.md', 'C:\\proj')).toBe('a/b.md');
  });

  it('W8/W11: escalation status per role; the bar hint with no plan review', async () => {
    const c = (rounds: number, taskRounds: number) => ({ plan_review: { rounds, tasks: false, min_confidence: 90 }, defaults: { review_rounds: taskRounds } }) as never;
    expect(escalationText(1, c(2, 3))).toBe('Active for the planner and the implementer');
    expect(escalationText(1, c(2, 1))).toMatch(/^Active for the planner; inactive for the implementer/);
    expect(escalationText(1, c(1, 1))).toMatch(/^Inactive: 1 plan review round\(s\) and 1 task review round\(s\)/);
    expect(escalationText(0, c(2, 2))).toBe('Off');
    stubFetch({ 'GET /api/projects/p/board': () => ({ config: cfg({ plan_review: { rounds: 0, tasks: true, min_confidence: 90 }, defaults: { review_rounds: 2 } }) }) });
    render(<QualitySection projects={[{ id: 'p', name: 'P' } as never]} toast={() => undefined} />);
    expect(await screen.findByText(/Request plan review is off: request plans are not rated or flagged/)).toBeTruthy();
  });

  it('W9/W10/W13: a proposal flag opens the proposal; request cards show the next step and a paused request', () => {
    const opened: string[] = [];
    const req = { id: 'REQ-001', status: 'active', needsYou: 'proposal', updated: 'u', running: false, queuePosition: null, statusLine: null, limitWaiting: false, proposal: null } as unknown as RequestView;
    const snap = { needsYou: [{ entityId: 'REQ-001', reason: 'proposal', detail: 'A spec proposal from TASK-002', raisedAt: '' }], questions: [], proposals: [{ id: 'PROP-003', request: 'REQ-001', status: 'pending', summary: 's' }], limitPause: null, config: { base_branch: 'main' }, tasks: [] } as unknown as BoardSnapshot;
    render(<RequestNextStep pid="p" request={req} snap={snap} run={async () => undefined} retry={() => undefined} onOpenProposal={(id) => opened.push(id)} toast={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open PROP-003' }));
    expect(opened).toEqual(['PROP-003']);
    const q = { ...snap, questions: [{ entityId: 'REQ-001' }, { entityId: 'REQ-001' }], needsYou: [] } as unknown as BoardSnapshot;
    expect(requestCard({ ...req, status: 'clarifying', needsYou: 'question' } as RequestView, q).note).toBe('Answer 2 questions');
    expect(requestCard({ ...req, status: 'proposed', needsYou: 'approve', proposal: 'PROP-003' } as RequestView, q).note).toBe('Accept plan');
    const paused = { ...snap, limitPause: { resetsAt: new Date(Date.now() + 3600_000).toISOString() } } as unknown as BoardSnapshot;
    expect(requestCard({ ...req, status: 'clarifying', needsYou: null, limitWaiting: true } as RequestView, paused).note).toMatch(/^Paused · resumes \d\d:\d\d$/);
    cleanup();
    render(<RequestNextStep pid="p" request={{ ...req, needsYou: null, limitWaiting: true } as RequestView} snap={paused} run={async () => undefined} retry={() => undefined} onOpenProposal={() => undefined} toast={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Resume now' })).toBeTruthy();
  });

  it('W12: a section forced open later opens, and the forced open is not remembered', async () => {
    const a = render(
      <Section kind="plan_t" summary="Plan">
        <span>p</span>
      </Section>,
    );
    const d = () => a.container.querySelector('details') as HTMLDetailsElement;
    d().open = false;
    fireEvent(d(), new Event('toggle'));
    expect(localStorage.getItem('sb.section.plan_t')).toBe('0');
    a.rerender(
      <Section kind="plan_t" summary="Plan" open>
        <span>p</span>
      </Section>,
    );
    await waitFor(() => expect(d().open).toBe(true));
    fireEvent(d(), new Event('toggle'));
    expect(localStorage.getItem('sb.section.plan_t')).toBe('0');
  });
});

describe('the next-step card survives opening the item (its flag is cleared on open, R11)', () => {
  it('derives the step from the item state: a plan awaiting confirmation, a proposed request', () => {
    const t = mkTask({ status: 'awaiting_plan_confirm', needsYou: null, sections: [{ heading: 'Plan', content: '1. a' }], statusLine: 'Plan ready — needs your OK' });
    const snap = { needsYou: [], questions: [], proposals: [{ id: 'PROP-002', request: 'REQ-001', status: 'pending', summary: 'Spec for it' }], limitPause: null } as unknown as BoardSnapshot;
    const a = render(<TaskNextStep pid="p" task={t} snap={snap} run={async () => undefined} ev={async () => undefined} onTab={() => undefined} onRevise={() => undefined} retryFor={() => undefined} gitActions={null} toast={() => undefined} />);
    expect(a.getByRole('button', { name: 'Confirm plan' })).toBeTruthy();
    a.unmount();
    const req = { id: 'REQ-001', status: 'proposed', proposal: 'PROP-002', needsYou: null, sections: [], planConfidence: null, limitWaiting: false, running: false, queuePosition: null, statusLine: null, updated: 'u' } as unknown as RequestView;
    render(<RequestNextStep pid="p" request={req} snap={snap} run={async () => undefined} retry={() => undefined} onOpenProposal={() => undefined} toast={() => undefined} />);
    expect(screen.getByRole('button', { name: /Review & accept PROP-002/ })).toBeTruthy();
    // the muted line never repeats the status line shown above it
    cleanup();
    const m = render(<TaskNextStep pid="p" task={mkTask({ status: 'planned', needsYou: null, statusLine: 'Waits for TASK-002' })} snap={snap} run={async () => undefined} ev={async () => undefined} onTab={() => undefined} onRevise={() => undefined} retryFor={() => undefined} gitActions={null} toast={() => undefined} />);
    expect(m.container.textContent).toBe('');
  });
});

describe('narrow banners (390 px screenshot fix)', () => {
  it('the banner text keeps a 220px basis so the actions wrap below it instead of squeezing it', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'web', 'src', 'styles.css'), 'utf8');
    expect(/\n\.banner-body \{([^}]*)\}/.exec(css)![1]).toMatch(/flex: 1 1 220px/);
  });
});

describe('W16–W19 (screen review)', () => {
  it('W16: dock content wraps — milestone rows carry the full text and the dock blocks shrink', async () => {
    stubFetch({ 'GET /api/projects/p/entities/REQ-001/messages': () => [msg(1, 'tool', { name: 'mcp__specboard__create_task', input: { title: 'Author the empty-state copy and illustration slot for the list view' } })] });
    render(<Conversation pid="p" entityId="REQ-001" liveMessages={[]} running={false} canReply={false} empty="none" send={async () => ({ delivery: 'queued' as const })} toast={() => undefined} />);
    const row = await screen.findByText(/^Drafted a task: Author the empty-state copy/);
    expect(row.getAttribute('title')).toBe(row.textContent);
    const css = fs.readFileSync(path.join(__dirname, '..', 'web', 'src', 'styles.css'), 'utf8');
    expect(css).toMatch(/\.dock > \*, \.convo > \*, \.next-step > \*, \.section-collapse > \* \{ min-width: 0; max-width: 100%; \}/);
    expect(css).toMatch(/\.msg, \.msg\.milestone,[^{]*\{ overflow-wrap: anywhere; white-space: normal; \}/);
  });

  it('W17: "Suggested" runs the suggested model for every role; W18: no internal references in the role table', () => {
    const s = { ...defaultSettings(), model_tiers: { haiku: 'h-9', sonnet: 's-9', opus: 'o-9' } } as Settings;
    expect(effectivePreview(s, 'clarifier').id).toBe('s-9');
    expect(effectivePreview(s, 'reviewer').id).toBe('s-9');
    expect(effectivePreview(s, 'implementer').id).toBe('s-9');
    expect(effectivePreview(s, 'planner').id).toBe('o-9');
    expect(effectivePreview(s, 'planner', { per_task: true, default: null, max_tier: 'sonnet' }).id).toBe('s-9');
    render(<ModelsSection s={s} save={async () => undefined} projects={[]} toast={() => undefined} />);
    expect(document.body.textContent).not.toMatch(/\b[RD]1?[0-9]-[0-9]+\b|Addendum/);
    expect(screen.queryByLabelText('Default model')).toBeNull();
  });

  it('W19: the card plan summary is body text; the Plan tab drops its duplicate buttons; Merge is Primary only in Review', async () => {
    const t = mkTask({ status: 'awaiting_plan_confirm', needsYou: 'plan', sections: [{ heading: 'Plan', content: '1. a\n2. b' }], plan_first: true, review_rounds: 0, review_at: [], created_via: 'user', parent_task: null, lead: false, branch: 'specboard/TASK-001-x', branchMissing: false } as never);
    stubFetch({
      'GET /api/projects/p/entities/TASK-001/turns': () => [],
      'GET /api/projects/p/entities/TASK-001/messages': () => [],
      'GET /api/projects/p/tasks/TASK-001/pr': () => ({ gh: { available: true }, pr: null, disabled: null }),
    });
    const snap = { project: { id: 'p', root: 'C:/proj' }, config: cfg(), requests: [{ id: 'REQ-001', title: 'R', status: 'active' }], tasks: [t], proposals: [], questions: [], needsYou: [{ entityId: 'TASK-001', reason: 'plan', detail: 'd', raisedAt: '' }], limitPause: null } as unknown as BoardSnapshot;
    const { container } = render(<TaskDetail pid="p" task={t} snap={snap} liveMessages={[]} onClose={() => undefined} toast={() => undefined} />);
    expect(container.querySelector('.next-step .plan-summary')!.tagName).toBe('DIV');
    expect(screen.getAllByRole('button', { name: 'Confirm plan' })).toHaveLength(1);
    const merge = await screen.findByRole('button', { name: /^Merge$/ });
    expect(merge.className).not.toMatch(/primary/);
    expect((merge as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Addendum F: the agent-style control', () => {
  it('two buttons like Density; Normal saves agent_style', () => {
    const save = vi.fn(async () => undefined);
    render(<ModelsSection s={{ ...defaultSettings() } as Settings} save={save} projects={[]} toast={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Concise' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Concise: short messages and summaries; the work itself is unchanged.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Normal' }));
    expect(save).toHaveBeenCalledWith({ agent_style: 'normal' });
  });
});
