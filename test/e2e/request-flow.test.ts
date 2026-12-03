// M5 end to end over HTTP with the fake runner calling the real Specboard tools: a new request
// auto-clarifies, its questions are answered through the answers route, the planner proposes,
// and accepting the proposal activates the request with planned tasks.
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { startServer, type RunningServer } from '../../src/server/start.js';
import { FakeAgentRunner, type FakeStep, type FakeTurnContext } from '../../src/agent/fake.js';
import { cleanupDirs, gitIn, makeGitRepo, tmpHome, waitFor } from '../helpers.js';

let srv: RunningServer | null = null;
afterEach(async () => {
  if (srv) await srv.close();
  srv = null;
  cleanupDirs();
});

const call = (name: string, args: unknown): FakeStep => ({ type: 'call_tool', name, args });

function script(ctx: FakeTurnContext): FakeStep[] {
  if (ctx.opts.role === 'clarifier') {
    if (ctx.inputs.some((i) => i.includes('Answers:')))
      return [call('record_clarification', { confidence: 92, round_summary: 'Clear', assumptions: ['Plain text body'], conflicts: [] })];
    return [call('ask_user', { questions: [{ text: 'Path?', options: ['/health', '/status'] }, { text: 'Any auth?' }] })];
  }
  if (ctx.opts.role === 'planner') {
    return [
      call('set_acceptance_criteria', { markdown: '- GET /health → 200' }),
      call('set_plan', { goal: '1. Route\n2. Test', architecture: '1. Route\n2. Test' }),
      call('create_task', { title: 'Route', description: 'Add it' }),
      call('create_task', { title: 'Test', description: 'Cover it' }),
      call('propose_spec_change', { files: [{ path: 'features/health.md', content: '# Health\n\nGET /health returns ok.\n', base: 'absent' }], title: 'Health endpoint', summary: 'Add the health feature', rationale: 'Ops' }),
      call('finish_planning', { spec_impact: 'New features/health.md' }),
    ];
  }
  return [];
}

