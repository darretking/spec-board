import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { AlreadyRunning, LockHeld, readServerInfo, startServer, type RunningServer } from '../src/server/start.js';
import { serverJsonPath } from '../src/config/paths.js';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { cleanupDirs, gitIn, makeGitRepo, makeRuntime, tmpHome, waitFor, type Runtime } from './helpers.js';

const PORT = 4999;
const HOST = `127.0.0.1:${PORT}`;
const TOKEN = 'a'.repeat(64);
const auth = { host: HOST, authorization: `Bearer ${TOKEN}` };
const json = { ...auth, 'content-type': 'application/json' };

let rt: Runtime | null = null;
let app: FastifyInstance | null = null;
const servers: RunningServer[] = [];

async function setup(runner = new FakeAgentRunner({ stepDelayMs: 0 })): Promise<{ rt: Runtime; app: FastifyInstance; root: string }> {
  const root = makeGitRepo({ init: true });
  rt = makeRuntime(runner, { root });
  app = await buildApp({
    store: rt.store,
    bus: rt.bus,
    registry: rt.registry,
    orchestrator: rt.orch,
    token: TOKEN,
    port: () => PORT,
    webRoot: path.join(rt.home, 'no-web'),
    instanceId: 'inst-1',
  });
  return { rt, app, root };
}

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  if (app) await app.close();
  if (rt) {
    await rt.orch.idle().catch(() => undefined);
    rt.registry.close();
    await rt.close();
  }
  app = null;
  rt = null;
  cleanupDirs();
});

