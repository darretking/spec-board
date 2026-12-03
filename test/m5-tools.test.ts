// M5 Specboard tools: per-caller registry, scope checks and gating (R5-2), read_spec base round
// trip, batched ask_user (R5-5), record_clarification (R5-10), create_task limits (R5-12),
// create_todo limits (R5-13), ADR numbers (R5-14), zero-file planning (R5-6).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createToolset, toolNamesFor } from '../src/mcp/tools.js';
import type { McpCaller, SessionCaller } from '../src/mcp/types.js';
import type { ProjectRegistry } from '../src/core/registry.js';
import type { AgentRole } from '../src/agent/types.js';
import { baseMarker } from '../src/core/spec-files.js';
import { cleanupDirs, makeService, specBase } from './helpers.js';

type Svc = ReturnType<typeof makeService>;
let env: Svc | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
  cleanupDirs();
});

function setup(): Svc {
  env = makeService();
  return env;
}

function caller(e: Svc, entityId: string, role: AgentRole, round = 0): { s: SessionCaller; run: (name: string, args?: unknown) => Promise<{ text: string; isError?: boolean }> } {
  const isReq = entityId.startsWith('REQ-');
  const requestId = isReq ? entityId : e.svc.getTask(entityId).frontmatter.parent;
  const row = e.store.createSession({ projectId: 'p', entityId, requestId, role, cwd: e.home, mode: 'edit', round });
  const s: SessionCaller = { kind: 'session', projectId: 'p', sessionId: row.id, entityId, role, taskId: isReq ? null : entityId, requestId, round };
  return { s, run: runner(e, s) };
}

function runner(e: Svc, c: McpCaller) {
  const tools = createToolset({ registry: { get: () => e.svc } as unknown as ProjectRegistry, store: e.store }, c);
  return async (name: string, args: unknown = {}) => {
    const t = tools.find((x) => x.name === name);
    if (!t) return { text: `No such tool: ${name}`, isError: true };
    return t.handler(args);
  };
}

/** A request ready for planning (clarification skipped, clarifying). */
function planningRequest(e: Svc, text = 'Plan me'): string {
  const rid = e.svc.createRequest('user', { text }).frontmatter.id;
  expect(e.svc.requestEvent('user', rid, { type: 'start_clarifying' }).ok).toBe(true);
  expect(e.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'clear' }).ok).toBe(true);
  return rid;
}

async function fullPlan(run: (n: string, a?: unknown) => Promise<{ text: string; isError?: boolean }>) {
  expect((await run('set_acceptance_criteria', { markdown: '- works' })).isError).toBeFalsy();
  expect((await run('set_plan', { goal: '1. do', architecture: '1. do' })).isError).toBeFalsy();
  expect((await run('create_task', { title: 'T1', description: 'd' })).isError).toBeFalsy();
}

