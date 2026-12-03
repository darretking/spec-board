// M14 API routes (§13): validation, 409 codes, follow-up idempotence; the HTTP task-event route
// only ever fires user events (Addendum B-4); usage by model; the limit routes (Addendum A).
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { activeRequest, cleanupDirs, makeGitRepo, makeRuntime, waitFor, type Runtime } from './helpers.js';

const PORT = 4998;
const HOST = `127.0.0.1:${PORT}`;
const TOKEN = 'c'.repeat(64);
const json = { host: HOST, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

let rt: Runtime | null = null;
let app: FastifyInstance | null = null;
afterEach(async () => {
  if (app) await app.close();
  if (rt) {
    await rt.orch.idle().catch(() => undefined);
    await rt.close();
  }
  app = null;
  rt = null;
  cleanupDirs();
});

async function setup() {
  const root = makeGitRepo({ init: true, m14: { verify: true, verifyCommands: ['npm test'] } });
  rt = makeRuntime(new FakeAgentRunner({ stepDelayMs: 0 }), { root, verifyCommand: async () => ({ exit: 1, timedOut: false, durationMs: 1, outputTail: 'fail' }) });
  app = await buildApp({ store: rt.store, bus: rt.bus, registry: rt.registry, orchestrator: rt.orch, token: TOKEN, port: () => PORT, webRoot: path.join(rt.home, 'no-web'), instanceId: 'i' });
  return { r: rt, a: app };
}
const req = (a: FastifyInstance, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => a.inject({ method, url, headers: json, payload: payload === undefined ? undefined : JSON.stringify(payload) });

describe('M14 routes (§13)', () => {
  it('tasks/:tid/model, escalation/reset, POST tasks with a model, PATCH project quality keys, settings', async () => {
    const { r, a } = await setup();
    const rid = activeRequest(r.svc);
    const made = await req(a, 'POST', `/api/projects/${r.pid}/tasks`, { request: rid, title: 'T', model: 'opus' });
    expect(made.statusCode).toBe(200);
    const tid = made.json().id as string;
    expect(made.json()).toMatchObject({ model: 'opus', model_set_by: 'user' });
    expect((await req(a, 'POST', `/api/projects/${r.pid}/tasks`, { request: rid, title: 'U', model: 'gpt' })).statusCode).toBe(400);
    expect((await req(a, 'POST', `/api/projects/${r.pid}/tasks/${tid}/model`, { tier: 'mega' })).statusCode).toBe(400);
    const set = await req(a, 'POST', `/api/projects/${r.pid}/tasks/${tid}/model`, { tier: 'haiku' });
    expect(set.json()).toMatchObject({ model: 'haiku', effectiveModel: { tier: 'haiku' } });
    expect((await req(a, 'POST', `/api/projects/${r.pid}/tasks/${tid}/model`, { tier: null })).json()).toMatchObject({ model: null });
    expect((await req(a, 'POST', `/api/projects/${r.pid}/tasks/${tid}/escalation/reset`, {})).json()).toEqual({ level: 0 });
    r.svc.taskEvent('user', tid, { type: 'abandon' });
    expect((await req(a, 'POST', `/api/projects/${r.pid}/tasks/${tid}/model`, { tier: 'haiku' })).json()).toMatchObject({ code: 'not_editable' });
    expect((await req(a, 'POST', `/api/projects/${r.pid}/tasks/${tid}/restart`, { escalate: 'no' })).statusCode).toBe(400);
    const patch = await req(a, 'PATCH', `/api/projects/${r.pid}`, { models: { maxTier: 'sonnet', default: 'haiku' }, escalation: { afterChangesRequested: 2 }, verify: { commands: ['pytest -q'], commandTimeoutS: 60 }, planReview: { minConfidence: 80 }, auto: { confirmPlans: false } });
    expect(patch.statusCode).toBe(200);
    expect(r.svc.config()).toMatchObject({ models: { max_tier: 'sonnet', default: 'haiku' }, escalation: { after_changes_requested: 2 }, verify: { commands: ['pytest -q'], command_timeout_s: 60 }, plan_review: { min_confidence: 80 }, auto: { confirm_plans: false } });
    expect((await req(a, 'PATCH', `/api/projects/${r.pid}`, { models: { default: 'opus' } })).statusCode).toBe(400); // above max_tier
    expect((await req(a, 'PATCH', `/api/projects/${r.pid}`, { verify: { commands: ['a | b'] } })).statusCode).toBe(400);
    expect((await req(a, 'PATCH', '/api/settings', { model_tiers: { haiku: 'h', sonnet: 's', opus: 'o' }, model_verifier: 'opus' })).json()).toMatchObject({ model_tiers: { opus: 'o' }, model_verifier: 'opus' });
    expect((await req(a, 'PATCH', '/api/settings', { model_tiers: { haiku: 'h' } })).statusCode).toBe(400);
  });

  it('verification routes: retry 409 while a run is open or not verifying, override needs a reason, follow-ups are idempotent per index', async () => {
    const { r, a } = await setup();
    const rid = activeRequest(r.svc);
    expect((await req(a, 'POST', `/api/projects/${r.pid}/requests/${rid}/verification/retry`, {})).statusCode).toBe(409);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    r.svc.taskEvent('user', tid, { type: 'start' });
    r.orch.enqueue(r.pid, tid, 'implementer', 'start');
    await waitFor(() => r.svc.getTask(tid).frontmatter.status === 'review', 'review', 15_000);
    await r.orch.idle();
    r.svc.taskEvent('user', tid, { type: 'merged', into: 'main' });
    await waitFor(() => r.store.openNeedsYou(r.pid).some((n) => n.entityId === rid && n.reason === 'verify'), 'failed', 15_000);
    const v = await req(a, 'GET', `/api/projects/${r.pid}/requests/${rid}/verification`);
    expect(v.json()).toMatchObject({ state: 'verifying', runs: [{ run: 1, state: 'failed', verdict: 'fail' }] });
    expect((await req(a, 'POST', `/api/projects/${r.pid}/requests/${rid}/verification/followups`, { run: 1, items: [{ index: 5 }] })).statusCode).toBe(400);
    const f1 = await req(a, 'POST', `/api/projects/${r.pid}/requests/${rid}/verification/followups`, { run: 1, items: [{ index: 0 }] });
    const f2 = await req(a, 'POST', `/api/projects/${r.pid}/requests/${rid}/verification/followups`, { run: 1, items: [{ index: 0 }] });
    expect(f1.json().created).toHaveLength(1);
    expect(f2.json().created).toEqual(f1.json().created);
    expect((await req(a, 'POST', `/api/projects/${r.pid}/requests/${rid}/verification/override`, { reason: 'x' })).statusCode).toBe(409); // active again
    expect((await req(a, 'POST', `/api/projects/${r.pid}/requests/${rid}/verification/override`, {})).statusCode).toBe(400);
    const usage = await req(a, 'GET', `/api/usage?project=${r.pid}`);
    expect(usage.json().byModel.map((m: { model: string }) => m.model)).toEqual(expect.arrayContaining(['sonnet']));
  });

  it('the task-event route fires only user events (B-4); the limit routes', async () => {
    const { r, a } = await setup();
    const rid = activeRequest(r.svc);
    const tid = r.svc.createTask('user', { request: rid, title: 'T', plan_first: false }).frontmatter.id;
    const res = await req(a, 'POST', `/api/projects/${r.pid}/tasks/${tid}/events`, { event: { type: 'confirm_plan' }, actor: 'auto' });
    expect(res.statusCode).toBe(409); // a user confirm_plan from planned: not allowed; never fired as auto
    expect((await req(a, 'POST', '/api/limits/resume', {})).statusCode).toBe(409);
    r.orch.limitHit({ status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 });
    expect((await req(a, 'GET', '/api/limits')).json()).toMatchObject({ pause: { opusOnly: false }, autoResume: true });
    expect((await req(a, 'POST', '/api/limits/hold', { hold: true })).statusCode).toBe(200);
    expect(r.store.getLimitPause()!.hold).toBe(true);
    expect((await req(a, 'GET', `/api/projects/${r.pid}/board`)).json().limitPause).toMatchObject({ hold: true });
    expect((await req(a, 'POST', '/api/limits/resume', {})).json()).toMatchObject({ ok: true });
    expect(r.store.getLimitPause()).toBeNull();
  });
});
