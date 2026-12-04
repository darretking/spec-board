// ClaudeAgentRunner (m4-contracts §1, R4-1…R4-6, R4-11, R4-13, R4-15): one SDK `query()` in
// streaming-input mode per AgentSessionHandle. The SDK `query` function is injectable for tests.
// API details verified against the installed SDK: docs/design/m4-sdk-notes.md.
import fs from 'node:fs';
import { PlanLintGate } from './plan-lint.js';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { CanUseTool, HookCallback, Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  EventChannel,
  messageIdFromUuid,
  messageUuid,
  type AgentEvent,
  type AgentMode,
  type AgentRole,
  type AgentRunner,
  type AgentSessionHandle,
  type SendOptions,
  type StartSessionOptions,
  type Usage,
} from './types.js';
import { canonical, decide, disallowedTools, DEFAULT_REVIEWER_BASH_ALLOW, type PolicyContext } from './policy.js';
import { which } from '../util/spawn.js';
import { killTree } from '../util/proc.js';
import { scrubEnv } from '../util/env.js';

/** What the runner needs from the SDK's Query object (a mocked query provides a subset). */
export interface QueryLike extends AsyncIterable<unknown> {
  interrupt?(): Promise<unknown>;
  setPermissionMode?(mode: 'plan' | 'default'): Promise<unknown>;
  close?(): void;
}
export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryLike;

export interface ClaudeRunnerSettings {
  claude_path?: string | null;
  model?: string | null;
  model_clarifier?: string | null;
  model_planner?: string | null;
  model_implementer?: string | null;
  model_reviewer?: string | null;
  model_plan_reviewer?: string | null;
  reviewer_bash_allow?: string[];
}

export interface ClaudeRunnerOptions {
  /** inject the SDK `query` (tests); default: the installed SDK's */
  query?: QueryFn;
  /** inject the SDK `forkSession` (tests); default: the installed SDK's */
  forkSession?: (sessionId: string, opts: { dir?: string }) => Promise<{ sessionId: string }>;
  /** SPECBOARD_HOME (secret dir and DB are derived from it) */
  home: string;
  /** current settings (read at each session start) */
  settings?: () => ClaudeRunnerSettings;
  /** receives the latest rate-limit payload (persisted for M8) */
  onRateLimit?: (info: unknown) => void;
  /** test hook: skip executable resolution */
  executable?: string | null;
}

export const PLAN_DENY_MESSAGE = 'Plan submitted for user review. Stop here and end your turn.';
export const LOGIN_HINT = 'Run `claude` once in a terminal and log in, then retry.';

// ------------------------------------------------------------------ executable resolution

export interface ResolvedExecutable {
  path: string;
  source: 'setting' | 'bundled' | 'installed';
}

/** The SDK's bundled native binary for this platform (same lookup the SDK performs), or null. */
export function bundledClaudePath(): string | null {
  const req = createRequire(import.meta.url);
  const ext = process.platform === 'win32' ? '.exe' : '';
  const base = '@anthropic-ai/claude-agent-sdk';
  const names =
    process.platform === 'linux'
      ? [`${base}-linux-${process.arch}`, `${base}-linux-${process.arch}-musl`]
      : [`${base}-${process.platform}-${process.arch}`];
  for (const n of names) {
    try {
      const p = req.resolve(`${n}/claude${ext}`);
      if (fs.existsSync(p)) return p;
    } catch {
      /* not installed */
    }
  }
  return null;
}

