// m4-contracts §1, §9, R4-1, R4-2, R4-6, R4-13, R4-15: ClaudeAgentRunner with a mocked SDK `query`.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ClaudeAgentRunner, LOGIN_HINT, PLAN_DENY_MESSAGE, sessionEnv, sessionModel, type QueryLike } from '../src/agent/claude.js';
import { EventChannel, messageUuid, type AgentEvent, type StartSessionOptions } from '../src/agent/types.js';
import { cleanupDirs, tmpDir, waitFor } from './helpers.js';

afterEach(() => cleanupDirs());

class MockQuery implements QueryLike {
  readonly out = new EventChannel<unknown>();
  readonly inputs: SDKUserMessage[] = [];
  readonly modes: string[] = [];
  interrupts = 0;
  closed = false;
  constructor(readonly options: Options, prompt: AsyncIterable<SDKUserMessage>) {
    void (async () => {
      for await (const m of prompt) this.inputs.push(m);
    })();
  }
  emit(m: unknown): void {
    this.out.push(m);
  }
  fail(e: Error): void {
    this.out.push(e);
  }
  finish(): void {
    this.out.end();
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    for await (const m of this.out) {
      if (m instanceof Error) throw m;
      yield m;
    }
  }
  async interrupt(): Promise<void> {
    this.interrupts++;
  }
  async setPermissionMode(m: 'plan' | 'default'): Promise<void> {
    this.modes.push(m);
  }
  close(): void {
    this.closed = true;
    this.out.end();
  }
}

function env() {
  const home = tmpDir('sb-cr-home-');
  fs.mkdirSync(path.join(home, 'secret'));
  const cwd = path.join(home, 'worktrees', 'p', 'TASK-001');
  fs.mkdirSync(cwd, { recursive: true });
  const projectRoot = tmpDir('sb-cr-root-');
  return { home, cwd, projectRoot };
}

function make(over: Partial<StartSessionOptions> = {}, cfg: { settings?: Record<string, unknown> } = {}) {
  const e = env();
  const queries: MockQuery[] = [];
  const runner = new ClaudeAgentRunner({
    home: e.home,
    executable: null,
    settings: () => (cfg.settings ?? {}) as never,
    query: ({ prompt, options }) => {
      const q = new MockQuery(options, prompt);
      queries.push(q);
      return q;
    },
  });
  const opts: StartSessionOptions = {
    role: 'implementer',
    cwd: e.cwd,
    projectRoot: e.projectRoot,
    prompt: 'Do TASK-001',
    appendSystemPrompt: 'ROLE',
    mode: 'edit',
    planDir: path.join(e.home, 'plans', 's1'),
    ...over,
  };
  const h = runner.start(opts);
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const ev of h.events) events.push(ev);
  })();
  const q = async () => waitFor(() => queries[0], 'query started');
  return { ...e, h, events, q, opts, runner };
}

const init = (sid = 'sess-1', extra: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'init',
  session_id: sid,
  tools: ['Read', 'Write', 'Bash', 'PowerShell'],
  mcp_servers: [],
  ...extra,
});
const assistant = (uuid: string, content: unknown[], extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  uuid,
  session_id: 'sess-1',
  parent_tool_use_id: null,
  message: { role: 'assistant', content },
  ...extra,
});
const result = (total: number, extra: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Implemented the change.\n\nMore detail here.',
  session_id: 'sess-1',
  uuid: 'r',
  total_cost_usd: total,
  usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 },
  ...extra,
});

