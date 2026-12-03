// M12: independent review of every plan (docs/design/m12-plan-review-contracts.md, §0–§4 and
// R12-1 … R12-12). The fake runner drives the real Specboard tools: a planner finishes, a separate
// reviewer agent (role `reviewer`, REQ entity, fresh session) records a verdict, and the system
// proposes the plan — or the planner revises in the same round.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAgentRunner, type FakeStep, type FakeTurnContext } from '../src/agent/fake.js';
import { decide, disallowedTools, type PolicyContext } from '../src/agent/policy.js';
import { PLAN_REVIEWER_ROLE } from '../src/agent/roles.js';
import { proposalDetail } from '../src/core/spec-reads.js';
import { requestUsage } from '../src/core/usage.js';
import { ServiceError } from '../src/core/project-service.js';
import { dialogDefaults } from '../web/src/defaults';
import { DEFAULT_CONFIG } from '../src/model/config.js';
import { cleanupDirs, gitIn, makeGitRepo, makePlainProject, makeRuntime, sleep, specBase, waitFor, GateRunner, type PlanReviewOpt, type Runtime } from './helpers.js';

let rt: Runtime | null = null;
afterEach(async () => {
  if (rt) {
    await rt.orch.idle(20_000).catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  cleanupDirs();
});

const call = (name: string, args: unknown): FakeStep => ({ type: 'call_tool', name, args });
const req = (r: Runtime, id: string) => r.svc.getRequest(id).frontmatter;
const flags = (r: Runtime, id: string) => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === id).map((n) => n.reason);
const texts = (r: Runtime, id: string) => r.store.messagesFor(r.pid, id).map((m) => String((m.content as { text?: string } | null)?.text ?? ''));
const isRevision = (ctx: FakeTurnContext) => ctx.inputs.some((i) => i.includes('An independent reviewer requested changes'));

type Verdict = 'approve' | 'changes_requested' | 'none' | 'error' | 'approve_with_note';

/** A deferred the test resolves to let a reviewer turn continue (a live review window). */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

interface Opts {
  planReview?: PlanReviewOpt;
  /** one entry per reviewer launch (default approve) */
  verdicts?: Verdict[];
  /** the reviewer waits for this before its verdict */
  hold?: { p: Promise<void> };
  /** files of a fresh plan (default: api.md); n = 1 for the first fresh planner, 2 for the next… */
  files?: (r: Runtime, n: number) => { path: string; content: string | null; base: string }[];
  /** the reviewer waits for this after its verdict (verdict recorded, turn still running) */
  holdAfter?: { p: Promise<void> };
  /** the first planner waits for this after finish_planning (the planner's tail) */
  plannerTail?: { p: Promise<void> };
  /** the first planner's turn fails after finish_planning */
  plannerErrorAfterFinish?: boolean;
  /** the planner's revision turn (default: revise the plan + staged proposal, finish) */
  revision?: (ctx: FakeTurnContext, r: Runtime) => FakeStep[];
  /** the reviewer's extra steps before its verdict */
  reviewerReads?: FakeStep[];
}

const FINDINGS = [
  { severity: 'high', area: 'tasks', target: 'TASK-001', text: 'Split the route from its docs' },
  { severity: 'low', area: 'spec', target: 'spec/api.md', text: 'Say that it returns JSON' },
  { severity: 'medium', area: 'risk', text: 'Nothing covers the error path' },
];

function setup(o: Opts = {}): { r: Runtime; runner: FakeAgentRunner } {
  let ref!: Runtime;
  let reviews = 0;
  let fresh = 0;
  const runner = new FakeAgentRunner({
    stepDelayMs: 0,
    script: (ctx): FakeStep[] => {
      const r = ref;
      const role = ctx.opts.role;
      if (role === 'clarifier') return [call('skip_clarification', { reason: 'trivial' })];
      if (role === 'planner') {
        if (isRevision(ctx)) {
          if (o.revision) return o.revision(ctx, r);
          return [
            call('set_plan', { goal: '1. Add the route\n2. Document it (JSON)\n3. Test it', architecture: '1. Add the route\n2. Document it (JSON)\n3. Test it' }),
            call('propose_spec_change', {
              files: [{ path: 'api.md', content: '# API\n\n## GET /health\nReturns ok as JSON.\n', base: specBase(r.svc, 'api.md') }],
              title: 'Health endpoint (JSON)',
              summary: 'Document GET /health returning JSON',
              rationale: 'The reviewer asked for the format',
            }),
            call('finish_planning', { spec_impact: 'api.md gains GET /health (JSON)' }),
            { type: 'text', text: 'Revised.' },
          ];
        }
        const n = ++fresh;
        const files = o.files ? o.files(r, n) : [{ path: 'api.md', content: '# API\n\n## GET /health\nReturns ok.\n', base: specBase(r.svc, 'api.md') }];
        return [
          call('set_acceptance_criteria', { markdown: '- GET /health returns 200 ok' }),
          call('set_plan', { goal: '1. Add the route\n2. Test it', architecture: '1. Add the route\n2. Test it' }),
          call('create_task', { title: 'Add the health route', description: 'Route + handler', acceptance: '- returns ok', spec_refs: ['api.md'] }),
          call('create_task', { title: 'Test the health route', description: 'Integration test', spec_refs: ['api.md'] }),
          call('propose_spec_change', { files, title: 'Health endpoint', summary: 'Document GET /health', rationale: 'Monitoring needs it' }),
          call('finish_planning', { spec_impact: files.some((f) => f.path === 'api.md') ? 'api.md gains GET /health' : 'A new ADR for the health endpoint' }),
          ...(n === 1 && o.plannerTail ? [{ type: 'exec' as const, fn: () => o.plannerTail!.p }] : []),
          ...(n === 1 && o.plannerErrorAfterFinish ? [{ type: 'error' as const, message: 'connection reset' }] : []),
          { type: 'text', text: 'Planned.' },
        ];
      }
      if (role === 'reviewer') {
        const v = o.verdicts?.[reviews++] ?? 'approve';
        const pre: FakeStep[] = [
          ...(o.hold ? [{ type: 'exec' as const, fn: () => o.hold!.p }] : []),
          call('spec_index', {}),
          ...(o.reviewerReads ?? []),
        ];
        if (v === 'none') return [...pre, { type: 'text', text: 'I looked at it.' }];
        if (v === 'error') return [...pre, { type: 'error', message: 'reviewer crashed' }];
        const verdict = v === 'approve_with_note' ? 'approve' : v;
        const findings = v === 'approve' ? [] : v === 'approve_with_note' ? [FINDINGS[1]] : FINDINGS;
        return [
          ...pre,
          call('submit_plan_review', { verdict, summary: verdict === 'approve' ? 'Covers the criteria.' : 'Tasks and spec need work.', findings }),
          ...(o.holdAfter ? [{ type: 'exec' as const, fn: () => o.holdAfter!.p }] : []),
          { type: 'text', text: 'Reviewed.' },
        ];
      }
      return [];
    },
  });
  ref = makeRuntime(runner, { root: makePlainProject('Plan Review', o.planReview ?? true) });
  rt = ref;
  return { r: ref, runner };
}