describe('M5 tools: registry and scope', () => {
  it('each caller kind gets its own tool set (R5-15)', () => {
    const base = ['spec_index', 'read_spec', 'report_status', 'ask_user', 'create_todo', 'list_todos', 'get_todo'];
    const s = (role: AgentRole): McpCaller => ({ kind: 'session', projectId: 'p', sessionId: 's', entityId: 'REQ-001', role, taskId: null, requestId: 'REQ-001', round: 0 });
    expect(toolNamesFor(s('clarifier')).sort()).toEqual([...base, 'record_clarification', 'skip_clarification'].sort());
    expect(toolNamesFor(s('planner')).sort()).toEqual([...base, 'propose_spec_change', 'set_acceptance_criteria', 'set_plan', 'create_task', 'set_task_model', 'update_task', 'finish_planning'].sort());
    // M7: the lead tools are in the implementer registry; createToolset hands them to lead tasks only
    expect(toolNamesFor(s('implementer')).sort()).toEqual([...base, 'propose_spec_change', 'create_subtask', 'wait_todo', 'message_todo', 'merge_subtask'].sort());
    // M6 (A1): the reviewer reads the spec and submits its verdict, nothing else
    // M12 (R12-5): a request's reviewer reviews the plan; a task's reviewer the task
    expect(toolNamesFor(s('reviewer')).sort()).toEqual(['read_spec', 'read_staged_plan', 'spec_index', 'submit_plan_review']);
    expect(toolNamesFor({ ...s('reviewer'), entityId: 'TASK-001', taskId: 'TASK-001' } as McpCaller).sort()).toEqual(['read_spec', 'spec_index', 'submit_review']);
    expect(toolNamesFor({ kind: 'terminal', projectId: 'p' }).sort()).toEqual(['create_todo', 'get_todo', 'list_todos', 'read_spec', 'spec_index']);
  });

  it('read_spec returns LF content and a base that round-trips into propose_spec_change; bad paths are refused', async () => {
    const e = setup();
    fs.writeFileSync(path.join(e.root, 'spec', 'api.md'), '# API\r\n\r\nCRLF here\r\n');
    const rid = planningRequest(e);
    const { run } = caller(e, rid, 'planner');
    const r = JSON.parse((await run('read_spec', { path: 'api.md' })).text) as { path: string; content: string; base: string; exists: boolean };
    expect(r).toMatchObject({ path: 'api.md', exists: true, content: '# API\n\nCRLF here\n' });
    expect(r.base).toBe(baseMarker('# API\n\nCRLF here\n'));
    const absent = JSON.parse((await run('read_spec', { path: 'features/new.md' })).text);
    expect(absent).toMatchObject({ exists: false, base: 'absent', content: null });
    expect((await run('read_spec', { path: '../board/config.yml' })).isError).toBe(true);
    expect((await run('read_spec', { path: '_proposals/PROP-001.md' })).isError).toBe(true);
    expect((await run('read_spec', {})).text).toContain('# spec/index.md');

    // staging: a matching base is accepted, a wrong one refused (R5-1)
    const ok = await run('propose_spec_change', { files: [{ path: 'api.md', content: '# API\n\nnew\n', base: r.base }], title: 'API', summary: 's', rationale: 'r' });
    expect(ok.isError).toBeFalsy();
    const bad = await run('propose_spec_change', { files: [{ path: 'api.md', content: 'x', base: 'absent' }], title: 'API', summary: 's', rationale: 'r' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/Read the file again/);
    expect(e.store.planningDraft('p', rid, 0)?.files).toEqual([{ path: 'api.md', content: '# API\n\nnew\n', base: r.base }]);
    // finish_planning submits the staged proposal; accept sees the same base (not stale)
    await fullPlan(run);
    const fin = await run('finish_planning', { spec_impact: 'api.md changes' });
    expect(fin.isError).toBeFalsy();
    const req = e.svc.getRequest(rid).frontmatter;
    expect(req.status).toBe('proposed');
    expect(e.svc.staleFiles(e.svc.getProposal(req.proposal!))).toEqual([]);
  });

  it('planner gating: status, current session, round, finished round; arguments cannot retarget the request (R5-2)', async () => {
    const e = setup();
    const rid = planningRequest(e, 'Mine');
    const other = planningRequest(e, 'Other');
    const old = caller(e, rid, 'planner');
    const cur = caller(e, rid, 'planner'); // a newer session: `old` is no longer current
    const stale = await old.run('create_task', { title: 'x', description: 'y' });
    expect(stale.isError).toBe(true);
    expect(stale.text).toMatch(/no longer the current session/);
    // an extra "request" argument is ignored: the task goes under the caller's request
    const made = await cur.run('create_task', { title: 'Mine', description: 'y', request: other });
    expect(made.isError).toBeFalsy();
    expect(e.svc.getRequest(rid).frontmatter.tasks).toHaveLength(1);
    expect(e.svc.getRequest(other).frontmatter.tasks).toHaveLength(0);
    // depends_on must name drafts of the same request
    const tOther = e.svc.createTask('agent', { request: other, title: 'o', createdVia: 'planner' }).frontmatter.id;
    expect((await cur.run('create_task', { title: 'z', description: 'y', depends_on: [tOther] })).text).toMatch(/not a draft task of/);
    expect((await cur.run('create_task', { title: 'z', description: 'y', order: 9 })).text).toMatch(/order must be between/);
    expect((await cur.run('create_task', { title: 'z', description: 'y', spec_refs: ['../x.md'] })).isError).toBe(true);
    const dep = e.svc.getRequest(rid).frontmatter.tasks[0]!;
    const withDep = await cur.run('create_task', { title: 'z', description: 'y', depends_on: [dep], order: 1, spec_refs: ['api.md#intro'] });
    expect(withDep.isError).toBeFalsy();
    const z = e.svc.getTask(/TASK-\d+/.exec(withDep.text)![0]).frontmatter;
    expect(z).toMatchObject({ depends_on: [dep], order: 1, spec_refs: ['api.md#intro'], lead: false, created_via: 'planner', status: 'draft' });

    // finish_planning needs a plan and acceptance criteria
    expect((await cur.run('finish_planning', { spec_impact: 'None' })).text).toMatch(/set_plan/);
    await cur.run('set_plan', { goal: '1.', architecture: '1.' });
    expect((await cur.run('finish_planning', { spec_impact: 'None' })).text).toMatch(/set_acceptance_criteria/);
    await cur.run('set_acceptance_criteria', { markdown: '- a' });
    expect((await cur.run('finish_planning', { spec_impact: 'None — internal' })).isError).toBeFalsy();
    // proposed: every planner mutator is refused now
    for (const [n, a] of [
      ['create_task', { title: 'late', description: '' }],
      ['set_plan', { goal: 'x', architecture: 'x' }],
      ['finish_planning', { spec_impact: 'x' }],
      ['propose_spec_change', { files: [{ path: 'x.md', content: 'x', base: 'absent' }], title: 't', summary: 's', rationale: 'r' }],
    ] as const) {
      const r = await cur.run(n, a);
      expect(r.isError, n).toBe(true);
    }
    // ProjectService refuses planner tasks once the request is past planning
    expect(() => e.svc.createTask('agent', { request: rid, title: 'late', createdVia: 'planner' })).toThrow(/before the plan is proposed/);
    // a planner of an intake request whose clarification was not skipped is refused
    const fresh = e.svc.createRequest('user', { text: 'intake' }).frontmatter.id;
    expect((await caller(e, fresh, 'planner').run('set_plan', { goal: 'x', architecture: 'x' })).text).toMatch(/is intake/);
    // a round that is over (rejected meanwhile) is refused
    const r2 = planningRequest(e, 'Round');
    const p0 = caller(e, r2, 'planner', 0);
    e.store.bumpRequestRound('p', r2);
    expect((await p0.run('set_plan', { goal: 'x', architecture: 'x' })).text).toMatch(/round is over/);
  });

  it('create_task caps drafts at 12 per round', async () => {
    const e = setup();
    const rid = planningRequest(e);
    const { run } = caller(e, rid, 'planner');
    for (let i = 0; i < 12; i++) expect((await run('create_task', { title: `T${i}`, description: '' })).isError).toBeFalsy();
    const r = await run('create_task', { title: 'T13', description: '' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/limit is 12/);
  });

  it('an implementer cannot finish planning; its propose_spec_change is a drift proposal for its own task', async () => {
    const e = setup();
    const rid = e.svc.createRequest('user', { text: 'Active' }).frontmatter.id;
    e.svc.requestEvent('user', rid, { type: 'activate_direct', reason: 'x' });
    const tid = e.svc.createTask('user', { request: rid, title: 'Do' }).frontmatter.id;
    const { run } = caller(e, tid, 'implementer');
    expect((await run('finish_planning', { spec_impact: 'x' })).text).toBe('No such tool: finish_planning');
    expect((await run('create_task', { title: 'x', description: '' })).isError).toBe(true);
    const r = await run('propose_spec_change', { files: [{ path: 'api.md', content: '# API\n', base: specBase(e.svc, 'api.md') }], title: 'Drift', summary: 'API is wrong', rationale: 'found it' });
    expect(r.isError).toBeFalsy();
    const prop = e.svc.repo.listProposals().find((p) => p.frontmatter.title === 'Drift')!;
    expect(prop.frontmatter).toMatchObject({ origin_task: tid, request: rid });
    expect(e.store.openNeedsYou('p').some((n) => n.entityId === rid && n.reason === 'proposal')).toBe(true);
    expect(e.svc.getRequest(rid).frontmatter.status).toBe('active');
  });
});

describe('M5 tools: questions and clarification', () => {
  it('ask_user is batched: 1–4 questions, ≤ 6 options, one open round at a time (R5-5)', async () => {
    const e = setup();
    const rid = e.svc.createRequest('user', { text: 'Q' }).frontmatter.id;
    e.svc.requestEvent('user', rid, { type: 'start_clarifying' });
    const { run } = caller(e, rid, 'clarifier');
    const q = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `Q${i}?` }));
    expect((await run('ask_user', { questions: q(5) })).isError).toBe(true);
    expect((await run('ask_user', { questions: [] })).isError).toBe(true);
    expect((await run('ask_user', { questions: [{ text: 'x', options: ['1', '2', '3', '4', '5', '6', '7'] }] })).isError).toBe(true);
    const ok = await run('ask_user', { questions: q(4) });
    expect(ok.text).toMatch(/Posted 4 questions \(round 1\)\. End your turn/);
    const again = await run('ask_user', { questions: q(1) });
    expect(again.isError).toBe(true);
    expect(again.text).toMatch(/Round 1 of questions is still open/);
    expect(e.store.openQuestions('p', rid).map((x) => x.idx)).toEqual([0, 1, 2, 3]);
  });

  it('record_clarification logs every round, dedupes assumptions, writes conflicts and refuses the threshold while questions are open (R5-10)', async () => {
    const e = setup();
    const rid = e.svc.createRequest('user', { text: 'C' }).frontmatter.id;
    e.svc.requestEvent('user', rid, { type: 'start_clarifying' });
    const { run } = caller(e, rid, 'clarifier');
    await run('ask_user', { questions: [{ text: 'Q?' }] });
    const refused = await run('record_clarification', { confidence: 95, round_summary: 'x', assumptions: [], conflicts: [] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/still open/);
    const low = await run('record_clarification', { confidence: 40, round_summary: 'first look', assumptions: ['A1'], conflicts: ['spec says XML'] });
    expect(low.text).toMatch(/Recorded round 1 at 40%/);
    e.store.closeQuestions('p', rid);
    const high = await run('record_clarification', { confidence: 90, round_summary: 'done', assumptions: ['a1', 'A2'], conflicts: [] });
    expect(high.text).toBe('Confidence reached; end your turn — the planner takes over.');
    const doc = e.svc.getRequest(rid);
    const sec = (h: string) => doc.sections.find((s) => s.heading === h)?.content ?? '';
    expect(sec('Clarification log').split('\n')).toEqual([
      expect.stringMatching(/^- Round 1 \(.+\): first look — confidence 40%$/),
      '  - Conflict: spec says XML',
      expect.stringMatching(/^- Round 2 \(.+\): done — confidence 90%$/),
    ]);
    expect(sec('Assumptions')).toBe('- A1\n- A2');
    expect(doc.frontmatter.confidence).toBe(90);
    expect((await run('record_clarification', { confidence: 101, round_summary: 'x' })).isError).toBe(true);
  });

  it('skip_clarification by the clarifier needs its own request and a reason', async () => {
    const e = setup();
    const rid = e.svc.createRequest('user', { text: 'S' }).frontmatter.id;
    e.svc.requestEvent('user', rid, { type: 'start_clarifying' });
    const { run } = caller(e, rid, 'clarifier');
    expect((await run('skip_clarification', { reason: '' })).isError).toBe(true);
    expect((await run('skip_clarification', { reason: 'typo fix' })).text).toMatch(/planner takes over/);
    expect(e.svc.getRequest(rid).frontmatter).toMatchObject({ clarification_skipped: true, skip_reason: 'typo fix' });
    // the machine refuses an agent acting on another request (R2-15c)
    const other = e.svc.createRequest('user', { text: 'O' }).frontmatter.id;
    expect(e.svc.requestEvent('agent', other, { type: 'skip_clarification', reason: 'x' }, { callerEntityId: rid }).ok).toBe(false);
  });
});