/** An installed `claude` usable as pathToClaudeCodeExecutable (R4-15: never a .cmd shim on win32). */
export function installedClaudePath(): string | null {
  if (process.platform !== 'win32') return which('claude');
  const exe = which('claude.exe');
  if (exe) return exe;
  const shim = which('claude');
  if (shim && /\.(cmd|bat|ps1)$/i.test(shim)) {
    const js = path.join(path.dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    if (fs.existsSync(js)) return js;
  }
  return null;
}

/** §1: setting `claude_path`, else the bundled binary, else an installed claude. */
export function resolveClaudeExecutable(claudePath?: string | null): ResolvedExecutable | { error: string } {
  if (claudePath) {
    if (process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(claudePath))
      return { error: `claude_path ${claudePath} is a shim; point it at claude.exe or the CLI's cli.js.` };
    if (!fs.existsSync(claudePath)) return { error: `claude_path ${claudePath} does not exist.` };
    return { path: claudePath, source: 'setting' };
  }
  const b = bundledClaudePath();
  if (b) return { path: b, source: 'bundled' };
  const i = installedClaudePath();
  if (i) return { path: i, source: 'installed' };
  return { error: 'Claude Code was not found (no bundled binary, no claude on PATH). Install Claude Code or set claude_path.' };
}

/**
 * R4-15 / review #6, #7: the user's env minus SPECBOARD_* and inherited Claude Code session
 * variables (auth/provider kept, see src/util/env.ts), with background tasks disabled (a turn must
 * not leave work running after its result), plus extra.
 */
export function sessionEnv(extra: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return { ...scrubEnv(base), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', ...extra };
}

/**
 * M14 (D14-2): the model of a session is exactly the start option, resolved by the orchestrator
 * (src/agent/models.ts). null/absent = no --model (Claude Code's own default).
 */
export function sessionModel(o: Pick<StartSessionOptions, 'model'>): string | null {
  return typeof o.model === 'string' && o.model ? o.model : null;
}

/** M14 (R14-5): SDK assistant error codes that are infrastructure, never the agent's fault. */
export const INFRA_ERROR_CODES = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'billing_error',
  'rate_limit',
  'overloaded',
  'invalid_request',
  'model_not_found',
  'server_error',
  'cloud_credential_error',
]);
/** R14-5 fallback, applied only to result.errors[] (never to agent prose). */
const INFRA_RE = /\b(401|403|429|529|5\d\d)\b|overloaded|rate.?limit|usage limit|ECONN|ETIMEDOUT|ENOTFOUND|network/i;

/**
 * M14 (R14-5): classify a failed turn. Structured signals first (assistant error code, a rejected
 * rate_limit_event, no assistant message in the turn, a failed resume); a regex only over
 * result.errors[].
 */
export function classifyTurnError(t: { errorCode?: string | null; rateLimited?: boolean; sawAssistant: boolean; errors?: string[] }): 'infra' | 'agent' {
  if (t.errorCode && INFRA_ERROR_CODES.has(t.errorCode)) return 'infra';
  if (t.rateLimited) return 'infra';
  if (!t.sawAssistant) return 'infra';
  const errs = (t.errors ?? []).join('\n');
  if (errs && (INFRA_RE.test(errs) || isAuthError(errs))) return 'infra';
  return 'agent';
}

/**
 * Whether a reported model id satisfies a requested model (an alias such as "sonnet" matches any id
 * of that family; a full id must match exactly, ignoring a "[1m]"-style suffix).
 */
export function modelMatches(reported: string, requested: string): boolean {
  const r = reported.toLowerCase().replace(/[.*]$/, '');
  const q = requested.toLowerCase().replace(/[.*]$/, '');
  if (r === q) return true;
  if (/^(haiku|sonnet|opus)$/.test(q)) return r.includes(q);
  return r.startsWith(q) || q.startsWith(r);
}

/** Per-model usage (R14-10: per-turn deltas against per-model baselines). */
export interface ModelUsageTotals {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

function readModelUsage(v: unknown): Record<string, ModelUsageTotals> {
  const out: Record<string, ModelUsageTotals> = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    const u = (raw ?? {}) as Record<string, unknown>;
    out[k] = {
      costUsd: Number(u.costUSD ?? 0) || 0,
      inputTokens: Number(u.inputTokens ?? 0) || 0,
      outputTokens: Number(u.outputTokens ?? 0) || 0,
      cacheReadTokens: Number(u.cacheReadInputTokens ?? 0) || 0,
      cacheWriteTokens: Number(u.cacheCreationInputTokens ?? 0) || 0,
    };
  }
  return out;
}

/** cumulative − baseline, per model (a total below its baseline counts from 0, like costBaseline). */
export function modelUsageDelta(total: Record<string, ModelUsageTotals>, base: Record<string, ModelUsageTotals>): Record<string, ModelUsageTotals> {
  const out: Record<string, ModelUsageTotals> = {};
  for (const [k, t] of Object.entries(total)) {
    const b = base[k];
    const d = (x: number, y: number | undefined) => (y !== undefined && x >= y ? x - y : x);
    const r: ModelUsageTotals = {
      costUsd: Math.round(d(t.costUsd, b?.costUsd) * 1e6) / 1e6,
      inputTokens: d(t.inputTokens, b?.inputTokens),
      outputTokens: d(t.outputTokens, b?.outputTokens),
      cacheReadTokens: d(t.cacheReadTokens, b?.cacheReadTokens),
      cacheWriteTokens: d(t.cacheWriteTokens, b?.cacheWriteTokens),
    };
    if (r.costUsd || r.inputTokens || r.outputTokens || r.cacheReadTokens || r.cacheWriteTokens) out[k] = r;
  }
  return out;
}

