// M10 terminal integration (B1, R9-13, R9-15): terminal tokens (mint/revoke/sha256, project-bound,
// rate limits), the /mcp endpoint (stateless Streamable HTTP via @modelcontextprotocol/server v2,
// HTTP hardening) and the terminal tools' scope (own items only for wait/message).
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { hashToken, TerminalTokens, terminalToolset, claudeMcpAddCommand, waitLimitMs, CALLS_PER_MINUTE, CREATES_PER_HOUR } from '../src/mcp/terminal.js';
import { activeRequest, cleanupDirs, makeGitRepo, makeRuntime, sleep, type Runtime } from './helpers.js';

const PORT = 4998;
const HOST = `127.0.0.1:${PORT}`;
const TOKEN = 'c'.repeat(64);
const userJson = { host: HOST, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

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

async function setup(opts: { waitMs?: number; runner?: FakeAgentRunner } = {}) {
  const root = makeGitRepo({ init: true });
  rt = makeRuntime(opts.runner ?? new FakeAgentRunner({ stepDelayMs: 0 }), { root });
  app = await buildApp({ store: rt.store, bus: rt.bus, registry: rt.registry, orchestrator: rt.orch, token: TOKEN, port: () => PORT, webRoot: path.join(rt.home, 'no-web'), mcpWaitMs: opts.waitMs ?? 300 });
  return { rt, app };
}

const mcpHeaders = (tok: string) => ({ host: HOST, authorization: `Bearer ${tok}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' });

async function mint(a: FastifyInstance, body: Record<string, unknown>) {
  const r = await a.inject({ method: 'POST', url: '/api/terminal-tokens', headers: userJson, payload: body });
  expect(r.statusCode).toBe(200);
  return r.json() as { token: string; tokenInfo: { id: number; scope: string; projectId: string | null }; command: string; cwd: string | null; warning: string };
}

/** A JSON body, or the JSON of the last `data:` frame of an SSE answer (2025-era stateless responses). */
function bodyOf(r: { body: string }): any {
  const t = r.body.trim();
  if (t.startsWith('{')) return JSON.parse(t);
  const data = t.split(/\r?\n/).filter((l) => l.startsWith('data:')).pop();
  return JSON.parse(data!.slice(5));
}

let rpcId = 1;
async function rpc(a: FastifyInstance, tok: string, method: string, params: unknown = {}) {
  const r = await a.inject({ method: 'POST', url: '/mcp', headers: mcpHeaders(tok), payload: { jsonrpc: '2.0', id: rpcId++, method, params } });
  return r;
}
async function call(a: FastifyInstance, tok: string, name: string, args: Record<string, unknown>) {
  const r = await rpc(a, tok, 'tools/call', { name, arguments: args });
  expect(r.statusCode).toBe(200);
  const body = bodyOf(r) as { result?: { content: { text: string }[]; isError?: boolean }; error?: unknown };
  expect(body.error).toBeUndefined();
  return { text: body.result!.content.map((c) => c.text).join('\n'), isError: !!body.result!.isError };
}

describe('M10 terminal tokens', () => {
  it('mints a project-bound token (sha256 stored, shown once) with the local-scope command and a history warning; revoke works', async () => {
    const { rt, app } = await setup();
    const m = await mint(app, { label: 'laptop', projectId: rt.pid });
    expect(m.token).toMatch(/^sbt_[0-9a-f]{64}$/);
    expect(m.tokenInfo).toMatchObject({ scope: 'project', projectId: rt.pid });
    expect(m.command).toBe(`claude mcp add --transport http --scope local specboard http://127.0.0.1:${PORT}/mcp --header "Authorization: Bearer ${m.token}"`);
    expect(m.cwd).toBe(rt.svc.root);
    expect(m.warning).toMatch(/shell history/);
    // only the hash is stored
    const row = rt.db.get<{ hash: string; label: string }>('SELECT hash, label FROM terminal_tokens WHERE id = ?', m.tokenInfo.id)!;
    expect(row.hash).toBe(hashToken(m.token));
    expect(JSON.stringify(rt.db.all('SELECT * FROM terminal_tokens'))).not.toContain(m.token);
    const list = (await app.inject({ url: '/api/terminal-tokens', headers: userJson })).json() as { tokens: { id: number; revokedAt: string | null }[] };
    expect(list.tokens.map((t) => t.id)).toContain(m.tokenInfo.id);
    expect(JSON.stringify(list)).not.toContain(m.token);
    // works on /mcp, then revoked → 401
    expect((await rpc(app, m.token, 'tools/list')).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/terminal-tokens/${m.tokenInfo.id}`, headers: { host: HOST, authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(204);
    expect((await rpc(app, m.token, 'tools/list')).statusCode).toBe(401);
  });

  it('a project token needs a project; user scope is an explicit opt-in with the user-scope command', async () => {
    const { app } = await setup();
    const bad = await app.inject({ method: 'POST', url: '/api/terminal-tokens', headers: userJson, payload: { label: 'x' } });
    expect(bad.statusCode).toBe(400);
    const u = await mint(app, { label: 'everywhere', scope: 'user' });
    expect(u.tokenInfo).toMatchObject({ scope: 'user', projectId: null });
    expect(u.command).toContain('--scope user');
    expect(claudeMcpAddCommand(1, 't', 'local')).toMatch(/^claude mcp add --transport http --scope local specboard http:\/\/127\.0\.0\.1:1\/mcp --header "Authorization: Bearer t"$/);
  });

  it('rate limits per token (30 calls/min, 10 creates/hour)', () => {
    let now = 0;
    const store = { addTerminalToken: () => ({}) } as never;
    const t = new TerminalTokens(store, () => now);
    for (let i = 0; i < CALLS_PER_MINUTE; i++) expect(t.allowCall(1)).toBe(true);
    expect(t.allowCall(1)).toBe(false);
    expect(t.allowCall(2)).toBe(true); // per token
    now += 60_001;
    expect(t.allowCall(1)).toBe(true);
    for (let i = 0; i < CREATES_PER_HOUR; i++) expect(t.allowCreate(1)).toBe(true);
    expect(t.allowCreate(1)).toBe(false);
    now += 3_600_001;
    expect(t.allowCreate(1)).toBe(true);
  });

  it('wait_todo limit = min(50 s, MCP tool timeout − 5 s)', () => {
    expect(waitLimitMs({})).toBe(50_000);
    expect(waitLimitMs({ MCP_TOOL_TIMEOUT: '20000' })).toBe(15_000);
    expect(waitLimitMs({ MCP_TOOL_TIMEOUT: '600000' })).toBe(50_000);
  });
});

describe('M10 /mcp endpoint hardening', () => {
  it('GET/DELETE → 405; user token and unknown tokens → 401; foreign Origin → 403; non-JSON → 415; bad Host → 421', async () => {
    const { rt, app } = await setup();
    const m = await mint(app, { label: 'a', projectId: rt.pid });
    expect((await app.inject({ method: 'GET', url: '/mcp', headers: mcpHeaders(m.token) })).statusCode).toBe(405);
    expect((await app.inject({ method: 'DELETE', url: '/mcp', headers: mcpHeaders(m.token) })).statusCode).toBe(405);
    const user = await app.inject({ method: 'POST', url: '/mcp', headers: mcpHeaders(TOKEN), payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(user.statusCode).toBe(401);
    expect(user.json().error).toMatch(/user token is not accepted/);
    expect((await rpc(app, 'sbt_' + 'f'.repeat(64), 'tools/list')).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/mcp', headers: { ...mcpHeaders(m.token), origin: 'https://evil.example' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/mcp', headers: { ...mcpHeaders(m.token), 'content-type': 'text/plain' }, payload: '{}' })).statusCode).toBe(415);
    expect((await app.inject({ method: 'POST', url: '/mcp', headers: { ...mcpHeaders(m.token), host: 'evil.example:4998' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).statusCode).toBe(421);
    // a terminal token is rejected on /api/*
    expect((await app.inject({ url: '/api/projects', headers: { host: HOST, authorization: `Bearer ${m.token}` } })).statusCode).toBe(401);
  });

  it('initialize and tools/list work statelessly; the 31st call in a minute is 429', async () => {
    const { rt, app } = await setup();
    const m = await mint(app, { label: 'a', projectId: rt.pid });
    const init = await rpc(app, m.token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init.statusCode).toBe(200);
    expect((bodyOf(init) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe('specboard');
    const list = await rpc(app, m.token, 'tools/list');
    const names = (bodyOf(list) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name).sort();
    expect(names).toEqual(['create_request', 'create_todo', 'get_todo', 'list_projects', 'list_todos', 'message_todo', 'wait_todo']);
    for (let i = 2; i < 30; i++) expect((await rpc(app, m.token, 'tools/list')).statusCode).toBe(200);
    expect((await rpc(app, m.token, 'tools/list')).statusCode).toBe(429);
  });
});

describe('M10 /mcp interop (real HTTP, a 2025-era MCP client)', () => {
  it('the MCP TypeScript SDK client (Streamable HTTP) connects with the bearer token, lists and calls tools', async () => {
    const { startServer } = await import('../src/server/start.js');
    const { tmpHome } = await import('./helpers.js');
    const home = tmpHome();
    const root = makeGitRepo({ init: true });
    const srv = await startServer({ home, port: 0, runner: new FakeAgentRunner({ stepDelayMs: 0 }), noLock: true, noScheduler: true, worktrees: false, commitDelayMs: 0 });
    try {
      const pid = srv.registry.add(root).id;
      const mintRes = await fetch(`${srv.url}/api/terminal-tokens`, { method: 'POST', headers: { authorization: `Bearer ${srv.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ label: 'sdk', projectId: pid }) });
      const { token } = (await mintRes.json()) as { token: string };
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const client = new Client({ name: 'specboard-test', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain('create_request');
      const res = (await client.callTool({ name: 'create_request', arguments: { text: 'From the SDK client' } })) as { content: { text: string }[] };
      expect(res.content[0]!.text).toMatch(/^Filed REQ-\d+/);
      await client.close();
    } finally {
      await srv.close();
    }
  });
});

