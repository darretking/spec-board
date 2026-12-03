// @vitest-environment happy-dom
/** @jsxImportSource preact */
// M15 UI (§6, R15-11): the plan header, file map, plan checks and task structure in the request
// panel; the old prose Plan fallback; the E-6 defaults and their persistence; the next-step
// summaries; the proposal dock's one-line summary. Plus the Requests view (filters, search, row
// click, empty state).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/preact';
import { FileMapSection, PlanChecksSection, PlanHeaderSection, TaskStructure, TaskStructureRow, fileMapSummary, planSummaryLine, taskPlanSummary } from '../web/src/PlanViews';
import { RequestDetail } from '../web/src/Dock';
import { RequestNextStep, SECTION_DEFAULTS, TaskNextStep } from '../web/src/NextStep';
import { proposalPlanLine } from '../web/src/Proposal';
import { RequestsView, idNumber, matchesFilter, matchesSearch, relativeTime, requestHint } from '../web/src/RequestsView';
import type { BoardSnapshot, RequestView, TaskView } from '../web/src/api';
import { Board, type Filter } from '../web/src/Board';

afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 20));
  vi.unstubAllGlobals();
  try {
    localStorage.clear();
  } catch {
    /* none */
  }
});

function stubFetch() {
  vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => [] }) as unknown as Response);
}

const now = Date.parse('2026-12-03T12:00:00Z');
const HEADER = { goal: 'Let users set due dates.', architecture: 'A parser and a sorter.', techStack: 'TypeScript', spec: ['features/tasks.md'], constraints: ['No new dependencies.'], approach: 'Parser first.' };

function req(o: Partial<RequestView> = {}): RequestView {
  return {
    id: 'REQ-001',
    title: 'Due dates',
    status: 'proposed',
    confidence: 95,
    tasks: ['TASK-001', 'TASK-002'],
    proposal: 'PROP-001',
    created: '2026-12-01T12:00:00Z',
    updated: '2026-12-03T11:00:00Z',
    sections: [
      { heading: 'Original request', content: 'Due dates please.' },
      { heading: 'Plan', content: '### Goal\n\nLet users set due dates.' },
    ],
    column: 'planned',
    progress: { done: 0, total: 2 },
    statusLine: null,
    needsYou: null,
    running: false,
    queuePosition: null,
    session: null,
    round: 0,
    planState: null,
    verificationRun: null,
    planConfidence: null,
    limitWaiting: false,
    planHeader: HEADER,
    reviewFocus: [
      { index: 1, text: 'Impossible dates are rejected.', tasks: ['TASK-001'] },
      { index: 2, text: 'Undated tasks sort last.', tasks: [] },
    ],
    planChecks: [{ level: 'warning', kind: 'files', text: 'README.md is changed by TASK-001 and TASK-002 with no depends_on path between them.' }],
    fileMap: [
      { path: 'src/due.ts', uses: [{ task: 'TASK-001', action: 'create', role: 'the parser' }], overlap: null },
      { path: 'README.md', uses: [{ task: 'TASK-001', action: 'modify', role: 'docs' }, { task: 'TASK-002', action: 'modify', role: 'docs' }], overlap: 'changed by TASK-001 and TASK-002 with no depends_on path between them (a parallel merge conflict risk)' },
    ],
    ...o,
  } as RequestView;
}

