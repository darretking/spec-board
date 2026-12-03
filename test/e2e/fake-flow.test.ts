// End-to-end with the fake runner, entirely through the HTTP API (m2-contracts §7).
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { startServer, type RunningServer } from '../../src/server/start.js';
import { FakeAgentRunner } from '../../src/agent/fake.js';
import { cleanupDirs, gitIn, makeGitRepo, tmpHome, waitFor } from '../helpers.js';

let srv: RunningServer | null = null;
afterEach(async () => {
  if (srv) await srv.close();
  srv = null;
  cleanupDirs();
});

describe('fake flow over HTTP', () => {
  it('request → activate_direct → task (planned) → start → plan → confirm → review', async () => {
    const home = tmpHome();
    const root = makeGitRepo(); // a plain repo; Specboard init happens through the API
    srv = await startServer({ home, port: 0, runner: new FakeAgentRunner({ stepDelayMs: 0 }), commitDelayMs: 0, webRoot: path.join(home, 'no-web') });
    const s = srv;
    const call = async <T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; data: T }> => {
      const r = await fetch(`${s.url}${url}`, {
        method,
        headers: { authorization: `Bearer ${s.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, data: (r.status === 204 ? undefined : await r.json()) as T };
    };

    const notInit = await call('POST', '/api/projects', { path: root });
    expect(notInit.status).toBe(409);
    const proj = await call('POST', '/api/projects', { path: root, init: true });
    expect(proj.status).toBe(200);
    const pid = proj.data.id as string;
    expect((await call('GET', '/api/projects')).data.map((p: { id: string }) => p.id)).toEqual([pid]);
    // M12: init turns plan review on (R12-9); this flow predates it — turn it off per project
    expect((await call('GET', `/api/projects/${pid}/board`)).data.config.plan_review).toMatchObject({ rounds: 2, tasks: true });
    expect((await call('PATCH', `/api/projects/${pid}`, { planReview: { rounds: 0, tasks: false } })).status).toBe(200);
    expect((await call('GET', `/api/projects/${pid}/board`)).data.config.plan_review).toMatchObject({ rounds: 0, tasks: false });
    expect((await call('PATCH', `/api/projects/${pid}`, { planReview: { rounds: 9 } })).status).toBe(400);

    const req = await call('POST', `/api/projects/${pid}/requests`, { text: 'Add a health endpoint\nIt should return ok.' });
    expect(req.status).toBe(200);
    // M5: auto_clarify (default on) starts the clarifier for a user-created request
    expect(req.data).toMatchObject({ title: 'Add a health endpoint', status: 'clarifying' });
    const rid = req.data.id as string;

    const act = await call('POST', `/api/projects/${pid}/requests/${rid}/events`, { event: { type: 'activate_direct', reason: 'small change' } });
    expect(act.status).toBe(200);
    expect(act.data.request.status).toBe('active');

    const task = await call('POST', `/api/projects/${pid}/tasks`, { request: rid, title: 'Health endpoint', description: 'GET /health → ok', planFirst: true });
    expect(task.status).toBe(200);
    expect(task.data).toMatchObject({ status: 'planned', created_via: 'user', plan_first: true });
    const tid = task.data.id as string;

    const board = async () => (await call('GET', `/api/projects/${pid}/board`)).data;
    const taskView = async () => (await board()).tasks.find((t: { id: string }) => t.id === tid);

    const st = await call('POST', `/api/projects/${pid}/tasks/${tid}/events`, { event: { type: 'start' } });
    expect(st.status).toBe(200);
    try {
      await waitFor(async () => (await taskView()).status === 'awaiting_plan_confirm', 'awaiting_plan_confirm', 20_000);
    } catch (e) {
      const b = await board();
      const t = b.tasks.find((x: { id: string }) => x.id === tid);
      const m = (await call('GET', `/api/projects/${pid}/entities/${tid}/messages`)).data;
      // eslint-disable-next-line no-console
      console.error('DIAG', JSON.stringify({ status: t.status, running: t.running, queuePosition: t.queuePosition, needsYou: b.needsYou, agents: b.agents, reqRunning: b.requests[0]?.running, msgs: m.map((x: { kind: string; content: unknown }) => [x.kind, JSON.stringify(x.content).slice(0, 160)]) }, null, 1));
      throw e;
    }
    const b1 = await board();
    expect(b1.needsYou.map((n: { entityId: string; reason: string }) => [n.entityId, n.reason])).toEqual([[tid, 'plan']]);
    expect((await taskView()).sections.find((x: { heading: string }) => x.heading === 'Plan')?.content).toMatch(/Read the relevant spec/);

    await waitFor(async () => !(await taskView()).running, 'plan session released', 20_000);
    const conf = await call('POST', `/api/projects/${pid}/tasks/${tid}/events`, { event: { type: 'confirm_plan' } });
    expect(conf.status).toBe(200);
    expect(conf.data.task.status).toBe('in_progress');
    await waitFor(async () => (await taskView()).status === 'review', 'review', 20_000);
    const b2 = await board();
    expect(b2.needsYou.map((n: { reason: string }) => n.reason)).toEqual(['review']);
    expect(b2.requests[0].progress).toEqual({ done: 0, total: 1 });

    const msgs = (await call('GET', `/api/projects/${pid}/entities/${tid}/messages`)).data as { kind: string; role: string }[];
    expect(msgs.some((m) => m.kind === 'plan')).toBe(true);
    expect(msgs.some((m) => m.kind === 'text' && m.role === 'assistant')).toBe(true);
    expect(msgs.some((m) => m.kind === 'text' && m.role === 'user')).toBe(true); // "Plan confirmed…"

    const turns = (await call('GET', `/api/projects/${pid}/entities/${tid}/turns`)).data as { status: string; inputTokens: number; outputTokens: number; costUsd: number }[];
    expect(turns).toHaveLength(2);
    for (const t of turns) {
      expect(t.status).toBe('done');
      expect(t.inputTokens).toBeGreaterThan(0);
      expect(t.outputTokens).toBeGreaterThan(0);
      expect(t.costUsd).toBeGreaterThan(0);
    }

    const clr = await call('POST', `/api/projects/${pid}/needs-you/${tid}/clear`, {});
    expect(clr.data).toEqual({ count: 0 });

    await s.registry.get(pid).committer.flush();
    await waitFor(() => gitIn(root, 'log', '--format=%s').split('\n').some((l) => l.startsWith('board:')), 'board commits');
    const files = gitIn(root, 'log', '--name-only', '--format=', '--grep=^board:').split('\n').filter(Boolean);
    for (const f of files) expect(f.startsWith('board/') || f.startsWith('spec/_proposals/')).toBe(true);
    expect(gitIn(root, 'status', '--porcelain', '--', 'board/')).toBe('');
  }, 90_000);
});
