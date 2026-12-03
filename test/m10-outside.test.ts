// M10 outside sessions (B2, R9-1, R9-14) with a fake session source: discovery and exclusion of
// Specboard's own sessions, usage deduped by message id, read-only Continue (adopted OUT- session
// resumed in its folder; fork when still active), Continue as task (forked into a worktree), the
// policy's ~/.claude.json / CLAUDE_CONFIG_DIR denial and the runner's read-only in-place option.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { OutsideSessions, summarizeMessages, type SessionInfoLike, type SessionMessageLike, type SessionSource } from '../src/core/outside.js';
import { buildApp } from '../src/server/app.js';
import { decide, type PolicyContext } from '../src/agent/policy.js';
import { ClaudeAgentRunner } from '../src/agent/claude.js';
import { EventChannel } from '../src/agent/types.js';
import { cleanupDirs, makeGitRepo, makeRuntime, sleep, tmpDir, waitFor, type Runtime } from './helpers.js';

let rt: Runtime | null = null;
let app: FastifyInstance | null = null;
afterEach(async () => {
  if (app) await app.close();
  if (rt) {
    await rt.orch.idle(20_000).catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  app = null;
  cleanupDirs();
});

const NOW = Date.parse('2026-12-03T12:00:00Z');
const assistantMsg = (id: string, content: unknown[], usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 }): SessionMessageLike => ({
  type: 'assistant',
  uuid: `u-${Math.random()}`,
  message: { id, content, usage },
});

function fakeSource(infos: SessionInfoLike[], msgs: Record<string, SessionMessageLike[]> = {}) {
  const calls = { list: [] as string[], messages: [] as string[] };
  const src: SessionSource = {
    list: async (dir) => (calls.list.push(dir), infos),
    messages: async (id) => (calls.messages.push(id), msgs[id] ?? []),
  };
  return { src, calls };
}

function setup(src: SessionSource, opts: { worktrees?: boolean } = {}) {
  const root = makeGitRepo({ init: true });
  const runner = new FakeAgentRunner({ stepDelayMs: 1 });
  rt = makeRuntime(runner, { root, worktrees: opts.worktrees });
  const out = new OutsideSessions({ registry: rt.registry, store: rt.store, orchestrator: rt.orch, home: rt.home, source: src, now: () => NOW });
  return { r: rt, out, runner, root };
}

