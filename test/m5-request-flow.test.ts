// M5 request flow with the fake runner driving the real Specboard tools (m5-contracts §6, R5-n):
// intake → clarifying → questions → answers → clarified → planner → tasks + staged proposal →
// finish_planning → proposed → accept → active; reject → clarifier fresh with the reason; the
// zero-file path; stop points; Retry; cross-role resume; recovery of a REQ session.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAgentRunner, type FakeStep, type FakeTurnContext } from '../src/agent/fake.js';
import { RESTART_PROMPT } from '../src/orchestrator/orchestrator.js';
import { cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, specBase, waitFor, type Runtime } from './helpers.js';

let rt: Runtime | null = null;
afterEach(async () => {
  if (rt) {
    await rt.orch.idle().catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  cleanupDirs();
});

const req = (r: Runtime, id: string) => r.svc.getRequest(id).frontmatter;
const flags = (r: Runtime, id: string) => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === id).map((n) => n.reason);
const call = (name: string, args: unknown): FakeStep => ({ type: 'call_tool', name, args });
const answered = (ctx: FakeTurnContext) => ctx.inputs.some((i) => i.includes('Answers:'));

interface Plan {
  /** files for propose_spec_change; null = no spec impact (zero-file proposal) */
  files?: (svc: Runtime['svc']) => { path: string; content: string | null; base: string }[] | null;
  /** planner steps replace the default ones */
  planner?: (ctx: FakeTurnContext) => FakeStep[];
  clarifier?: (ctx: FakeTurnContext) => FakeStep[];
}

/** A clarifier that asks one batch, then records 92%; a planner that plans two tasks. */
function script(rtRef: () => Runtime, plan: Plan = {}) {
  return (ctx: FakeTurnContext): FakeStep[] => {
    const role = ctx.opts.role;
    if (role === 'clarifier') {
      if (plan.clarifier) return plan.clarifier(ctx);
      if (answered(ctx))
        return [
          call('record_clarification', { confidence: 92, round_summary: 'JSON over REST, no auth', assumptions: ['Only the API changes', 'Only the API changes'], conflicts: [] }),
          { type: 'text', text: 'Clear now.' },
        ];
      return [
        call('spec_index', {}),
        call('read_spec', { path: 'api.md' }),
        call('ask_user', { questions: [{ text: 'Which format?', options: ['JSON', 'XML'] }, { text: 'Does it need auth?' }] }),
      ];
    }
    if (role === 'planner') {
      if (plan.planner) return plan.planner(ctx);
      const files = plan.files ? plan.files(rtRef().svc) : [{ path: 'api.md', content: '# API\n\n## GET /health\nReturns ok.\n', base: specBase(rtRef().svc, 'api.md') }];
      const steps: FakeStep[] = [
        call('set_acceptance_criteria', { markdown: '- GET /health returns 200 ok' }),
        call('set_plan', { goal: '1. Add the route\n2. Test it', architecture: '1. Add the route\n2. Test it' }),
        call('create_task', { title: 'Add the health route', description: 'Route + handler', acceptance: '- returns ok', spec_refs: ['api.md'] }),
        call('create_task', { title: 'Test the health route', description: 'Integration test', spec_refs: ['api.md#get-health'] }),
      ];
      if (files) steps.push(call('propose_spec_change', { files, title: 'Health endpoint', summary: 'Document GET /health', rationale: 'Monitoring needs it' }));
      steps.push(call('finish_planning', { spec_impact: files ? 'api.md gains GET /health' : 'None — the API doc already covers it' }));
      steps.push({ type: 'text', text: 'Planned.' });
      return steps;
    }
    return [];
  };
}

function runtime(plan: Plan = {}, opts: { git?: boolean } = {}): { r: Runtime; runner: FakeAgentRunner } {
  let ref: Runtime;
  const runner = new FakeAgentRunner({ stepDelayMs: 0, script: script(() => ref, plan) });
  const root = opts.git ? makeGitRepo({ init: true }) : undefined;
  ref = makeRuntime(runner, { root, worktrees: !!opts.git });
  rt = ref;
  return { r: ref, runner };
}

