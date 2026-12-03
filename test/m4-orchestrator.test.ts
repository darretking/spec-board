// M4 orchestrator wiring: resume fallback (§5), restart prompt (D-31), stranded tasks and setup
// failure / Retry setup (R4-10), D-30 delivery with continueTurn (R4-6), FakeAgentRunner call_tool.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { EventChannel, type AgentEvent, type AgentRunner, type AgentSessionHandle, type SendOptions, type StartSessionOptions } from '../src/agent/types.js';
import { NOT_RESUMABLE_NOTE, RESTART_PROMPT } from '../src/orchestrator/orchestrator.js';
import { GateRunner, activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';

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

const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;
const flags = (r: Runtime, id: string) => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === id).map((n) => n.reason);

function task(r: Runtime, title = 'Task', planFirst = false): string {
  const rid = activeRequest(r.svc);
  return r.svc.createTask('user', { request: rid, title, plan_first: planFirst }).frontmatter.id;
}
function start(r: Runtime, tid: string) {
  expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
  r.orch.enqueue(r.pid, tid, 'implementer');
}

/** A runner whose resumed sessions fail to load (non-resumable). */
class UnresumableRunner implements AgentRunner {
  readonly name = 'unresumable';
  readonly started: StartSessionOptions[] = [];
  start(opts: StartSessionOptions): AgentSessionHandle {
    this.started.push(opts);
    const ch = new EventChannel<AgentEvent>();
    queueMicrotask(() => {
      if (opts.resumeSessionId) {
        ch.push({ type: 'resume_failed', message: 'No conversation found with session ID: ' + opts.resumeSessionId, rewindRejected: false });
        return;
      }
      ch.push({ type: 'session', sessionId: `fresh-${this.started.length}` });
      ch.push({ type: 'text', text: 'working' });
      ch.push({ type: 'turn_end', summary: 'done', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, isError: false });
    });
    return {
      events: ch,
      send: async () => 'delivered',
      setMode: async () => undefined,
      interrupt: async () => undefined,
      close: async () => {
        ch.push({ type: 'exit' });
        ch.end();
      },
    };
  }
}