describe('ClaudeAgentRunner options', () => {
  it('implementer edit session: preset prompt + append, project settings, default mode, hook + canUseTool, scrubbed env', async () => {
    process.env.SPECBOARD_SECRET_TEST = 'x';
    process.env.CLAUDECODE = '1';
    const { q, cwd, home } = make({ resumeSessionId: 'old', resumeAtMessageId: 'asst-9', resumeDropsTurn: 'u-1' }, { settings: { model: 'claude-x', model_implementer: 'claude-impl' } });
    const o = (await q()).options;
    delete process.env.SPECBOARD_SECRET_TEST;
    delete process.env.CLAUDECODE;
    expect(o.cwd).toBe(cwd);
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'ROLE' });
    expect(o.settingSources).toEqual(['project']);
    expect(o.permissionMode).toBe('default');
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['AskUserQuestion', 'EnterPlanMode']));
    expect(typeof o.canUseTool).toBe('function');
    expect(o.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
    expect(o.resume).toBe('old');
    expect(o.resumeSessionAt).toBe('asst-9');
    expect(o.resumeDropsTurn).toBe('u-1');
    expect(o.model).toBe('claude-impl');
    expect((o.settings as Record<string, unknown>).plansDirectory).toBe(path.join(home, 'plans', 's1'));
    expect((o.settings as Record<string, unknown>).useAutoModeDuringPlan).toBe(false);
    expect(o.env!.SPECBOARD_SECRET_TEST).toBeUndefined();
    expect(o.env!.CLAUDECODE).toBeUndefined();
    expect(o.env!.PATH ?? o.env!.Path).toBeTruthy();
    expect(o.permissionMode).not.toMatch(/bypass|acceptEdits/);
  });

  it('read-only roles load no settings files and get the repo CLAUDE.md appended (R4-13); plan mode = permissionMode plan', async () => {
    const e = env();
    fs.writeFileSync(path.join(e.cwd, 'CLAUDE.md'), 'Use tabs.');
    const queries: MockQuery[] = [];
    const runner = new ClaudeAgentRunner({ home: e.home, executable: null, query: ({ prompt, options }) => (queries.push(new MockQuery(options, prompt)), queries[0]!) });
    runner.start({ role: 'reviewer', cwd: e.cwd, projectRoot: e.projectRoot, prompt: 'p', appendSystemPrompt: 'R', mode: 'plan' });
    const o = (await waitFor(() => queries[0], 'q')).options;
    expect(o.settingSources).toEqual([]);
    expect((o.systemPrompt as { append: string }).append).toMatch(/R[\s\S]*Use tabs\./);
    expect(o.permissionMode).toBe('plan');
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit']));
  });

  it('refuses to run inside the project checkout', () => {
    const e = env();
    const runner = new ClaudeAgentRunner({ home: e.home, executable: null, query: () => new MockQuery({}, new EventChannel()) });
    expect(() => runner.start({ role: 'implementer', cwd: e.projectRoot, projectRoot: e.projectRoot, prompt: 'p', appendSystemPrompt: '', mode: 'edit' })).toThrow(/inside the project checkout/);
  });

  it('Specboard tools are served as the in-process "specboard" MCP server', async () => {
    const calls: unknown[] = [];
    const { q } = make({
      tools: [{ name: 'report_status', description: 'Post a status line', inputSchema: { text: z.string() }, handler: async (a) => (calls.push(a), { text: 'ok' }) }],
    });
    const o = (await q()).options;
    expect(o.mcpServers?.specboard).toMatchObject({ type: 'sdk', name: 'specboard' });
    // M12 extra: no bare allowedTools entry (it shadowed canUseTool and made the SDK warn
    // CLAUDE_SDK_CAN_USE_TOOL_SHADOWED); canUseTool allows the Specboard tools instead
    expect(o.allowedTools ?? []).not.toContain('mcp__specboard__*');
    const r = await o.canUseTool!('mcp__specboard__report_status', { text: 'hi' }, { signal: new AbortController().signal, toolUseID: 't1' } as never);
    expect(r).toMatchObject({ behavior: 'allow' });
  });

  it('M12 §0: a request plan review uses model_plan_reviewer → model_reviewer → model', () => {
    expect(sessionModel({ model: 'sonnet', model_reviewer: 'opus', model_plan_reviewer: 'haiku' }, { role: 'reviewer', planReview: true })).toBe('haiku');
    expect(sessionModel({ model: 'sonnet', model_reviewer: 'opus' }, { role: 'reviewer', planReview: true })).toBe('opus');
    expect(sessionModel({ model: 'sonnet' }, { role: 'reviewer', planReview: true })).toBe('sonnet');
    expect(sessionModel({ model: 'sonnet', model_plan_reviewer: 'haiku', model_planner: 'opus' }, { role: 'planner' })).toBe('opus');
    expect(sessionModel({ model: 'sonnet', model_plan_reviewer: 'haiku' }, { role: 'reviewer' })).toBe('sonnet');
  });

  it('env strips SPECBOARD_* and inherited Claude Code session variables, keeps auth/provider ones, disables background tasks (review #6, #7)', () => {
    const e = sessionEnv(
      { EXTRA: '1' },
      {
        PATH: 'p',
        SPECBOARD_HOME: 'h',
        CLAUDECODE: '1',
        CLAUDE_PID: '9',
        CLAUDE_EFFORT: 'high',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_CODE_SSE_PORT: '1',
        CLAUDE_CODE_SESSION_ID: 'x',
        CLAUDE_AGENT_SDK_VERSION: '0',
        CLAUDE_AGENT_SDK_CLIENT_APP: 'y',
        ANTHROPIC_API_KEY: 'k',
        CLAUDE_CODE_OAUTH_TOKEN: 't',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_USE_VERTEX: '1',
        CLAUDE_CODE_USE_FOUNDRY: '1',
        CLAUDE_CODE_GIT_BASH_PATH: 'b',
        CLAUDE_CONFIG_DIR: 'c',
      },
    );
    expect(e).toEqual({
      PATH: 'p',
      ANTHROPIC_API_KEY: 'k',
      CLAUDE_CODE_OAUTH_TOKEN: 't',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_USE_FOUNDRY: '1',
      CLAUDE_CODE_GIT_BASH_PATH: 'b',
      CLAUDE_CONFIG_DIR: 'c',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      EXTRA: '1',
    });
  });
});

