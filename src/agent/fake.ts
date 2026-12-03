// FakeAgentRunner (m2-contracts §4): deterministic, scriptable stand-in for Claude Code.
import { randomUUID } from 'node:crypto';
import { PlanLintGate } from './plan-lint.js';
import { fakeRequestSteps } from './fake-planner.js';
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
  /** M15: `args` may be a function of the earlier tool results of this turn (ids returned by create_task) */
  | { type: 'call_tool'; name: string; args: unknown | ((results: string[]) => unknown) }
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
  /**
   * M15 (smoke runs with --fake): the default script also drives request sessions — the clarifier
   * skips clarification, the planner writes a structured plan, the plan reviewer reviews it.
   */
  requestFlow?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * M14 (smoke runs with --fake): the default verifier reads the prompt — criteria count and whether
 * a binding command failed — and submits a matching verdict (fail with one follow-up).
 */
export function fakeVerifierSteps(prompt: string): FakeStep[] {
  const n = Number(/\((\d+) numbered acceptance criteria\)/.exec(prompt)?.[1] ?? '1') || 1;
  const failed = /, binding\)[^\n]*— (FAILED|TIMED OUT)/.test(prompt);
  const criteria = Array.from({ length: n }, (_, i) => ({
    index: i + 1,
    status: failed && i === 0 ? 'not_met' : 'met',
    evidence: failed && i === 0 ? 'The configured test command failed (see its output).' : 'Covered by the passing test run (fake verifier).',
  }));
  return [
    { type: 'text', text: failed ? 'A binding test command failed; the request is not verified.' : 'Every criterion has evidence; the tests pass.' },
    {
      type: 'call_tool',
      name: 'submit_verification',
      args: {
        verdict: failed ? 'fail' : 'pass',
        summary: failed ? 'The configured tests fail on the base branch.' : 'All acceptance criteria are met on the base branch.',
        criteria,
        followups: failed ? [{ title: 'Make the failing test pass', description: 'Fix the code so the configured verify command passes.', acceptance: 'The verify command exits 0.', model: 'sonnet', model_reason: 'A normal bug fix.' }] : [],
      },
    },
  ];
}

const FAKE_FAILED = new Set<string>();

/** M15: the default task plan follows the plan template (so the ExitPlanMode lint accepts it). */
export const FAKE_TASK_PLAN = [
  '## Plan',
  '',
  '### Files',
  '- modify: src/example.ts — the change itself',
  '- modify: test/example.test.ts — its test',
  '',
  '### Interfaces',
  '- Consumes: none',
  '- Produces: none',
  '',
  '### Steps',
  '1. Write a failing test in test/example.test.ts for the new behaviour.',
  '2. Run: `npm test -- test/example.test.ts` — Expected: FAIL',
  '3. Make the smallest change in src/example.ts that meets the acceptance criteria.',
  '4. Run: `npm test -- test/example.test.ts` — Expected: PASS',
].join('\n');

function defaultScript(ctx: FakeTurnContext, cfg: FakeRunnerOptions): FakeStep[] {
  const { opts, mode, inputs } = ctx;
  if (opts.role === 'verifier') return fakeVerifierSteps(opts.prompt);
  if (cfg.requestFlow && (opts.role === 'clarifier' || opts.role === 'planner' || (opts.role === 'reviewer' && opts.planReview))) return fakeRequestSteps(ctx);
  // smoke runs: a message containing [fake-fail] makes the turn fail as the agent's error (M14 escalation)
  const fail = inputs.find((i) => i.includes('[fake-fail]') && !FAKE_FAILED.has(i));
  if (fail) {
    FAKE_FAILED.add(fail); // once per message: the Retry then succeeds
    return [{ type: 'error', message: 'Fake failure requested ([fake-fail]).' }];
  }
  const ev: AgentEvent[] = [];
  const echo = inputs.filter((i) => i !== opts.prompt);
  if (echo.length) ev.push({ type: 'text', text: `Noted: ${echo.join(' / ')}` });
  ev.push({ type: 'text', text: `Reading the spec for this ${opts.role === 'implementer' ? 'task' : 'request'}.` });
  ev.push({ type: 'tool', name: 'Read', input: { file_path: 'spec/index.md' } });
  ev.push({ type: 'tool_result', name: 'Read', ok: true, summary: '42 lines' });
  if (mode === 'plan') {
    ev.push({ type: 'plan', plan: FAKE_TASK_PLAN });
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
  /** M15 (R15-3): honours the planLint start option like the Claude runner */
  private readonly lintGate: PlanLintGate;
  private results: string[] = [];

  constructor(
    private readonly opts: StartSessionOptions,
    private readonly cfg: Required<Pick<FakeRunnerOptions, 'stepDelayMs'>> & FakeRunnerOptions,
  ) {
    this.mode = opts.mode;
    this.lintGate = new PlanLintGate(opts.planLint === true && opts.role === 'implementer');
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
    this.results = [];
    const script = this.cfg.script ?? ((c: FakeTurnContext) => defaultScript(c, this.cfg));
    const evs = script({ opts: this.opts, mode: this.mode, turn: this.turn, inputs: this.liveInputs });
    let ended = false;
    let planEmitted = false;
    // M15 (R15-3): before turn_end, a turn with no plan emitted emits the last lint-denied plan
    const flushLint = () => {
      if (planEmitted) return;
      const pending = this.lintGate.takePending();
      if (pending) {
        planEmitted = true;
        this.events.push({ type: 'plan', plan: pending.plan, lint: pending.lint });
      }
    };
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
      let e: AgentEvent = step;
      if (e.type === 'plan') {
        // M15 (R15-3): a lint denial does not emit the plan (the agent "sees" the denial)
        const d = this.lintGate.submit(e.plan);
        if (d.kind === 'deny') {
          this.events.push({ type: 'tool_result', name: 'ExitPlanMode', ok: false, summary: d.message.slice(0, 200) });
          continue;
        }
        this.lintGate.emitted();
        planEmitted = true;
        if (d.lint) e = { ...e, lint: d.lint };
      }
      // Messages delivered mid-turn get acknowledged in the stream.
      if (e.type === 'turn_end') {
        ended = true;
        flushLint();
      }
      this.events.push(e);
      if (e.type === 'error') {
        ended = true;
        this.events.push({
          type: 'turn_end',
          summary: e.message,
          usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0.001,
          isError: true,
          errorKind: 'agent',
          ...(this.opts.model ? { model: this.opts.model } : {}),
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
      flushLint();
      this.events.push({
        type: 'turn_end',
        summary: this.mode === 'plan' ? 'Plan ready for review.' : 'Implemented the requested change.',
        usage: { inputTokens: 1200, outputTokens: 350, cacheReadTokens: 800, cacheWriteTokens: 0 },
        costUsd: 0.02,
        isError: false,
        lastMessageId: `msg_${this.turn}`,
        model: this.opts.model ?? 'fake',
      });
    }
    this.running = false;
    if (this.pendingForNextTurn.length && !this.closed) {
      const next = this.pendingForNextTurn.splice(0);
      for (const t of next) this.events.push({ type: 'user_delivered', text: t });
      void this.runTurn(next);
    }
  }

  private async callTool(name: string, args0: unknown): Promise<void> {
    const full = `mcp__specboard__${name}`;
    const args = typeof args0 === 'function' ? (args0 as (r: string[]) => unknown)(this.results) : args0;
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
    this.results.push(res.text);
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