/** A user request, clarification skipped by the user: the planner starts right away. */
function plannedRequest(r: Runtime, text = 'Add a health endpoint'): string {
  const rid = r.svc.createRequest('user', { text }).frontmatter.id;
  expect(r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'clear enough' }).ok).toBe(true);
  return rid;
}

const started = (runner: FakeAgentRunner, role: string) => runner.started.filter((s) => s.role === role);

describe('M12 request plan review: verdicts', () => {
  it('planner finishes → a fresh, read-only reviewer approves → proposed with the review attached (§1, R12-1, R12-5, R12-6)', async () => {
    const { r, runner } = setup({ reviewerReads: [call('read_staged_plan', { part: 'tasks' }), call('read_staged_plan', { part: 'proposal' })] });
    const rid = plannedRequest(r);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    expect(runner.started.map((s) => s.role)).toEqual(['planner', 'reviewer']);
    const [planner, reviewer] = runner.started as [(typeof runner.started)[0], (typeof runner.started)[0]];
    // the reviewer: role reviewer, REQ entity tools only, a fresh session (never resumed or forked)
    expect(reviewer.resumeSessionId).toBeUndefined();
    expect(reviewer.forkSession).toBeFalsy();
    expect(reviewer.planReview).toBe(true);
    expect(reviewer.mode).toBe('edit');
    expect(reviewer.cwd).toBe(planner.cwd); // the request worktree
    expect(reviewer.tools?.map((t) => t.name).sort()).toEqual(['read_spec', 'read_staged_plan', 'spec_index', 'submit_plan_review']);
    expect(reviewer.appendSystemPrompt).toContain(PLAN_REVIEWER_ROLE);
    expect(reviewer.appendSystemPrompt).toContain(`You are reviewing the plan of ${rid}`);
    expect(reviewer.prompt).toContain('Review 1 of at most 2.');
    expect(reviewer.prompt).toContain('## Acceptance criteria\n- GET /health returns 200 ok');
    expect(reviewer.prompt).toMatch(/### TASK-001 \(order 1\): Add the health route/);
    expect(reviewer.prompt).toContain('spec/api.md (modified)');
    expect(planner.appendSystemPrompt).toMatch(/independent plan reviewer/);
    // the reviewer's tool calls worked (read_staged_plan pages, verdict)
    const tr = r.store.messagesFor(r.pid, rid).filter((m) => m.kind === 'tool_result').map((m) => m.content as { name: string; ok: boolean; summary: string });
    expect(tr.filter((t) => t.name === 'mcp__specboard__read_staged_plan').every((t) => t.ok)).toBe(true);
    expect(tr.find((t) => t.name === 'mcp__specboard__submit_plan_review')).toMatchObject({ ok: true, summary: expect.stringContaining('review 1 of 2') });

    const f = req(r, rid);
    const reviews = r.store.planReviews(r.pid, rid);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ entityId: rid, taskId: rid, stage: 'request_plan', planningRound: 0, revision: 0, round: 1, verdict: 'approve', proposalId: f.proposal });
    expect(r.store.requestRound(r.pid, rid)).toMatchObject({ planState: 'proposed' });
    expect(flags(r, rid)).toEqual(['approve']);
    expect(r.store.statusLines(r.pid).get(rid)).toBe('Plan + 2 tasks drafted (plan review approved)');
    // the proposal carries the planner's staged proposal, Spec impact and the reviews (dock)
    const d = await proposalDetail(r.svc, f.proposal!);
    expect(d.frontmatter.title).toBe('Health endpoint');
    expect(d.planReview).toMatchObject({ rounds: 2, openFindings: false, skipped: false, editedAfterReview: [], planChangedAfterReview: null, heldMessages: [] });
    expect(d.planReview!.reviews.map((x) => x.verdict)).toEqual(['approve']);
    expect(r.svc.getRequest(rid).sections.find((s) => s.heading === 'Spec impact')?.content).toBe('api.md gains GET /health');
    expect(r.store.planningDraft(r.pid, rid, 0)).toBeUndefined();
    // the conversation: a reviewer boundary and the verdict card
    const msgs = r.store.messagesFor(r.pid, rid);
    expect(msgs.some((m) => (m.content as { boundary?: { role?: string } }).boundary?.role === 'reviewer')).toBe(true);
    expect(msgs.find((m) => m.kind === 'review')?.content).toMatchObject({ stage: 'request_plan', round: 1, rounds: 2, verdict: 'approve' });
    // R12-10: the review rolls up into the request's usage
    const u = requestUsage(r.store, r.pid, rid, f.tasks);
    expect(u.planReview.reviews).toBe(1);
    expect(u.planReview.turns).toBe(1);
    expect(u.own.turns).toBe(2);
    // accept still works as before
    await r.svc.acceptProposal('user', f.proposal!);
    expect(req(r, rid).status).toBe('active');
  }, 30_000);

  it('changes requested → the planner revises in the same round (drafts kept, staged proposal updated) → second finish → approved (R12-3)', async () => {
    const { r, runner } = setup({ verdicts: ['changes_requested', 'approve'] });
    const rid = plannedRequest(r);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 20_000);
    await r.orch.idle();
    expect(runner.started.map((s) => s.role)).toEqual(['planner', 'reviewer', 'planner', 'reviewer']);
    const [p1, rv1, p2, rv2] = runner.started;
    // the revision resumes the round's planner session (no reset), with the findings
    const plannerSessions = r.store.db.all<{ c: string }>("SELECT claude_session_id AS c FROM sessions WHERE entity_id = ? AND role = 'planner' ORDER BY created_at", rid);
    expect(p2!.resumeSessionId).toBe(plannerSessions[0]!.c);
    expect(p2!.prompt).toContain('An independent reviewer requested changes to your plan (review 1 of 2): Tasks and spec need work.');
    expect(p2!.prompt).toContain('- [high · tasks] TASK-001: Split the route from its docs');
    expect(p1!.resumeSessionId).toBeUndefined();
    // every review is a fresh session of its own
    for (const rv of [rv1!, rv2!]) expect(rv.resumeSessionId).toBeUndefined();
    expect(rv2!.prompt).toContain('Review 2 of at most 2.');
    expect(rv2!.prompt).toContain('## Previous review\nReview 1: changes requested — Tasks and spec need work.');
    // drafts kept (same ids), staged proposal replaced by the revision
    const f = req(r, rid);
    expect(f.tasks).toEqual(['TASK-001', 'TASK-002']);
    const p = r.svc.getProposal(f.proposal!);
    expect(p.frontmatter.title).toBe('Health endpoint (JSON)');
    expect(p.files[0]!.content).toContain('Returns ok as JSON.');
    expect(r.svc.getRequest(rid).sections.find((s) => s.heading === 'Plan')?.content).toContain('Document it (JSON)');
    const reviews = r.store.planReviews(r.pid, rid);
    expect(reviews.map((x) => [x.round, x.revision, x.verdict, x.proposalId])).toEqual([
      [1, 0, 'changes_requested', f.proposal],
      [2, 1, 'approve', f.proposal],
    ]);
    expect(r.store.requestRound(r.pid, rid)).toMatchObject({ revision: 1, finishedRevision: 1, planState: 'proposed' });
    const d = await proposalDetail(r.svc, f.proposal!);
    expect(d.planReview?.openFindings).toBe(false);
    expect(d.planReview?.reviews).toHaveLength(2);
  }, 30_000);

  it('rounds used up → proposed anyway with the open findings flagged (§1, R12-8)', async () => {
    const { r, runner } = setup({ verdicts: ['changes_requested', 'changes_requested'] });
    const rid = plannedRequest(r);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 20_000);
    await r.orch.idle();
    expect(started(runner, 'reviewer')).toHaveLength(2);
    const f = req(r, rid);
    const d = await proposalDetail(r.svc, f.proposal!);
    expect(d.planReview).toMatchObject({ openFindings: true });
    expect(d.planReview!.reviews.at(-1)!.findings.map((x) => x.area)).toEqual(['tasks', 'spec', 'risk']);
    expect(texts(r, rid).some((t) => t.startsWith('The plan reviewer still requested changes (review 2)'))).toBe(true);
    expect(r.store.statusLines(r.pid).get(rid)).toMatch(/reviewer still requested changes/);
    expect(flags(r, rid)).toEqual(['approve']);
  }, 30_000);

  it('reviewer without a verdict / with an error → needs-you error; Retry plan review runs a fresh reviewer; Skip plan review proposes with an audit message', async () => {
    const { r, runner } = setup({ verdicts: ['none', 'error', 'approve'] });
    const rid = plannedRequest(r);
    await waitFor(() => flags(r, rid).includes('error'), 'error after no verdict', 15_000);
    await r.orch.idle();
    expect(req(r, rid).status).toBe('intake') // skipped by the user; still being planned;
    expect(r.store.requestRound(r.pid, rid).planState).toBe('reviewing');
    expect(r.store.messagesFor(r.pid, rid).find((m) => m.kind === 'error')?.content).toMatchObject({ text: 'The plan reviewer ended without a verdict.', retry: 'plan_review' });
    expect(r.svc.snapshot().requests.find((x) => x.id === rid)?.planState).toMatchObject({ state: 'reviewing', review: 1, rounds: 2 });
    // Retry plan review → a fresh reviewer (it errors this time)
    await r.orch.retryPlanReview(r.pid, rid);
    await waitFor(() => started(runner, 'reviewer').length === 2 && flags(r, rid).includes('error'), 'second reviewer failed', 15_000);
    await r.orch.idle();
    expect(texts(r, rid).some((t) => t.startsWith('Plan review failed: reviewer crashed'))).toBe(true);
    expect(started(runner, 'reviewer')[1]!.resumeSessionId).toBeUndefined();
    // the generic Retry also runs the plan review (never a planning reset, R12-2)
    expect(r.orch.retryRequest(r.pid, rid)).toBe('reviewer');
    await waitFor(() => req(r, rid).status === 'proposed', 'approved on the third review', 15_000);
    await r.orch.idle();
    expect(req(r, rid).tasks).toEqual(['TASK-001', 'TASK-002']);
    expect(started(runner, 'planner')).toHaveLength(1);
  }, 30_000);

  it('Skip plan review (user): the system proposes, the conversation logs it, the dock shows it skipped (R12-7)', async () => {
    const { r, runner } = setup({ verdicts: ['none'] });
    const rid = plannedRequest(r);
    await waitFor(() => flags(r, rid).includes('error'), 'error', 15_000);
    await r.orch.idle();
    const res = await r.orch.proposePlanNow(r.pid, rid, 'skip');
    expect(res.proposal).toBe(req(r, rid).proposal);
    expect(req(r, rid).status).toBe('proposed');
    expect(flags(r, rid)).toEqual(['approve']);
    expect(texts(r, rid)).toContain('Plan review skipped by the user');
    const d = await proposalDetail(r.svc, res.proposal!);
    expect(d.planReview).toMatchObject({ skipped: true });
    expect(started(runner, 'reviewer')).toHaveLength(1);
    // nothing left to skip or retry
    await expect(r.orch.proposePlanNow(r.pid, rid, 'skip')).rejects.toThrow(ServiceError);
    await expect(r.orch.retryPlanReview(r.pid, rid)).rejects.toThrow(/no plan/);
  }, 30_000);

  it('plan_review.rounds: 0 → proposed directly by finish_planning (old behaviour, no reviewer)', async () => {
    const { r, runner } = setup({ planReview: { rounds: 0, tasks: false } });
    const rid = plannedRequest(r);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    expect(runner.started.map((s) => s.role)).toEqual(['planner']);
    expect(r.store.planReviews(r.pid, rid)).toEqual([]);
    expect(r.store.requestRound(r.pid, rid).planState).toBe('proposed');
    expect((await proposalDetail(r.svc, req(r, rid).proposal!)).planReview).toBeNull();
  }, 30_000);
});