describe('M5 tools: create_todo and ADR numbers', () => {
  it('create_todo: ≤ 5 per session; parents must be active or the caller\'s own request (R5-13)', async () => {
    const e = setup();
    const active = e.svc.createRequest('user', { text: 'Active' }).frontmatter.id;
    e.svc.requestEvent('user', active, { type: 'activate_direct', reason: 'x' });
    const tid = e.svc.createTask('user', { request: active, title: 'Do' }).frontmatter.id;
    const intake = e.svc.createRequest('user', { text: 'Intake' }).frontmatter.id;
    const own = planningRequest(e, 'Own');
    const { run } = caller(e, own, 'planner');
    const r1 = await run('create_todo', { title: 'Follow-up', description: 'later' });
    const newReq = /Filed (REQ-\d+)/.exec(r1.text)![1]!;
    expect(e.svc.getRequest(newReq).frontmatter).toMatchObject({ created_by: 'agent', status: 'intake' });
    expect((await run('create_todo', { title: 'x', description: '', parent: intake })).text).toMatch(/is intake; todos can only go under an active request/);
    const r2 = await run('create_todo', { title: 'Under active', description: '', parent: active });
    const t2 = e.svc.getTask(/Filed (TASK-\d+)/.exec(r2.text)![1]!).frontmatter;
    expect(t2).toMatchObject({ parent: active, created_via: 'todo', plan_first: true, status: 'planned' });
    const r3 = await run('create_todo', { title: 'Via task', description: '', parent: tid });
    expect(e.svc.getTask(/Filed (TASK-\d+)/.exec(r3.text)![1]!).frontmatter.parent).toBe(active);
    const r4 = await run('create_todo', { title: 'Own', description: '', parent: own });
    expect(r4.isError).toBe(true); // review #2: only active parents
    expect((await run('create_todo', { title: 'four', description: '' })).isError).toBeFalsy();
    expect((await run('create_todo', { title: 'five', description: '' })).isError).toBeFalsy();
    const six = await run('create_todo', { title: 'six', description: '' });
    expect(six.isError).toBe(true);
    expect(six.text).toMatch(/limit is 5/);
    expect((await run('create_todo', { title: 'x', description: '', parent: 'PROP-001' })).isError).toBe(true);
    // a terminal caller may file under active requests only
    const term = runner(e, { kind: 'terminal', projectId: 'p' });
    expect((await term('create_todo', { title: 't', description: '', parent: own })).isError).toBe(true);
    expect((await term('create_todo', { title: 't', description: '', parent: active })).isError).toBeFalsy();
    expect((await term('list_todos', { filter: { request: active } })).text).toMatch(/Tasks \(4\)/);
    expect((await term('get_todo', { id: active })).text).toMatch(/\[active\] Active/);
  });

  it('ADR numbers: staging refuses a number used by a spec file or another pending plan; accept refuses a number taken meanwhile (R5-14)', async () => {
    const e = setup();
    const a = planningRequest(e, 'A');
    const b = planningRequest(e, 'B');
    const pa = caller(e, a, 'planner');
    const pb = caller(e, b, 'planner');
    expect((await pa.run('spec_index')).text).toMatch(/Next free ADR number: ADR-002/);
    const adr = (n: string, slug: string) => ({ path: `decisions/ADR-${n}-${slug}.md`, content: `# ADR-${n}\n`, base: 'absent' });
    const used = await pa.run('propose_spec_change', { files: [adr('001', 'again')], title: 't', summary: 's', rationale: 'r' });
    expect(used.isError).toBe(true);
    expect(used.text).toMatch(/already used by spec\/decisions\/ADR-001-use-specboard\.md/);
    expect((await pa.run('propose_spec_change', { files: [adr('002', 'cache')], title: 't', summary: 's', rationale: 'r' })).isError).toBeFalsy();
    expect((await pb.run('spec_index')).text).toMatch(/Next free ADR number: ADR-003/);
    const clash = await pb.run('propose_spec_change', { files: [adr('002', 'queue')], title: 't', summary: 's', rationale: 'r' });
    expect(clash.text).toMatch(/already taken by spec\/decisions\/ADR-002-cache\.md/);
    // B submits ADR-002 anyway via finish of a direct proposal by the system, then A's accept conflicts
    await fullPlan(pa.run);
    expect((await pa.run('finish_planning', { spec_impact: 'ADR-002' })).isError).toBeFalsy();
    const propA = e.svc.getRequest(a).frontmatter.proposal!;
    fs.writeFileSync(path.join(e.root, 'spec', 'decisions', 'ADR-002-other.md'), '# other\n');
    await expect(e.svc.acceptProposal('user', propA)).rejects.toMatchObject({ code: 'adr_conflict' });
    expect(e.svc.getRequest(a).frontmatter.status).toBe('proposed');
  });

  it('createProposal allows zero files only for planning proposals (R5-6)', () => {
    const e = setup();
    const rid = planningRequest(e);
    const active = e.svc.createRequest('user', { text: 'Active' }).frontmatter.id;
    e.svc.requestEvent('user', active, { type: 'activate_direct', reason: 'x' });
    const tid = e.svc.createTask('user', { request: active, title: 'Do' }).frontmatter.id;
    expect(() => e.svc.createProposal({ actor: 'system' }, { request: active, originTask: tid, title: 't', summary: 's', rationale: 'r', files: [] })).toThrow(/at least one file/);
    const p = e.svc.createProposal({ actor: 'system' }, { request: rid, title: 'Plan only', summary: 'No spec changes', rationale: 'r', files: [] });
    expect(e.svc.repo.readProposal(p.frontmatter.id)?.files).toEqual([]);
  });
});