// ------------------------------------------------------------------ runner

export class ClaudeAgentRunner implements AgentRunner {
  readonly name = 'claude';
  readonly started: StartSessionOptions[] = [];
  constructor(private readonly cfg: ClaudeRunnerOptions) {}

  start(opts: StartSessionOptions): AgentSessionHandle {
    this.started.push(opts);
    return new ClaudeSession(opts, this.cfg);
  }

  /**
   * M10 review #2: fork a stored session into a new one up front (SDK `forkSession(sessionId,
   * {dir})` → `{sessionId}`, sdk.d.ts 0.3.335) so a retry never resumes the source.
   */
  async fork(sessionId: string, dir: string): Promise<string> {
    const fn = this.cfg.forkSession ?? (await import('@anthropic-ai/claude-agent-sdk')).forkSession;
    const r = await fn(sessionId, { dir });
    if (!r?.sessionId) throw new Error(`Could not fork session ${sessionId}.`);
    return r.sessionId;
  }
}

type Phase = 'running' | 'between';

interface Pushed {
  uuid: string;
  text: string;
  messageId?: number;
  pushedInTurn: number;
}

function firstParagraph(s: string): string {
  const p = s.trim().split(/\r?\n\s*\r?\n/)[0] ?? '';
  return p.trim().slice(0, 2000);
}

/** Base64 image blocks in a tool result (`{ type: 'image', source: { type: 'base64', … } }`). */
export function imagesOf(content: unknown): { mime: string; data: string }[] {
  if (!Array.isArray(content)) return [];
  const out: { mime: string; data: string }[] = [];
  for (const b of content as Record<string, unknown>[]) {
    const src = b && b.type === 'image' ? (b.source as Record<string, unknown> | undefined) : undefined;
    if (src?.type === 'base64' && typeof src.media_type === 'string' && typeof src.data === 'string' && src.data) out.push({ mime: src.media_type, data: src.data });
  }
  return out;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : ''))
      .join('');
  return '';
}

function isAuthError(s: string): boolean {
  return /authenticat|not logged in|log ?in|oauth|credential|401|invalid api key|unauthori[sz]ed/i.test(s);
}

class ClaudeSession implements AgentSessionHandle {
  readonly events = new EventChannel<AgentEvent>();
  readonly holdsQueued = false;
  private readonly input = new EventChannel<SDKUserMessage>();
  private readonly abort = new AbortController();
  private q: QueryLike | null = null;
  private mode: AgentMode;
  private phase: Phase = 'running';
  private closed = false;
  private sessionId: string | null = null;
  private turn = 1;
  private pushed: Pushed[] = [];
  private toolNames = new Map<string, string>();
  private lastAssistantUuid: string | undefined;
  private sawAssistant = false;
  private planEmitted = new Set<string>();
  private lastAssistantText = '';
  private lastPlanWrite: string | null = null;
  private lastPlanPath: string | null = null;
  private costBaseline: number | null = null;
  /** M14 (R14-10): per-model cumulative baselines */
  private modelBaseline: Record<string, ModelUsageTotals> = {};
  /** M14: the model the SDK reported in init */
  private initModel: string | undefined;
  /** M14 (R14-5): per-turn error signals */
  private turnSawAssistant = false;
  private turnErrorCode: string | undefined;
  private turnRateLimited = false;
  private stderrTail: string[] = [];
  private childPid: number | undefined;
  private done: Promise<void> = Promise.resolve();
  private readonly ctx: PolicyContext;
  private readonly role: AgentRole;
  /** M15 (R15-3): the task plan lint of this launch */
  private readonly lintGate: PlanLintGate;

