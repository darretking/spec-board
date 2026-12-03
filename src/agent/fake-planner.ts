// M15 (smoke runs with --fake): scripted request sessions for FakeAgentRunner({requestFlow: true}).
// The clarifier skips clarification; the planner writes a structured plan (header, three tasks with
// Files / Interfaces / Steps, one docs-only task with the no-tests escape) whose second task
// consumes a signature that differs from what the first produces; the first plan review requests
// changes (a high interfaces finding plus tests / proportion findings), the planner fixes the task
// with update_task, and the second review approves with low files / placeholders findings.
import type { FakeStep, FakeTurnContext } from './fake.js';

const call = (name: string, args: unknown): FakeStep => ({ type: 'call_tool', name, args });
const createdId = (results: string[], n: number): string => {
  const ids = results.map((r) => /Created (TASK-\d+)/.exec(r)?.[1]).filter((x): x is string => !!x);
  return ids[n] ?? 'TASK-001';
};

const PRODUCED = 'parseDueDate(input: string): Date | null';
const CONSUMED_WRONG = 'parseDueDate(input: string, tz?: string): Date | null';

export function fakeRequestSteps(ctx: FakeTurnContext): FakeStep[] {
  const { opts } = ctx;
  const prompt = opts.prompt;
  if (opts.role === 'clarifier') {
    return [
      { type: 'text', text: 'The request is clear enough to plan (fake runner).' },
      call('skip_clarification', { reason: 'Fake runner: the request is clear enough to plan.' }),
    ];
  }
  if (opts.role === 'reviewer') {
    const drafts = [...prompt.matchAll(/^### (TASK-\d+) \(order (\d+)\)/gm)].map((m) => m[1]!);
    const [a = 'TASK-001', b = 'TASK-002', c = 'TASK-003'] = drafts;
    const first = /Review 1 of at most/.test(prompt);
    if (first) {
      return [
        { type: 'text', text: 'Reading the plan, the file map and the checks.' },
        call('read_staged_plan', { part: 'files' }),
        call('submit_plan_review', {
          verdict: 'changes_requested',
          summary: `${b} consumes parseDueDate with a different signature than ${a} produces; the rest of the contract holds.`,
          findings: [
            { severity: 'high', area: 'interfaces', target: b, text: `${b} consumes \`${CONSUMED_WRONG}\` but ${a} produces \`${PRODUCED}\`. Consume the produced signature (from ${a}).` },
            { severity: 'medium', area: 'tests', target: b, text: 'Review focus 2 is covered, but the overdue sort has no test for two tasks with the same due date.' },
            { severity: 'low', area: 'proportion', text: 'The plan is in proportion to the request; no trimming needed.' },
          ],
          confidence: 72,
          confidence_rationale: 'The interface mismatch would break the second task as written; fixing it raises this above the bar.',
        }),
      ];
    }
    return [
      { type: 'text', text: 'The interface now matches; checking the remaining overlaps.' },
      call('submit_plan_review', {
        verdict: 'approve',
        summary: 'The contract is consistent: consumes match produces, each task has a test cycle or a valid no-tests reason, and both review-focus items are covered.',
        findings: [
          { severity: 'low', area: 'files', target: c, text: `README.md is changed by ${b} and ${c} with no dependency between them: expect a small merge.` },
          { severity: 'low', area: 'placeholders', text: 'No placeholders found.' },
        ],
        confidence: 93,
        confidence_rationale: 'Small, well-specified tasks with exact commands; the only risk is the README overlap.',
      }),
    ];
  }
  // planner
  if (/^An independent reviewer requested changes/.test(prompt)) {
    const target = /\] (TASK-\d+): [^\n]*consumes/.exec(prompt)?.[1] ?? 'TASK-002';
    const producer = /\(from (TASK-\d+)\)/.exec(prompt)?.[1] ?? 'TASK-001';
    return [
      { type: 'text', text: `Fixing ${target}: it consumes the signature ${producer} produces.` },
      call('update_task', {
        task: target,
        interfaces: { consumes: [{ name: 'parseDueDate', signature: PRODUCED, from: producer }], produces: [{ name: 'sortByDueDate', signature: 'sortByDueDate(tasks: Task[]): Task[]' }] },
      }),
      call('finish_planning', { spec_impact: 'None — the spec already describes due dates; this plan implements them.' }),
    ];
  }
  return [
    { type: 'text', text: 'Reading the spec and planning this request.' },
    call('set_acceptance_criteria', { markdown: '1. A task can be given a due date (YYYY-MM-DD).\n2. Overdue tasks are listed first.\n3. The README documents due dates.' }),
    call('set_plan', {
      goal: 'Let users give a task a due date and see overdue tasks first.',
      architecture: 'A small pure module parses and validates due dates. The task list sorts by due date using it. The README documents the format.',
      tech_stack: 'TypeScript, Node test runner (npm test)',
      spec: ['index.md'],
      global_constraints: ['Dates are plain YYYY-MM-DD strings; no time zones.', 'No new dependencies.'],
      review_focus: ['Invalid or impossible dates (2025-02-30) are rejected, not rolled over.', 'Tasks without a due date sort after dated ones.'],
      approach: 'Parse first (TASK 1), then sort and show (TASK 2); the README note is independent (TASK 3).',
    }),
    call('create_task', {
      title: 'Parse and validate due dates',
      description: 'Add a pure parser for YYYY-MM-DD due dates.',
      acceptance: '- parseDueDate returns a Date for valid input and null for anything else.',
      model: 'haiku',
      model_reason: 'A small pure function with an obvious approach.',
      files: [
        { path: 'src/due.ts', action: 'create', role: 'parse and validate due dates' },
        { path: 'test/due.test.ts', action: 'create', role: 'tests of the parser' },
      ],
      interfaces: { consumes: [], produces: [{ name: 'parseDueDate', signature: PRODUCED }] },
      steps: [
        { kind: 'test', text: 'Write failing tests: 2025-03-01 parses; 2025-02-30, "", and "tomorrow" return null.', focus: [1] },
        { kind: 'run', text: 'Run the parser tests.', command: 'npm test -- test/due.test.ts', expect: 'fail' },
        { kind: 'implement', text: 'Implement parseDueDate in src/due.ts with a strict regex and a round-trip check.' },
        { kind: 'run', text: 'Run the parser tests again.', command: 'npm test -- test/due.test.ts', expect: 'pass' },
      ],
    }),
    call('create_task', (r: string[]) => ({
      title: 'Sort tasks by due date and show overdue first',
      description: 'Use the parser to sort the task list; overdue tasks first, undated tasks last.',
      acceptance: '- Overdue tasks are listed first; tasks without a due date come last.',
      model: 'sonnet',
      model_reason: 'Normal feature work in two files.',
      depends_on: [createdId(r, 0)],
      files: [
        { path: 'src/tasks.ts', action: 'modify', role: 'the task list and its order' },
        { path: 'test/tasks.test.ts', action: 'modify', role: 'tests of the task order' },
        { path: 'README.md', action: 'modify', role: 'usage note for the sort order' },
      ],
      interfaces: { consumes: [{ name: 'parseDueDate', signature: CONSUMED_WRONG, from: createdId(r, 0) }], produces: [{ name: 'sortByDueDate', signature: 'sortByDueDate(tasks: Task[]): Task[]' }] },
      steps: [
        { kind: 'test', text: 'Write a failing test: an overdue task sorts before a future one, and an undated task sorts last.', focus: [2] },
        { kind: 'run', text: 'Run the task list tests.', command: 'npm test -- test/tasks.test.ts', expect: 'fail' },
        { kind: 'implement', text: 'Add sortByDueDate to src/tasks.ts and use it where the list is rendered.' },
        { kind: 'run', text: 'Run the task list tests again.', command: 'npm test -- test/tasks.test.ts', expect: 'pass' },
        { kind: 'other', text: 'Add one line about the sort order to README.md.' },
      ],
    })),
    call('create_task', {
      title: 'Document due dates in the README',
      description: 'Describe the due date format and the overdue-first order.',
      acceptance: '- The README shows the YYYY-MM-DD format with an example.',
      model: 'haiku',
      model_reason: 'Copy only.',
      files: [{ path: 'README.md', action: 'modify', role: 'user documentation' }],
      steps: [{ kind: 'other', text: 'Add a "Due dates" section to README.md with the format and one example.' }],
      no_tests: 'Docs-only change: the README has nothing to execute.',
    }),
    call('finish_planning', { spec_impact: 'None — the spec already describes due dates; this plan implements them.' }),
  ];
}