describe('M12 §0: independent means another agent', () => {
  it("the reviewer session's id, role and resume/fork options differ from the planner's; a dependent review is refused", async () => {
    const { r, runner } = setup({ verdicts: ['approve'] });
    const rid = plannedRequest(r);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    const rows = r.store.db.all<{ id: string; role: string; c: string; round: number }>('SELECT id, role, claude_session_id AS c, round FROM sessions WHERE entity_id = ? ORDER BY created_at', rid);
    expect(rows.map((x) => x.role)).toEqual(['planner', 'reviewer']);
    const [planner, reviewer] = rows as [(typeof rows)[0], (typeof rows)[0]];
    expect(reviewer.id).not.toBe(planner.id);
    expect(reviewer.c).toBeTruthy();
    expect(reviewer.c).not.toBe(planner.c);
    expect(reviewer.round).toBe(planner.round);
    const [po, ro] = runner.started;
    expect(ro!.role).not.toBe(po!.role);
    expect(ro!.resumeSessionId).toBeUndefined();
    expect(ro!.forkSession).toBeUndefined();
    expect(ro!.prompt).not.toContain(po!.prompt); // never the planner's conversation
    // the orchestrator refuses a review that would resume or fork the author's session
    expect(() => r.orch.assertIndependentReview(r.pid, rid, { role: 'reviewer', resumeSessionId: planner.c })).toThrow(/resume the author's Claude session/);
    expect(() => r.orch.assertIndependentReview(r.pid, rid, { role: 'reviewer', resumeSessionId: 'other' })).toThrow(/not_independent|resume a session/);
    expect(() => r.orch.assertIndependentReview(r.pid, rid, { role: 'reviewer', forkSession: true })).toThrow(/fork/);
    expect(() => r.orch.assertIndependentReview(r.pid, rid, { role: 'planner' })).toThrow(/not a reviewer/);
    expect(() => r.orch.assertIndependentReview(r.pid, rid, { role: 'reviewer' })).not.toThrow();
  }, 30_000);

  it('a reviewer that reports the planner’s Claude session id is stopped and reported (§0)', async () => {
    const runner = new GateRunner();
    rt = makeRuntime(runner, { root: makePlainProject('Gate', true) });
    const r = rt;
    const rid = plannedRequest(r);
    await waitFor(() => runner.sessions.length === 1, 'planner');
    const tool = (i: number, name: string) => runner.sessions[i]!.opts.tools!.find((t) => t.name === name)!.handler;
    await tool(0, 'set_acceptance_criteria')({ markdown: '- ok' });
    await tool(0, 'set_plan')({ goal: '1. do it', architecture: '1. do it' });
    await tool(0, 'create_task')({ title: 'Do it', description: 'd', acceptance: '', spec_refs: [], depends_on: [] });
    expect((await tool(0, 'finish_planning')({ spec_impact: 'None — docs only' })).isError).toBeFalsy();
    // the planner's tools are closed while the plan is reviewed (R12-3)
    expect((await tool(0, 'set_plan')({ goal: 'again', architecture: 'again' })).text).toMatch(/being reviewed/);
    runner.sessions[0]!.endTurn();
    await waitFor(() => runner.sessions.length === 2, 'reviewer');
    expect(runner.sessions[1]!.opts.role).toBe('reviewer');
    // the reviewer turns out to run on the planner's session (e.g. a misbehaving runner)
    runner.sessions[1]!.push({ type: 'session', sessionId: 'gate-1' });
    runner.sessions[1]!.push({ type: 'session', sessionId: 'gate-1' });
    await waitFor(() => flags(r, rid).includes('error'), 'refused');
    await sleep(30);
    expect(texts(r, rid).filter((t) => t.startsWith('Refused the review'))).toHaveLength(1); // review #11: one error
    expect(texts(r, rid).some((t) => t.startsWith("Refused the review: its session shares the author's Claude session"))).toBe(true);
    expect(r.store.latestSessionFor(r.pid, rid)?.status).toBe('interrupted');
    // its verdict tool is closed now
    expect((await tool(1, 'submit_plan_review')({ verdict: 'approve', summary: 'ok', findings: [] })).isError).toBe(true);
    expect(req(r, rid).status).toBe('intake') // skipped by the user; still being planned;
  }, 30_000);

  it('policy: the plan reviewer (role reviewer) cannot Write, Edit or run writing commands (R12-12)', () => {
    const ctx: PolicyContext = { cwd: 'D:/wt/REQ-001', projectRoot: 'D:/repo', secretDir: 'D:/home/secret', dbPath: 'D:/home/specboard.db' };
    expect(disallowedTools('reviewer', 'edit')).toEqual(expect.arrayContaining(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']));
    for (const t of ['Write', 'Edit', 'MultiEdit']) expect(decide('reviewer', 'edit', t, { file_path: 'D:/wt/REQ-001/spec/api.md', content: 'x' }, ctx).allow).toBe(false);
    expect(decide('reviewer', 'edit', 'Bash', { command: 'rm -rf spec' }, ctx).allow).toBe(false);
    expect(decide('reviewer', 'edit', 'Bash', { command: 'git commit -am x' }, ctx).allow).toBe(false);
    expect(decide('reviewer', 'edit', 'Bash', { command: 'echo x > board/requests/REQ-001.md' }, ctx).allow).toBe(false);
    expect(decide('reviewer', 'edit', 'Read', { file_path: 'D:/wt/REQ-001/spec/api.md' }, ctx).allow).toBe(true);
    expect(decide('reviewer', 'edit', 'mcp__specboard__submit_plan_review', {}, ctx).allow).toBe(true);
    // review #9: a task reviewer may run read-only commands; a request's plan reviewer no shell at all
    expect(decide('reviewer', 'edit', 'Bash', { command: 'git diff' }, ctx).allow).toBe(true);
    const req = { ...ctx, entityKind: 'request' as const };
    for (const t of ['Bash', 'PowerShell']) expect(decide('reviewer', 'edit', t, { command: 'git diff' }, req)).toMatchObject({ allow: false, message: expect.stringMatching(/does not run commands/) });
    expect(decide('reviewer', 'edit', 'Read', { file_path: 'D:/wt/REQ-001/spec/api.md' }, req).allow).toBe(true);
  });
});

describe('M12 user actions and messages during a review (R12-4, R12-7)', () => {
  it('user messages during a review are held and prepended to the revision prompt', async () => {
    const g = gate();
    const { r, runner } = setup({ verdicts: ['changes_requested', 'approve'], hold: g });
    const rid = plannedRequest(r);
    await waitFor(() => started(runner, 'reviewer').length === 1 && r.orch.entityBusy(r.pid, rid), 'reviewer live', 15_000);
    await waitFor(() => r.svc.snapshot().requests.find((x) => x.id === rid)?.running, 'running');
    expect(await r.orch.sendMessage(r.pid, rid, 'Also log the health checks')).toBe('queued');
    const held = r.store.queuedMessages(r.pid, rid);
    expect(held.map((m) => m.content)).toEqual([{ text: 'Also log the health checks', held: true }]);
    // the card says what runs
    const view = r.svc.snapshot().requests.find((x) => x.id === rid)!;
    expect(view.planState).toMatchObject({ state: 'reviewing', review: 1, rounds: 2 });
    // skip_clarification is refused while the plan is reviewed (plan_state ≠ planning)
    const doc = r.svc.getRequest(rid);
    const saved = structuredClone(doc.frontmatter);
    doc.frontmatter.status = 'clarifying';
    doc.frontmatter.clarification_skipped = false;
    doc.frontmatter.confidence = 50;
    r.svc.repo.writeRequest(doc);
    const sk = r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'again' });
    expect(sk).toMatchObject({ ok: false, reason: 'The plan is already written and under independent review.' });
    doc.frontmatter = saved;
    r.svc.repo.writeRequest(doc);
    g.open();
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 20_000);
    await r.orch.idle();
    const p2 = started(runner, 'planner')[1]!;
    expect(p2.prompt.indexOf('Also log the health checks')).toBeGreaterThanOrEqual(0);
    expect(p2.prompt.indexOf('Also log the health checks')).toBeLessThan(p2.prompt.indexOf('An independent reviewer requested changes'));
    expect(r.store.queuedMessages(r.pid, rid)).toEqual([]);
  }, 30_000);

  it('held messages of an approved plan show in the dock and go to the clarifier on reject; the recap carries the open findings; the review count restarts (R12-6, R12-7)', async () => {
    const g = gate();
    const { r, runner } = setup({ verdicts: ['approve_with_note', 'approve'], hold: g });
    const rid = plannedRequest(r);
    await waitFor(() => started(runner, 'reviewer').length === 1, 'reviewer', 15_000);
    await waitFor(() => r.svc.snapshot().requests.find((x) => x.id === rid)?.running, 'running');
    await r.orch.sendMessage(r.pid, rid, 'Keep it tiny');
    g.open();
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    const first = req(r, rid).proposal!;
    expect((await proposalDetail(r.svc, first)).planReview?.heldMessages).toEqual(['Keep it tiny']);
    r.svc.rejectProposal('user', first, 'Too much');
    expect(r.store.requestRound(r.pid, rid)).toMatchObject({ round: 1, planState: 'planning', revision: 0 });
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed again', 20_000);
    await r.orch.idle();
    const clar = started(runner, 'clarifier')[0]!;
    expect(clar.prompt).toContain('Rejected: Too much');
    expect(clar.prompt).toContain('## Open findings of the last plan review');
    expect(clar.prompt).toContain('spec/api.md: Say that it returns JSON');
    expect(clar.prompt).toContain('Keep it tiny');
    // the new round's review count starts at 1 again
    expect(started(runner, 'reviewer')[1]!.prompt).toContain('Review 1 of at most 2.');
    expect(r.store.currentPlanReviews(r.pid, rid)).toHaveLength(1);
    expect(r.store.planReviews(r.pid, rid).map((x) => x.planningRound)).toEqual([0, 1]);
  }, 30_000);

  it('Skip during a live review stops the reviewer and proposes; its late verdict changes nothing', async () => {
    const g = gate();
    const { r, runner } = setup({ verdicts: ['changes_requested'], hold: g });
    const rid = plannedRequest(r);
    await waitFor(() => started(runner, 'reviewer').length === 1, 'reviewer', 15_000);
    await waitFor(() => r.svc.snapshot().requests.find((x) => x.id === rid)?.running, 'running');
    await r.orch.proposePlanNow(r.pid, rid, 'skip');
    expect(req(r, rid).status).toBe('proposed');
    g.open();
    await sleep(100);
    await r.orch.idle();
    expect(r.store.planReviews(r.pid, rid)).toEqual([]);
    expect(started(runner, 'planner')).toHaveLength(1);
    expect(req(r, rid).status).toBe('proposed');
  }, 30_000);

  it('Cancel and activate_direct during a review end it; a queued reviewer re-checks state (R12-7)', async () => {
    const g = gate();
    const { r, runner } = setup({ hold: g });
    const a = plannedRequest(r, 'First');
    await waitFor(() => started(runner, 'reviewer').length === 1, 'reviewer', 15_000);
    await waitFor(() => r.svc.snapshot().requests.find((x) => x.id === a)?.running, 'running');
    expect(r.svc.requestEvent('user', a, { type: 'cancel' }).ok).toBe(true);
    await sleep(50);
    expect(req(r, a).status).toBe('cancelled');
    expect(r.store.requestRound(r.pid, a).planState).toBe('planning');
    expect(r.orch.entityBusy(r.pid, a)).toBe(false);
    // a stale reviewer entry for it launches nothing
    r.orch.enqueue(r.pid, a, 'reviewer', 'review');
    await r.orch.idle();
    expect(started(runner, 'reviewer')).toHaveLength(1);

    const b = plannedRequest(r, 'Second');
    await waitFor(() => started(runner, 'reviewer').length === 2, 'reviewer 2', 15_000);
    await waitFor(() => r.svc.snapshot().requests.find((x) => x.id === b)?.running, 'running 2');
    expect(r.svc.requestEvent('user', b, { type: 'activate_direct', reason: 'just do it' }).ok).toBe(true);
    await sleep(50);
    expect(req(r, b).status).toBe('active');
    expect(req(r, b).tasks.map((t) => r.svc.getTask(t).frontmatter.status)).toEqual(['planned', 'planned']);
    expect(r.store.requestRound(r.pid, b).planState).toBe('planning');
    g.open();
    await r.orch.idle();
    expect(r.store.planReviews(r.pid, b)).toEqual([]);
  }, 30_000);

  it('Stop → needs-you error with Retry plan review / Skip plan review; PATCH drafts during a review is allowed and flagged in the dock', async () => {
    const g = gate();
    const { r, runner } = setup({ hold: g });
    const rid = plannedRequest(r);
    await waitFor(() => started(runner, 'reviewer').length === 1, 'reviewer', 15_000);
    await waitFor(() => r.svc.snapshot().requests.find((x) => x.id === rid)?.running, 'running');
    await r.orch.stopRequest(r.pid, rid);
    expect(flags(r, rid)).toContain('error');
    expect(r.store.messagesFor(r.pid, rid).filter((m) => m.kind === 'error').at(-1)?.content).toMatchObject({ retry: 'plan_review' });
    expect(r.store.requestRound(r.pid, rid).planState).toBe('reviewing');
    // the user edits a draft while the next review runs
    await r.orch.retryPlanReview(r.pid, rid);
    expect(flags(r, rid)).not.toContain('error');
    await waitFor(() => started(runner, 'reviewer').length === 2, 'reviewer 2', 15_000);
    await waitFor(() => r.svc.snapshot().requests.find((x) => x.id === rid)?.running, 'running 2');
    await sleep(5);
    r.svc.patchTask('TASK-002', { title: 'Test the health route end to end' });
    g.open();
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    const d = await proposalDetail(r.svc, req(r, rid).proposal!);
    expect(d.planReview?.editedAfterReview).toEqual(['TASK-002']);
    // review #8: the plan the reviewer was given differs from the proposed one
    expect(d.planReview?.planChangedAfterReview).toBe(1);
    expect(d.planReview?.drafts.map((x) => x.id)).toEqual(['TASK-001', 'TASK-002']);
  }, 30_000);

  it('a revision turn that ends without finish_planning → error with Propose last plan / Retry review (R12-3)', async () => {
    const { r, runner } = setup({ verdicts: ['changes_requested', 'approve'], revision: () => [{ type: 'text', text: 'I think it is fine.' }] });
    const rid = plannedRequest(r);
    await waitFor(() => flags(r, rid).includes('error'), 'revision error', 20_000);
    await r.orch.idle();
    expect(r.store.requestRound(r.pid, rid)).toMatchObject({ planState: 'revising', revision: 1 });
    expect(r.store.messagesFor(r.pid, rid).filter((m) => m.kind === 'error').at(-1)?.content).toMatchObject({ retry: 'plan_revision', text: expect.stringMatching(/^The plan revision ended without finish_planning/) });
    expect(r.svc.snapshot().requests.find((x) => x.id === rid)?.planState).toMatchObject({ state: 'revising', review: 1 });
    expect(req(r, rid).tasks).toEqual(['TASK-001', 'TASK-002']); // never reset
    // Retry review: the current plan is reviewed again (review 2 of 2) → approved
    await r.orch.retryPlanReview(r.pid, rid);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    expect(started(runner, 'reviewer')).toHaveLength(2);
    expect(started(runner, 'planner')).toHaveLength(2);
  }, 30_000);

  it('Propose last plan after an unfinished revision: proposed with the open findings', async () => {
    const { r } = setup({ verdicts: ['changes_requested'], revision: () => [{ type: 'text', text: 'Hmm.' }] });
    const rid = plannedRequest(r);
    await waitFor(() => flags(r, rid).includes('error'), 'revision error', 20_000);
    await r.orch.idle();
    const res = await r.orch.proposePlanNow(r.pid, rid, 'last');
    expect(req(r, rid).status).toBe('proposed');
    const d = await proposalDetail(r.svc, res.proposal!);
    expect(d.planReview).toMatchObject({ openFindings: true, skipped: false });
    expect(flags(r, rid)).toEqual(['approve']);
  }, 30_000);

  it('propose-time adr_conflict after approval → "The plan could not be proposed" with Retry planning (fresh planner) (R12-1)', async () => {
    const g = gate();
    const { r, runner } = setup({
      hold: g,
      files: (rr, n) =>
        n === 1
          ? [{ path: 'decisions/ADR-002-health.md', content: '# ADR-002: Health endpoint\n\nStatus: accepted\n', base: specBase(rr.svc, 'decisions/ADR-002-health.md') }]
          : [{ path: 'decisions/ADR-003-health.md', content: '# ADR-003: Health endpoint\n\nStatus: accepted\n', base: 'absent' }],
    });
    const rid = plannedRequest(r);
    await waitFor(() => started(runner, 'reviewer').length === 1, 'reviewer', 15_000);
    expect(started(runner, 'reviewer')[0]!.prompt).not.toContain('Specboard checks');
    // meanwhile ADR-002 lands in the accepted spec
    fs.writeFileSync(path.join(r.svc.repo.paths.spec, 'decisions', 'ADR-002-other.md'), '# ADR-002: Other\n');
    g.open();
    await waitFor(() => flags(r, rid).includes('error'), 'propose failed', 15_000);
    await r.orch.idle();
    expect(req(r, rid).status).toBe('intake') // skipped by the user; still being planned;
    const err = r.store.messagesFor(r.pid, rid).filter((m) => m.kind === 'error').at(-1)!.content as { text: string; retry: string };
    expect(err.text).toMatch(/^The plan could not be proposed: ADR number 2 in spec\/decisions\/ADR-002-health.md is already used/);
    expect(err.retry).toBe('planning');
    expect(r.store.requestRound(r.pid, rid).planState).toBe('planning');
    const old = r.store.planReviews(r.pid, rid);
    expect(old.map((x) => [x.verdict, x.planEpoch, x.proposalId])).toEqual([['approve', 1, null]]);
    // Retry planning: a fresh planner (reset, new epoch) whose new plan gets a fresh review —
    // not auto-proposed on the old approval, not labelled with it (review #2)
    expect(r.orch.retryRequest(r.pid, rid)).toBe('planner');
    await waitFor(() => started(runner, 'reviewer').length === 2, 'fresh review of the new plan', 15_000);
    expect(started(runner, 'planner')[1]!.resumeSessionId).toBeUndefined();
    expect(started(runner, 'reviewer')[1]!.prompt).toContain('Review 1 of at most 2.');
    expect(started(runner, 'reviewer')[1]!.prompt).not.toContain('## Previous review');
    expect(req(r, rid).status).not.toBe('proposed'); // waits for the new verdict (the gate is open: it comes)
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed after the fresh review', 15_000);
    await r.orch.idle();
    const reviews = r.store.planReviews(r.pid, rid);
    expect(reviews.map((x) => [x.round, x.planEpoch, x.proposalId])).toEqual([
      [1, 1, null],
      [1, 2, req(r, rid).proposal],
    ]);
    expect((await proposalDetail(r.svc, req(r, rid).proposal!)).planReview!.reviews).toHaveLength(1);
  }, 30_000);
});