function task(o: Partial<TaskView> = {}): TaskView {
  return {
    id: 'TASK-001',
    parent: 'REQ-001',
    title: 'Parser',
    status: 'draft',
    order: 1,
    branch: null,
    spec_refs: [],
    parent_task: null,
    depends_on: [],
    plan_first: true,
    lead: false,
    review_rounds: 1,
    review_at: ['plan'],
    plan_confirmed_at: null,
    created_by: 'agent',
    created_via: 'planner',
    created: '2026-12-01T12:00:00Z',
    updated: '2026-12-01T12:00:00Z',
    sections: [],
    column: 'planned',
    statusLine: null,
    queuePosition: null,
    running: false,
    needsYou: null,
    branchMissing: false,
    effectiveModel: { tier: null, id: null, source: 'default', level: 0, pending: false, clamped: false, requestedTier: null },
    limitWaiting: false,
    noTests: null,
    planLint: null,
    files: [
      { path: 'src/due.ts', action: 'create', role: 'the parser' },
      { path: 'test/due.test.ts', action: 'create', role: 'its tests' },
    ],
    interfaces: { consumes: [{ name: 'today', signature: 'today(): Date', from: 'existing' }], produces: [{ name: 'parseDueDate', signature: 'parseDueDate(s: string): Date | null' }] },
    steps: [
      { kind: 'test', text: 'Write a failing test for 2025-02-30.', focus: [1] },
      { kind: 'run', text: 'Run it.', command: 'npm test -- test/due.test.ts', expect: 'fail' },
      { kind: 'implement', text: 'Implement parseDueDate.' },
      { kind: 'run', text: 'Run it again.', command: 'npm test -- test/due.test.ts', expect: 'pass' },
    ],
    ...o,
  } as TaskView;
}

function snapOf(requests: RequestView[], tasks: TaskView[] = [], o: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    project: { id: 'p', name: 'P', root: 'C:/p', autoPickup: false, needsYou: 0, running: 0, demo: null },
    config: { confidence_threshold: 90, plans: { structured: true } },
    repoState: { kind: 'on_base' },
    baseBehind: [],
    requests,
    tasks,
    proposals: [{ id: 'PROP-001', request: 'REQ-001', originTask: null, status: 'pending', summary: 'No spec changes.', files: 0 }],
    needsYou: [],
    questions: [],
    agents: { running: 0, max: 3 },
    limitPause: null,
    generatedAt: '2026-12-03T12:00:00Z',
    ...o,
  } as unknown as BoardSnapshot;
}

