// M15 structured plans (m15 contract, R15-1…R15-14): tool validation (§4, R15-5, R15-10),
// update_task (R15-7), planChecks (§4, R15-9), rendering and lenient reading (R15-2, R15-4),
// prompts (§1.3, §2, §3, §5, §7, R15-8), the ExitPlanMode lint (§3, R15-3), the high-finding rule
// (D15-7, R15-13), the fake-runner end to end flow, the demo bundle (R15-12) and R15-14.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createToolset, HIGH_FINDING_REFUSAL } from '../src/mcp/tools.js';
import type { SessionCaller } from '../src/mcp/types.js';
import type { ProjectRegistry } from '../src/core/registry.js';
import type { AgentRole } from '../src/agent/types.js';
import { planChecks, fileMap, PROPORTION_MIN_BYTES, taskContractProblems } from '../src/core/plan-checks.js';
import { parseTask, serializeTask, newTask } from '../src/model/task.js';
import { parseRequest, serializeRequest, newRequest } from '../src/model/request.js';
import { renderSteps, taskPlanLint, codeFence, hasPlanHeader } from '../src/model/plan.js';
import { setSection } from '../src/model/markdown.js';
import { CONCISE_STYLE, PLAN_REVIEW_PROMPT_CAP, PLAN_TEMPLATE, planReviewerPrompt, reviewerPrompt, rolePrompt } from '../src/agent/roles.js';
import { PlanLintGate } from '../src/agent/plan-lint.js';
import { FakeAgentRunner, FAKE_TASK_PLAN, type FakeStep } from '../src/agent/fake.js';
import { validateProject } from '../src/validate/validate.js';
import { requestContext } from '../src/orchestrator/orchestrator.js';
import type { PlanStep, RequestDoc, TaskDoc } from '../src/model/types.js';
import { cleanupDirs, makePlainProject, makeRuntime, makeService, waitFor, type Runtime } from './helpers.js';

type Svc = ReturnType<typeof makeService>;
let env: Svc | null = null;
let rt: Runtime | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
  if (rt) await rt.close().catch(() => undefined);
  rt = null;
  cleanupDirs();
});

function setup(structured = true): Svc {
  env = makeService({ root: makePlainProject('M15', { rounds: 0, tasks: false }, false, structured) });
  return env;
}

function planner(e: Svc, rid: string, role: AgentRole = 'planner') {
  const row = e.store.createSession({ projectId: 'p', entityId: rid, requestId: rid, role, cwd: e.home, mode: 'edit', round: 0 });
  const s: SessionCaller = { kind: 'session', projectId: 'p', sessionId: row.id, entityId: rid, role, taskId: null, requestId: rid, round: 0 };
  const tools = createToolset({ registry: { get: () => e.svc } as unknown as ProjectRegistry, store: e.store }, s);
  return async (name: string, args: unknown = {}) => {
    const t = tools.find((x) => x.name === name);
    if (!t) return { text: `No such tool: ${name}`, isError: true };
    return t.handler(args);
  };
}

function planningRequest(e: Svc, text = 'Add due dates'): string {
  const rid = e.svc.createRequest('user', { text }).frontmatter.id;
  expect(e.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'clear' }).ok).toBe(true);
  return rid;
}

const HEADER = { goal: 'Add due dates.', architecture: 'A parser and a sorter.', tech_stack: 'TypeScript', spec: ['index.md'], global_constraints: ['No new dependencies.'], review_focus: ['Impossible dates are rejected.'] };
const CYCLE: PlanStep[] = [
  { kind: 'test', text: 'Write a failing test for 2025-02-30.', focus: [1] },
  { kind: 'run', text: 'Run it.', command: 'npm test -- test/due.test.ts', expect: 'fail' },
  { kind: 'implement', text: 'Implement parseDueDate.' },
  { kind: 'run', text: 'Run it again.', command: 'npm test -- test/due.test.ts', expect: 'pass' },
];
const TASK_A = {
  title: 'Parser',
  description: 'Parse due dates.',
  acceptance: '- parses',
  files: [
    { path: 'src/due.ts', action: 'create', role: 'the parser' },
    { path: 'test/due.test.ts', action: 'create', role: 'its tests' },
  ],
  interfaces: { produces: [{ name: 'parseDueDate', signature: 'parseDueDate(s: string): Date | null' }] },
  steps: CYCLE,
};

// ------------------------------------------------------------------ §4 tool validation