describe('M10 terminal tools', () => {
  it('create_request files an intake request (created_by agent, created_via terminal + label, no auto-clarify); scope and ownership are enforced', async () => {
    const runner = new FakeAgentRunner({ stepDelayMs: 0 });
    const { rt, app } = await setup({ runner });
    const m = await mint(app, { label: 'my laptop', projectId: rt.pid });
    const other = await mint(app, { label: 'other', projectId: rt.pid });
    expect((await call(app, m.token, 'list_projects', {})).text).toContain(rt.pid);
    const r = await call(app, m.token, 'create_request', { text: 'Add dark mode' });
    expect(r.isError).toBe(false);
    const rid = /Filed (REQ-\d+)/.exec(r.text)![1]!;
    const fm = rt.svc.getRequest(rid).frontmatter;
    expect(fm).toMatchObject({ status: 'intake', created_by: 'agent', created_via: 'terminal', terminal_label: 'my laptop' });
    await sleep(30);
    expect(runner.started).toHaveLength(0); // R9-13: no auto-clarify
    // a project-bound token cannot name another project
    expect((await call(app, m.token, 'list_todos', { project: 'nope' })).isError).toBe(true);
    // wait/message only on own items
    const w = await call(app, other.token, 'wait_todo', { id: rid });
    expect(w.isError).toBe(true);
    expect(w.text).toMatch(/not created by this terminal token/);
    expect((await call(app, other.token, 'message_todo', { id: rid, text: 'hi' })).isError).toBe(true);
    // own item: not running → settled right away
    const mine = await call(app, m.token, 'wait_todo', { id: rid });
    expect(mine.isError).toBe(false);
    expect(mine.text).toContain(`${rid} [intake]`);
  });

  it('create_todo under an active request files a todo task (plan first); wait_todo long-polls a running task and reports "still running"; message_todo delivers', async () => {
    const { rt } = await setup();
    const rid = activeRequest(rt.svc);
    const tokens = new TerminalTokens(rt.store);
    const { row } = tokens.mint('t', rt.pid);
    const tools = terminalToolset({ registry: rt.registry, store: rt.store, orchestrator: rt.orch, tokens, waitMs: 150, pollMs: 20 }, { tokenId: row.id, label: 't', projectId: rt.pid });
    const run = (n: string, a: Record<string, unknown>) => tools.find((t) => t.name === n)!.handler(a);
    const c = await run('create_todo', { title: 'Follow-up', description: 'later', parent: rid });
    const tid = /Filed (TASK-\d+)/.exec(c.text)![1]!;
    expect(rt.svc.getTask(tid).frontmatter).toMatchObject({ created_via: 'todo', plan_first: true, status: 'planned' });
    // pretend it runs (queued) → wait_todo times out with "Still running"
    rt.store.enqueue(rt.pid, tid, 'implementer', 'start');
    const w = await run('wait_todo', { id: tid });
    expect(w.text).toMatch(/^Still running/);
    rt.store.dequeue(rt.pid, tid);
    const w2 = await run('wait_todo', { id: tid });
    expect(w2.text).toContain(`${tid} [planned]`);
    const msg = await run('message_todo', { id: tid, text: 'please also add tests' });
    expect(msg.isError).toBeFalsy();
    expect(rt.store.queuedMessages(rt.pid, tid).map((x) => (x.content as { text: string }).text)).toEqual(['From terminal (t): please also add tests']);
    // a user-scope token must name the project
    const u = tokens.mint('u', null);
    const ut = terminalToolset({ registry: rt.registry, store: rt.store, orchestrator: rt.orch, tokens }, { tokenId: u.row.id, label: 'u', projectId: null });
    expect((await ut.find((t) => t.name === 'list_todos')!.handler({})).isError).toBe(true);
    expect((await ut.find((t) => t.name === 'list_todos')!.handler({ project: rt.pid })).text).toContain(rid);
    // 10 creates per hour
    for (let i = 0; i < 9; i++) expect((await run('create_request', { text: `r${i}` })).isError).toBeFalsy();
    expect((await run('create_request', { text: 'one too many' })).text).toMatch(/Rate limit/);
  });
});