describe('M12 recovery (R12-2, R12-12)', () => {
  /** A request whose plan is submitted and waits for review, with no reviewer running. */
  async function waiting(o: Opts = {}) {
    const s = setup({ verdicts: ['none', ...(o.verdicts ?? ['approve'])] });
    const rid = plannedRequest(s.r);
    await waitFor(() => flags(s.r, rid).includes('error'), 'first review without verdict', 15_000);
    await s.r.orch.idle();
    s.r.svc.clearNeedsYou(rid, 'error');
    return { ...s, rid };
  }

  it('restart between finish_planning and the reviewer launch → the review starts', async () => {
    const { r, runner, rid } = await waiting();
    const rec = r.orch.recover();
    expect(rec.resumed).toContain(rid);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    expect(started(runner, 'reviewer')).toHaveLength(2);
  }, 30_000);

  it('restart during a review without a verdict → a fresh reviewer', async () => {
    const { r, runner, rid } = await waiting();
    const round = r.store.requestRound(r.pid, rid).round;
    const s = r.store.createSession({ projectId: r.pid, entityId: rid, requestId: rid, role: 'reviewer', cwd: r.home, mode: 'edit', round });
    r.store.updateSession(s.id, { status: 'running' });
    r.store.startTurn(s.id, null);
    r.orch.recover();
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    expect(started(runner, 'reviewer')).toHaveLength(2);
    expect(texts(r, rid)).toContain('Specboard restarted during the plan review; the reviewer starts again.');
    expect(started(runner, 'planner')).toHaveLength(1);
  }, 30_000);

  it('restart with a recorded verdict applies it without a new reviewer', async () => {
    const { r, runner, rid } = await waiting();
    const rr = r.store.requestRound(r.pid, rid);
    const s = r.store.createSession({ projectId: r.pid, entityId: rid, requestId: rid, role: 'reviewer', cwd: r.home, mode: 'edit', round: rr.round });
    r.store.updateSession(s.id, { status: 'running' });
    r.store.startTurn(s.id, null);
    r.store.addPlanReview({ projectId: r.pid, requestId: rid, planningRound: rr.round, revision: rr.revision, planEpoch: rr.planEpoch, verdict: 'approve', summary: 'ok', findings: [], sessionId: s.id });
    r.orch.recover();
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    expect(started(runner, 'reviewer')).toHaveLength(1);
    expect(r.store.planReviews(r.pid, rid).at(-1)?.proposalId).toBe(req(r, rid).proposal);
  }, 30_000);

  it('the planner crashed after finish_planning (session still running) → the review is enqueued, not a planning error', async () => {
    const { r, runner, rid } = await waiting();
    const rr = r.store.requestRound(r.pid, rid);
    const s = r.store.createSession({ projectId: r.pid, entityId: rid, requestId: rid, role: 'planner', cwd: r.home, mode: 'edit', round: rr.round, claudeSessionId: 'plan-x' });
    r.store.updateSession(s.id, { status: 'running' });
    r.store.startTurn(s.id, 'plan-x');
    r.orch.recover();
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    expect(started(runner, 'reviewer')).toHaveLength(2);
    expect(started(runner, 'planner')).toHaveLength(1);
    expect(texts(r, rid)).toContain('Specboard restarted after the plan was submitted; the plan review starts.');
  }, 30_000);
});