describe('create_task validation (§4, R15-5, R15-10)', () => {
  it('rejects each contract error with its text', async () => {
    const e = setup();
    const run = planner(e, planningRequest(e));
    const base = { title: 'T', description: 'd', files: TASK_A.files, steps: CYCLE };
    const bad = async (args: Record<string, unknown>, re: RegExp) => {
      const r = await run('create_task', { ...base, ...args });
      expect(r.isError, r.text).toBe(true);
      expect(r.text).toMatch(re);
    };
    await bad({ files: [] }, /files: list every file/);
    await bad({ files: [{ path: 'C:\\x\\a.ts', action: 'modify', role: 'r' }] }, /must be relative/);
    await bad({ files: [{ path: '\\\\server\\share\\a.ts', action: 'modify', role: 'r' }] }, /must be relative/);
    await bad({ files: [{ path: '/etc/a.ts', action: 'modify', role: 'r' }] }, /must be relative/);
    await bad({ files: [{ path: 'src/../../a.ts', action: 'modify', role: 'r' }] }, /must not contain "\.\."/);
    await bad({ files: [{ path: 'Spec\\features\\a.md', action: 'modify', role: 'r' }] }, /spec\/ or board\//);
    await bad({ files: [{ path: 'BOARD/config.yml', action: 'modify', role: 'r' }] }, /spec\/ or board\//);
    await bad({ steps: [] }, /steps: give the steps/);
    await bad({ steps: [{ kind: 'test', text: 't' }, { kind: 'run', text: 'r' }] }, /step 2\) is a run step: it needs the exact command/);
    await bad({ interfaces: { consumes: [{ name: 'x', signature: 'x()', from: 'TASK-099' }] } }, /from TASK-099 is not a draft task/);
    await bad({ steps: [CYCLE[2], CYCLE[0], CYCLE[1], CYCLE[3]] }, /follow the test cycle in order/);
    await bad({ steps: [{ kind: 'other', text: 'docs' }], no_tests: 'docs' }, /at least 10 characters/);
    await bad({ description: 'x'.repeat(17_000) }, /the limit is 16 KB/);
    expect(e.svc.getRequest(e.svc.repo.listRequests()[0]!.frontmatter.id).frontmatter.tasks).toEqual([]);
  });

  it('accepts backslash paths (normalised), a docs-only no-tests task, a TODO-app step and a TBD step (warning only)', async () => {
    const e = setup();
    const rid = planningRequest(e);
    const run = planner(e, rid);
    const ok = await run('create_task', { ...TASK_A, files: [{ path: 'src\\due.ts', action: 'create', role: 'the parser' }, { path: 'test/due.test.ts', action: 'modify', role: 'tests' }] });
    expect(ok.isError, ok.text).toBeFalsy();
    expect(e.svc.getTask('TASK-001').frontmatter.files![0]!.path).toBe('src/due.ts');
    const docs = await run('create_task', { title: 'Docs', description: 'd', files: [{ path: 'README.md', action: 'modify', role: 'docs' }], steps: [{ kind: 'other', text: 'Describe due dates.' }], no_tests: 'Docs-only change, nothing to run.' });
    expect(docs.isError, docs.text).toBeFalsy();
    const todo = await run('create_task', { title: 'TODO app list', description: 'd', files: [{ path: 'src/todo.ts', action: 'create', role: 'todo list' }], steps: [{ kind: 'test', text: 'Test the TODO-app list renders.' }, CYCLE[1], { kind: 'implement', text: 'TBD' }, CYCLE[3]] });
    expect(todo.isError, todo.text).toBeFalsy();
    const checks = planChecks({ req: e.svc.getRequest(rid), drafts: ['TASK-001', 'TASK-002', 'TASK-003'].map((t) => e.svc.getTask(t)) });
    const ph = checks.filter((c) => c.kind === 'placeholders');
    expect(ph).toHaveLength(1);
    expect(ph[0]).toMatchObject({ level: 'warning', task: 'TASK-003' });
    expect(ph[0]!.text).toMatch(/TBD/);
    // the docs task touches no code: no warning about it
    expect(checks.some((c) => c.kind === 'tests')).toBe(false);
  });

  it('plans.structured: false accepts the M14 shape (no contract), but set_plan still needs the header fields', async () => {
    const e = setup(false);
    const rid = planningRequest(e);
    const run = planner(e, rid);
    expect((await run('create_task', { title: 'T', description: 'd' })).isError).toBeFalsy();
    expect((await run('set_plan', { markdown: '1. do' })).isError).toBe(true);
    expect((await run('set_plan', { goal: 'g', architecture: 'a' })).isError).toBeFalsy();
    await run('set_acceptance_criteria', { markdown: '- ok' });
    expect((await run('finish_planning', { spec_impact: 'None — x' })).isError).toBeFalsy();
  });
});

describe('update_task (R15-7)', () => {
  it('changes a draft in place, never the model, refuses cycles, and planHash follows the new fields', async () => {
    const e = setup();
    const rid = planningRequest(e);
    const run = planner(e, rid);
    await run('set_plan', HEADER);
    await run('create_task', TASK_A);
    await run('create_task', { ...TASK_A, title: 'B', files: [{ path: 'src/b.ts', action: 'create', role: 'b' }], interfaces: {}, steps: CYCLE.map((s) => ({ ...s, focus: undefined })), depends_on: ['TASK-001'] });
    const h0 = e.svc.planHash(rid, []);
    expect((await run('update_task', { task: 'TASK-002', model: 'opus' })).text).toMatch(/set_task_model/);
    expect((await run('update_task', { task: 'TASK-001', depends_on: ['TASK-002'] })).text).toMatch(/cycle/);
    expect((await run('update_task', { task: 'TASK-002', steps: [] })).text).toMatch(/steps: give the steps/);
    const ok = await run('update_task', { task: 'TASK-002', interfaces: { consumes: [{ name: 'parseDueDate', signature: 'parseDueDate(s: string): Date | null', from: 'TASK-001' }] }, title: 'B2' });
    expect(ok.isError, ok.text).toBeFalsy();
    const t = e.svc.getTask('TASK-002').frontmatter;
    expect(t.title).toBe('B2');
    expect(t.interfaces!.consumes[0]!.from).toBe('TASK-001');
    expect(t.steps).toHaveLength(4); // untouched
    const h1 = e.svc.planHash(rid, []);
    expect(h1).not.toBe(h0);
    for (const patch of [{ no_tests: 'Nothing to run here at all.' }, { files: [{ path: 'src/c.ts', action: 'create', role: 'c' }] }]) {
      await run('update_task', { task: 'TASK-002', ...patch });
      const h = e.svc.planHash(rid, []);
      expect(h).not.toBe(h1);
    }
    const h2 = e.svc.planHash(rid, []);
    await run('set_plan', { ...HEADER, review_focus: ['Another focus.'] });
    expect(e.svc.planHash(rid, [])).not.toBe(h2);
  });
});

describe('review fixes 4 and 7: planHash of M14 plans; a stale Steps section', () => {
  it('an M14-shaped plan (no contract fields, no review_focus) keeps the M14 hash', () => {
    const e = setup(false);
    const rid = planningRequest(e);
    e.svc.setRequestSection(rid, 'Acceptance criteria', '- ok');
    e.svc.setRequestSection(rid, 'Plan', '1. an M14 plan');
    e.svc.createTask('agent', { request: rid, title: 'T', description: 'd', acceptance: '- a', createdVia: 'planner', spec_refs: ['api.md'] });
    const r = e.svc.getRequest(rid);
    const sec = (h: string) => (r.sections.find((s) => s.heading === h)?.content ?? '').trim();
    const t = e.svc.getTask('TASK-001');
    const tsec = (h: string) => t.sections.find((s) => s.heading === h)?.content ?? '';
    const f = t.frontmatter;
    const m14 = createHash('sha256')
      .update(JSON.stringify([sec('Acceptance criteria'), sec('Plan'), sec('Spec impact'), [[f.id, f.order, f.title, f.depends_on, f.spec_refs, tsec('Description'), tsec('Acceptance criteria')]], []]))
      .digest('hex');
    expect(e.svc.planHash(rid, [])).toBe(m14);
  });

  it('structured off: update_task steps: [] removes the regenerated ## Steps section', async () => {
    const e = setup(false);
    const rid = planningRequest(e);
    const run = planner(e, rid);
    await run('create_task', { title: 'T', description: 'd', steps: [{ kind: 'other', text: 'Do it.' }] });
    const file = () => fs.readFileSync(e.svc.repo.findFile('TASK-001')!.absPath, 'utf8');
    expect(file()).toContain('## Steps');
    expect((await run('update_task', { task: 'TASK-001', steps: [] })).isError).toBeFalsy();
    expect(file()).not.toContain('## Steps');
    expect(e.svc.getTask('TASK-001').frontmatter.steps).toBeUndefined();
  });
});

// ------------------------------------------------------------------ planChecks

function req(focus: string[] = [], plan = '### Goal\n\nG'): RequestDoc {
  const r = newRequest({ id: 'REQ-001', title: 'R', text: 'Short request text.' });
  r.frontmatter.status = 'clarifying';
  if (focus.length) r.frontmatter.review_focus = focus;
  r.sections = setSection(r.sections, 'Plan', plan, ['Original request', 'Plan']);
  return r;
}
function task(id: string, o: Partial<TaskDoc['frontmatter']> = {}): TaskDoc {
  const t = newTask({ id, parent: 'REQ-001', title: id, created_via: 'planner' });
  t.frontmatter.status = 'draft';
  Object.assign(t.frontmatter, { files: [{ path: `src/${id}.ts`, action: 'create', role: 'r' }], steps: CYCLE.map((s) => ({ ...s, focus: undefined })), ...o });
  return t;
}
const kinds = (c: ReturnType<typeof planChecks>) => c.map((x) => `${x.level}:${x.kind}`);

describe('planChecks (§4, R15-5, R15-6, R15-9)', () => {
  it('a clean plan has no checks; a missing header is an error', () => {
    const a = task('TASK-001', { interfaces: { consumes: [], produces: [{ name: 'f', signature: 'f(a: number): void' }] }, steps: CYCLE });
    const b = task('TASK-002', { depends_on: ['TASK-001'], interfaces: { consumes: [{ name: 'f', signature: 'f(a:  number):\n void', from: 'TASK-001' }], produces: [] } });
    expect(planChecks({ req: req(['focus one']), drafts: [a, b] })).toEqual([]); // whitespace-only signature difference
    expect(kinds(planChecks({ req: req([], '1. prose plan'), drafts: [task('TASK-001')] }))).toEqual(['error:header']);
  });

  it('every error kind: untagged and dangling focus, not produced, missing dependency, two creators', () => {
    const a = task('TASK-001', { files: [{ path: 'src/x.ts', action: 'create', role: 'r' }], steps: [{ ...CYCLE[0]!, focus: [3] }, ...CYCLE.slice(1)] });
    const b = task('TASK-002', { files: [{ path: 'SRC/x.ts', action: 'create', role: 'r' }], interfaces: { consumes: [{ name: 'g', signature: 'g()', from: 'TASK-001' }], produces: [] } });
    const c = planChecks({ req: req(['one']), drafts: [a, b] });
    expect(c.filter((x) => x.level === 'error').map((x) => x.kind).sort()).toEqual(['dependencies', 'files', 'focus', 'focus', 'interfaces']);
    expect(c.find((x) => x.kind === 'interfaces')!.text).toMatch(/TASK-001 does not produce it/);
  });

  it('a transitive depends_on satisfies a consumer; warnings: two producers, signature, overlap, no-tests code, code share', () => {
    const a = task('TASK-001', { interfaces: { consumes: [], produces: [{ name: 'f', signature: 'f(): A' }] } });
    const b = task('TASK-002', { depends_on: ['TASK-001'], files: [{ path: 'src/shared.ts', action: 'modify', role: 'r' }] });
    const c = task('TASK-003', { depends_on: ['TASK-002'], interfaces: { consumes: [{ name: 'f', signature: 'f(): B', from: 'TASK-001' }], produces: [{ name: 'f', signature: 'f(): A' }] }, files: [{ path: 'src/shared.ts', action: 'modify', role: 'r' }] });
    const d = task('TASK-004', { files: [{ path: 'src/shared.ts', action: 'modify', role: 'r' }, { path: 'src/d.ts', action: 'create', role: 'r' }], steps: [{ kind: 'other', text: 'x', code: 'let a = 1' }], no_tests: 'Nothing to run here at all.' });
    const checks = planChecks({ req: req(), drafts: [a, b, c, d] });
    expect(checks.some((x) => x.kind === 'dependencies')).toBe(false); // TASK-003 → TASK-002 → TASK-001
    expect(kinds(checks).sort()).toEqual(['warning:files', 'warning:interfaces', 'warning:interfaces', 'warning:tests'].sort());
    const map = fileMap([a, b, c, d]).find((m) => m.path === 'src/shared.ts')!;
    expect(map.overlap).toMatch(/TASK-002 and TASK-004, TASK-003 and TASK-004/);
    const codeHeavy = task('TASK-005', { steps: CYCLE.map((s) => ({ ...s, focus: undefined, code: 'x' })) });
    expect(kinds(planChecks({ req: req(), drafts: [codeHeavy] }))).toEqual(['warning:code']);
  });

  it('proportion warns only above 6× the source AND above 15 KB (R15-9)', () => {
    const big = (n: number) => task('TASK-001', { steps: [...CYCLE.map((s) => ({ ...s, focus: undefined })), { kind: 'other', text: 'x'.repeat(n) }] });
    const r = req();
    const size = (t: TaskDoc) => planChecks({ req: r, drafts: [t] }).some((c) => c.kind === 'proportion');
    expect(size(big(PROPORTION_MIN_BYTES - 400))).toBe(false); // under 15 KB
    expect(size(big(PROPORTION_MIN_BYTES + 100))).toBe(true);
    // a big source raises the bar
    const r2 = req();
    r2.sections = setSection(r2.sections, 'Original request', 'y'.repeat(4000));
    expect(planChecks({ req: r2, drafts: [big(PROPORTION_MIN_BYTES + 100)] }).some((c) => c.kind === 'proportion')).toBe(false);
    expect(taskContractProblems({ files: [], interfaces: { consumes: [], produces: [] }, steps: [] }, new Set())).toHaveLength(2);
    // review fix 2: no_tests with no steps asks for one step, not the test cycle
    const noSteps = taskContractProblems({ files: [{ path: 'README.md', action: 'modify', role: 'docs' }], interfaces: { consumes: [], produces: [] }, steps: [], no_tests: 'Docs-only change here.' }, new Set());
    expect(noSteps).toEqual(["steps: give at least one step (for example one 'other' step describing the change)."]);
  });
});

// ------------------------------------------------------------------ rendering and reading

describe('rendering and lenient reading (R15-2, R15-4)', () => {
  it('set_plan renders the header under fixed headings; create_task renders ## Steps canonically; both round-trip', async () => {
    const e = setup();
    const rid = planningRequest(e);
    const run = planner(e, rid);
    const sp = await run('set_plan', { ...HEADER, approach: 'Parser first.' });
    expect(sp.text).toMatch(/replaces the whole header.*1\. Impossible dates.*re-tagging/s);
    const r = e.svc.getRequest(rid);
    const plan = r.sections.find((s) => s.heading === 'Plan')!.content;
    expect(plan.match(/^### .+$/gm)).toEqual(['### Goal', '### Architecture', '### Tech stack', '### Spec', '### Global constraints', '### Review focus', '### Approach']);
    expect(plan).toContain('- [spec/index.md](../../spec/index.md)');
    expect(r.frontmatter.review_focus).toEqual(['Impossible dates are rejected.']);
    await run('create_task', { ...TASK_A, steps: [...CYCLE, { kind: 'other', text: 'Copy exactly', code: 'a ``` b ```` c' }] });
    const file = fs.readFileSync(e.svc.repo.findFile('TASK-001')!.absPath, 'utf8');
    expect(file).toContain('## Steps\n\n1. **Test:** Write a failing test for 2025-02-30. (review focus 1)\n2. **Run:** Run it.\n   Run: `npm test -- test/due.test.ts` — Expected: FAIL');
    expect(file).toContain('   `````\n   a ``` b ```` c\n   `````'); // longer than any run inside
    expect(file.indexOf('## Steps')).toBeGreaterThan(file.indexOf('## Acceptance criteria'));
    const doc = parseTask(file);
    expect(serializeTask(doc)).toBe(file);
    expect(serializeRequest(parseRequest(fs.readFileSync(e.svc.repo.findFile(rid)!.absPath, 'utf8')))).toBe(fs.readFileSync(e.svc.repo.findFile(rid)!.absPath, 'utf8'));
    expect(codeFence('````')).toBe('`````');
    expect(renderSteps([], 'Docs only change here.')).toBe('No tests: Docs only change here.');
  });

  it('an old file stays byte-identical; bad new keys are dropped from the typed view, kept, and warned about', () => {
    const old = '---\nid: TASK-001\nparent: REQ-001\ntitle: Old\nstatus: planned\norder: 1\nbranch: null\nspec_refs: []\nparent_task: null\ndepends_on: []\nplan_first: true\nlead: false\nreview_rounds: 0\nreview_at: [changes]\nplan_confirmed_at: null\ncreated_by: user\ncreated_via: user\ncreated: "2026-01-01T00:00:00.000Z"\nupdated: "2026-01-01T00:00:00.000Z"\n---\n\n# Old\n\n## Description\n\nd\n';
    expect(serializeTask(parseTask(old))).toBe(old);
    const bad = old.replace('created: "2026', 'files: oops\nno_tests: 3\nsteps:\n  - kind: dance\n    text: x\ncreated: "2026');
    const doc = parseTask(bad);
    expect(doc.frontmatter.files).toBeUndefined();
    expect(doc.frontmatter.steps).toBeUndefined();
    expect(serializeTask(doc)).toBe(bad);
    // review fix 3: hand-edited frontmatter (missing consumes, reordered step keys, empty values,
    // unknown keys inside entries, null) is written back byte for byte while unchanged
    const handFm = old.split('created: "2026')[0]!;
    const hand =
      handFm +
      [
        'files:',
        '  - path: src/a.ts',
        '    action: modify',
        '    role: the module',
        '    note: hand-added',
        'interfaces:',
        '  produces:',
        '    - name: f',
        '      signature: f()',
        'no_tests: null',
        'steps:',
        '  - text: Write the test',
        '    kind: test',
        '    focus: []',
        '  - kind: run',
        '    text: Run it',
        '    command: ""',
        '    expect: fail',
        '',
      ].join('\n');
    const tail = 'created: "2026' + old.split('created: "2026')[1]!;
    const typed = parseTask(hand + tail).frontmatter;
    expect(typed.interfaces).toEqual({ consumes: [], produces: [{ name: 'f', signature: 'f()' }] });
    expect(typed.no_tests).toBeUndefined();
    const handText = `${hand + tail}\n## Steps\n\n${renderSteps(typed.steps!, typed.no_tests)}\n`;
    expect(serializeTask(parseTask(handText))).toBe(handText);
    // a changed field is written in canonical form
    const changed = parseTask(handText);
    changed.frontmatter.files = [{ path: 'src/b.ts', action: 'create', role: 'b' }];
    const out = serializeTask(changed);
    expect(out).toContain('files:\n  - path: src/b.ts\n    action: create\n    role: b\ninterfaces:\n  produces:');
    expect(out).not.toContain('note: hand-added');
    const reqText = serializeRequest(newRequest({ id: 'REQ-001', title: 'R', text: 'x', now: () => new Date('2026-01-01T00:00:00Z') })).replace('created:', 'review_focus: null\ncreated:');
    expect(serializeRequest(parseRequest(reqText))).toBe(reqText);

    const e = setup();
    const rid = e.svc.createRequest('user', { text: 'x' }).frontmatter.id;
    e.svc.requestEvent('user', rid, { type: 'activate_direct', reason: 't' });
    const tid = e.svc.createTask('user', { request: rid, title: 'T' }).frontmatter.id;
    const f = e.svc.repo.findFile(tid)!.absPath;
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('created:', 'interfaces: [1, 2]\ncreated:'));
    const rf = e.svc.repo.findFile(rid)!.absPath;
    fs.writeFileSync(rf, fs.readFileSync(rf, 'utf8').replace('created:', 'review_focus: {a: 1}\ncreated:'));
    const issues = validateProject(e.root);
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(issues.map((i) => i.message)).toEqual(expect.arrayContaining(['interfaces has an invalid shape; it is ignored (kept in the file)', 'review_focus must be a list of strings; it is ignored (kept in the file)']));
  });
});

// ------------------------------------------------------------------ finish_planning, rounds = 0, old rounds

describe('finish_planning (§4, R15-5, R15-14)', () => {
  it('refuses error checks (also with plan review off); an M14 prose Plan asks for set_plan', async () => {
    const e = setup();
    const rid = planningRequest(e);
    const run = planner(e, rid);
    await run('set_acceptance_criteria', { markdown: '- ok' });
    e.svc.setRequestSection(rid, 'Plan', '1. an M14 prose plan'); // a round in progress at upgrade
    await run('create_task', TASK_A);
    let r = await run('finish_planning', { spec_impact: 'None — x' });
    expect(r.text).toMatch(/no structured header.*set_plan/s);
    await run('set_plan', { ...HEADER, review_focus: ['one', 'two'] });
    r = await run('finish_planning', { spec_impact: 'None — x' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/1 contract error.*Review focus 2/s);
    await run('set_plan', HEADER);
    r = await run('finish_planning', { spec_impact: 'None — x' });
    expect(r.isError, r.text).toBeFalsy();
    expect(e.svc.getRequest(rid).frontmatter.status).toBe('proposed');
  });

  it('a draft deleted after finish_planning does not block Accept; its errors show as warnings', async () => {
    const e = setup();
    const rid = planningRequest(e);
    const run = planner(e, rid);
    await run('set_acceptance_criteria', { markdown: '- ok' });
    await run('set_plan', HEADER);
    await run('create_task', TASK_A);
    await run('create_task', { ...TASK_A, title: 'B', files: [{ path: 'src/b.ts', action: 'create', role: 'b' }], interfaces: { consumes: [{ name: 'parseDueDate', signature: 'parseDueDate(s: string): Date | null', from: 'TASK-001' }] }, steps: CYCLE.map((s) => ({ ...s, focus: undefined })), depends_on: ['TASK-001'] });
    expect((await run('finish_planning', { spec_impact: 'None — x' })).isError).toBeFalsy();
    e.svc.deleteDraftTask('TASK-001');
    const view = e.svc.snapshot().requests.find((x) => x.id === rid)!;
    expect(view.planChecks.length).toBeGreaterThan(0);
    expect(view.planChecks.every((c) => c.level === 'warning')).toBe(true);
    await e.svc.acceptProposal('user', e.svc.getRequest(rid).frontmatter.proposal!);
    expect(e.svc.getRequest(rid).frontmatter.status).toBe('active');
  });
});

// ------------------------------------------------------------------ prompts

describe('prompts (§1.3, §2, §3, §5, §7, R15-8)', () => {
  it('planner steps 3–4c, the implementer template only in plan mode, the concise plan line', () => {
    const p = rolePrompt('planner', {});
    expect(p).toMatch(/3\. set_plan: the plan header\. Goal in one sentence/);
    expect(p).toMatch(/one focused session that carries its own test cycle/);
    expect(p).toMatch(/4c\. Before finish_planning, review your own plan/);
    expect(p).toMatch(/Twelve tasks at most/);
    expect(rolePrompt('implementer', { mode: 'plan' })).toContain(PLAN_TEMPLATE);
    expect(rolePrompt('implementer', { mode: 'edit' })).not.toContain(PLAN_TEMPLATE);
    expect(CONCISE_STYLE).toMatch(/Plans always follow the full plan template: never shorten the header, Files, Interfaces, Steps, commands or expected results\./);
    expect(rolePrompt('reviewer', { entityKind: 'request' })).toMatch(/\[interfaces\].*\[files\].*\[tests\].*\*\*high\*\* finding/s);
  });

  it('the task plan reviewer gets the contract, the lint and the checklist', () => {
    const t = reviewerPrompt({ taskId: 'TASK-001', title: 'T', description: '', acceptance: '', stage: 'plan', round: 1, rounds: 1, plan: 'p', specRefs: [], contract: ['Files:\n- create src/a.ts — a'], lint: ['a "### Files" heading'] });
    expect(t).toMatch(/## The task's contract[\s\S]*src\/a\.ts/);
    expect(t).toMatch(/Plan template is incomplete|plan template is incomplete/i);
    expect(t).toMatch(/## Checklist[\s\S]*Produces signatures match/);
    const c = reviewerPrompt({ taskId: 'TASK-001', title: 'T', description: '', acceptance: '', stage: 'changes', round: 1, rounds: 1, plan: 'p', specRefs: [] });
    expect(c).not.toMatch(/## Checklist/);
  });

  it('the plan reviewer prompt stays within the byte budget and keeps the checks and the previous findings', () => {
    const r = req();
    r.sections = setSection(r.sections, 'Original request', 'é'.repeat(30_000));
    const drafts = Array.from({ length: 12 }, (_, i) => ({ id: `TASK-${i}`, title: 't', order: i, depends_on: [], spec_refs: [], description: 'd'.repeat(3000), acceptance: '', contract: ['Files:\n- create src/x.ts — x'] }));
    const text = planReviewerPrompt({ req: r, review: 2, rounds: 2, drafts, staged: null, specIndex: 'i'.repeat(10_000), checks: ['[warning] OVERLAP-CHECK'], previous: { round: 1, verdict: 'changes_requested', summary: 's', findings: [{ severity: 'high', area: 'interfaces', target: 'TASK-2', text: 'PREVIOUS-FINDING' }] } });
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(PLAN_REVIEW_PROMPT_CAP + 200);
    expect(text).toContain('OVERLAP-CHECK');
    expect(text).toContain('PREVIOUS-FINDING');
    expect(text.indexOf('OVERLAP-CHECK')).toBeLessThan(text.indexOf('## Draft tasks') < 0 ? Infinity : text.indexOf('## Draft tasks'));
    expect(text).toMatch(/Review the plan now/);
    // review fix 8: a short request keeps the drafts, so the order is really asserted
    const small = planReviewerPrompt({ req: req(), review: 2, rounds: 2, drafts: drafts.slice(0, 2), staged: null, specIndex: 'index', checks: ['[warning] OVERLAP-CHECK'], previous: { round: 1, verdict: 'changes_requested', summary: 's', findings: [{ severity: 'high', area: 'interfaces', text: 'PREVIOUS-FINDING' }] } });
    const at = (s: string) => small.indexOf(s);
    expect(at('## Draft tasks')).toBeGreaterThan(0);
    expect(at('OVERLAP-CHECK')).toBeGreaterThan(0);
    expect(at('OVERLAP-CHECK')).toBeLessThan(at('## Draft tasks'));
    expect(at('PREVIOUS-FINDING')).toBeLessThan(at('## Draft tasks'));
    expect(at('## Original request')).toBeLessThan(at('OVERLAP-CHECK'));
  });

  it('request context: the header (Goal, Architecture, constraints) or the first 2 KB of an old prose Plan', () => {
    const r = req([], '### Goal\n\nShip it.\n\n### Architecture\n\nOne module.\n\n### Global constraints\n\n- No deps.');
    expect(requestContext(r)).toMatch(/Goal: Ship it\.\nArchitecture: One module\.\nGlobal constraints:\n- No deps\./);
    const old = req([], 'p'.repeat(5000));
    expect(requestContext(old).length).toBeLessThanOrEqual(2000);
    expect(hasPlanHeader('p')).toBe(false);
  });
});

// ------------------------------------------------------------------ lint

describe('the ExitPlanMode lint (§3, R15-3)', () => {
  it('denied twice with the missing parts, accepted the third time with lint; a template plan at once; "No tests:" accepted', () => {
    const g = new PlanLintGate(true);
    const d1 = g.submit('## Plan\n1. do it');
    expect(d1.kind).toBe('deny');
    expect((d1 as { message: string }).message).toMatch(/Files.*Steps.*Expected: FAIL/s);
    expect(g.submit('## Plan\n1. do it').kind).toBe('deny');
    expect(g.submit('## Plan\n1. do it')).toMatchObject({ kind: 'emit', lint: expect.arrayContaining(['a "### Files" heading']) });
    expect(new PlanLintGate(true).submit(FAKE_TASK_PLAN)).toEqual({ kind: 'emit' });
    expect(taskPlanLint('### Files\n- README.md\n### Steps\nNo tests: docs only')).toEqual([]);
    expect(new PlanLintGate(false).submit('x')).toEqual({ kind: 'emit' });
    // review fix 1: a numbered or bulleted "No tests:" line counts
    expect(taskPlanLint('### Files\n- README.md\n### Steps\n1. Edit the README.\n2. No tests: docs only')).toEqual([]);
    expect(taskPlanLint('### Files\n- README.md\n### Steps\n+ No tests: docs only')).toEqual([]);
    expect(taskPlanLint('### Files\n- README.md\n### Steps\n3) **No tests:** docs only')).toEqual([]);
  });

  it('at turn end without a retry the plan is recorded with lint: no error, no escalation, no auto-confirm', async () => {
    const runner = new FakeAgentRunner({ stepDelayMs: 0, script: (ctx) => (ctx.mode === 'plan' ? [{ type: 'plan', plan: '## Plan\n1. do it' } as FakeStep] : [{ type: 'text', text: 'Done.' }]) });
    rt = makeRuntime(runner, { root: makePlainProject('Lint', { rounds: 0, tasks: false }, { onError: true }, true) });
    const r = rt;
    r.svc.reloadConfig();
    const cfg = path.join(r.svc.root, 'board', 'config.yml');
    fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('confirm_unreviewed_plans: false', 'confirm_unreviewed_plans: true'));
    r.svc.reloadConfig();
    r.store.updateProject(r.pid, { autoPickup: true });
    const rid = r.svc.createRequest('user', { text: 'x' }).frontmatter.id;
    r.svc.requestEvent('user', rid, { type: 'activate_direct', reason: 't' });
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: true }).frontmatter.id;
    r.svc.taskEvent('user', tid, { type: 'start' });
    r.orch.enqueue(r.pid, tid, 'implementer', 'start');
    await waitFor(() => r.svc.getTask(tid).frontmatter.status === 'awaiting_plan_confirm', 'plan', 15_000);
    await r.orch.idle();
    expect(runner.started[0]!.planLint).toBe(true);
    const plan = r.store.messagesFor(r.pid, tid).find((m) => m.kind === 'plan')!.content as { lint?: string[] };
    expect(plan.lint).toEqual(expect.arrayContaining(['a "### Files" heading']));
    expect(r.store.messagesFor(r.pid, tid).some((m) => m.kind === 'error')).toBe(false);
    expect(r.store.escalations(r.pid, tid)).toEqual([]);
    expect(r.svc.getTask(tid).frontmatter.status).toBe('awaiting_plan_confirm'); // not auto-confirmed
    expect(r.svc.snapshot().tasks.find((t) => t.id === tid)!.planLint).toEqual(plan.lint);
    // a lead task skips the lint
    const lead = r.svc.createTask('user', { request: rid, title: 'L', plan_first: true, lead: true }).frontmatter.id;
    r.svc.taskEvent('user', lead, { type: 'start' });
    r.orch.enqueue(r.pid, lead, 'implementer', 'start');
    await waitFor(() => runner.started.length >= 2, 'lead', 15_000);
    expect(runner.started[1]!.planLint).toBe(false);
  });
});

// ------------------------------------------------------------------ D15-7

describe('a high finding means changes requested (D15-7, R15-13)', () => {
  it('submit_plan_review refuses approve with a high finding and accepts changes_requested; the bar refusal is unchanged', async () => {
    const e = env = makeService({ root: makePlainProject('Hi', { rounds: 2, tasks: false }, { minConfidence: 90, perTask: false }, true) });
    const rid = planningRequest(e);
    const run = planner(e, rid);
    await run('set_acceptance_criteria', { markdown: '- ok' });
    await run('set_plan', HEADER);
    await run('create_task', TASK_A);
    expect((await run('finish_planning', { spec_impact: 'None — x' })).isError).toBeFalsy();
    const rev = planner(e, rid, 'reviewer');
    const high = [{ severity: 'high', area: 'interfaces', text: 'mismatch' }];
    expect((await rev('submit_plan_review', { verdict: 'approve', summary: 's', findings: high, confidence: 95, confidence_rationale: 'r' })).text).toBe(HIGH_FINDING_REFUSAL);
    expect((await rev('submit_plan_review', { verdict: 'approve', summary: 's', findings: [], confidence: 50, confidence_rationale: 'r' })).text).toMatch(/below the bar/);
    const ok = await rev('submit_plan_review', { verdict: 'changes_requested', summary: 's', findings: high, confidence: 95, confidence_rationale: 'r' });
    expect(ok.isError, ok.text).toBeFalsy();
  });

  it('submit_review refuses approve with a high finding at the plan stage only', async () => {
    const e = env = makeService({ root: makePlainProject('Hi2', false, false, true) });
    const rid = e.svc.createRequest('user', { text: 'x' }).frontmatter.id;
    e.svc.requestEvent('user', rid, { type: 'activate_direct', reason: 't' });
    const tid = e.svc.createTask('user', { request: rid, title: 'T', plan_first: true, review_rounds: 2, review_at: ['plan', 'changes'] }).frontmatter.id;
    const t = e.svc.getTask(tid);
    t.frontmatter.status = 'ai_review_plan';
    e.svc.repo.writeTask(t);
    const row = e.store.createSession({ projectId: 'p', entityId: tid, requestId: rid, role: 'reviewer', cwd: e.home, mode: 'edit' });
    e.store.updateSession(row.id, { status: 'running' });
    const s: SessionCaller = { kind: 'session', projectId: 'p', sessionId: row.id, entityId: tid, role: 'reviewer', taskId: tid, requestId: rid, round: 0 };
    const tool = createToolset({ registry: { get: () => e.svc } as unknown as ProjectRegistry, store: e.store }, s).find((x) => x.name === 'submit_review')!;
    expect((await tool.handler({ verdict: 'approve', summary: 's', findings: [{ severity: 'high', text: 'x' }] })).text).toBe(HIGH_FINDING_REFUSAL);
    t.frontmatter.status = 'ai_review_changes';
    e.svc.repo.writeTask(t);
    expect((await tool.handler({ verdict: 'approve', summary: 's', findings: [{ severity: 'high', text: 'x' }] })).isError).toBeFalsy();
  });
});

// ------------------------------------------------------------------ fake runner end to end

describe('fake runner end to end (§10)', () => {
  it('structured planner → reviewer finds the interface mismatch → update_task → approve → accept → the implementer prompt carries the contract', async () => {
    const runner = new FakeAgentRunner({ stepDelayMs: 0, requestFlow: true });
    rt = makeRuntime(runner, { root: makePlainProject('E2E', { rounds: 2, tasks: false }, { minConfidence: 90, perTask: true }, true) });
    const r = rt;
    const rid = r.svc.createRequest('user', { text: 'Let users set a due date.' }).frontmatter.id;
    r.svc.requestEvent('user', rid, { type: 'start_clarifying' });
    await waitFor(() => r.svc.getRequest(rid).frontmatter.status === 'proposed', 'proposed', 30_000);
    await r.orch.idle();
    const reviews = r.store.currentPlanReviews(r.pid, rid);
    expect(reviews.map((x) => x.verdict)).toEqual(['changes_requested', 'approve']);
    expect(reviews[0]!.findings.map((f) => f.area)).toEqual(['interfaces', 'tests', 'proportion']);
    const reviewerPrompt1 = runner.started.filter((s) => s.role === 'reviewer')[0]!.prompt;
    expect(reviewerPrompt1).toMatch(/## Specboard checks[\s\S]*consumes parseDueDate as/);
    const view = r.svc.snapshot().requests.find((x) => x.id === rid)!;
    expect(view.planHeader!.goal).toMatch(/due date/);
    expect(view.reviewFocus.every((f) => f.tasks.length === 1)).toBe(true);
    expect(view.fileMap.find((f) => f.path === 'README.md')!.overlap).toMatch(/no depends_on path/);
    expect(r.svc.getTask('TASK-002').frontmatter.interfaces!.consumes[0]!.signature).toBe('parseDueDate(input: string): Date | null');
    await r.svc.acceptProposal('user', r.svc.getRequest(rid).frontmatter.proposal!);
    expect(r.svc.taskEvent('user', 'TASK-001', { type: 'start' }).ok).toBe(true);
    r.orch.enqueue(r.pid, 'TASK-001', 'implementer', 'start');
    await waitFor(() => runner.started.some((s) => s.role === 'implementer'), 'implementer', 15_000);
    const p = runner.started.find((s) => s.role === 'implementer')!.prompt;
    expect(p).toMatch(/## Request context\nRequest REQ-\d+: [^\n]*\nGoal: Let users give a task a due date/);
    expect(p).toMatch(/## Files\n- create: src\/due\.ts/);
    expect(p).toMatch(/## Interfaces\n[\s\S]*parseDueDate/);
    expect(p).toMatch(/## Steps\n1\. \*\*Test:\*\*/);
    await r.orch.idle();
  });

  it('the demo bundle (REQ-001 active, TASK-003 plan-first) loads, validates and runs with structured plans on (R15-12)', async () => {
    const { DemoService } = await import('../src/core/demo.js');
    const runner = new FakeAgentRunner({ stepDelayMs: 0 });
    rt = makeRuntime(runner, { root: makePlainProject('Host') });
    const r = rt;
    const demo = new DemoService({ registry: r.registry, store: r.store, bus: r.bus, defaultParent: path.dirname(r.home) });
    const res = await demo.install({ dir: path.join(r.home, 'demo') });
    const svc = r.registry.get(res.projectId);
    expect(svc.config().plans.structured).toBe(true);
    expect(validateProject(res.dir).filter((i) => i.severity === 'error')).toEqual([]);
    const t3 = svc.getTask('TASK-003').frontmatter;
    expect(t3).toMatchObject({ status: 'planned', plan_first: true });
    expect(svc.taskEvent('user', 'TASK-003', { type: 'start' }).ok).toBe(true);
    r.orch.enqueue(res.projectId, 'TASK-003', 'implementer', 'start');
    await waitFor(() => r.store.messagesFor(res.projectId, 'TASK-003').some((m) => m.kind === 'plan'), 'plan', 20_000);
    const plan = r.store.messagesFor(res.projectId, 'TASK-003').find((m) => m.kind === 'plan')!.content as { lint?: string[] };
    expect(plan.lint).toBeUndefined();
    const started = runner.started.find((s) => s.role === 'implementer')!;
    expect(started.planLint).toBe(true);
    expect(started.prompt).toMatch(/## Request context/);
    await r.orch.idle(20_000).catch(() => undefined);
  });
});
