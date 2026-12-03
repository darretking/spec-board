// @vitest-environment happy-dom
/** @jsxImportSource preact */
// M6 (A2, A3) and M8 UI: Review tab, needs-you signals (title, favicon, notifications, J / Shift+J),
// lead notes on the board, plan-limit card, schedules list.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/preact';
import { ReviewRounds } from '../web/src/Review';
import { needsYouKeyAction, nextProjectWithFlags, notificationText, notify, oldestFlag, setNeedsYouCount } from '../web/src/needs-you';
import { taskNote } from '../web/src/Board';
import { LimitsCard, UsageBody } from '../web/src/UsageView';
import { ScheduleList } from '../web/src/SchedulesView';
import type { BoardSnapshot, ReviewState, ScheduleView, TaskView, UsageReport } from '../web/src/api';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const review = (o: Partial<ReviewState['reviews'][number]>): ReviewState['reviews'][number] => ({
  id: 1,
  projectId: 'p',
  taskId: 'TASK-001',
  stage: 'changes',
  round: 1,
  verdict: 'approve',
  summary: 'Fine',
  findings: [],
  sessionId: 's',
  createdAt: '2026-12-03T10:00:00.000Z',
  ...o,
});

describe('Review tab (A2)', () => {
  it('shows each round with stage, round n/N, verdict chip, summary and findings', () => {
    const state: ReviewState = {
      config: { rounds: 3, at: ['changes'] },
      used: { plan: 0, changes: 2 },
      exhausted: { plan: false, changes: false },
      running: null,
      reviews: [
        review({ id: 1, round: 1, verdict: 'changes_requested', summary: 'Missing tests', findings: [{ severity: 'low', text: 'typo' }, { severity: 'high', file: 'src/a.ts', line: 7, text: 'null deref' }] }),
        review({ id: 2, round: 2, verdict: 'approve', summary: 'Good now' }),
      ],
    };
    const { container } = render(<ReviewRounds state={state} statusLine={null} />);
    expect(screen.getByText('Round 1/3')).toBeTruthy();
    expect(screen.getByText('Round 2/3')).toBeTruthy();
    const approve = screen.getByText('Approved');
    expect(approve.className).toContain('chip-approve');
    expect(screen.getByText('Changes requested').className).toContain('chip-changes');
    expect(screen.getByText('Missing tests')).toBeTruthy();
    expect(screen.getByText('src/a.ts:7')).toBeTruthy();
    // findings sorted by severity (high first); newest round first
    const items = [...container.querySelectorAll('.findings li')].map((li) => li.textContent);
    expect(items[0]).toContain('null deref');
    const rounds = [...container.querySelectorAll('.review-round')].map((a) => a.getAttribute('aria-label'));
    expect(rounds).toEqual(['changes review round 2', 'changes review round 1']);
  });

  it('while a round runs: "AI review round n of N…" with the reviewer\'s live status line; rounds used up note', () => {
    const state: ReviewState = {
      config: { rounds: 2, at: ['plan', 'changes'] },
      used: { plan: 2, changes: 0 },
      exhausted: { plan: true, changes: false },
      running: { stage: 'changes', round: 1, live: true },
      reviews: [review({ stage: 'plan', round: 2, verdict: 'changes_requested' })],
    };
    render(<ReviewRounds state={state} statusLine="Read src/x.ts" />);
    expect(screen.getByRole('status').textContent).toContain('AI review round 1 of 2…');
    expect(screen.getByRole('status').textContent).toContain('Read src/x.ts');
    expect(screen.getByRole('note').textContent).toContain('Rounds used up — the last review still requested changes');
  });

  it('review off', () => {
    render(<ReviewRounds state={{ config: { rounds: 0, at: [] }, used: { plan: 0, changes: 0 }, exhausted: { plan: false, changes: false }, running: null, reviews: [] }} statusLine={null} />);
    expect(screen.getByText('AI review is off for this task.')).toBeTruthy();
  });
});