describe('M12 queue, defaults and task plans', () => {
  it('REQ plan reviews are served before plain task starts (R12-10)', () => {
    const { r } = setup();
    r.store.enqueue(r.pid, 'TASK-008', 'implementer', 'resume');
    r.store.enqueue(r.pid, 'TASK-009', 'implementer', 'start');
    r.store.enqueue(r.pid, 'TASK-011', 'implementer', 'start');
    r.store.enqueue(r.pid, 'REQ-009', 'reviewer', 'review');
    r.store.enqueue(r.pid, 'TASK-010', 'reviewer', 'review');
    // review #11: ahead of plain task starts only — the earlier resume keeps its place
    expect(r.store.queue().map((q) => q.entityId)).toEqual(['TASK-008', 'REQ-009', 'TASK-009', 'TASK-011', 'TASK-010']);
    for (const q of ['TASK-008', 'TASK-009', 'TASK-011', 'REQ-009', 'TASK-010']) r.store.dequeue(r.pid, q);
  });

  it('task plans get an AI plan review at creation when plan_review.tasks is on (plan stage only, R12-9)', async () => {
    const { r } = setup();
    const rid = r.svc.createRequest('user', { text: 'x' }).frontmatter.id;
    r.svc.requestEvent('user', rid, { type: 'activate_direct', reason: 't' });
    const a = r.svc.createTask('user', { request: rid, title: 'Plans first' }).frontmatter;
    // review #1: AI review was off (0 rounds) → the plan is reviewed, no changes review is switched on
    expect([a.plan_first, a.review_rounds, a.review_at]).toEqual([true, 1, ['plan']]);
    const b = r.svc.createTask('user', { request: rid, title: 'No plan', plan_first: false }).frontmatter;
    expect([b.review_rounds, b.review_at]).toEqual([0, ['changes']]);
    const c = r.svc.createTask('user', { request: rid, title: 'Three rounds', review_rounds: 3, review_at: ['changes'] }).frontmatter;
    expect([c.review_rounds, c.review_at]).toEqual([3, ['plan', 'changes']]);
    // off per project
    await r.svc.setPlanReviewConfig({ tasks: false });
    const d = r.svc.createTask('user', { request: rid, title: 'Off' }).frontmatter;
    expect([d.review_rounds, d.review_at]).toEqual([0, ['changes']]);
    expect(r.svc.config().plan_review).toMatchObject({ rounds: 2, tasks: false });
    expect(fs.readFileSync(path.join(r.svc.root, 'board', 'config.yml'), 'utf8')).toContain('plan_review:\n  rounds: 2\n  tasks: false\n');
    await expect(r.svc.setPlanReviewConfig({ rounds: 4 })).rejects.toThrow(/0 to 3/);
  });

  it('existing projects without the key review plans (missing key = on); the dialogs prefill from the config', () => {
    const cfg = DEFAULT_CONFIG('X');
    expect(cfg.plan_review).toMatchObject({ rounds: 2, tasks: true });
    expect(dialogDefaults(cfg)).toMatchObject({ planFirst: true, rounds: 1, atPlan: true, atChanges: false, planReviewRounds: 2, taskPlanReview: true });
    expect(dialogDefaults({ ...cfg, plan_review: { rounds: 0, tasks: false } })).toMatchObject({ rounds: 0, atPlan: false, planReviewRounds: 0, taskPlanReview: false });
    expect(dialogDefaults({ defaults: { ...cfg.defaults, review_rounds: 2, review_at: ['changes'] } })).toMatchObject({ rounds: 2, atPlan: true, atChanges: true, taskPlanReview: true });
    expect(dialogDefaults({ defaults: { ...cfg.defaults, plan_first: false } })).toMatchObject({ planFirst: false, rounds: 0, atPlan: false });
  });
});