describe('auth and hardening', () => {
  it('401 without a token; MCP-style or wrong tokens are rejected on /api/*', async () => {
    const { app } = await setup();
    expect((await app.inject({ url: '/api/health', headers: { host: HOST } })).statusCode).toBe(401);
    const wrong = await app.inject({ url: '/api/health', headers: { host: HOST, authorization: `Bearer ${'b'.repeat(64)}` } });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({ code: 'unauthorised' });
    const ok = await app.inject({ url: '/api/health', headers: auth });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, instanceId: 'inst-1' });
  });

  it('token query sets the sb_<port> cookie and redirects to /; the cookie then authenticates', async () => {
    const { app } = await setup();
    const r = await app.inject({ url: `/?token=${TOKEN}`, headers: { host: HOST } });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe('/');
    const cookie = String(r.headers['set-cookie']);
    expect(cookie).toMatch(new RegExp(`^sb_${PORT}=${TOKEN};`));
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\//);
    const bad = await app.inject({ url: '/?token=nope', headers: { host: HOST } });
    expect(bad.statusCode).toBe(401);
    const viaCookie = await app.inject({ url: '/api/projects', headers: { host: HOST, cookie: `sb_${PORT}=${TOKEN}` } });
    expect(viaCookie.statusCode).toBe(200);
    const otherPort = await app.inject({ url: '/api/projects', headers: { host: HOST, cookie: `sb_4317=${TOKEN}` } });
    expect(otherPort.statusCode).toBe(401);
  });

  it('localhost Host → 302 to the canonical origin; foreign Host → 421', async () => {
    const { app } = await setup();
    const r = await app.inject({ url: '/api/health?x=1', headers: { host: `localhost:${PORT}` } });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe(`http://127.0.0.1:${PORT}/api/health?x=1`);
    const f = await app.inject({ url: '/api/health', headers: { ...auth, host: 'evil.example:4999' } });
    expect(f.statusCode).toBe(421);
    const wrongPort = await app.inject({ url: '/api/health', headers: { ...auth, host: '127.0.0.1:1234' } });
    expect(wrongPort.statusCode).toBe(421);
  });

  it('cookie POST needs a matching Origin (or same-origin fetch site)', async () => {
    const { app, rt } = await setup();
    const cookie = `sb_${PORT}=${TOKEN}`;
    const url = `/api/projects/${rt.pid}/requests`;
    const payload = JSON.stringify({ text: 'hello' });
    const base = { host: HOST, cookie, 'content-type': 'application/json' };
    expect((await app.inject({ method: 'POST', url, payload, headers: base })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, payload, headers: { ...base, origin: 'http://evil.example' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, payload, headers: { ...base, origin: `http://localhost:${PORT}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, payload, headers: { ...base, origin: `http://127.0.0.1:${PORT}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url, payload, headers: { ...base, 'sec-fetch-site': 'same-origin' } })).statusCode).toBe(200);
    // bearer (CLI) needs no Origin
    expect((await app.inject({ method: 'POST', url, payload, headers: json })).statusCode).toBe(200);
  });

  it('non-JSON POST → 415', async () => {
    const { app, rt } = await setup();
    const r = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/requests`, payload: 'text=hi', headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded' } });
    expect(r.statusCode).toBe(415);
    expect(r.json()).toMatchObject({ code: 'bad_content_type' });
  });

  it('sets CSP, X-Frame-Options and Referrer-Policy on every response', async () => {
    const { app } = await setup();
    for (const r of [
      await app.inject({ url: '/api/health', headers: auth }),
      await app.inject({ url: '/api/health', headers: { host: HOST } }),
      await app.inject({ url: '/', headers: { host: HOST } }),
    ]) {
      expect(r.headers['content-security-policy']).toMatch(/default-src 'self'/);
      expect(r.headers['content-security-policy']).toMatch(/frame-ancestors 'none'/);
      expect(r.headers['x-frame-options']).toBe('DENY');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
    }
  });
});

describe('routes', () => {
  async function activeTask(app: FastifyInstance, pid: string) {
    const req = (await app.inject({ method: 'POST', url: `/api/projects/${pid}/requests`, payload: { text: 'Do it' }, headers: json })).json();
    const ev = await app.inject({
      method: 'POST',
      url: `/api/projects/${pid}/requests/${req.id}/events`,
      payload: { event: { type: 'activate_direct', reason: 'test' } },
      headers: json,
    });
    expect(ev.statusCode).toBe(200);
    const task = (await app.inject({ method: 'POST', url: `/api/projects/${pid}/tasks`, payload: { request: req.id, title: 'T' }, headers: json })).json();
    return { rid: req.id as string, tid: task.id as string };
  }

  it('non-routable task/request events → 400 event_not_routable', async () => {
    const { app, rt } = await setup();
    const { rid, tid } = await activeTask(app, rt.pid);
    for (const type of ['slot_acquired', 'plan_ready', 'turn_finished', 'reply', 'merged', 'pr_merged', 'approve']) {
      const r = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/tasks/${tid}/events`, payload: { event: { type } }, headers: json });
      expect(r.statusCode, type).toBe(400);
      expect(r.json()).toMatchObject({ code: 'event_not_routable' });
    }
    for (const type of ['propose', 'tasks_changed', 'clarified', 'accept_proposal']) {
      const r = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/requests/${rid}/events`, payload: { event: { type } }, headers: json });
      expect(r.statusCode, type).toBe(400);
      expect(r.json()).toMatchObject({ code: 'event_not_routable' });
    }
    expect(rt.svc.getTask(tid).frontmatter.status).toBe('planned');
  });

  it('invalid transition → 409; user task on a non-active request → 409 request_not_active', async () => {
    const { app, rt } = await setup();
    const { tid } = await activeTask(app, rt.pid);
    const r = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/tasks/${tid}/events`, payload: { event: { type: 'confirm_plan' } }, headers: json });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'invalid_transition' });
    const req = (await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/requests`, payload: { text: 'intake one' }, headers: json })).json();
    const t = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/tasks`, payload: { request: req.id, title: 'x' }, headers: json });
    expect(t.statusCode).toBe(409);
    expect(t.json()).toMatchObject({ code: 'request_not_active' });
  });

  it('repo off base → 409 repo_not_on_base; the board still reads', async () => {
    const { app, rt, root } = await setup();
    gitIn(root, 'checkout', '-q', '-b', 'feature');
    const r = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/requests`, payload: { text: 'x' }, headers: json });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'repo_not_on_base' });
    const b = await app.inject({ url: `/api/projects/${rt.pid}/board`, headers: auth });
    expect(b.statusCode).toBe(200);
    expect(b.json().repoState).toEqual({ state: 'off_base', branch: 'feature' });
  });

  it('board snapshot shape', async () => {
    const { app, rt } = await setup();
    const { rid, tid } = await activeTask(app, rt.pid);
    const snap = (await app.inject({ url: `/api/projects/${rt.pid}/board`, headers: auth })).json();
    expect(Object.keys(snap).sort()).toEqual(['agents', 'baseBehind', 'config', 'generatedAt', 'limitPause', 'needsYou', 'project', 'proposals', 'questions', 'repoState', 'requests', 'tasks'].sort());
    expect(snap.project).toMatchObject({ id: rt.pid, autoPickup: false, needsYou: 0, running: 0 });
    expect(snap.config.base_branch).toBe('main');
    expect(snap.repoState).toEqual({ state: 'ok', branch: 'main' });
    expect(snap.agents).toEqual({ running: 0, max: 3 });
    const req = snap.requests.find((r: { id: string }) => r.id === rid);
    expect(req).toMatchObject({ status: 'active', progress: { done: 0, total: 1 }, statusLine: null, needsYou: null });
    expect(Array.isArray(req.sections)).toBe(true);
    const task = snap.tasks.find((t: { id: string }) => t.id === tid);
    expect(task).toMatchObject({ status: 'planned', column: 'planned', queuePosition: null, running: false, needsYou: null, statusLine: null });
  });

  it('settings PATCH validates argv commands', async () => {
    const { app } = await setup();
    const bad = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { editor_command: ['code'] }, headers: json });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { max_agents: 2 }, headers: json });
    expect(ok.json().max_agents).toBe(2);
  });

  it('DELETE project while a session runs stops it without crashing (review #1)', async () => {
    const { app, rt } = await setup(
      new FakeAgentRunner({ stepDelayMs: 0, script: () => Array.from({ length: 400 }, () => ({ type: 'tool_result' as const, name: 'Read', ok: true })) }),
    );
    const { tid } = await activeTask(app, rt.pid);
    const s = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/tasks/${tid}/events`, payload: { event: { type: 'start' } }, headers: json });
    expect(s.statusCode).toBe(200);
    await waitFor(() => rt.orch.runningCount() === 1 && rt.store.messagesFor(rt.pid, tid).length > 3, 'running');
    const rejections: unknown[] = [];
    const onRej = (e: unknown) => rejections.push(e);
    process.on('unhandledRejection', onRej);
    try {
      const d = await app.inject({ method: 'DELETE', url: `/api/projects/${rt.pid}`, headers: auth });
      expect(d.statusCode).toBe(200);
      await waitFor(() => rt.orch.runningCount() === 0, 'stopped');
      await new Promise((r) => setTimeout(r, 100));
      expect(rejections).toEqual([]);
      expect(rt.store.queue()).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRej);
    }
  });
});