describe('M5 request flow over HTTP', () => {
  it('create → clarifying → questions → POST answers → planner → proposed → accept → active', async () => {
    const home = tmpHome();
    const root = makeGitRepo({ init: true });
    srv = await startServer({ home, port: 0, runner: new FakeAgentRunner({ stepDelayMs: 0, script }), commitDelayMs: 0, webRoot: path.join(home, 'no-web') });
    const s = srv;
    const http = async <T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; data: T }> => {
      const r = await fetch(`${s.url}${url}`, {
        method,
        headers: { authorization: `Bearer ${s.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, data: (r.status === 204 ? undefined : await r.json()) as T };
    };
    const pid = (await http('POST', '/api/projects', { path: root })).data.id as string;
    const board = async () => (await http('GET', `/api/projects/${pid}/board`)).data;

    const created = await http('POST', `/api/projects/${pid}/requests`, { text: 'Add a health endpoint' });
    expect(created.data.status).toBe('clarifying');
    const rid = created.data.id as string;

    await waitFor(async () => (await board()).questions.length === 2 && !(await board()).requests[0].running, 'questions', 10_000);
    const b1 = await board();
    expect(b1.requests[0]).toMatchObject({ status: 'clarifying', needsYou: 'question', session: { role: 'clarifier', round: 0, status: 'idle' } });
    expect(b1.needsYou.find((n: { entityId: string }) => n.entityId === rid).detail).toBe('2 questions waiting for you (round 1).');
    const qs = b1.questions as { id: number; text: string; options: string[] | null; round: number }[];

    // incomplete / unknown answers are refused; opening the card keeps the question flag
    expect((await http('POST', `/api/projects/${pid}/entities/${rid}/answers`, { answers: [{ id: qs[0]!.id, answer: '/health' }] })).status).toBe(400);
    expect((await http('POST', `/api/projects/${pid}/entities/${rid}/answers`, { answers: [{ id: 99999, answer: 'x' }] })).status).toBe(400);
    expect((await http('POST', `/api/projects/${pid}/entities/${rid}/answers`, { answers: 'nope' })).status).toBe(400);
    await http('POST', `/api/projects/${pid}/needs-you/${rid}/clear`, {});
    expect((await board()).needsYou.some((n: { reason: string }) => n.reason === 'question')).toBe(true);

    const ans = await http('POST', `/api/projects/${pid}/entities/${rid}/answers`, {
      answers: [
        { id: qs[0]!.id, answer: '/health' },
        { id: qs[1]!.id, answer: 'No auth' },
      ],
    });
    expect(ans).toMatchObject({ status: 200, data: { ok: true, round: 1 } });
    expect((await http('POST', `/api/projects/${pid}/entities/${rid}/answers`, { answers: [] })).status).toBe(409); // nothing open now

    await waitFor(async () => (await board()).requests[0].status === 'proposed' && !(await board()).requests[0].running, 'proposed', 15_000);
    const b2 = await board();
    const r2 = b2.requests[0];
    expect(r2.confidence).toBe(92);
    expect(b2.tasks.filter((t: { status: string }) => t.status === 'draft')).toHaveLength(2);
    expect(b2.needsYou.map((n: { reason: string }) => n.reason)).toEqual(['approve']);
    const msgs = (await http('GET', `/api/projects/${pid}/entities/${rid}/messages`)).data as { kind: string; role: string; content: { text?: string } }[];
    expect(msgs.some((m) => m.kind === 'question')).toBe(true);
    expect(msgs.find((m) => m.kind === 'answer')?.content.text).toContain('→ /health');

    // nothing to retry while proposed
    expect((await http('POST', `/api/projects/${pid}/requests/${rid}/retry`, {})).status).toBe(409);
    const detail = (await http('GET', `/api/projects/${pid}/proposals/${r2.proposal}`)).data;
    expect(detail.files.map((f: { path: string; change: string }) => [f.path, f.change])).toEqual([['features/health.md', 'new']]);
    const acc = await http('POST', `/api/projects/${pid}/proposals/${r2.proposal}/accept`, {});
    expect(acc.status).toBe(200);
    const b3 = await board();
    expect(b3.requests[0].status).toBe('active');
    expect(b3.tasks.map((t: { status: string }) => t.status)).toEqual(['planned', 'planned']);
    expect(gitIn(root, 'log', '-1', '--format=%s')).toMatch(/^spec: PROP-\d+ Health endpoint/);
  }, 30_000);

  it('start_clarifying and skip_clarification are routable; skip needs a reason; auto_clarify skips agent requests', async () => {
    const home = tmpHome();
    const root = makeGitRepo({ init: true });
    gitIn(root, 'config', 'core.autocrlf', 'false');
    srv = await startServer({ home, port: 0, runner: new FakeAgentRunner({ stepDelayMs: 0, script: () => [] }), commitDelayMs: 0, webRoot: path.join(home, 'no-web') });
    const s = srv;
    const http = async (method: string, url: string, body?: unknown) => {
      const r = await fetch(`${s.url}${url}`, { method, headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
      return { status: r.status, data: (await r.json()) as any };
    };
    const pid = (await http('POST', '/api/projects', { path: root })).data.id as string;
    s.registry.get(pid).createRequest('agent', { text: 'Filed by an agent' });
    const rid = 'REQ-001';
    expect(s.registry.get(pid).getRequest(rid).frontmatter.status).toBe('intake');
    expect((await http('POST', `/api/projects/${pid}/requests/${rid}/events`, { event: { type: 'skip_clarification', reason: ' ' } })).status).toBe(409);
    expect((await http('POST', `/api/projects/${pid}/requests/${rid}/events`, { event: { type: 'clarified' } })).status).toBe(400);
    expect((await http('POST', `/api/projects/${pid}/requests/${rid}/events`, { event: { type: 'start_clarifying' } })).status).toBe(200);
    await waitFor(() => s.registry.get(pid).snapshot().requests[0]!.session?.role === 'clarifier', 'clarifier launched');
    expect((await http('POST', `/api/projects/${pid}/requests/${rid}/events`, { event: { type: 'skip_clarification', reason: 'tiny' } })).status).toBe(200);
    await waitFor(() => s.registry.get(pid).snapshot().requests[0]!.session?.role === 'planner', 'planner launched');
    await waitFor(() => s.registry.get(pid).snapshot().needsYou.some((n) => n.reason === 'error'), 'planning failed');
    expect(s.registry.get(pid).snapshot().needsYou.find((n) => n.reason === 'error')?.detail).toMatch(/Planning failed/);
    expect((await http('POST', `/api/projects/${pid}/requests/${rid}/stop`)).status).toBe(200);
    expect((await http('POST', `/api/projects/${pid}/requests/${rid}/retry`)).data).toMatchObject({ ok: true, role: 'planner' });
  }, 30_000);
});