describe('M12 review fixes', () => {
  it('#3 concurrent Skip calls: one proposes, the other gets 409 busy; a stale deferred propose and a propose after cancel do nothing', async () => {
    const g = gate();
    const { r, runner } = setup({ hold: g });
    const rid = plannedRequest(r);
    await waitFor(() => started(runner, 'reviewer').length === 1, 'reviewer', 15_000);
    await waitFor(() => r.svc.snapshot().requests.find((x) => x.id === rid)?.running, 'running');
    const key = (r.orch as unknown as { planKeyOf(s: unknown, id: string): unknown }).planKeyOf(r.svc, rid);
    const res = await Promise.allSettled([r.orch.proposePlanNow(r.pid, rid, 'skip'), r.orch.proposePlanNow(r.pid, rid, 'skip')]);
    expect(res.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(((res.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason as ServiceError).code).toBe('busy');
    expect(req(r, rid).status).toBe('proposed');
    const n = r.svc.repo.listProposals().length;
    // a deferred propose replayed later (e.g. back on base) for the old plan state proposes nothing
    const orch = r.orch as unknown as { proposeDeferred(s: unknown, id: string, o: unknown): void; proposeFromStaged(s: unknown, id: string, o: unknown): boolean };
    orch.proposeDeferred(r.svc, rid, { review: null, expect: key });
    expect(orch.proposeFromStaged(r.svc, rid, { review: null, expect: key })).toBe(false);
    expect(r.svc.repo.listProposals()).toHaveLength(n);
    expect(texts(r, rid).filter((t) => t === 'Plan review skipped by the user')).toHaveLength(1);
    g.open();
    await r.orch.idle();
  }, 40_000);

  it('#3 a propose whose stop races a cancel is refused (state_changed); nothing is proposed', async () => {
    const g2 = gate();
    const s2 = setup({ hold: g2 });
    const b = plannedRequest(s2.r, 'Second');
    await waitFor(() => started(s2.runner, 'reviewer').length === 1, 'reviewer 2', 15_000);
    await waitFor(() => s2.r.svc.snapshot().requests.find((x) => x.id === b)?.running, 'running 2');
    const p = s2.r.orch.proposePlanNow(s2.r.pid, b, 'skip');
    expect(s2.r.svc.requestEvent('user', b, { type: 'cancel' }).ok).toBe(true);
    await expect(p).rejects.toMatchObject({ code: 'state_changed' });
    expect(req(s2.r, b).status).toBe('cancelled');
    expect(s2.r.svc.repo.listProposals().filter((x) => x.frontmatter.request === b)).toEqual([]);
    await expect(s2.r.orch.proposePlanNow(s2.r.pid, b, 'skip')).rejects.toThrow(/no plan/);
    g2.open();
  }, 40_000);

  it('#4 a verdict recorded before the user stops the reviewer is applied (not an orphaned review)', async () => {
    const after = gate();
    const { r, runner } = setup({ holdAfter: after });
    const rid = plannedRequest(r);
    await waitFor(() => r.store.planReviews(r.pid, rid).length === 1, 'verdict recorded', 15_000);
    expect(req(r, rid).status).not.toBe('proposed'); // the reviewer's turn is still running
    await r.orch.stopRequest(r.pid, rid);
    expect(req(r, rid).status).toBe('proposed');
    expect(flags(r, rid)).toEqual(['approve']);
    expect(texts(r, rid).some((t) => t.startsWith('Plan review stopped'))).toBe(false);
    expect(r.store.planReviews(r.pid, rid)[0]!.proposalId).toBe(req(r, rid).proposal);
    after.open();
    await r.orch.idle();
    expect(started(runner, 'reviewer')).toHaveLength(1);
  }, 40_000);

  it('#4 Retry plan review with a recorded verdict applies it (changes requested → revision)', async () => {
    const after2 = gate();
    const s2 = setup({ holdAfter: after2, verdicts: ['changes_requested', 'approve'] });
    const b = plannedRequest(s2.r, 'Second');
    await waitFor(() => s2.r.store.planReviews(s2.r.pid, b).length === 1, 'verdict 2 recorded', 15_000);
    after2.open(); // the second reviewer (after the revision) must not wait
    await s2.r.orch.retryPlanReview(s2.r.pid, b).catch(() => undefined);
    await waitFor(() => req(s2.r, b).status === 'proposed', 'revised and approved', 20_000);
    await s2.r.orch.idle();
    expect(started(s2.runner, 'planner')).toHaveLength(2); // the recorded changes_requested was applied
  }, 40_000);

  it('#5 a message during the planner’s tail after finish_planning is held for the review, never sent to the planner', async () => {
    const tail = gate();
    const { r, runner } = setup({ plannerTail: tail });
    const rid = plannedRequest(r);
    await waitFor(() => r.store.requestRound(r.pid, rid).planState === 'reviewing', 'plan submitted', 15_000);
    expect(r.svc.snapshot().requests.find((x) => x.id === rid)?.running).toBe(true); // the planner's turn still runs
    expect(await r.orch.sendMessage(r.pid, rid, 'Also log it')).toBe('queued');
    expect(r.store.queuedMessages(r.pid, rid).map((m) => m.content)).toEqual([{ text: 'Also log it', held: true }]);
    tail.open();
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    expect(started(runner, 'planner')).toHaveLength(1);
    expect(texts(r, rid).some((t) => t === 'Noted: Also log it')).toBe(false);
    expect((await proposalDetail(r.svc, req(r, rid).proposal!)).planReview?.heldMessages).toEqual(['Also log it']);
    // #11: on accept the held message becomes a note in the request conversation
    await r.svc.acceptProposal('user', req(r, rid).proposal!);
    await waitFor(() => texts(r, rid).some((t) => t.startsWith('The plan was accepted. Messages you sent during the plan review')), 'note');
    expect(texts(r, rid).find((t) => t.startsWith('The plan was accepted.'))).toContain('- Also log it');
    expect(r.store.queuedMessages(r.pid, rid)).toEqual([]);
  }, 30_000);

  it('#7 a planner turn that fails after finish_planning succeeded goes to the review (no "planning failed")', async () => {
    const { r, runner } = setup({ plannerErrorAfterFinish: true });
    const rid = plannedRequest(r);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    expect(started(runner, 'reviewer')).toHaveLength(1);
    expect(texts(r, rid).some((t) => /Planning failed/.test(t))).toBe(false);
    expect(flags(r, rid)).toEqual(['approve']);
  }, 30_000);

  it('#6 PATCH plan review edits only the plan_review node (comments, order, unknown keys survive), skips no-op writes, refuses a dirty config.yml', async () => {
    const root = makeGitRepo({ init: true, planReview: true });
    const file = path.join(root, 'board', 'config.yml');
    const text = `# Team settings — keep this comment\n${fs.readFileSync(file, 'utf8').replace('merge_strategy: squash', 'merge_strategy: squash # we squash')}custom_key: keep me\n`;
    fs.writeFileSync(file, text);
    gitIn(root, 'commit', '-qam', 'config comments');
    rt = makeRuntime(new FakeAgentRunner({ stepDelayMs: 0 }), { root });
    const r = rt;
    expect(await r.svc.setPlanReviewConfig({ rounds: 2, tasks: true })).toMatchObject({ changed: false });
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    expect(await r.svc.setPlanReviewConfig({ rounds: 1 })).toMatchObject({ changed: true, config: { plan_review: { rounds: 1, tasks: true } } });
    const after = fs.readFileSync(file, 'utf8');
    expect(after).toBe(text.replace('plan_review:\n  rounds: 2', 'plan_review:\n  rounds: 1'));
    expect(after).toContain('# Team settings — keep this comment');
    expect(after).toContain('merge_strategy: squash # we squash');
    expect(after).toContain('custom_key: keep me');
    await r.svc.committer.flush();
    // the user's own uncommitted edit → 409 config_dirty, nothing written
    fs.writeFileSync(file, `${after}# my local change\n`);
    await expect(r.svc.setPlanReviewConfig({ rounds: 3 })).rejects.toMatchObject({ code: 'config_dirty', status: 409 });
    expect(fs.readFileSync(file, 'utf8')).toBe(`${after}# my local change\n`);
  }, 30_000);
});