  constructor(
    private readonly opts: StartSessionOptions,
    private readonly cfg: ClaudeRunnerOptions,
  ) {
    this.mode = opts.mode;
    this.role = opts.role;
    this.lintGate = new PlanLintGate(opts.planLint === true && opts.role === 'implementer');
    const settings = cfg.settings?.() ?? {};
    // §1: never run in the user's checkout.
    const win = process.platform === 'win32';
    const cwdC = canonical(opts.cwd, opts.cwd, win);
    const rootC = canonical(opts.projectRoot, opts.cwd, win);
    const inPlace = opts.readOnlyInPlace === true && opts.role !== 'implementer'; // R9-1: read-only Continue
    if (!inPlace && (cwdC === rootC || cwdC.startsWith(rootC + '/'))) throw new Error(`Refusing to run an agent inside the project checkout (${opts.cwd}).`);
    this.ctx = {
      cwd: opts.cwd,
      projectRoot: opts.projectRoot,
      secretDir: path.join(cfg.home, 'secret'),
      dbPath: path.join(cfg.home, 'specboard.db'),
      planDir: opts.planDir,
      reviewerBashAllow: settings.reviewer_bash_allow ?? DEFAULT_REVIEWER_BASH_ALLOW,
      ...(opts.planReview ? { entityKind: 'request' as const } : {}),
      ...(opts.role === 'verifier' ? { verifierBashAllow: opts.verifyCommands ?? [] } : {}),
    };
    if (opts.resumeSessionId) {
      this.costBaseline = opts.priorCostUsd ?? null;
      this.modelBaseline = { ...(opts.priorModelUsage ?? {}) };
    }
    this.pushUser(opts.prompt, opts.promptMessageId);
    this.done = this.run(settings).catch(() => undefined);
  }

  // ---------------------------------------------------------------- options

