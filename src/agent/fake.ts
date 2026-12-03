// FakeAgentRunner (m2-contracts §4): deterministic, scriptable stand-in for Claude Code.
import { randomUUID } from 'node:crypto';
import {
  EventChannel,
  type AgentEvent,
  type AgentMode,
  type AgentRunner,
  type AgentSessionHandle,
  type SendOptions,
  type StartSessionOptions,
} from './types.js';

export interface FakeTurnContext {
  opts: StartSessionOptions;
  mode: AgentMode;
  turn: number;
  /** user messages that arrived for this turn (initial prompt or sends) */
  inputs: string[];
}

/**
 * A script step: an event to emit, or `call_tool`, which invokes the matching handler from
 * `opts.tools` directly and emits `tool` + `tool_result` events with its text (M5).
 */
export type FakeStep =
  | AgentEvent
  | { type: 'call_tool'; name: string; args: unknown }
  /** M7 tests: run code at this point of the turn (e.g. write files in the worktree) */
  | { type: 'exec'; fn: () => void | Promise<void> };

export interface FakeRunnerOptions {
  stepDelayMs?: number;
  /**
   * Custom script: return the events of one turn (excluding the final turn_end, which the runner
   * adds unless the script includes one). Return a list with an {type:'error'} to simulate failure.
   */
  script?: (ctx: FakeTurnContext) => FakeStep[];
  /** If true, send() during a running turn returns 'queued' and delivers after turn_end. */
  queueMidTurn?: boolean;
  /** false: no fork() (the orchestrator falls back to forkSession: true per launch) */
  canFork?: boolean;
  /** the session id a forkSession launch reports (default: a fresh one) */
  forkReportsId?: (opts: StartSessionOptions) => string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function defaultScript(ctx: FakeTurnContext): AgentEvent[] {
  const { opts, mode, inputs } = ctx;
  const ev: AgentEvent[] = [];
  const echo = inputs.filter((i) => i !== opts.prompt);
  if (echo.length) ev.push({ type: 'text', text: `Noted: ${echo.join(' / ')}` });
  ev.push({ type: 'text', text: `Reading the spec for this ${opts.role === 'implementer' ? 'task' : 'request'}.` });
  ev.push({ type: 'tool', name: 'Read', input: { file_path: 'spec/index.md' } });
  ev.push({ type: 'tool_result', name: 'Read', ok: true, summary: '42 lines' });
  if (mode === 'plan') {
    ev.push({
      type: 'plan',
      plan: `## Plan\n\n1. Read the relevant spec sections.\n2. Make the smallest change that meets the acceptance criteria.\n3. Add tests for the new behaviour.\n4. Summarize what changed.`,
    });
  } else {
    ev.push({ type: 'tool', name: 'Edit', input: { file_path: 'src/example.ts' } });
    ev.push({ type: 'tool_result', name: 'Edit', ok: true });
    ev.push({ type: 'text', text: 'Implemented the change and ran the tests (all passing).' });
  }
  return ev;
}

class FakeSession implements AgentSessionHandle {
  readonly events = new EventChannel<AgentEvent>();
  private mode: AgentMode;
  private running = false;
  private closed = false;
  private interrupted = false;
  private turn = 0;
  private pendingForNextTurn: string[] = [];
  private liveInputs: string[] = [];
  private readonly sessionId = randomUUID();

  constructor(
    private readonly opts: StartSessionOptions,
    private readonly cfg: Required<Pick<FakeRunnerOptions, 'stepDelayMs'>> & FakeRunnerOptions,
  ) {
    this.mode = opts.mode;
    queueMicrotask(() => {
      this.events.push({ type: 'session', sessionId: opts.forkSession ? (cfg.forkReportsId?.(opts) ?? this.sessionId) : (opts.resumeSessionId ?? this.sessionId) });
      void this.runTurn([opts.prompt]);
    });
  }