describe('structured plan in the request panel (§6)', () => {
  it('the header: goal, architecture, tech stack, spec links, constraints, review focus with task chips and the "no test" marker', () => {
    const opened: string[] = [];
    const specs: string[] = [];
    render(<PlanHeaderSection request={req()} onOpenTask={(id) => opened.push(id)} onOpenSpec={(p) => specs.push(p)} />);
    expect(document.querySelector('.plan-goal')!.textContent).toBe('Goal: Let users set due dates.');
    expect(screen.getByText('A parser and a sorter.')).toBeTruthy();
    expect(screen.getByText('TypeScript').tagName).toBe('CODE');
    fireEvent.click(screen.getByRole('button', { name: 'spec/features/tasks.md' }));
    expect(specs).toEqual(['features/tasks.md']);
    expect(screen.getByText('No new dependencies.')).toBeTruthy();
    const items = document.querySelectorAll('.review-focus li');
    expect(items).toHaveLength(2);
    fireEvent.click(within(items[0] as HTMLElement).getByRole('button', { name: 'TASK-001' }));
    expect(opened).toEqual(['TASK-001']);
    expect(items[1]!.textContent).toContain('no test'); // text, never colour alone
    expect((document.querySelector('details.sec-plan_header') as HTMLDetailsElement).open).toBe(true); // open while proposed
  });

  it('the file map (collapsed, with its summary) flags overlaps with text; the checks list one line per warning', () => {
    render(<FileMapSection request={req()} />);
    const det = document.querySelector('details.sec-file_map') as HTMLDetailsElement;
    expect(det.open).toBe(false);
    expect(det.querySelector('summary')!.textContent).toContain('2 files · 2 tasks share files');
    expect(det.querySelector('tr.overlap')!.textContent).toContain('Overlap: changed by TASK-001 and TASK-002');
    expect(fileMapSummary(req().fileMap)).toBe('2 files · 2 tasks share files');
    cleanup();
    render(<PlanChecksSection request={req()} />);
    const checks = document.querySelector('details.sec-plan_checks') as HTMLDetailsElement;
    expect(checks.open).toBe(true);
    expect(checks.textContent).toContain('Warning: README.md is changed');
  });

  it('a task row expands to Files, Interfaces (from existing / TASK links) and Steps with Expected chips; the no-tests chip', () => {
    render(<TaskStructure task={task()} />);
    expect(screen.getByText('src/due.ts')).toBeTruthy();
    expect(screen.getByText('parseDueDate(s: string): Date | null')).toBeTruthy();
    expect(document.querySelector('.ts-consumes')!.textContent).toContain('existing code');
    expect([...document.querySelectorAll('.chip.expect-fail, .chip.expect-pass')].map((c) => c.textContent)).toEqual(['Expected: FAIL', 'Expected: PASS']);
    expect(document.querySelector('.ts-steps')!.textContent).toContain('npm test -- test/due.test.ts');
    cleanup();
    render(<TaskStructureRow task={task({ steps: [{ kind: 'other', text: 'Docs.' }], noTests: 'Docs-only change.', interfaces: undefined })} />);
    const det = document.querySelector('details.sec-task_structure') as HTMLDetailsElement;
    expect(det.open).toBe(false);
    expect(det.textContent).toContain('No tests: Docs-only change.');
    cleanup();
    const { container } = render(<TaskStructureRow task={task({ files: undefined, steps: undefined, interfaces: undefined })} />);
    expect(container.innerHTML).toBe(''); // a task without a contract shows nothing
  });

  it('RequestDetail: a structured Plan renders as the header; an old prose Plan falls back to markdown', () => {
    stubFetch();
    const r = req({ status: 'active', needsYou: null });
    const tasks = [task({ status: 'planned' })];
    render(<RequestDetail pid="p" request={r} snap={snapOf([r], tasks)} onClose={() => undefined} onSelectTask={() => undefined} onOpenProposal={() => undefined} toast={() => undefined} />);
    expect(document.querySelector('.sec-plan_header')).toBeTruthy();
    expect(document.querySelector('.sec-req_plan')).toBeNull();
    expect(document.querySelector('.sec-task_structure')).toBeTruthy();
    cleanup();
    const old = req({ status: 'active', planHeader: null, reviewFocus: [], fileMap: [], planChecks: [], sections: [{ heading: 'Plan', content: '1. An old prose plan' }] });
    render(<RequestDetail pid="p" request={old} snap={snapOf([old], [])} onClose={() => undefined} onSelectTask={() => undefined} onOpenProposal={() => undefined} toast={() => undefined} />);
    expect(document.querySelector('.sec-plan_header')).toBeNull();
    expect(document.querySelector('.sec-req_plan')!.textContent).toContain('An old prose plan');
  });

  it('E-6 defaults: header and checks open, file map and task structure closed; a toggle is remembered per browser', () => {
    expect(SECTION_DEFAULTS).toMatchObject({ plan_header: true, plan_checks: true, file_map: false, task_structure: false });
    render(<FileMapSection request={req()} />);
    const det = document.querySelector('details.sec-file_map') as HTMLDetailsElement;
    det.open = true;
    fireEvent(det, new Event('toggle'));
    expect(localStorage.getItem('sb.section.file_map')).toBe('1');
    cleanup();
    render(<FileMapSection request={req()} />);
    expect((document.querySelector('details.sec-file_map') as HTMLDetailsElement).open).toBe(true);
    // a failing localStorage falls back to the default
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
    cleanup();
    render(<FileMapSection request={req()} />);
    expect((document.querySelector('details.sec-file_map') as HTMLDetailsElement).open).toBe(false);
  });
});

