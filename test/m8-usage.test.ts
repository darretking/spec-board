// M8 usage (C3, R6-14, R6-15): roll-ups per task (reviewer → its task, lead + subtasks), per
// request, per day (server-local), adopted sessions apart, running turns excluded; plan limits.
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { GateRunner, activeRequest, cleanupDirs, makeRuntime, sleep, type Runtime } from './helpers.js';
import { usageReport, planLimits } from '../src/core/usage.js';
import { buildApp } from '../src/server/app.js';

let rt: Runtime | null = null;
let app: FastifyInstance | null = null;
afterEach(async () => {
  if (app) await app.close();
  app = null;
  if (rt) await rt.close();
  await sleep(20);
  rt = null;
  cleanupDirs();
});

function turn(r: Runtime, sessionId: string, o: { input: number; output: number; cost: number | null; endedAt: string | null; status?: string }) {
  const t = r.store.startTurn(sessionId, null);
  if (o.endedAt === null) return t.id; // still running
  r.store.endTurn(t.id, { status: (o.status ?? 'done') as 'done', usage: { inputTokens: o.input, outputTokens: o.output, cacheReadTokens: 1, cacheWriteTokens: 0 }, costUsd: o.cost });
  r.store.db.run('UPDATE turns SET ended_at = ? WHERE id = ?', o.endedAt, t.id);
  return t.id;
}

