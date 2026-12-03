// Dry-run fix #3: the request detail's usage line counts the request's own clarifier/planner
// sessions (entity_id = REQ-x) plus its tasks' turns — GET /api/projects/:pid/requests/:rid/usage.
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { FakeAgentRunner, type FakeStep } from '../src/agent/fake.js';
import { buildApp } from '../src/server/app.js';
import { requestUsage } from '../src/core/usage.js';
import { cleanupDirs, makeGitRepo, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';

const TOKEN = 'd'.repeat(64);
const HOST = '127.0.0.1:4997';
let rt: Runtime | null = null;
let app: FastifyInstance | null = null;
afterEach(async () => {
  if (app) await app.close();
  app = null;
  if (rt) {
    await rt.orch.idle().catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  cleanupDirs();
});

describe('#3 request usage', () => {
  it('includes the clarifier turn of the request itself plus its tasks’ turns (not other requests’)', async () => {
    const runner = new FakeAgentRunner({
      stepDelayMs: 1,
      script: (ctx): FakeStep[] =>
        ctx.opts.role === 'clarifier'
          ? [
              { type: 'call_tool', name: 'ask_user', args: { questions: [{ text: 'Which format?', options: ['JSON', 'XML'] }] } },
              { type: 'turn_end', summary: 'asked', usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.05, isError: false },
            ]
          : [],
    });
    rt = makeRuntime(runner, { root: makeGitRepo({ init: true }) });
    const r = rt;
    const rid = r.svc.createRequest('user', { text: 'An export feature' }).frontmatter.id;
    const other = r.svc.createRequest('user', { text: 'Something else' }).frontmatter.id;
    expect(r.svc.requestEvent('user', rid, { type: 'start_clarifying' }).ok).toBe(true);
    await waitFor(() => r.store.openQuestions(r.pid).some((q) => q.entityId === rid), 'clarifier asked', 20_000);
    await r.orch.idle(20_000);

    app = await buildApp({ store: r.store, bus: r.bus, registry: r.registry, orchestrator: r.orch, token: TOKEN, port: () => 4997, webRoot: path.join(r.home, 'no-web'), instanceId: 'i' });
    const get = async (id: string) =>
      (await app!.inject({ url: `/api/projects/${r.pid}/requests/${id}/usage`, headers: { host: HOST, authorization: `Bearer ${TOKEN}` } })).json();
    let u = await get(rid);
    expect(u.own).toMatchObject({ inputTokens: 1200, outputTokens: 300, turns: 1 });
    expect(u.totals.turns).toBe(1);
    expect(u.totals.costUsd).toBeCloseTo(0.05);

    // the request's tasks count too (implementer + reviewer), another request's do not
    r.svc.requestEvent('user', rid, { type: 'activate_direct', reason: 'test' });
    r.svc.requestEvent('user', other, { type: 'activate_direct', reason: 'test' });
    const t1 = r.svc.createTask('user', { request: rid, title: 'Export' }).frontmatter.id;
    const t2 = r.svc.createTask('user', { request: other, title: 'Else' }).frontmatter.id;
    const ended = (entityId: string, requestId: string, role: string, input: number) => {
      const s = r.store.createSession({ projectId: r.pid, entityId, requestId, role, cwd: r.home, mode: 'edit' });
      const t = r.store.startTurn(s.id, null);
      r.store.endTurn(t.id, { status: 'done', usage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.01 });
    };
    ended(t1, rid, 'implementer', 100);
    ended(t1, rid, 'reviewer', 10);
    ended(t2, other, 'implementer', 5000);
    u = await get(rid);
    expect(u.own.inputTokens).toBe(1200);
    expect(u.tasks).toMatchObject({ inputTokens: 110, turns: 2 });
    expect(u.totals).toMatchObject({ inputTokens: 1310, turns: 3 });
    // a task session recorded without the request id still counts by entity
    const s = r.store.createSession({ projectId: r.pid, entityId: t1, requestId: null, role: 'implementer', cwd: r.home, mode: 'edit' });
    const t = r.store.startTurn(s.id, null);
    r.store.endTurn(t.id, { status: 'done', usage: { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0 });
    expect(requestUsage(r.store, r.pid, rid, [t1]).tasks.turns).toBe(3);
    expect((await app.inject({ url: `/api/projects/${r.pid}/requests/REQ-999/usage`, headers: { host: HOST, authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(404);
  });
});