describe('ClaudeAgentRunner event mapping', () => {
  it('maps init/assistant/tool_result/result and computes per-turn cost deltas', async () => {
    const { q, events, h } = make();
    const mq = await q();
    expect(mq.inputs[0]).toMatchObject({ type: 'user', message: { role: 'user', content: 'Do TASK-001' }, priority: 'next' });
    mq.emit(init());
    mq.emit(assistant('a1', [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'x' } }]));
    mq.emit({ type: 'user', session_id: 'sess-1', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'x'.repeat(300), is_error: false }] } });
    mq.emit({ type: 'user', session_id: 'sess-1', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'boom' }], is_error: true }] } });
    mq.emit(assistant('a2', [{ type: 'text', text: 'Done.' }]));
    mq.emit(assistant('sub', [{ type: 'text', text: 'sub-agent chatter' }], { parent_tool_use_id: 'tuX' }));
    mq.emit(result(0.05));
    await waitFor(() => events.some((e) => e.type === 'turn_end'), 'turn_end');
    expect(events.filter((e) => e.type !== 'turn_end')).toEqual([
      { type: 'session', sessionId: 'sess-1' },
      { type: 'text', text: 'Reading.', messageId: 'a1' },
      { type: 'tool', name: 'Read', input: { file_path: 'x' }, messageId: 'a1' },
      { type: 'tool_result', name: 'Read', ok: true, summary: 'x'.repeat(200) },
      { type: 'tool_result', name: 'Read', ok: false, summary: 'boom' },
      { type: 'text', text: 'Done.', messageId: 'a2' },
    ]);
    expect(events.find((e) => e.type === 'turn_end')).toEqual({
      type: 'turn_end',
      summary: 'Implemented the change.',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 7, cacheWriteTokens: 3 },
      costUsd: 0.05,
      isError: false,
      lastMessageId: 'a2',
    });
    // second turn: usage as-is, cost = delta of the cumulative total
    expect(await h.send('next', { continueTurn: true, messageId: 7 })).toBe('delivered');
    mq.emit(assistant('a3', [{ type: 'text', text: 'Again.' }], { user_message_uuids: [messageUuid(7)] }));
    mq.emit(result(0.08, { result: 'Second.' }));
    await waitFor(() => events.filter((e) => e.type === 'turn_end').length === 2, 'turn 2');
    const t2 = events.filter((e) => e.type === 'turn_end')[1] as Extract<AgentEvent, { type: 'turn_end' }>;
    expect(t2.costUsd).toBeCloseTo(0.03, 6);
    expect(t2.lastMessageId).toBe('a3');
    expect(events).toContainEqual({ type: 'user_delivered', text: 'next', messageId: 7 });
  });

  it('a resumed process subtracts the cost already recorded for the session', async () => {
    const { q, events } = make({ resumeSessionId: 'sess-1', priorCostUsd: 1.0 });
    const mq = await q();
    mq.emit(init());
    mq.emit(result(1.25));
    await waitFor(() => events.some((e) => e.type === 'turn_end'), 'turn_end');
    expect((events.find((e) => e.type === 'turn_end') as { costUsd: number }).costUsd).toBeCloseTo(0.25, 6);
  });

  it('error results use errors[] for the summary', async () => {
    const { q, events } = make();
    const mq = await q();
    mq.emit(init());
    mq.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['API overloaded', 'retry later'], session_id: 'sess-1', total_cost_usd: 0.01, usage: {} });
    await waitFor(() => events.some((e) => e.type === 'turn_end'), 'turn_end');
    expect(events.find((e) => e.type === 'turn_end')).toMatchObject({ isError: true, summary: 'API overloaded; retry later' });
  });

  it('rate_limit_event → rate_limit (persisted via the callback); rejected → an error with the reset time', async () => {
    const e = env();
    const infos: unknown[] = [];
    const queries: MockQuery[] = [];
    const runner = new ClaudeAgentRunner({ home: e.home, executable: null, onRateLimit: (i) => infos.push(i), query: ({ prompt, options }) => (queries.push(new MockQuery(options, prompt)), queries[0]!) });
    const h = runner.start({ role: 'implementer', cwd: e.cwd, projectRoot: e.projectRoot, prompt: 'p', appendSystemPrompt: '', mode: 'edit' });
    const events: AgentEvent[] = [];
    void (async () => {
      for await (const ev of h.events) events.push(ev);
    })();
    const mq = await waitFor(() => queries[0], 'q');
    const info = { status: 'rejected', resetsAt: 1_900_000_000, rateLimitType: 'five_hour', utilization: 1 };
    mq.emit({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'x', session_id: 'sess-1' });
    await waitFor(() => events.some((e) => e.type === 'error'), 'error');
    expect(events).toContainEqual({ type: 'rate_limit', info });
    expect(infos).toEqual([info]);
    expect((events.find((e) => e.type === 'error') as { message: string }).message).toMatch(/usage limit reached; it resets at/i);
  });

  it('not logged in / binary missing surfaces as an iterator throw → error + turn_end{isError} + exit with the fix', async () => {
    const { q, events } = make();
    const mq = await q();
    mq.fail(new Error('Claude Code process exited with code 1: Invalid API key · Please run /login'));
    await waitFor(() => events.some((e) => e.type === 'exit'), 'exit');
    const err = events.find((e) => e.type === 'error') as { message: string };
    expect(err.message).toContain(LOGIN_HINT);
    expect(events.find((e) => e.type === 'turn_end')).toMatchObject({ isError: true });
    expect(events.map((e) => e.type).slice(-3)).toEqual(['error', 'turn_end', 'exit']);
  });

  it("an assistant error 'authentication_failed' becomes an error event", async () => {
    const { q, events } = make();
    const mq = await q();
    mq.emit(init());
    mq.emit(assistant('a1', [{ type: 'text', text: 'Invalid API key' }], { error: 'authentication_failed' }));
    mq.emit({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', session_id: 'sess-1', total_cost_usd: 0, usage: {} });
    await waitFor(() => events.some((e) => e.type === 'turn_end'), 'turn_end');
    expect((events.find((e) => e.type === 'error') as { message: string }).message).toMatch(/authentication_failed[\s\S]*log in/);
    expect(events.find((e) => e.type === 'turn_end')).toMatchObject({ isError: true });
  });

  it('a resume the CLI cannot load → resume_failed (rewind refusal flagged)', async () => {
    const a = make({ resumeSessionId: 'gone' });
    const qa = await a.q();
    qa.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: gone'], session_id: 'x', total_cost_usd: 0, usage: {} });
    await waitFor(() => a.events.some((e) => e.type === 'resume_failed'), 'resume_failed');
    expect(a.events.find((e) => e.type === 'resume_failed')).toMatchObject({ rewindRejected: false });
    expect(a.events.some((e) => e.type === 'turn_end')).toBe(false);

    const b = make({ resumeSessionId: 's', resumeAtMessageId: 'm', resumeDropsTurn: 'u' });
    const qb = await b.q();
    qb.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Resume rejected by --resume-drops-turn: queued message in range'], session_id: 's', total_cost_usd: 0, usage: {} });
    await waitFor(() => b.events.some((e) => e.type === 'resume_failed'), 'resume_failed');
    expect(b.events.find((e) => e.type === 'resume_failed')).toMatchObject({ rewindRejected: true });
  });

  it('a failed specboard MCP server → error + turn_end{isError}', async () => {
    const { q, events } = make({ tools: [{ name: 't', description: 'd', inputSchema: {}, handler: async () => ({ text: '' }) }] });
    const mq = await q();
    mq.emit(init('sess-1', { mcp_servers: [{ name: 'specboard', status: 'failed' }] }));
    await waitFor(() => events.some((e) => e.type === 'turn_end'), 'turn_end');
    expect(events.find((e) => e.type === 'turn_end')).toMatchObject({ isError: true });
  });
});