describe('M10 outside sessions: discovery', () => {
  it('lists recent sessions of the project folder (7 days, max 20), excludes Specboard sessions by id and by worktree cwd, with doing + usage', async () => {
    const infos: SessionInfoLike[] = [];
    for (let i = 0; i < 25; i++) infos.push({ sessionId: `s${i}`, summary: `Session ${i}`, lastModified: NOW - (i + 1) * 3_600_000, fileSize: 100 + i, cwd: 'C:/work/app' });
    infos.push({ sessionId: 'old', summary: 'Too old', lastModified: NOW - 8 * 86_400_000 });
    const { src, calls } = fakeSource(infos, {
      s0: [
        assistantMsg('m1', [{ type: 'text', text: 'Reading the code' }]),
        assistantMsg('m1', [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.ts' } }]), // same message id: usage counted once
        assistantMsg('m2', [{ type: 'text', text: 'Now running the tests\nsecond line' }]),
      ],
    });
    const { r, out } = setup(src);
    // own sessions: a board session id and a session whose cwd is a Specboard worktree
    const own = r.store.createSession({ projectId: r.pid, entityId: 'TASK-001', requestId: null, role: 'implementer', cwd: 'x', mode: 'edit', claudeSessionId: 's1' });
    expect(own.id).toBeTruthy();
    infos[2]!.cwd = path.join(r.home, 'worktrees', r.pid, 'TASK-002');
    const list = await out.list(r.pid);
    expect(calls.list).toEqual([r.svc.root]); // R9-14: dir always passed
    expect(list.map((s) => s.id)).not.toContain('s1');
    expect(list.map((s) => s.id)).not.toContain('s2');
    expect(list.map((s) => s.id)).not.toContain('old');
    expect(list).toHaveLength(20);
    expect(list[0]).toMatchObject({ id: 's0', title: 'Session 0', doing: 'Now running the tests second line', idle: true });
    expect(list[0]!.usage).toEqual({ inputTokens: 20, outputTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 2 });
    // cached by (id, lastModified, size): no second read
    const n = calls.messages.length;
    await out.list(r.pid);
    expect(calls.messages.length).toBe(n);
    infos[0]!.lastModified += 1;
    await out.list(r.pid);
    expect(calls.messages.length).toBe(n + 1);
  });

  it('summarizeMessages: tool calls as the current activity, no usage when none recorded', () => {
    const s = summarizeMessages([{ type: 'assistant', uuid: 'a', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }]);
    expect(s).toEqual({ doing: 'Bash npm test', usage: null });
  });
});

describe('M10 Continue (R9-1, R9-14)', () => {
  it('Continue adopts an idle session as OUT-<id>: resumed read-only (clarifier policy, no tools) in its folder', async () => {
    const { src } = fakeSource([{ sessionId: 'abc', summary: 'Fix the login bug', lastModified: NOW - 10 * 60_000, cwd: 'PLACEHOLDER' }]);
    const { r, out, runner } = setup(src);
    (await src.list(''))[0]!.cwd = r.svc.root;
    const res = await out.continue(r.pid, 'abc', { text: 'What did you find?' });
    expect(res.entityId).toMatch(/^OUT-[0-9a-f]{8}$/);
    expect(res.forked).toBe(false);
    await waitFor(() => runner.started.length === 1, 'adopted launch');
    const o = runner.started[0]!;
    expect(o).toMatchObject({ role: 'clarifier', cwd: r.svc.root, resumeSessionId: 'abc', readOnlyInPlace: true, prompt: 'What did you find?' });
    expect(o.forkSession).toBeUndefined();
    expect(o.tools).toBeUndefined();
    await r.orch.idle(20_000);
    const rows = r.store.adoptedSessions(r.pid);
    expect(rows.every((s) => s.origin === 'adopted' && s.entityId === res.entityId)).toBe(true);
    const msgs = r.store.messagesFor(r.pid, res.entityId);
    expect(msgs.some((m) => m.role === 'assistant')).toBe(true);
    expect(out.adopted(r.pid)[0]).toMatchObject({ entityId: res.entityId, title: 'Fix the login bug', sourceSessionId: 'abc' });
    // the adopted session is no longer listed as outside (R9-14: exclude adopted ids)
    expect((await out.list(r.pid)).map((s) => s.id)).not.toContain('abc');
    // a reply resumes the same Claude session
    await r.orch.sendMessage(r.pid, res.entityId, 'thanks');
    await waitFor(() => runner.started.length === 2, 'second launch');
    expect(runner.started[1]).toMatchObject({ resumeSessionId: expect.any(String), readOnlyInPlace: true });
    expect(runner.started[1]!.forkSession).toBeUndefined();
  });

  it('a session active in the last 2 minutes needs fork: true (409 otherwise) and then resumes with forkSession', async () => {
    const { src } = fakeSource([{ sessionId: 'busy', summary: 'Still going', lastModified: NOW - 30_000 }]);
    const { r, out, runner } = setup(src);
    await expect(out.continue(r.pid, 'busy', { text: 'hi' })).rejects.toMatchObject({ code: 'session_active' });
    const res = await out.continue(r.pid, 'busy', { text: 'hi', fork: true });
    expect(res.forked).toBe(true);
    await waitFor(() => runner.started.length === 1, 'launch');
    // review #2: forked up front (SDK forkSession) — the source id is never resumed
    expect(runner.forks).toEqual([{ sessionId: 'busy', dir: r.svc.root, newId: expect.stringMatching(/^fork-/) }]);
    expect(runner.started[0]).toMatchObject({ resumeSessionId: runner.forks[0]!.newId });
    expect(runner.started[0]!.forkSession).toBeUndefined();
    await expect(out.continue(r.pid, 'nope', { text: 'x' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('Continue as task: a new active request + task (created_via adopted) whose first launch forks the session into the task worktree', async () => {
    const { src } = fakeSource([{ sessionId: 'sess-9', summary: 'Refactor the parser', lastModified: NOW - 60 * 60_000, cwd: 'C:/x' }]);
    const { r, out, runner } = setup(src, { worktrees: true });
    const res = await out.continueAsTask(r.pid, 'sess-9', { text: 'Finish the refactor and add tests' });
    expect(r.svc.getRequest(res.requestId).frontmatter.status).toBe('active');
    const t = r.svc.getTask(res.taskId).frontmatter;
    expect(t).toMatchObject({ created_via: 'adopted', plan_first: false });
    await waitFor(() => runner.started.length === 1, 'task launch');
    const o = runner.started[0]!;
    // review #2: pre-forked in the source folder; the new id is resumed in the worktree
    expect(runner.forks).toEqual([{ sessionId: 'sess-9', dir: 'C:/x', newId: expect.stringMatching(/^fork-/) }]);
    expect(o).toMatchObject({ role: 'implementer', resumeSessionId: runner.forks[0]!.newId });
    expect(o.forkSession).toBeUndefined();
    expect(o.cwd.replace(/\\/g, '/').toLowerCase()).toContain(`/worktrees/${r.pid}/${res.taskId}`.toLowerCase());
    expect(o.prompt).toMatch(/now continues as Specboard task/);
    expect(o.prompt).toContain('Finish the refactor and add tests');
    expect(o.readOnlyInPlace).toBeUndefined();
    await waitFor(() => r.svc.getTask(res.taskId).frontmatter.status === 'review', 'review', 20_000);
    await r.orch.idle(20_000);
    // later launches resume the forked session normally (no second fork)
    await r.orch.sendMessage(r.pid, res.taskId, 'more');
    await waitFor(() => runner.started.length === 2, 'second launch');
    expect(runner.started[1]!.forkSession).toBeUndefined();
    expect(runner.started[1]!.resumeSessionId).not.toBe('sess-9');
  });

  it('HTTP: GET /outside lists sessions and adopted ones; continue routes validate input', async () => {
    const { src } = fakeSource([{ sessionId: 'h1', summary: '<script>alert(1)</script>', lastModified: NOW - 10 * 60_000 }]);
    const { r } = setup(src);
    const out = new OutsideSessions({ registry: r.registry, store: r.store, orchestrator: r.orch, home: r.home, source: src, now: () => NOW });
    app = await buildApp({ store: r.store, bus: r.bus, registry: r.registry, orchestrator: r.orch, token: 'd'.repeat(64), port: () => 4997, webRoot: path.join(r.home, 'no-web'), outside: out });
    const h = { host: '127.0.0.1:4997', authorization: `Bearer ${'d'.repeat(64)}`, 'content-type': 'application/json' };
    const g = await app.inject({ url: `/api/projects/${r.pid}/outside`, headers: h });
    expect(g.statusCode).toBe(200);
    expect(g.json()).toMatchObject({ sessions: [{ id: 'h1', title: '<script>alert(1)</script>' }], adopted: [] });
    expect((await app.inject({ method: 'POST', url: `/api/projects/${r.pid}/outside/h1/continue`, headers: h, payload: {} })).statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: `/api/projects/${r.pid}/outside/h1/continue`, headers: h, payload: { text: 'hello' } });
    expect(ok.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/projects/${r.pid}/adopted/OUT-zz/messages`, headers: h, payload: { text: 'x' } })).statusCode).toBe(404);
  });
});

describe('R9-13 policy: Claude Code configuration is off limits', () => {
  const ctx = (over: Partial<PolicyContext> = {}): PolicyContext => {
    const home = tmpDir('sb-pol-home-');
    const cwd = path.join(home, 'wt');
    fs.mkdirSync(cwd, { recursive: true });
    return { cwd, projectRoot: path.join(home, 'proj'), secretDir: path.join(home, 'sb', 'secret'), dbPath: path.join(home, 'sb', 'specboard.db'), homeDir: home, claudeConfigDir: null, ...over };
  };
  it('reads of ~/.claude.json (and backups) and commands naming it are denied for every role', () => {
    const c = ctx();
    const file = path.join(c.homeDir!, '.claude.json');
    for (const role of ['implementer', 'reviewer', 'clarifier'] as const) {
      expect(decide(role, 'edit', 'Read', { file_path: file }, c)).toMatchObject({ allow: false });
      expect(decide(role, 'edit', 'Read', { file_path: `${file}.backup` }, c)).toMatchObject({ allow: false });
    }
    expect(decide('implementer', 'edit', 'Bash', { command: 'cat ~/.claude.json' }, c)).toMatchObject({ allow: false });
    expect(decide('implementer', 'edit', 'Bash', { command: 'grep Bearer .claude.json' }, c)).toMatchObject({ allow: false });
    expect(decide('implementer', 'edit', 'Read', { file_path: path.join(c.cwd, 'src', 'a.ts') }, c)).toEqual({ allow: true });
  });
  it('the CLAUDE_CONFIG_DIR tree is denied for reads and commands', () => {
    const cfg = tmpDir('sb-claude-cfg-');
    const c = ctx({ claudeConfigDir: cfg });
    expect(decide('implementer', 'edit', 'Read', { file_path: path.join(cfg, '.credentials.json') }, c)).toMatchObject({ allow: false });
    expect(decide('implementer', 'edit', 'Grep', { pattern: 'token', path: cfg }, c)).toMatchObject({ allow: false });
    expect(decide('implementer', 'edit', 'Bash', { command: `cat ${cfg.replace(/\\/g, '/')}/.claude.json` }, c)).toMatchObject({ allow: false });
  });
});

describe('R9-1 runner: read-only in place', () => {
  it('a read-only role may run in the checkout with readOnlyInPlace; the implementer never; forkSession is passed through', async () => {
    const home = tmpDir('sb-ro-home-');
    fs.mkdirSync(path.join(home, 'secret'));
    const root = tmpDir('sb-ro-root-');
    const seen: Record<string, unknown>[] = [];
    const runner = new ClaudeAgentRunner({
      home,
      executable: null,
      query: ({ options }) => {
        seen.push(options as Record<string, unknown>);
        return { async *[Symbol.asyncIterator]() {}, interrupt: async () => undefined, setPermissionMode: async () => undefined, close: () => undefined } as never;
      },
    });
    expect(() => runner.start({ role: 'implementer', cwd: root, projectRoot: root, prompt: 'p', appendSystemPrompt: '', mode: 'edit', readOnlyInPlace: true })).toThrow(/inside the project checkout/);
    const h = runner.start({ role: 'clarifier', cwd: root, projectRoot: root, prompt: 'p', appendSystemPrompt: '', mode: 'edit', readOnlyInPlace: true, resumeSessionId: 'abc', forkSession: true });
    await waitFor(() => seen[0], 'query');
    expect(seen[0]).toMatchObject({ cwd: root, resume: 'abc', forkSession: true, settingSources: [] });
    await h.close();
    void EventChannel;
  });
});