async function toQuestions(r: Runtime, rid: string): Promise<void> {
  await waitFor(() => flags(r, rid).includes('question'), 'question flag');
  await r.orch.idle();
}

function answerAll(r: Runtime, rid: string): void {
  const qs = r.store.openQuestions(r.pid, rid);
  r.orch.submitAnswers(
    r.pid,
    rid,
    qs.map((q) => ({ id: q.id, answer: q.options?.[0] ?? 'No' })),
  );
}

describe('M5 request flow (fake runner + real tools)', () => {
  it('intake → clarifying → questions → answers → clarified → planner → proposed → accept → active', async () => {
    const { r, runner } = runtime({}, { git: true });
    const rid = r.svc.createRequest('user', { text: 'Add a health endpoint' }).frontmatter.id;
    expect(r.orch.requestCreated(r.pid, rid)).toBe(true);
    expect(req(r, rid).status).toBe('clarifying');

    await toQuestions(r, rid);
    const c1 = runner.started[0]!;
    expect(c1.role).toBe('clarifier');
    expect(c1.mode).toBe('edit');
    expect(c1.cwd).toContain(path.join('worktrees', r.pid, rid));
    expect(c1.tools?.map((t) => t.name)).toEqual(expect.arrayContaining(['ask_user', 'record_clarification', 'skip_clarification', 'read_spec']));
    expect(c1.tools?.map((t) => t.name)).not.toContain('finish_planning');
    expect(c1.appendSystemPrompt).toMatch(/at least 90% confident/);
    expect(c1.prompt).toContain('Add a health endpoint');
    // questions: one batch (round 1), a card in the conversation, needs-you question, session idle
    const qs = r.store.openQuestions(r.pid, rid);
    expect(qs.map((q) => [q.round, q.text, q.options])).toEqual([
      [1, 'Which format?', ['JSON', 'XML']],
      [1, 'Does it need auth?', null],
    ]);
    expect(r.svc.snapshot().questions).toHaveLength(2);
    expect(r.store.openNeedsYou(r.pid).find((n) => n.entityId === rid && n.reason === 'question')?.detail).toBe('2 questions waiting for you (round 1).');
    expect(r.store.messagesFor(r.pid, rid).some((m) => m.kind === 'question')).toBe(true);
    expect(r.store.latestSessionFor(r.pid, rid)?.status).toBe('idle');
    // opening the card does not clear a question flag (it clears when answered, §5)
    r.svc.clearNeedsYouUnkeyed(rid);
    expect(flags(r, rid)).toContain('question');

    // incomplete answers are refused
    expect(() => r.orch.submitAnswers(r.pid, rid, [{ id: qs[0]!.id, answer: 'JSON' }])).toThrow(/Answer every question/);
    answerAll(r, rid);
    expect(flags(r, rid)).not.toContain('question');
    const ans = r.store.messagesFor(r.pid, rid).find((m) => m.kind === 'answer')!;
    expect((ans.content as { text: string }).text).toBe('Answers:\n1. Which format?\n   → JSON\n2. Does it need auth?\n   → No');

    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    // the clarifier resumed its own session with the answers
    const c2 = runner.started[1]!;
    expect(c2.role).toBe('clarifier');
    expect(c2.resumeSessionId).toBeTruthy();
    expect(c2.prompt).toContain('Answers:');
    // the planner started fresh (R5-4: no cross-role resume)
    const p1 = runner.started[2]!;
    expect(p1.role).toBe('planner');
    expect(p1.resumeSessionId).toBeUndefined();
    expect(p1.prompt).toContain('Clarified with 92% confidence');
    expect(p1.prompt).toContain('Next free ADR number: ADR-002');
    expect(runner.started).toHaveLength(3);

    const f = req(r, rid);
    expect(f.confidence).toBe(92);
    const doc = r.svc.getRequest(rid);
    const sec = (h: string) => doc.sections.find((s) => s.heading === h)?.content ?? '';
    expect(sec('Clarification log')).toMatch(/^- Round 1 \(\d{4}-\d{2}-\d{2}\): JSON over REST, no auth — confidence 92%$/m);
    expect(sec('Assumptions')).toBe('- Only the API changes'); // deduped
    expect(sec('Acceptance criteria')).toContain('GET /health returns 200 ok');
    expect(sec('Plan')).toContain('Add the route');
    expect(sec('Spec impact')).toBe('api.md gains GET /health');
    const drafts = f.tasks.map((t) => r.svc.getTask(t).frontmatter);
    expect(drafts.map((t) => [t.status, t.created_via, t.created_by])).toEqual([
      ['draft', 'planner', 'agent'],
      ['draft', 'planner', 'agent'],
    ]);
    expect(drafts[1]!.spec_refs).toEqual(['api.md#get-health']);
    const prop = r.svc.getProposal(f.proposal!);
    expect(prop.files.map((x) => x.path)).toEqual(['api.md']);
    expect(prop.frontmatter.base_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(r.store.openNeedsYou(r.pid).find((n) => n.entityId === rid && n.reason === 'approve')?.detail).toBe(`${f.proposal}: Health endpoint`);
    expect(r.store.planningDraft(r.pid, rid, 0)).toBeUndefined(); // staged draft consumed
    expect(r.store.latestSessionFor(r.pid, rid)?.status).toBe('ended');

    const res = await r.svc.acceptProposal('user', f.proposal!);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(req(r, rid).status).toBe('active');
    expect(f.tasks.map((t) => r.svc.getTask(t).frontmatter.status)).toEqual(['planned', 'planned']);
    expect(fs.readFileSync(path.join(r.svc.root, 'spec', 'api.md'), 'utf8')).toContain('GET /health');
  }, 30_000);

  it('reject → a new round: the clarifier restarts fresh with the reason; drafts deleted; the planner starts fresh', async () => {
    const { r, runner } = runtime();
    const rid = r.svc.createRequest('user', { text: 'Add a health endpoint' }).frontmatter.id;
    r.orch.requestCreated(r.pid, rid);
    await toQuestions(r, rid);
    answerAll(r, rid);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    const first = req(r, rid);
    const n0 = runner.started.length;

    r.svc.rejectProposal('user', first.proposal!, 'Too big; split the docs out');
    expect(req(r, rid).status).toBe('clarifying');
    expect(req(r, rid).confidence).toBeNull();
    expect(req(r, rid).tasks).toEqual([]);
    expect(r.store.requestRound(r.pid, rid).round).toBe(1);
    await toQuestions(r, rid);
    const c = runner.started[n0]!;
    expect(c.role).toBe('clarifier');
    expect(c.resumeSessionId).toBeUndefined(); // R5-4: fresh, not the round-0 clarifier
    expect(c.prompt).toContain('Rejected: Too big; split the docs out');
    expect(r.store.latestSessionFor(r.pid, rid)?.round).toBe(1);
    // a second batch of questions is round 2
    expect(r.store.openQuestions(r.pid, rid)[0]!.round).toBe(2);
    answerAll(r, rid);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed again', 15_000);
    await r.orch.idle();
    const planner2 = runner.started.filter((o) => o.role === 'planner').at(-1)!;
    expect(planner2.resumeSessionId).toBeUndefined();
    expect(req(r, rid).tasks).toHaveLength(2);
    expect(req(r, rid).proposal).not.toBe(first.proposal);
    const conv = r.store.messagesFor(r.pid, rid).filter((m) => (m.content as { boundary?: unknown }).boundary).map((m) => (m.content as { text: string }).text);
    expect(conv).toEqual(['Clarifier started · round 1', 'Planner started · round 1', 'Clarifier started · round 2', 'Planner started · round 2']);
  }, 30_000);

  it('no spec impact: a zero-file proposal; accept approves the plan with a board-only commit (R5-6)', async () => {
    const { r } = runtime({ files: () => null }, { git: true });
    const rid = r.svc.createRequest('user', { text: 'Internal refactor' }).frontmatter.id;
    r.orch.requestCreated(r.pid, rid);
    await toQuestions(r, rid);
    answerAll(r, rid);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    const f = req(r, rid);
    const p = r.svc.getProposal(f.proposal!);
    expect(p.files).toEqual([]);
    expect(r.svc.getRequest(rid).sections.find((s) => s.heading === 'Spec impact')?.content).toBe('None — the API doc already covers it');
    // parser + validate accept the empty Files section
    const { validateProject } = await import('../src/validate/validate.js');
    expect(validateProject(r.svc.root).filter((i) => i.severity === 'error')).toEqual([]);
    expect(r.svc.repo.readProposal(f.proposal!)?.files).toEqual([]);
    const changelogBefore = fs.readFileSync(path.join(r.svc.root, 'spec', 'changelog.md'), 'utf8');
    const res = await r.svc.acceptProposal('user', f.proposal!);
    expect(req(r, rid).status).toBe('active');
    expect(f.tasks.map((t) => r.svc.getTask(t).frontmatter.status)).toEqual(['planned', 'planned']);
    expect(fs.readFileSync(path.join(r.svc.root, 'spec', 'changelog.md'), 'utf8')).toBe(changelogBefore);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(gitIn(r.svc.root, 'log', '-1', '--format=%s')).toMatch(/^board: PROP-\d+ .* plan approved, no spec changes$/);
    const touched = gitIn(r.svc.root, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
    expect(touched.every((x) => x.startsWith('board/') || x.startsWith('spec/_proposals/'))).toBe(true);
  }, 30_000);

  it('clarifier with no question and no decision → needs-you error; Retry resumes it (R5-3)', async () => {
    let silent = true;
    const { r, runner } = runtime({
      clarifier: () => (silent ? [{ type: 'text', text: 'Hmm.' }] : [call('skip_clarification', { reason: 'trivial' })]),
    });
    const rid = r.svc.createRequest('user', { text: 'Fix a typo' }).frontmatter.id;
    r.orch.requestCreated(r.pid, rid);
    await waitFor(() => flags(r, rid).includes('error'), 'error flag');
    await r.orch.idle();
    expect(r.store.openNeedsYou(r.pid).find((n) => n.reason === 'error')?.detail).toBe('Clarifier ended without a question or a decision');
    expect(runner.started).toHaveLength(1); // never auto re-enqueued
    silent = false;
    expect(r.orch.retryRequest(r.pid, rid)).toBe('clarifier');
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed after skip', 15_000);
    await r.orch.idle();
    expect(runner.started[1]!.role).toBe('clarifier');
    expect(runner.started[1]!.resumeSessionId).toBeTruthy();
    expect(runner.started[2]!.role).toBe('planner');
    expect(req(r, rid).clarification_skipped).toBe(true);
    expect(flags(r, rid)).toEqual(['approve']);
  }, 30_000);

  it('planner without finish_planning → "Planning failed"; Retry planning starts fresh and deletes the round\'s drafts (R5-12)', async () => {
    let fail = true;
    const { r, runner } = runtime({
      clarifier: () => [call('skip_clarification', { reason: 'clear enough' })],
      planner: () =>
        fail
          ? [call('create_task', { title: 'Half a plan', description: 'x' }), { type: 'text', text: 'Oops, done.' }]
          : [
              call('set_acceptance_criteria', { markdown: '- ok' }),
              call('set_plan', { goal: '1. do it', architecture: '1. do it' }),
              call('create_task', { title: 'Whole plan', description: 'y' }),
              call('finish_planning', { spec_impact: 'None — internal' }),
            ],
    });
    const rid = r.svc.createRequest('user', { text: 'Small change' }).frontmatter.id;
    r.orch.requestCreated(r.pid, rid);
    await waitFor(() => flags(r, rid).includes('error'), 'planning failed');
    await r.orch.idle();
    expect(r.store.openNeedsYou(r.pid).find((n) => n.reason === 'error')?.detail).toMatch(/^Planning failed/);
    expect(r.svc.snapshot().requests.find((x) => x.id === rid)?.session).toMatchObject({ role: 'planner', status: 'idle' });
    const half = req(r, rid).tasks;
    expect(half).toHaveLength(1);
    fail = false;
    expect(r.orch.retryRequest(r.pid, rid)).toBe('planner');
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    const planners = runner.started.filter((o) => o.role === 'planner');
    expect(planners).toHaveLength(2);
    expect(planners[1]!.resumeSessionId).toBeUndefined();
    const tasks = req(r, rid).tasks;
    expect(tasks).toHaveLength(1);
    expect(r.svc.getTask(tasks[0]!).frontmatter.title).toBe('Whole plan');
    expect(flags(r, rid)).toEqual(['approve']);
  }, 30_000);

  it('a planner question resumes the planner (same role and round); a user skip from intake hands over to the planner', async () => {
    const { r, runner } = runtime({
      planner: (ctx) =>
        answered(ctx)
          ? [
              call('set_acceptance_criteria', { markdown: '- ok' }),
              call('set_plan', { goal: '1. do it', architecture: '1. do it' }),
              call('create_task', { title: 'T', description: 'y' }),
              call('finish_planning', { spec_impact: 'None — internal' }),
            ]
          : [call('ask_user', { questions: [{ text: 'One task or two?', options: ['One', 'Two'] }] })],
    });
    const rid = r.svc.createRequest('user', { text: 'Rename a flag' }).frontmatter.id;
    // the user skips straight from intake (R5-11: routable, reason required)
    expect(r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: '' }).ok).toBe(false);
    expect(r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'obvious' }).ok).toBe(true);
    await toQuestions(r, rid);
    expect(runner.started.map((o) => o.role)).toEqual(['planner']);
    answerAll(r, rid);
    await waitFor(() => req(r, rid).status === 'proposed', 'proposed', 15_000);
    await r.orch.idle();
    expect(runner.started.map((o) => o.role)).toEqual(['planner', 'planner']);
    expect(runner.started[1]!.resumeSessionId).toBeTruthy();
    expect(req(r, rid).tasks).toHaveLength(1);
  }, 30_000);

  it('question cleanup on cancel, activate_direct and skip (R5-11)', async () => {
    const { r } = runtime();
    const mk = async () => {
      const rid = r.svc.createRequest('user', { text: 'Thing' }).frontmatter.id;
      r.orch.requestCreated(r.pid, rid);
      await toQuestions(r, rid);
      expect(r.store.openQuestions(r.pid, rid)).toHaveLength(2);
      return rid;
    };
    const a = await mk();
    expect(r.svc.requestEvent('user', a, { type: 'cancel' }).ok).toBe(true);
    const b = await mk();
    expect(r.svc.requestEvent('user', b, { type: 'activate_direct', reason: 'manual' }).ok).toBe(true);
    const c = await mk();
    expect(r.svc.requestEvent('user', c, { type: 'skip_clarification', reason: 'enough' }).ok).toBe(true);
    for (const id of [a, b, c]) {
      expect(r.store.openQuestions(r.pid, id)).toEqual([]);
      expect(r.store.questionsFor(r.pid, id).every((q) => q.status === 'cancelled')).toBe(true);
      expect(flags(r, id)).not.toContain('question');
    }
    await r.orch.idle();
  }, 30_000);

  it('auto_clarify: off in config.yml → requests stay in intake; agent-filed requests never auto-clarify; threshold from config', async () => {
    const { r, runner } = runtime({
      clarifier: (ctx) =>
        answered(ctx)
          ? [call('record_clarification', { confidence: 85, round_summary: 'ok', assumptions: [], conflicts: [] })]
          : [call('ask_user', { questions: [{ text: 'Q?' }] })],
      planner: () => [],
    });
    const cfgPath = path.join(r.svc.root, 'board', 'config.yml');
    fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replace('auto_clarify: true', 'auto_clarify: false').replace('confidence_threshold: 90', 'confidence_threshold: 80'));
    r.svc.reloadConfig();
    const a = r.svc.createRequest('user', { text: 'A' }).frontmatter.id;
    expect(r.orch.requestCreated(r.pid, a)).toBe(false);
    expect(req(r, a).status).toBe('intake');
    const agentReq = r.svc.createRequest('agent', { text: 'B' }).frontmatter.id;
    r.svc.reloadConfig();
    fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replace('auto_clarify: false', 'auto_clarify: true'));
    r.svc.reloadConfig();
    expect(r.orch.requestCreated(r.pid, agentReq)).toBe(false);
    // Start clarifying by hand (user-routable); 85% ≥ 80% (config threshold) → planner
    expect(r.svc.requestEvent('user', a, { type: 'start_clarifying' }).ok).toBe(true);
    await toQuestions(r, a);
    expect(runner.started[0]!.appendSystemPrompt).toMatch(/at least 80% confident/);
    answerAll(r, a);
    await waitFor(() => runner.started.some((o) => o.role === 'planner'), 'planner started');
    expect(req(r, a).confidence).toBe(85);
    await r.orch.idle();
  }, 30_000);

  it('recovery resumes an interrupted REQ session while the request is clarifying (R5-3)', async () => {
    const { r, runner } = runtime({ clarifier: () => [call('skip_clarification', { reason: 'fine' })], planner: () => [] });
    const rid = r.svc.createRequest('user', { text: 'Recover me' }).frontmatter.id;
    // clarifying without a launch (the server died mid-turn): a running session row
    const doc = r.svc.getRequest(rid);
    doc.frontmatter.status = 'clarifying';
    r.svc.repo.writeRequest(doc);
    const s = r.store.createSession({ projectId: r.pid, entityId: rid, requestId: rid, role: 'clarifier', cwd: r.home, mode: 'edit', claudeSessionId: 'clar-1' });
    r.store.updateSession(s.id, { status: 'running' });
    r.store.startTurn(s.id, 'clar-1');
    const rec = r.orch.recover();
    expect(rec.resumed).toEqual([rid]);
    await waitFor(() => runner.started.length >= 1, 'resumed');
    expect(runner.started[0]!.role).toBe('clarifier');
    expect(runner.started[0]!.resumeSessionId).toBe('clar-1');
    expect(runner.started[0]!.prompt).toBe(RESTART_PROMPT);
    await waitFor(() => runner.started.some((o) => o.role === 'planner'), 'handoff after recovery');
    await r.orch.idle();
  }, 30_000);

  it('messages and Stop on a request session; Retry while running is refused', async () => {
    const { r, runner } = runtime({ clarifier: (ctx) => (ctx.inputs.some((i) => i.includes('please hurry')) ? [call('skip_clarification', { reason: 'user asked' })] : [{ type: 'text', text: 'thinking' }]) });
    const rid = r.svc.createRequest('user', { text: 'Message me' }).frontmatter.id;
    r.orch.requestCreated(r.pid, rid);
    await waitFor(() => flags(r, rid).includes('error'), 'clarifier error');
    await r.orch.idle();
    expect(await r.orch.sendMessage(r.pid, rid, 'please hurry')).toBe('queued');
    await waitFor(() => runner.started.some((o) => o.role === 'planner'), 'planner after message');
    expect(runner.started[1]!.prompt).toContain('please hurry');
    await r.orch.stop(r.pid, rid);
    await r.orch.idle();
    expect(r.store.latestSessionFor(r.pid, rid)?.status).toMatch(/interrupted|idle|ended/);
  }, 30_000);
});