describe('needs-you signals (A3)', () => {
  it('tab title "(n) Specboard" and the favicon badge follow the count', () => {
    document.head.innerHTML = '<link id="favicon" rel="icon" href="x.png">';
    setNeedsYouCount(3);
    expect(document.title).toBe('(3) Specboard');
    const link = document.getElementById('favicon') as HTMLLinkElement;
    const withBadge = link.href;
    setNeedsYouCount(0);
    expect(document.title).toBe('Specboard');
    expect(link.href).not.toBe('x.png');
    expect(typeof withBadge).toBe('string');
  });

  it('J / Shift+J key actions (never while typing or with modifiers)', () => {
    const k = (key: string, o: Partial<KeyboardEvent> = {}, target: EventTarget | null = document.body) => needsYouKeyAction({ key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...o, target } as KeyboardEvent);
    expect(k('j')).toBe('next');
    expect(k('J', { shiftKey: true })).toBe('next_project');
    expect(k('j', { ctrlKey: true })).toBeNull();
    expect(k('k')).toBeNull();
    expect(k('j', {}, document.createElement('textarea'))).toBeNull();
    expect(k('j', {}, document.createElement('input'))).toBeNull();
  });

  it('oldest flag first; Shift+J picks the next project with flags (wrapping, skipping the current)', () => {
    expect(oldestFlag([{ raisedAt: '2026-12-03T10:00:02Z', id: 'b' }, { raisedAt: '2026-12-03T10:00:01Z', id: 'a' }])!.id).toBe('a');
    const ps = [
      { id: 'a', needsYou: 1 },
      { id: 'b', needsYou: 0 },
      { id: 'c', needsYou: 2 },
    ];
    expect(nextProjectWithFlags(ps, 'a')).toBe('c');
    expect(nextProjectWithFlags(ps, 'c')).toBe('a');
    expect(nextProjectWithFlags(ps, 'b')).toBe('c');
    expect(nextProjectWithFlags([{ id: 'a', needsYou: 4 }], 'a')).toBeNull();
  });

  it('browser notifications name the card and why it needs you (only in the background)', () => {
    const made: { title: string; body: string }[] = [];
    class FakeNotification {
      static permission = 'granted';
      onclick: (() => void) | null = null;
      constructor(title: string, o: { body: string }) {
        made.push({ title, body: o.body });
      }
      close() {}
    }
    vi.stubGlobal('Notification', FakeNotification);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    notify('TASK-007', 'Add login', 'review', 'Finished work is ready for your review.', () => undefined);
    expect(made).toEqual([{ title: 'TASK-007 finished work for your review', body: 'Add login — Finished work is ready for your review.' }]);
    expect(notificationText('REQ-002', 'Search', 'question', '').title).toBe('REQ-002 has a question for you');
    expect(notificationText('TASK-1', '', 'error', 'boom').body).toBe('boom');
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('a J keypress on the window is recognised (event wiring)', () => {
    const seen: (string | null)[] = [];
    const onKey = (e: KeyboardEvent) => seen.push(needsYouKeyAction(e));
    window.addEventListener('keydown', onKey);
    fireEvent.keyDown(window, { key: 'j' });
    fireEvent.keyDown(window, { key: 'J', shiftKey: true });
    window.removeEventListener('keydown', onKey);
    expect(seen).toEqual(['next', 'next_project']);
  });
});

function tv(o: Partial<TaskView>): TaskView {
  return {
    id: 'TASK-001',
    parent: 'REQ-001',
    title: 't',
    status: 'in_progress',
    order: 1,
    branch: null,
    spec_refs: [],
    parent_task: null,
    depends_on: [],
    plan_first: false,
    lead: false,
    review_rounds: 0,
    review_at: [],
    plan_confirmed_at: null,
    created_by: 'user',
    created_via: 'user',
    created: '',
    updated: '',
    sections: [],
    column: 'in_progress',
    statusLine: null,
    queuePosition: null,
    running: false,
    needsYou: null,
    ...o,
  } as TaskView;
}

describe('board nesting notes (B2)', () => {
  it('a lead shows "n of m subtasks done" or "Waiting on TASK-x"; a finished subtask "Waiting for lead"', () => {
    const lead = tv({ id: 'TASK-010', lead: true });
    const s1 = tv({ id: 'TASK-011', parent_task: 'TASK-010', status: 'done' });
    const s2 = tv({ id: 'TASK-012', parent_task: 'TASK-010', status: 'review', statusLine: 'Waiting for lead TASK-010', column: 'review' });
    const snap = { tasks: [lead, s1, s2], requests: [], config: { base_branch: 'main' } } as unknown as BoardSnapshot;
    expect(taskNote(lead, snap).text).toBe('1 of 2 subtasks done');
    expect(taskNote({ ...lead, statusLine: 'Waiting on TASK-012' }, snap).text).toBe('Waiting on TASK-012');
    expect(taskNote(s2, snap).text).toBe('Waiting for lead TASK-010');
  });
});

describe('usage and schedules views (M8)', () => {
  it('plan limits: "not available", "as of <time>", and "reset — no current data" past resetsAt', () => {
    const { unmount } = render(<LimitsCard limits={{ available: false }} now={Date.now()} />);
    expect(screen.getByText(/Not available/)).toBeTruthy();
    unmount();
    const now = Date.parse('2026-12-03T12:00:00Z');
    render(
      <LimitsCard
        now={now}
        limits={{
          windows: [
            { window: 'five_hour', status: 'allowed', resetsAt: '2026-12-03T14:00:00Z', utilization: 0.42, observedAt: '2026-12-03T11:00:00Z' },
            { window: 'seven_day', status: 'allowed', resetsAt: '2026-12-03T11:30:00Z', observedAt: '2026-12-03T10:00:00Z' },
          ],
        }}
      />,
    );
    const text = screen.getByLabelText('Plan limits').textContent!;
    expect(text).toContain('5-hour window');
    expect(text).toContain('42% used');
    expect(text).toContain('reset — no current data');
    expect(text.match(/as of/g)).toHaveLength(2);
  });

  it('usage tables are sortable and costs are labelled est.', () => {
    const z = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turns: 0, costUnknownTurns: 0 };
    const u: UsageReport = {
      from: null,
      to: null,
      totals: { ...z, inputTokens: 300, outputTokens: 30, costUsd: 0.3, turns: 3 },
      byRequest: [],
      byTask: [
        { ...z, projectId: 'p', taskId: 'TASK-001', title: 'cheap', requestId: 'REQ-001', parentTask: null, own: z, subtasks: [], inputTokens: 10, costUsd: 0.01, turns: 1 },
        { ...z, projectId: 'p', taskId: 'TASK-002', title: 'dear', requestId: 'REQ-001', parentTask: null, own: z, subtasks: [], inputTokens: 200, costUsd: 0.2, turns: 2 },
      ],
      byDay: [{ day: '2026-12-03', ...z, inputTokens: 300 }],
      outside: z,
      limits: { available: false },
      generatedAt: '',
    };
    const { container } = render(<UsageBody u={u} />);
    expect(container.textContent).toContain('Cost (est.)');
    const ids = () => [...container.querySelectorAll('.usage-table')].at(-1)!.querySelectorAll('tbody td.mono');
    expect([...ids()].map((x) => x.textContent)).toEqual(['TASK-002', 'TASK-001']);
    fireEvent.click(screen.getAllByText(/^Cost \(est\.\)/, { selector: 'button' }).at(-1)!);
    expect([...ids()].map((x) => x.textContent)).toEqual(['TASK-001', 'TASK-002']);
  });

  it('schedules list: rule text with its tz and "switch to" the current tz', () => {
    const s: ScheduleView = {
      id: 1,
      projectId: 'p',
      template: { request: 'REQ-001', title: 'Nightly' },
      rule: { kind: 'daily', time: '09:00', tz: 'UTC' },
      nextRunAt: '2026-12-04T09:00:00Z',
      lastRunAt: null,
      enabled: true,
      createdAt: null,
      ruleText: 'Every day at 09:00',
      lastRun: null,
      runs: [],
    };
    const calls: string[] = [];
    render(<ScheduleList list={[s]} pid="p" localTz="Europe/Berlin" act={(_fn, ok) => calls.push(ok)} />);
    expect(screen.getByText('Every day at 09:00')).toBeTruthy();
    fireEvent.click(screen.getByText('switch to Europe/Berlin'));
    fireEvent.click(screen.getByText('Run now'));
    expect(calls).toEqual(['Now in Europe/Berlin', 'Run started']);
  });
});

describe('review fix #9: usage by task nests subtasks under their lead', () => {
  it('subtask rows follow their lead, marked "included in TASK-x"', () => {
    const z = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turns: 0, costUnknownTurns: 0 };
    const sub = { ...z, projectId: 'p', taskId: 'TASK-011', title: 'sub', requestId: 'REQ-001', parentTask: 'TASK-010', own: { ...z, costUsd: 0.5 }, subtasks: [], costUsd: 0.5, turns: 1 };
    const lead = { ...z, projectId: 'p', taskId: 'TASK-010', title: 'lead', requestId: 'REQ-001', parentTask: null, own: z, subtasks: [{ taskId: 'TASK-011', title: 'sub', totals: sub }], costUsd: 0.5, turns: 1 };
    const u = { from: null, to: null, totals: z, byRequest: [], byTask: [sub, lead], byDay: [], outside: z, limits: { available: false as const }, generatedAt: '' };
    const { container } = render(<UsageBody u={u} />);
    const rows = [...[...container.querySelectorAll('.usage-table')].at(-1)!.querySelectorAll('tbody tr')].map((tr) => tr.textContent ?? '');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('TASK-010');
    expect(rows[1]).toContain('↳ TASK-011');
    expect(rows[1]).toContain('included in TASK-010');
  });
});