/** Local-noon ISO of a server-local date offset from today (stable day buckets). */
function localNoon(daysAgo: number): string {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo, 12, 0, 0).toISOString();
}
function localDay(daysAgo: number): string {
  const d = new Date();
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

describe('M8 usage', () => {
  it('rolls up per task / request / day; reviewer → task; lead includes subtasks; adopted apart; running excluded', () => {
    rt = makeRuntime(new GateRunner());
    const r = rt;
    const rid = activeRequest(r.svc, 'Usage request');
    const t1 = r.svc.createTask('user', { request: rid, title: 'Plain task' }).frontmatter.id;
    const lead = r.svc.createTask('user', { request: rid, title: 'Lead', lead: true }).frontmatter.id;
    const sub = r.svc.createTask('agent', { request: rid, title: 'Sub', createdVia: 'subtask', parent_task: lead, plan_first: false }).frontmatter.id;
    const sess = (entity: string | null, role: string, origin: 'board' | 'adopted' = 'board') =>
      r.store.createSession({ projectId: r.pid, entityId: entity, requestId: entity?.startsWith('REQ-') ? entity : entity ? rid : null, role, cwd: r.home, mode: 'edit', origin }).id;
    const imp = sess(t1, 'implementer');
    const rev = sess(t1, 'reviewer');
    turn(r, imp, { input: 100, output: 10, cost: 0.1, endedAt: localNoon(0) });
    turn(r, imp, { input: 50, output: 5, cost: null, endedAt: localNoon(1), status: 'interrupted' });
    turn(r, rev, { input: 20, output: 2, cost: 0.02, endedAt: localNoon(1) });
    turn(r, imp, { input: 999, output: 999, cost: 9, endedAt: null }); // running: excluded
    turn(r, sess(lead, 'implementer'), { input: 10, output: 1, cost: 0.01, endedAt: localNoon(2) });
    turn(r, sess(sub, 'implementer'), { input: 30, output: 3, cost: 0.03, endedAt: localNoon(2) });
    turn(r, sess(rid, 'clarifier'), { input: 7, output: 7, cost: 0.007, endedAt: localNoon(0) });
    turn(r, sess(null, 'implementer', 'adopted'), { input: 1000, output: 1, cost: 1, endedAt: localNoon(0) });

    const u = usageReport(r.store, r.registry, { projectId: r.pid });
    expect(u.totals.turns).toBe(7);
    expect(u.totals.inputTokens).toBe(100 + 50 + 20 + 10 + 30 + 7 + 1000);
    expect(u.totals.costUnknownTurns).toBe(1);
    expect(u.outside).toMatchObject({ inputTokens: 1000, turns: 1 });
    const task1 = u.byTask.find((x) => x.taskId === t1)!;
    expect(task1).toMatchObject({ inputTokens: 170, turns: 3, title: 'Plain task', requestId: rid });
    expect(task1.costUsd).toBeCloseTo(0.12);
    const leadRow = u.byTask.find((x) => x.taskId === lead)!;
    expect(leadRow.own.inputTokens).toBe(10);
    expect(leadRow.inputTokens).toBe(40);
    expect(leadRow.subtasks).toEqual([{ taskId: sub, title: 'Sub', totals: expect.objectContaining({ inputTokens: 30 }) }]);
    expect(u.byTask.find((x) => x.taskId === sub)!.parentTask).toBe(lead);
    const req = u.byRequest.find((x) => x.requestId === rid)!;
    expect(req).toMatchObject({ title: 'Usage request', inputTokens: 170 + 40 + 7 });
    expect(u.byDay).toHaveLength(30);
    expect(u.byDay[29]!.day).toBe(localDay(0));
    expect(u.byDay.find((d) => d.day === localDay(0))!.inputTokens).toBe(100 + 7 + 1000);
    expect(u.byDay.find((d) => d.day === localDay(1))!.inputTokens).toBe(70);
    expect(u.byDay.find((d) => d.day === localDay(2))!.inputTokens).toBe(40);
    expect(u.byDay.find((d) => d.day === localDay(5))!.turns).toBe(0);
    // from/to filter
    const recent = usageReport(r.store, r.registry, { projectId: r.pid, from: new Date(Date.now() - 36 * 3600_000).toISOString() });
    expect(recent.totals.inputTokens).toBeLessThan(u.totals.inputTokens);
  });

  it('plan limits: "not available" without data; latest per window from rateLimitType; never estimated', () => {
    rt = makeRuntime(new GateRunner());
    const r = rt;
    expect(planLimits(r.store)).toEqual({ available: false });
    const reset = Math.floor(Date.now() / 1000) + 3600;
    r.store.addRateLimit(r.pid, null, { status: 'allowed', rateLimitType: 'five_hour', resetsAt: reset - 100, utilization: 0.2 });
    r.store.addRateLimit(r.pid, null, { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: reset, utilization: 0.8 });
    r.store.addRateLimit(r.pid, null, { status: 'allowed', rateLimitType: 'seven_day', resetsAt: reset + 86400 });
    const l = planLimits(r.store);
    expect('windows' in l).toBe(true);
    const w = (l as { windows: { window: string; status: string; resetsAt: string | null; utilization?: number }[] }).windows;
    expect(w.map((x) => x.window).sort()).toEqual(['five_hour', 'seven_day']);
    const five = w.find((x) => x.window === 'five_hour')!;
    expect(five).toMatchObject({ status: 'allowed_warning', utilization: 0.8, resetsAt: new Date(reset * 1000).toISOString() });
    expect(w.find((x) => x.window === 'seven_day')!.utilization).toBeUndefined();
  });

  it('GET /api/usage', async () => {
    rt = makeRuntime(new GateRunner());
    const r = rt;
    const PORT = 4997;
    app = await buildApp({ store: r.store, bus: r.bus, registry: r.registry, orchestrator: r.orch, token: 'd'.repeat(64), port: () => PORT, webRoot: path.join(r.home, 'none') });
    const h = { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${'d'.repeat(64)}` };
    const res = await app.inject({ url: `/api/usage?project=${r.pid}`, headers: h });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ totals: { turns: 0 }, byRequest: [], byTask: [], limits: { available: false } });
    expect(res.json().byDay).toHaveLength(30);
    expect((await app.inject({ url: '/api/usage?from=notadate', headers: h })).statusCode).toBe(400);
  });
});