  private async buildOptions(settings: ClaudeRunnerSettings): Promise<Options> {
    const o = this.opts;
    const readOnly = o.role !== 'implementer';
    let append = o.appendSystemPrompt;
    if (readOnly) {
      // R4-13: read-only roles load no settings files; the repo's CLAUDE.md is appended instead.
      for (const f of ['CLAUDE.md', '.claude/CLAUDE.md']) {
        try {
          const t = fs.readFileSync(path.join(o.cwd, f), 'utf8');
          if (t.trim()) append += `\n\n# Project instructions (${f})\n\n${t.slice(0, 40_000)}`;
          break;
        } catch {
          /* none */
        }
      }
    }
    const hook: HookCallback = async (input) => {
      if (input.hook_event_name !== 'PreToolUse') return {};
      const res = this.preToolUse(input.tool_name, input.tool_input);
      if (res) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: res } };
      return {}; // R4-2: deny or nothing, never 'allow'
    };
    const canUseTool: CanUseTool = async (toolName, input) => {
      if (toolName === 'ExitPlanMode') return { behavior: 'deny', message: PLAN_DENY_MESSAGE };
      const d = decide(this.role, this.mode, toolName, input, this.ctx);
      return d.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: d.message };
    };
    const model = sessionModel(o);
    const settingsObj: Record<string, unknown> = { useAutoModeDuringPlan: false };
    if (o.planDir) {
      fs.mkdirSync(o.planDir, { recursive: true });
      // "relative to project root" (Settings.plansDirectory); an absolute value was ignored live
      const rel = path.relative(o.cwd, o.planDir);
      settingsObj.plansDirectory = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : o.planDir;
    }
    const options: Options = {
      cwd: o.cwd,
      systemPrompt: { type: 'preset', preset: 'claude_code', append },
      settingSources: readOnly ? [] : ['project'],
      permissionMode: o.mode === 'plan' ? 'plan' : 'default',
      canUseTool,
      hooks: { PreToolUse: [{ hooks: [hook] }] },
      disallowedTools: disallowedTools(o.role, o.mode),
      env: sessionEnv(o.env),
      abortController: this.abort,
      settings: settingsObj as Options['settings'],
      stderr: (d: string) => {
        for (const line of d.split(/\r?\n/)) if (line.trim()) this.stderrTail.push(line);
        if (this.stderrTail.length > 40) this.stderrTail.splice(0, this.stderrTail.length - 40);
      },
    };
    if (model) options.model = model;
    if (o.resumeSessionId) options.resume = o.resumeSessionId;
    if (o.resumeSessionId && o.forkSession) options.forkSession = true; // R9-1 / R9-14
    if (o.resumeSessionId && o.resumeAtMessageId) options.resumeSessionAt = o.resumeAtMessageId;
    if (o.resumeSessionId && o.resumeAtMessageId && o.resumeDropsTurn) options.resumeDropsTurn = o.resumeDropsTurn;
    if (o.tools?.length) {
      const sdk = await import('@anthropic-ai/claude-agent-sdk');
      const tools = o.tools.map((t) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sdk.tool(t.name, t.description, t.inputSchema as any, async (args: unknown) => {
          try {
            const r = await t.handler(args);
            return { content: [{ type: 'text' as const, text: r.text }], isError: r.isError ?? false };
          } catch (e) {
            return { content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }], isError: true };
          }
        }),
      );
      options.mcpServers = { specboard: sdk.createSdkMcpServer({ name: 'specboard', alwaysLoad: true, tools }) };
      // No allowedTools entry (M12 extra): a bare 'mcp__specboard__*' auto-approved the tools before
      // canUseTool and made the SDK warn CLAUDE_SDK_CAN_USE_TOOL_SHADOWED on every session. The
      // tools now fall through to canUseTool, where decide() allows mcp__specboard__* (the
      // PreToolUse hook stays the enforcement point, R4-2). See docs/design/m4-sdk-notes.md.
    }
    // Executable (setting → bundled → installed); tests may pin it.
    const exe = this.cfg.executable !== undefined ? (this.cfg.executable ? { path: this.cfg.executable, source: 'setting' as const } : null) : resolveClaudeExecutable(settings.claude_path);
    if (exe && 'error' in exe) throw new Error(exe.error);
    if (exe) options.pathToClaudeCodeExecutable = exe.path;
    if (!this.cfg.query) {
      // Own the child so close() and errors can kill the whole tree on Windows (R4-11).
      options.spawnClaudeCodeProcess = (so) => {
        const child = spawn(so.command, so.args, { cwd: so.cwd, env: so.env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        this.childPid = child.pid;
        child.stderr?.on('data', (d: Buffer) => options.stderr?.(d.toString('utf8')));
        so.signal.addEventListener('abort', () => void killTree(child.pid));
        return child as never;
      };
    }
    return options;
  }

  /** R4-2: the authoritative check; returns a deny message or null. */
  private preToolUse(toolName: string, toolInput: unknown): string | null {
    if (toolName === 'ExitPlanMode') {
      if (this.mode !== 'plan') return 'You are not in plan mode.';
      const plan = this.readPlan(toolInput);
      if (!plan) return `No plan found. Write your plan as a Markdown file in ${this.opts.planDir ?? 'the plans directory'}, then call ExitPlanMode again.`;
      // M15 (R15-3): a lint denial does not emit the plan
      const d = this.lintGate.submit(plan);
      if (d.kind === 'deny') return d.message;
      if (!this.planEmitted.has(plan)) {
        this.planEmitted.add(plan);
        this.events.push({ type: 'plan', plan, ...(d.lint ? { lint: d.lint } : {}) });
      }
      this.lintGate.emitted();
      return PLAN_DENY_MESSAGE;
    }
    if (this.mode === 'plan' && (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit')) {
      // Fallback (sdk-notes): remember a plan-mode Markdown write even if it lands (or is denied)
      // outside the plans directory, so ExitPlanMode still finds the plan text.
      const i = (toolInput ?? {}) as { file_path?: unknown; content?: unknown };
      if (typeof i.file_path === 'string' && /\.md$/i.test(i.file_path)) {
        this.lastPlanPath = path.resolve(this.opts.cwd, i.file_path); // review #14: Edits are read back from disk
        if (typeof i.content === 'string' && i.content.trim()) this.lastPlanWrite = i.content.trim();
      }
    }
    const d = decide(this.role, this.mode, toolName, toolInput, this.ctx);
    return d.allow ? null : d.message;
  }

  /** R4-1: input.plan if present, else the newest .md in the plans directory; empty = no plan. */
  private readPlan(input: unknown): string | null {
    const direct = (input as { plan?: unknown } | null)?.plan;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    if (this.lastPlanPath) {
      try {
        const t = fs.readFileSync(this.lastPlanPath, 'utf8').trim();
        if (t) return t;
      } catch {
        /* the write was denied or has not landed */
      }
    }
    const dir = this.opts.planDir;
    if (dir) {
      try {
        const files = fs
          .readdirSync(dir)
          .filter((f) => f.toLowerCase().endsWith('.md'))
          .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
          .sort((a, b) => b.t - a.t);
        for (const { f } of files) {
          const t = fs.readFileSync(path.join(dir, f), 'utf8').trim();
          if (t) return t;
        }
      } catch {
        /* no dir */
      }
    }
    return this.lastPlanWrite;
  }

  // ---------------------------------------------------------------- input

  private pushUser(text: string, messageId?: number): void {
    const uuid = messageId !== undefined ? messageUuid(messageId) : randomUUID();
    this.pushed.push({ uuid, text, messageId, pushedInTurn: this.turn });
    this.input.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      uuid: uuid as SDKUserMessage['uuid'],
      priority: 'next',
    } as SDKUserMessage);
  }

  async send(text: string, opts: SendOptions = {}): Promise<'delivered' | 'queued'> {
    if (this.closed) throw new Error('session closed');
    if (this.phase === 'between' && !opts.continueTurn) return 'queued'; // R4-6
    if (this.phase === 'between') {
      this.phase = 'running';
      this.turn++;
      this.lastAssistantUuid = undefined;
      this.planEmitted.clear();
    }
    this.pushUser(text, opts.messageId);
    return 'delivered';
  }

  private confirmDelivered(uuids: string[]): void {
    for (const u of uuids) {
      const i = this.pushed.findIndex((p) => p.uuid === u);
      if (i < 0) continue;
      const [p] = this.pushed.splice(i, 1);
      if (p!.pushedInTurn === 1 && p!.text === this.opts.prompt) continue; // the first prompt is delivered by launch
      this.events.push({ type: 'user_delivered', text: p!.text, messageId: p!.messageId ?? messageIdFromUuid(p!.uuid) ?? undefined });
    }
  }

  // ---------------------------------------------------------------- run loop

  private async run(settings: ClaudeRunnerSettings): Promise<void> {
    let resultSeen = false;
    try {
      const options = await this.buildOptions(settings);
      const queryFn: QueryFn = this.cfg.query ?? ((await import('@anthropic-ai/claude-agent-sdk')).query as unknown as QueryFn);
      if (this.closed) return;
      this.q = queryFn({ prompt: this.input, options });
      for await (const raw of this.q) {
        if (this.closed) break;
        const m = raw as Record<string, unknown>;
        const sid = m.session_id;
        if (typeof sid === 'string' && sid && sid !== this.sessionId) {
          this.sessionId = sid;
          this.events.push({ type: 'session', sessionId: sid });
        }
        switch (m.type) {
          case 'system':
            if (m.subtype === 'init' && this.onInit(m)) return;
            break;
          case 'assistant':
            this.onAssistant(m);
            break;
          case 'user':
            this.onUser(m);
            break;
          case 'result':
            resultSeen = true;
            if (this.onResult(m)) return;
            break;
          case 'rate_limit_event':
            this.onRateLimit(m);
            break;
          default:
            break;
        }
      }
      if (!this.closed && this.phase === 'running') {
        this.events.push({ type: 'error', message: this.withStderr('The Claude Code process ended unexpectedly.') });
        this.endTurnError('The Claude Code process ended unexpectedly.');
      }
    } catch (e) {
      if (this.closed) return;
      const msg = e instanceof Error ? e.message : String(e);
      if (this.opts.resumeSessionId && !this.sawAssistant && !resultSeen && /no conversation found|could not (be )?resume|session .*not found|Resume rejected/i.test(msg)) {
        this.events.push({ type: 'resume_failed', message: msg, rewindRejected: /Resume rejected by --resume-drops-turn/.test(msg) });
      } else {
        const full = this.withStderr(msg);
        const hint = isAuthError(full) || /not found|ENOENT|spawn/i.test(full) ? `${full}\n${LOGIN_HINT}` : full;
        this.events.push({ type: 'error', message: hint });
        if (this.phase === 'running') this.endTurnError(hint);
      }
    } finally {
      if (!this.closed) {
        this.closed = true;
        this.abort.abort();
        this.input.end();
        this.events.push({ type: 'exit' });
        this.events.end();
      }
    }
  }

  private withStderr(msg: string): string {
    const tail = this.stderrTail.slice(-5).join('\n');
    return tail && !msg.includes(tail) ? `${msg}\n${tail}` : msg;
  }

  private endTurnError(summary: string): void {
    this.phase = 'between';
    this.events.push({
      type: 'turn_end',
      summary,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: null,
      isError: true,
      lastMessageId: this.lastAssistantUuid,
      errorKind: 'infra', // R14-5: the process failed, not the agent
      ...(this.turnErrorCode ? { errorCode: this.turnErrorCode } : {}),
      ...(this.initModel ? { model: this.initModel } : {}),
    });
  }

  /** Returns true when the session cannot proceed. */
  private onInit(m: Record<string, unknown>): boolean {
    if (typeof m.model === 'string' && m.model) this.initModel = m.model;
    const servers = (m.mcp_servers as { name: string; status: string }[] | undefined) ?? [];
    const sb = servers.find((s) => s.name === 'specboard');
    if (this.opts.tools?.length && sb && (sb.status === 'failed' || sb.status === 'needs-auth')) {
      const msg = `The Specboard tool server could not start (${sb.status}).`;
      this.events.push({ type: 'error', message: msg });
      this.endTurnError(msg);
      return true;
    }
    return false;
  }

  private onAssistant(m: Record<string, unknown>): void {
    if (m.parent_tool_use_id) return; // sub-agent traffic stays inside its Agent tool call
    this.sawAssistant = true;
    if (!m.error) this.turnSawAssistant = true; // a synthetic API-error message is not agent output (R14-5)
    if (m.error) this.turnErrorCode = String(m.error);
    const uuid = typeof m.uuid === 'string' ? m.uuid : undefined;
    if (uuid) this.lastAssistantUuid = uuid;
    const uu = (m.user_message_uuids as string[] | undefined) ?? (typeof m.user_message_uuid === 'string' ? [m.user_message_uuid] : []);
    if (uu.length) this.confirmDelivered(uu);
    const msg = (m.message ?? {}) as { content?: unknown };
    const blocks = Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : [];
    for (const b of blocks) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        this.lastAssistantText = b.text;
        this.events.push({ type: 'text', text: b.text, messageId: uuid });
      } else if (b.type === 'tool_use') {
        const name = String(b.name ?? 'tool');
        if (typeof b.id === 'string') this.toolNames.set(b.id, name);
        this.events.push({ type: 'tool', name, input: b.input, messageId: uuid });
      }
    }
    if (m.error) {
      const err = String(m.error);
      const text = err === 'authentication_failed' ? `Claude Code is not logged in (authentication_failed). ${LOGIN_HINT}` : `Claude Code reported an error: ${err}`;
      this.events.push({ type: 'error', message: text });
    }
  }

  private onUser(m: Record<string, unknown>): void {
    if (m.parent_tool_use_id) return;
    if (typeof m.uuid === 'string') this.confirmDelivered([m.uuid]); // echo / replay of a pushed message
    const msg = (m.message ?? {}) as { content?: unknown };
    if (!Array.isArray(msg.content)) {
      // text-match fallback (R4-6) for producers that do not echo uuids
      const t = textOf(msg.content);
      const p = this.pushed.find((x) => x.text === t);
      if (p) this.confirmDelivered([p.uuid]);
      return;
    }
    for (const b of msg.content as Record<string, unknown>[]) {
      if (b.type !== 'tool_result') continue;
      const id = String(b.tool_use_id ?? '');
      const name = this.toolNames.get(id) ?? 'tool';
      const summary = textOf(b.content).trim().slice(0, 200);
      const images = imagesOf(b.content);
      this.events.push({ type: 'tool_result', name, ok: !b.is_error, summary: summary || undefined, ...(images.length ? { images } : {}) });
    }
  }

  private onRateLimit(m: Record<string, unknown>): void {
    const info = (m.rate_limit_info ?? {}) as { status?: string; resetsAt?: number; errorCode?: string };
    this.events.push({ type: 'rate_limit', info });
    this.cfg.onRateLimit?.(info);
    if (info.status === 'rejected') {
      this.turnRateLimited = true;
      const at = typeof info.resetsAt === 'number' ? new Date(info.resetsAt * (info.resetsAt < 1e12 ? 1000 : 1)).toLocaleString() : 'later';
      this.events.push({ type: 'error', message: `Claude usage limit reached; it resets ${at === 'later' ? 'later' : `at ${at}`}.` });
    }
  }

  /** Returns true when the session must stop (resume failure). */
  private onResult(m: Record<string, unknown>): boolean {
    const subtype = String(m.subtype ?? '');
    const isError = subtype !== 'success' || m.is_error === true;
    const errors = Array.isArray(m.errors) ? (m.errors as unknown[]).map(String) : [];
    const errText = errors.join('; ');
    if (isError && this.opts.resumeSessionId && !this.sawAssistant) {
      const all = `${errText} ${typeof m.result === 'string' ? m.result : ''}`;
      if (/Resume rejected by --resume-drops-turn/.test(all) || /no conversation found|could not (be )?resume|session .*not found/i.test(all)) {
        this.events.push({ type: 'resume_failed', message: all.trim(), rewindRejected: /Resume rejected by --resume-drops-turn/.test(all) });
        return true;
      }
    }
    const uu = (m.user_message_uuids as string[] | undefined) ?? (typeof m.user_message_uuid === 'string' ? [m.user_message_uuid] : []);
    if (uu.length) this.confirmDelivered(uu);
    // Anything still pending from this turn reached it unless the CLI reports more queued turns.
    if (!(typeof m.queued_turn_count === 'number' && m.queued_turn_count > 0)) {
      this.confirmDelivered(this.pushed.filter((p) => p.pushedInTurn <= this.turn).map((p) => p.uuid));
    }
    const u = (m.usage ?? {}) as Record<string, unknown>;
    const usage: Usage = {
      inputTokens: Number(u.input_tokens ?? 0) || 0,
      outputTokens: Number(u.output_tokens ?? 0) || 0,
      cacheReadTokens: Number(u.cache_read_input_tokens ?? 0) || 0,
      cacheWriteTokens: Number(u.cache_creation_input_tokens ?? 0) || 0,
    };
    let costUsd: number | null = null;
    if (typeof m.total_cost_usd === 'number') {
      const total = m.total_cost_usd;
      const base = this.costBaseline ?? 0;
      costUsd = total >= base ? total - base : total;
      costUsd = Math.round(costUsd * 1e6) / 1e6;
      this.costBaseline = total;
    }
    let modelUsage: Record<string, ModelUsageTotals> | undefined;
    if (m.modelUsage && typeof m.modelUsage === 'object') {
      const tot = readModelUsage(m.modelUsage);
      modelUsage = modelUsageDelta(tot, this.modelBaseline);
      this.modelBaseline = tot;
    }
    const errorKind = isError ? classifyTurnError({ errorCode: this.turnErrorCode, rateLimited: this.turnRateLimited, sawAssistant: this.turnSawAssistant, errors }) : undefined;
    const errorCode = isError ? this.turnErrorCode : undefined;
    this.turnSawAssistant = false;
    this.turnErrorCode = undefined;
    this.turnRateLimited = false;
    let summary: string;
    if (isError) {
      const resText = typeof m.result === 'string' ? m.result : '';
      summary = errText || firstParagraph(resText) || subtype || 'error';
      if (isAuthError(summary)) summary = `${summary}\n${LOGIN_HINT}`;
    } else {
      summary = firstParagraph(typeof m.result === 'string' ? m.result : '') || firstParagraph(this.lastAssistantText);
    }
    // Review #1: more user turns are already queued in the CLI → the session keeps running.
    const continues = typeof m.queued_turn_count === 'number' && m.queued_turn_count > 0 && !isError;
    const lastMessageId = this.lastAssistantUuid;
    // M15 (R15-3): the turn ended with no plan emitted → the last lint-denied plan, with its lint
    if (!this.planEmitted.size) {
      const pending = this.lintGate.takePending();
      if (pending) {
        this.planEmitted.add(pending.plan);
        this.events.push({ type: 'plan', plan: pending.plan, lint: pending.lint });
      }
    }
    if (continues) {
      this.turn++;
      this.lastAssistantUuid = undefined;
      this.planEmitted.clear();
    } else this.phase = 'between';
    this.events.push({
      type: 'turn_end',
      summary,
      usage,
      costUsd,
      isError,
      lastMessageId,
      ...(continues ? { continues: true } : {}),
      ...(this.initModel ? { model: this.initModel } : {}),
      ...(errorKind ? { errorKind } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(modelUsage ? { modelUsage } : {}),
    });
    return false;
  }

  // ---------------------------------------------------------------- control

  async setMode(mode: AgentMode): Promise<void> {
    this.mode = mode;
    await this.q?.setPermissionMode?.(mode === 'plan' ? 'plan' : 'default');
  }

  async interrupt(): Promise<void> {
    if (this.closed) return;
    try {
      await this.q?.interrupt?.();
    } catch {
      /* not running */
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      await this.done;
      return;
    }
    this.closed = true;
    this.input.end();
    this.abort.abort();
    try {
      this.q?.close?.();
    } catch {
      /* already closed */
    }
    if (process.platform === 'win32') await killTree(this.childPid);
    await Promise.race([this.done, new Promise((r) => setTimeout(r, 5000))]);
    this.events.push({ type: 'exit' });
    this.events.end();
  }
}