describe('ClaudeAgentRunner messaging and control (R4-6)', () => {
  it("send(): delivered while running (uuid + priority next); 'queued' between result and release without pushing; continueTurn pushes", async () => {
    const { q, events, h } = make();
    const mq = await q();
    mq.emit(init());
    expect(await h.send('mid-turn', { messageId: 41 })).toBe('delivered');
    await waitFor(() => mq.inputs.length === 2, 'pushed');
    expect(mq.inputs[1]).toMatchObject({ uuid: messageUuid(41), priority: 'next', message: { content: 'mid-turn' } });
    mq.emit(assistant('a1', [{ type: 'text', text: 'ok' }], { user_message_uuids: [messageUuid(41)] }));
    await waitFor(() => events.some((e) => e.type === 'user_delivered'), 'delivered');
    expect(events.find((e) => e.type === 'user_delivered')).toEqual({ type: 'user_delivered', text: 'mid-turn', messageId: 41 });
    mq.emit(result(0.01));
    await waitFor(() => events.some((e) => e.type === 'turn_end'), 'turn_end');
    expect(await h.send('after result', { messageId: 42 })).toBe('queued');
    await new Promise((r) => setTimeout(r, 20));
    expect(mq.inputs).toHaveLength(2);
    expect(await h.send('after result', { messageId: 42, continueTurn: true })).toBe('delivered');
    await waitFor(() => mq.inputs.length === 3, 'continued');
    // fallback: no uuid echo → delivered at the result
    mq.emit(result(0.02));
    await waitFor(() => events.filter((e) => e.type === 'user_delivered').length === 2, 'fallback delivery');
  });

  it('ExitPlanMode is intercepted in the PreToolUse hook: plan from the plans directory, de-duplicated, denied (R4-1, R4-2)', async () => {
    const { q, events, opts } = make({ mode: 'plan' });
    const mq = await q();
    const hook = mq.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const call = (tool: string, input: unknown) =>
      hook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: '' } as never, 't', { signal: new AbortController().signal });
    // no plan yet → denied without a plan event (empty plan = no plan, R2-1)
    const none = await call('ExitPlanMode', {});
    expect(JSON.stringify(none)).toMatch(/No plan found/);
    expect(events.some((e) => e.type === 'plan')).toBe(false);
    fs.mkdirSync(opts.planDir!, { recursive: true });
    fs.writeFileSync(path.join(opts.planDir!, 'old.md'), '# Old plan');
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(path.join(opts.planDir!, 'plan.md'), '## Plan\n1. Do it\n');
    const r1 = await call('ExitPlanMode', {});
    expect(r1).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PLAN_DENY_MESSAGE } });
    await call('ExitPlanMode', {});
    expect(events.filter((e) => e.type === 'plan')).toEqual([{ type: 'plan', plan: '## Plan\n1. Do it' }]);
    // input.plan wins when present
    await call('ExitPlanMode', { plan: 'Inline plan' });
    expect(events.filter((e) => e.type === 'plan').map((e) => (e as { plan: string }).plan)).toContain('Inline plan');
    // writes: plan dir allowed (no decision), elsewhere denied — never an 'allow' decision
    expect(await call('Write', { file_path: path.join(opts.planDir!, 'p2.md') })).toEqual({});
    expect(JSON.stringify(await call('Write', { file_path: 'src/a.ts' }))).toMatch(/"permissionDecision":"deny"/);
    const cu = mq.options.canUseTool!;
    expect(await cu('Write', { file_path: 'src/a.ts' }, { signal: new AbortController().signal, toolUseID: 'x' } as never)).toMatchObject({ behavior: 'deny' });
    expect(await cu('Read', { file_path: 'src/a.ts' }, { signal: new AbortController().signal, toolUseID: 'x' } as never)).toMatchObject({ behavior: 'allow' });
  });

  it('setMode / interrupt / close drive the query', async () => {
    const { q, h, events } = make({ mode: 'plan' });
    const mq = await q();
    await h.setMode('edit');
    expect(mq.modes).toEqual(['default']);
    await h.setMode('plan');
    expect(mq.modes).toEqual(['default', 'plan']);
    await h.interrupt();
    expect(mq.interrupts).toBe(1);
    await h.close();
    expect(mq.closed).toBe(true);
    await waitFor(() => events.some((e) => e.type === 'exit'), 'exit');
    await expect(h.send('x')).rejects.toThrow(/closed/);
  });
});