  private async runTurn(inputs: string[]): Promise<void> {
    if (this.closed) return;
    this.running = true;
    this.interrupted = false;
    this.turn++;
    this.liveInputs = [...inputs];
    const script = this.cfg.script ?? defaultScript;
    const evs = script({ opts: this.opts, mode: this.mode, turn: this.turn, inputs: this.liveInputs });
    let ended = false;
    for (const step of evs) {
      if (this.closed || this.interrupted) break;
      await sleep(this.cfg.stepDelayMs);
      if (this.closed || this.interrupted) break;
      if (step.type === 'call_tool') {
        await this.callTool(step.name, step.args);
        continue;
      }
      if (step.type === 'exec') {
        await step.fn();
        continue;
      }
      const e = step;
      // Messages delivered mid-turn get acknowledged in the stream.
      if (e.type === 'turn_end') ended = true;
      this.events.push(e);
      if (e.type === 'error') {
        ended = true;
        this.events.push({
          type: 'turn_end',
          summary: e.message,
          usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.001,
          isError: true,
        });
        break;
      }
    }
    if (this.closed) return;
    if (this.interrupted) {
      this.events.push({
        type: 'turn_end',
        summary: 'interrupted',
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        costUsd: 0,
        isError: true,
      });
    } else if (!ended) {
      await sleep(this.cfg.stepDelayMs);
      if (this.closed) return;
      this.events.push({
        type: 'turn_end',
        summary: this.mode === 'plan' ? 'Plan ready for review.' : 'Implemented the requested change.',
        usage: { inputTokens: 1200, outputTokens: 350, cacheReadTokens: 800, cacheWriteTokens: 0 },
        costUsd: 0.02,
        isError: false,
        lastMessageId: `msg_${this.turn}`,
      });
    }
    this.running = false;
    if (this.pendingForNextTurn.length && !this.closed) {
      const next = this.pendingForNextTurn.splice(0);
      for (const t of next) this.events.push({ type: 'user_delivered', text: t });
      void this.runTurn(next);
    }
  }

  private async callTool(name: string, args: unknown): Promise<void> {
    const full = `mcp__specboard__${name}`;
    this.events.push({ type: 'tool', name: full, input: args });
    const t = this.opts.tools?.find((x) => x.name === name);
    let res: { text: string; isError?: boolean };
    if (!t) res = { text: `No such tool: ${name}`, isError: true };
    else {
      try {
        res = await t.handler(args);
      } catch (e) {
        res = { text: e instanceof Error ? e.message : String(e), isError: true };
      }
    }
    if (this.closed) return;
    this.events.push({ type: 'tool_result', name: full, ok: !res.isError, summary: res.text.slice(0, 200) });
  }

  get holdsQueued(): boolean {
    return !!this.cfg.queueMidTurn;
  }

  async send(text: string, opts: SendOptions = {}): Promise<'delivered' | 'queued'> {
    if (this.closed) throw new Error('session closed');
    if (this.running && !opts.continueTurn) {
      if (this.cfg.queueMidTurn) {
        this.pendingForNextTurn.push(text);
        return 'queued';
      }
      this.liveInputs.push(text);
      this.events.push({ type: 'user_delivered', text, messageId: opts.messageId });
      queueMicrotask(() => this.events.push({ type: 'text', text: `Noted: ${text}` }));
      return 'delivered';
    }
    this.events.push({ type: 'user_delivered', text, messageId: opts.messageId });
    void this.runTurn([text]);
    return 'delivered';
  }

  async setMode(mode: AgentMode): Promise<void> {
    this.mode = mode;
  }

  async interrupt(): Promise<void> {
    if (this.running) this.interrupted = true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.events.push({ type: 'exit' });
    this.events.end();
  }
}

export class FakeAgentRunner implements AgentRunner {
  readonly name = 'fake';
  readonly started: StartSessionOptions[] = [];
  /** M10 review #2: fork calls (source id, dir) when `canFork` */
  readonly forks: { sessionId: string; dir: string; newId: string }[] = [];
  readonly fork?: (sessionId: string, dir: string) => Promise<string>;
  constructor(private readonly cfg: FakeRunnerOptions = {}) {
    if (cfg.canFork !== false)
      this.fork = async (sessionId, dir) => {
        const newId = `fork-${randomUUID()}`;
        this.forks.push({ sessionId, dir, newId });
        return newId;
      };
  }

  start(opts: StartSessionOptions): AgentSessionHandle {
    this.started.push(opts);
    return new FakeSession(opts, { stepDelayMs: 400, ...this.cfg });
  }
}