describe('next-step summaries (§6, R15-11)', () => {
  it('proposal: "Goal · n tasks · n files · n review-focus items"; task plan: first steps · Files · Steps · test-first', () => {
    const tasks = [task(), task({ id: 'TASK-002' })];
    expect(planSummaryLine(req(), tasks)).toBe('Goal: Let users set due dates. · 2 tasks · 2 files · 2 review-focus items');
    expect(planSummaryLine(req({ planHeader: null }), tasks)).toBeNull();
    expect(taskPlanSummary(task())).toBe('Write a failing test for 2025-02-30. → Run it. · Files 2 · Steps 4 · test-first');
    expect(taskPlanSummary(task({ steps: [{ kind: 'other', text: 'Docs.' }], noTests: 'Docs only change.' }))).toBe('Docs. · Files 2 · Steps 1 · no tests: Docs only change.');
    expect(proposalPlanLine(snapOf([req()], tasks), 'PROP-001')).toEqual({ request: 'REQ-001', line: planSummaryLine(req(), tasks) });
  });

  it('the cards render the summaries; without a contract the plan text shows', () => {
    const r = req();
    render(<RequestNextStep pid="p" request={r} snap={snapOf([r], [task()])} run={async () => undefined} retry={() => undefined} onOpenProposal={() => undefined} toast={() => undefined} />);
    expect(document.querySelector('.plan-summary')!.textContent).toContain('Goal: Let users set due dates.');
    cleanup();
    const t = task({ status: 'awaiting_plan_confirm', sections: [{ heading: 'Plan', content: 'Plan body line' }], planLint: ['a "### Files" heading'] });
    render(<TaskNextStep pid="p" task={t} snap={snapOf([r], [t])} run={async () => undefined} ev={async () => undefined} onTab={() => undefined} onRevise={() => undefined} retryFor={() => undefined} gitActions={null} toast={() => undefined} />);
    expect(document.querySelector('.plan-summary')!.textContent).toContain('Files 2 · Steps 4 · test-first');
    expect(document.body.textContent).toContain('Plan template incomplete: a "### Files" heading');
    cleanup();
    const plain = task({ status: 'awaiting_plan_confirm', files: undefined, steps: undefined, interfaces: undefined, sections: [{ heading: 'Plan', content: 'Plan body line' }] });
    render(<TaskNextStep pid="p" task={plain} snap={snapOf([r], [plain])} run={async () => undefined} ev={async () => undefined} onTab={() => undefined} onRevise={() => undefined} retryFor={() => undefined} gitActions={null} toast={() => undefined} />);
    expect(document.querySelector('.plan-summary')!.textContent).toBe('Plan body line');
  });
});