describe('M4 orchestrator', () => {
  it('a session the SDK cannot resume restarts fresh with a recap prompt and a system message (§5)', async () => {
    const runner = new UnresumableRunner();
    rt = makeRuntime(runner);
    const r = rt;
    const tid = task(r, 'Recap me');
    r.svc.setTaskPlan(tid, '1. step one');
    const old = r.store.createSession({ projectId: r.pid, entityId: tid, requestId: null, role: 'implementer', cwd: r.home, mode: 'edit', claudeSessionId: 'lost-session' });
    r.store.updateSession(old.id, { status: 'idle' });
    const t0 = r.store.startTurn(old.id, 'lost-session');
    r.store.endTurn(t0.id, { status: 'done', summary: 'Built the first half.' });
    expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', tid, { type: 'slot_acquired' }).ok).toBe(true);
    await r.orch.sendMessage(r.pid, tid, 'please continue'); // in_progress, no live session → restart
    await waitFor(() => status(r, tid) === 'review', 'review');
    expect(runner.started).toHaveLength(2);
    expect(runner.started[0]!.resumeSessionId).toBe('lost-session');
    expect(runner.started[1]!.resumeSessionId).toBeUndefined();
    expect(runner.started[1]!.prompt).toContain('Recap me');
    expect(runner.started[1]!.prompt).toContain('Built the first half.');
    expect(runner.started[1]!.prompt).toContain('please continue'); // the queued message is not lost
    expect(runner.started[1]!.prompt).toContain(NOT_RESUMABLE_NOTE);
    const texts = r.store.messagesFor(r.pid, tid).map((m) => (m.content as { text?: string }).text ?? '');
    expect(texts).toContain(NOT_RESUMABLE_NOTE);
    expect(r.store.latestSessionFor(r.pid, tid)!.claudeSessionId).toBe('fresh-2');
  });

  it('startup recovery resumes with the restart prompt; stranded running tasks are flagged (R4-10)', async () => {
    const runner = new GateRunner();
    rt = makeRuntime(runner);
    const r = rt;
    const crashed = task(r, 'Crashed');
    expect(r.svc.taskEvent('user', crashed, { type: 'start' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', crashed, { type: 'slot_acquired' }).ok).toBe(true);
    const s = r.store.createSession({ projectId: r.pid, entityId: crashed, requestId: null, role: 'implementer', cwd: r.home, mode: 'edit', claudeSessionId: 'c-1' });
    r.store.updateSession(s.id, { status: 'running' });
    r.store.startTurn(s.id, 'c-1');
    const stranded = task(r, 'Stranded');
    expect(r.svc.taskEvent('user', stranded, { type: 'start' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', stranded, { type: 'slot_acquired' }).ok).toBe(true);
    r.orch.recover();
    await waitFor(() => runner.started.length === 1, 'resumed');
    expect(runner.started[0]).toMatchObject({ resumeSessionId: 'c-1', prompt: RESTART_PROMPT });
    expect(flags(r, stranded)).toEqual(['error']);
    expect(r.store.messagesFor(r.pid, stranded).some((m) => (m.content as { retry?: string }).retry === 'session')).toBe(true);
    // "Restart session" enqueues a restart
    r.orch.restartSession(r.pid, stranded);
    await waitFor(() => runner.started.length === 2, 'restarted');
    expect(flags(r, stranded)).toEqual([]);
    runner.sessions[0]!.endTurn();
    runner.sessions[1]!.endTurn();
    await waitFor(() => status(r, crashed) === 'review' && status(r, stranded) === 'review', 'both review');
  });

  it('setup failure: no session starts, the entry is dropped, the task keeps its status with an error card; Retry setup re-runs prep (R4-10)', async () => {
    const root = makeGitRepo({ init: true });
    const win = process.platform === 'win32';
    const kind = win ? 'ps1' : 'sh';
    fs.mkdirSync(path.join(root, '.specboard'), { recursive: true });
    fs.writeFileSync(path.join(root, '.specboard', `setup.${kind}`), win ? 'Write-Output "npm ERR! nope"\r\nexit 1\r\n' : 'echo "npm ERR! nope"\nexit 1\n');
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-q', '-m', 'setup');
    const runner = new GateRunner();
    rt = makeRuntime(runner, { root, worktrees: true });
    const r = rt;
    const tid = task(r, 'Needs setup');
    start(r, tid);
    await waitFor(() => flags(r, tid).includes('error'), 'error flag', 30_000);
    await r.orch.idle(30_000);
    expect(runner.started).toHaveLength(0);
    expect(status(r, tid)).toBe('in_progress');
    expect(r.orch.queuePosition(r.pid, tid)).toBeNull();
    const card = r.store.messagesFor(r.pid, tid).find((m) => m.kind === 'error')!;
    expect(card.content).toMatchObject({ retry: 'setup' });
    expect((card.content as { text: string }).text).toMatch(/npm ERR! nope/);
    expect(r.store.messagesFor(r.pid, tid).some((m) => m.kind === 'setup_log')).toBe(true);

    // fix the script on the base branch, then Retry setup
    await r.svc.committer.flush();
    fs.writeFileSync(path.join(root, '.specboard', `setup.${kind}`), win ? 'Write-Output ok\r\n' : 'echo ok\n');
    gitIn(root, 'add', '-A');
    gitIn(root, 'commit', '-q', '-m', 'fix setup');
    r.orch.retrySetup(r.pid, tid);
    await waitFor(() => runner.started.length === 1, 'started after retry', 30_000);
    runner.sessions[0]!.endTurn();
    await waitFor(() => status(r, tid) === 'review', 'review');
  });

  it('D-30: a message the runner answered "queued" (not held) is delivered at turn end with continueTurn (R4-6)', async () => {
    const sends: { text: string; opts?: SendOptions }[] = [];
    const gate = new GateRunner();
    const runner: AgentRunner = {
      name: 'r46',
      start(opts) {
        const h = gate.start(opts);
        let ended = false;
        return {
          events: h.events,
          holdsQueued: false,
          send: async (text, o) => {
            sends.push({ text, opts: o });
            return ended && !o?.continueTurn ? 'queued' : 'delivered';
          },
          setMode: h.setMode,
          interrupt: h.interrupt,
          close: async () => {
            ended = true;
            await h.close();
          },
        } as AgentSessionHandle;
      },
    };
    rt = makeRuntime(runner);
    const r = rt;
    const tid = task(r, 'Chat');
    start(r, tid);
    await waitFor(() => gate.sessions.length === 1, 'session');
    // the user sends while the turn is still running → delivered
    expect(await r.orch.sendMessage(r.pid, tid, 'first')).toBe('delivered');
    // a message stored as queued right before turn end → the D-30 path pushes it with continueTurn
    r.svc.appendMessage({ entityId: tid, role: 'user', kind: 'text', content: { text: 'second' }, delivery: 'queued' });
    gate.sessions[0]!.endTurn();
    await waitFor(() => sends.some((s) => s.text === 'second'), 'second sent');
    const s2 = sends.find((s) => s.text === 'second')!;
    expect(s2.opts).toMatchObject({ continueTurn: true });
    expect(typeof s2.opts!.messageId).toBe('number');
    expect(status(r, tid)).toBe('in_progress');
    gate.sessions[0]!.endTurn();
    await waitFor(() => status(r, tid) === 'review', 'review');
    expect(r.store.queuedMessages(r.pid, tid)).toEqual([]);
  });

  it('FakeAgentRunner call_tool invokes the Specboard tool handler and emits tool + tool_result', async () => {
    const calls: unknown[] = [];
    const runner = new FakeAgentRunner({ stepDelayMs: 0, script: () => [{ type: 'call_tool', name: 'report_status', args: { text: 'Halfway' } }, { type: 'text', text: 'done' }] });
    const h = runner.start({
      role: 'implementer',
      cwd: '.',
      projectRoot: '..',
      prompt: 'p',
      appendSystemPrompt: '',
      mode: 'edit',
      tools: [{ name: 'report_status', description: 'd', inputSchema: {}, handler: async (a) => (calls.push(a), { text: 'Status posted.' }) }],
    });
    const events: AgentEvent[] = [];
    for await (const ev of h.events) {
      events.push(ev);
      if (ev.type === 'turn_end') break;
    }
    await h.close();
    expect(calls).toEqual([{ text: 'Halfway' }]);
    expect(events).toContainEqual({ type: 'tool', name: 'mcp__specboard__report_status', input: { text: 'Halfway' } });
    expect(events).toContainEqual({ type: 'tool_result', name: 'mcp__specboard__report_status', ok: true, summary: 'Status posted.' });
  });
});