describe('M4 review regressions (runner)', () => {
  it('#1 a result with queued_turn_count > 0 is a continuation: turn_end{continues}, the session keeps running', async () => {
    const { q, events, h } = make();
    const mq = await q();
    mq.emit(init());
    expect(await h.send('queued one', { messageId: 5 })).toBe('delivered');
    mq.emit(assistant('a1', [{ type: 'text', text: 'First.' }]));
    mq.emit(result(0.01, { queued_turn_count: 1 }));
    await waitFor(() => events.some((e) => e.type === 'turn_end'), 'turn_end 1');
    expect(events.find((e) => e.type === 'turn_end')).toMatchObject({ continues: true, isError: false, lastMessageId: 'a1' });
    // still running: a send is delivered, not 'queued'
    expect(await h.send('during the follow-up', { messageId: 6 })).toBe('delivered');
    mq.emit(assistant('a2', [{ type: 'text', text: 'Second.' }], { user_message_uuids: [messageUuid(5)] }));
    mq.emit(result(0.03, { queued_turn_count: 0 }));
    await waitFor(() => events.filter((e) => e.type === 'turn_end').length === 2, 'turn_end 2');
    const t2 = events.filter((e) => e.type === 'turn_end')[1] as Extract<AgentEvent, { type: 'turn_end' }>;
    expect(t2.continues).toBeUndefined();
    expect(t2.lastMessageId).toBe('a2');
    expect(t2.costUsd).toBeCloseTo(0.02, 6);
    expect(await h.send('now idle')).toBe('queued');
  });

  it('#14 an Edit to a plan file is read back from disk at ExitPlanMode', async () => {
    const { q, events, opts } = make({ mode: 'plan' });
    const mq = await q();
    const hook = mq.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const call = (tool: string, input: unknown) =>
      hook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: '' } as never, 't', { signal: new AbortController().signal });
    fs.mkdirSync(opts.planDir!, { recursive: true });
    const plan = path.join(opts.planDir!, 'plan.md');
    fs.writeFileSync(plan, '## Plan\n1. Old');
    expect(await call('Edit', { file_path: plan, old_string: 'Old', new_string: 'New' })).toEqual({});
    fs.writeFileSync(plan, '## Plan\n1. New'); // the CLI applies the edit
    await call('ExitPlanMode', {});
    expect(events.filter((e) => e.type === 'plan')).toEqual([{ type: 'plan', plan: '## Plan\n1. New' }]);
  });
});