describe('startServer (real listen)', () => {
  beforeEach(() => {
    tmpHome();
  });

  async function start(home: string, extra: Partial<Parameters<typeof startServer>[0]> = {}) {
    const s = await startServer({ home, port: 0, runner: new FakeAgentRunner({ stepDelayMs: 0 }), webRoot: path.join(home, 'no-web'), commitDelayMs: 0, ...extra });
    servers.push(s);
    return s;
  }

  it('SSE delivers an event with an id: line; close() resolves with the client still connected (review #2)', async () => {
    const home = process.env.SPECBOARD_HOME!;
    const s = await start(home);
    const ctl = new AbortController();
    const res = await fetch(`${s.url}/api/events`, { headers: { authorization: `Bearer ${s.token}` }, signal: ctl.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    s.bus.emit({ type: 'projects_changed' });
    const t0 = Date.now();
    while (!/id: \d+\ndata: .*projects_changed/.test(buf)) {
      if (Date.now() - t0 > 5000) throw new Error(`no event in: ${buf}`);
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
    }
    const m = /id: (\d+)\ndata: (.*)\n\n/.exec(buf.slice(buf.indexOf('id:')))!;
    expect(JSON.parse(m[2]!)).toMatchObject({ type: 'projects_changed', seq: Number(m[1]) });
    // close with the SSE client still attached must not hang
    servers.splice(servers.indexOf(s), 1);
    const closed = await Promise.race([s.close().then(() => 'closed'), new Promise((r) => setTimeout(() => r('timeout'), 4000))]);
    expect(closed).toBe('closed');
    ctl.abort();
  });

  it('health returns the instanceId written to server.json; a second start on the same home throws AlreadyRunning', async () => {
    const home = process.env.SPECBOARD_HOME!;
    const s = await start(home);
    const h = await (await fetch(`${s.url}/api/health`, { headers: { authorization: `Bearer ${s.token}` } })).json();
    expect(h).toMatchObject({ ok: true, instanceId: s.instanceId });
    expect(readServerInfo(home)).toMatchObject({ port: s.port, instanceId: s.instanceId, pid: process.pid });
    await expect(startServer({ home, port: 0, runner: new FakeAgentRunner() })).rejects.toBeInstanceOf(AlreadyRunning);
    await s.close();
    servers.splice(0);
    expect(fs.existsSync(serverJsonPath(home))).toBe(false);
  });

  it('replaces a stale server.json whose process is dead; refuses one whose process is alive (review #13)', async () => {
    const home = process.env.SPECBOARD_HOME!;
    const dead = spawnSync(process.execPath, ['-e', '']).pid!;
    fs.writeFileSync(serverJsonPath(home), JSON.stringify({ pid: dead, port: 1, instanceId: 'dead', startedAt: '', version: '0' }));
    const s = await start(home);
    expect(readServerInfo(home)!.instanceId).toBe(s.instanceId);
    await s.close();
    servers.splice(0);

    fs.writeFileSync(serverJsonPath(home), JSON.stringify({ pid: process.pid, port: 1, instanceId: 'alive', startedAt: '', version: '0' }));
    await expect(startServer({ home, port: 0, runner: new FakeAgentRunner() })).rejects.toBeInstanceOf(LockHeld);
    expect(readServerInfo(home)!.instanceId).toBe('alive');
    fs.rmSync(serverJsonPath(home));
  });

  it('recovers before serving: a queued task without a queue row is re-enqueued (review #4)', async () => {
    const home = process.env.SPECBOARD_HOME!;
    const root = makeGitRepo({ init: true });
    const s1 = await start(home);
    const pid = s1.registry.add(root).id;
    const svc = s1.registry.get(pid);
    const rid = svc.createRequest('user', { text: 'r' }).frontmatter.id;
    svc.requestEvent('user', rid, { type: 'activate_direct', reason: 'x' });
    const tid = svc.createTask('user', { request: rid, title: 't', plan_first: false }).frontmatter.id;
    svc.taskEvent('user', tid, { type: 'start' }); // crash before enqueue
    await s1.close();
    servers.splice(0);
    const s2 = await start(home);
    // worktree + fake turn + board commits take ~1–2.5 s on an idle Windows machine; under the
    // parallel suite the old 5 s default was too tight (the flaky gate)
    await waitFor(() => s2.registry.get(pid).getTask(tid).frontmatter.status === 'review', 'review after restart', 30_000);
  });
});