describe('Requests view', () => {
  const rows = [
    req({ id: 'REQ-001', title: 'Due dates', status: 'active', progress: { done: 1, total: 3 } }),
    req({ id: 'REQ-002', title: 'Login page', status: 'done', progress: { done: 2, total: 2 }, verification: { result: 'pass', run: 1, base_commit: null, at: '2026-12-02T00:00:00Z' } }),
    req({ id: 'REQ-003', title: 'Dark mode', status: 'cancelled', progress: { done: 0, total: 0 } }),
    req({ id: 'REQ-004', title: 'Export CSV', status: 'proposed', progress: { done: 0, total: 2 } }),
  ];
  const ids = () => [...document.querySelectorAll('tbody tr')].map((tr) => tr.querySelector('.mono')!.textContent);

  it('defaults to Open; Done, Cancelled and All filter by status; numbers are right-aligned', () => {
    render(<RequestsView snap={snapOf(rows)} selected={null} onOpen={() => undefined} onNew={() => undefined} now={now} />);
    expect(ids()).toEqual(['REQ-004', 'REQ-001']);
    expect(document.querySelector('tbody tr td.num')!.textContent).toBe('0 / 2');
    fireEvent.click(screen.getByRole('tab', { name: /Done/ }));
    expect(ids()).toEqual(['REQ-002']);
    expect(document.querySelector('.verify-pass')!.textContent).toBe('pass');
    fireEvent.click(screen.getByRole('tab', { name: /Cancelled/ }));
    expect(ids()).toEqual(['REQ-003']);
    fireEvent.click(screen.getByRole('tab', { name: /All/ }));
    expect(ids()).toEqual(['REQ-004', 'REQ-003', 'REQ-002', 'REQ-001']);
    expect(matchesFilter(rows[0]!, 'open')).toBe(true);
    // review fix 6: ids sort by their number (REQ-1000 after REQ-999)
    cleanup();
    render(<RequestsView snap={snapOf([req({ id: 'REQ-999', status: 'active' }), req({ id: 'REQ-1000', status: 'active' })])} selected={null} onOpen={() => undefined} onNew={() => undefined} now={now} />);
    expect(ids()).toEqual(['REQ-1000', 'REQ-999']);
    expect(idNumber('REQ-1000')).toBe(1000);
  });

  it('search matches ID and title; needs-you hint, relative times', () => {
    render(<RequestsView snap={snapOf(rows)} selected={null} onOpen={() => undefined} onNew={() => undefined} now={now} />);
    fireEvent.click(screen.getByRole('tab', { name: /All/ }));
    const box = screen.getByPlaceholderText('Search ID or title');
    fireEvent.input(box, { target: { value: 'login' } });
    expect(ids()).toEqual(['REQ-002']);
    fireEvent.input(box, { target: { value: 'req-003' } });
    expect(ids()).toEqual(['REQ-003']);
    fireEvent.input(box, { target: { value: 'nothing' } });
    expect(screen.getByText('No matching requests.')).toBeTruthy();
    expect(matchesSearch(rows[3]!, 'csv')).toBe(true);
    expect(requestHint(rows[3]!, snapOf(rows))).toBe('Accept plan');
    expect(relativeTime('2026-12-01T12:00:00Z', now)).toBe('2 d ago');
    expect(relativeTime('2026-12-03T11:00:00Z', now)).toBe('1 h ago');
  });

  it('clicking a row (or its ID) opens the request; the empty state offers New request', () => {
    const opened: string[] = [];
    let created = 0;
    render(<RequestsView snap={snapOf(rows)} selected="REQ-001" onOpen={(id) => opened.push(id)} onNew={() => created++} now={now} />);
    fireEvent.click(screen.getByText('Export CSV'));
    fireEvent.click(screen.getByRole('button', { name: 'Open REQ-001 Due dates' }));
    expect(opened).toEqual(['REQ-004', 'REQ-001']);
    expect(document.querySelector('tr.selected')!.textContent).toContain('REQ-001');
    cleanup();
    render(<RequestsView snap={snapOf([])} selected={null} onOpen={() => undefined} onNew={() => created++} now={now} />);
    expect(screen.getByText('No requests yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /New request/ }));
    expect(created).toBe(1);
  });
});

describe('board filter: done and cancelled requests fall away by default', () => {
  const lanes = () => [...document.querySelectorAll('.board .grid')].map((g) => g.textContent ?? '');
  const snap = () =>
    snapOf([
      req({ id: 'REQ-001', title: 'Open one', status: 'active', planHeader: null }),
      req({ id: 'REQ-002', title: 'Shipped one', status: 'done', planHeader: null }),
      req({ id: 'REQ-003', title: 'Dropped one', status: 'cancelled', planHeader: null }),
    ]);
  const show = (filter: Filter) => render(<Board snap={snap()} filter={filter} selected={null} onSelect={() => undefined} onDropTask={() => undefined} onOpenProposal={() => undefined} highlightRequest={null} />);

  it('Open hides done and cancelled; Done, Cancelled and All bring them back', () => {
    show({ kind: 'open' });
    expect(lanes().some((t) => t.includes('Open one'))).toBe(true);
    expect(lanes().some((t) => t.includes('Shipped one') || t.includes('Dropped one'))).toBe(false);
    cleanup();
    show({ kind: 'done' });
    expect(lanes().some((t) => t.includes('Shipped one'))).toBe(true);
    expect(lanes().some((t) => t.includes('Open one') || t.includes('Dropped one'))).toBe(false);
    cleanup();
    show({ kind: 'cancelled' });
    expect(lanes().some((t) => t.includes('Dropped one'))).toBe(true);
    expect(lanes().some((t) => t.includes('Open one') || t.includes('Shipped one'))).toBe(false);
    cleanup();
    show({ kind: 'all' });
    for (const t of ['Open one', 'Shipped one', 'Dropped one']) expect(lanes().some((l) => l.includes(t))).toBe(true);
  });

  it('when only closed requests exist, Open says where they went', () => {
    render(<Board snap={snapOf([req({ id: 'REQ-002', status: 'done', planHeader: null })])} filter={{ kind: 'open' }} selected={null} onSelect={() => undefined} onDropTask={() => undefined} onOpenProposal={() => undefined} highlightRequest={null} />);
    expect(screen.getByText(/No open requests/)).toBeTruthy();
  });
});
