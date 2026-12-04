// AgentRunner interface (architecture.md "AgentRunner"). Fixed in M2; ClaudeAgentRunner in M4.

export type AgentRole = 'clarifier' | 'planner' | 'implementer' | 'reviewer' | 'verifier';
export type AgentMode = 'plan' | 'edit';

/**
 * One Specboard tool exposed to a session (m5-contracts §7, R5-7/R5-9). The runner serves the
 * toolset as an in-process MCP server named `specboard` (tools appear as `mcp__specboard__<name>`).
 * `inputSchema` is a Zod raw shape (e.g. `{ text: z.string() }`): that is what the installed SDK's
 * `tool()` / `createSdkMcpServer()` accept (see docs/design/m4-sdk-notes.md).
 */
export interface SpecboardTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any) => Promise<{ text: string; isError?: boolean }>;
}
export type SpecboardToolset = SpecboardTool[];

export interface StartSessionOptions {
  role: AgentRole;
  /** worktree (never the user's checkout) */
  cwd: string;
  /** the user's checkout — the runner denies writes there */
  projectRoot: string;
  /** first user message */
  prompt: string;
  /** role instructions */
  appendSystemPrompt: string;
  mode: AgentMode;
  model?: string | null;
  /** M12 (§0, R12-5): a request plan review (policy context: request). M14: the model is resolved by the orchestrator */
  planReview?: boolean;
  resumeSessionId?: string;
  /** undo rewind (R4-8): SDK `resumeSessionAt` */
  resumeAtMessageId?: string;
  /** undo rewind (R4-8): SDK `resumeDropsTurn` (prompt uuid of the turn being discarded) */
  resumeDropsTurn?: string;
  /** M10 (R9-1, R9-14): resume into a new session id (SDK `forkSession`) */
  forkSession?: boolean;
  /**
   * M10 (R9-1): a read-only role may run with cwd inside the user's checkout (Continue of an
   * outside session). Never honoured for the implementer.
   */
  readOnlyInPlace?: boolean;
  /** M14 (R14-8): the verifier's Bash allowlist (the resolved verify commands, as command lines) */
  verifyCommands?: string[];
  /**
   * M15 (§3, R15-3): lint task plans at ExitPlanMode (structured plans on, plan mode, not a lead):
   * a plan missing template parts is denied at most twice per launch, then accepted with `lint`.
   */
  planLint?: boolean;
  /** Specboard tools served in-process as the `specboard` MCP server (M5) */
  tools?: SpecboardToolset;
  env?: Record<string, string>;
  /** R4-1: the session's plans directory (SDK settings.plansDirectory); writes allowed there in plan mode */
  planDir?: string;
  /** DB message id of the first prompt (its uuid lets the SDK echo delivery) */
  promptMessageId?: number;
  /**
   * Cost already recorded for the resumed Claude session. A resumed SDK process continues the
   * cumulative `total_cost_usd` from its transcript, so the first per-turn delta subtracts this.
   */
  priorCostUsd?: number;
  /** M14 (R14-10): per-model usage already recorded for the resumed Claude session (baselines) */
  priorModelUsage?: Record<string, { costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type AgentEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string; messageId?: string }
  | { type: 'tool'; name: string; input: unknown; messageId?: string }
  /** `images`: base64 images the tool returned (e.g. a browser screenshot), shown in the conversation */
  | { type: 'tool_result'; name: string; ok: boolean; summary?: string; images?: { mime: string; data: string }[] }
  /** M15 (R15-3): `lint` lists what the plan lacks from the template (accepted after two denials) */
  | { type: 'plan'; plan: string; lint?: string[] }
  | { type: 'user_delivered'; text: string; messageId?: number }
  | {
      type: 'turn_end';
      summary: string;
      usage: Usage;
      costUsd: number | null;
      isError: boolean;
      lastMessageId?: string;
      /** review #1: the SDK runs another queued user turn right away (result.queued_turn_count > 0) */
      continues?: boolean;
      /** M14 (R14-10): the model the SDK reported in its init message for this process */
      model?: string;
      /** M14 (R14-5): on isError, whether the failure was the agent's or infrastructure's */
      errorKind?: 'agent' | 'infra';
      /** M14 (R14-5): the structured SDK error code of a failed turn, when one was reported */
      errorCode?: string;
      /** M14 (R14-10): per-model usage of this turn (deltas against per-model baselines) */
      modelUsage?: Record<string, { costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }>;
    }
  | { type: 'rate_limit'; info: unknown }
  | { type: 'error'; message: string }
  /** the resume target could not be loaded (non-resumable, or a rewind the CLI refused) — §5, R4-8 */
  | { type: 'resume_failed'; message: string; rewindRejected: boolean }
  | { type: 'exit' };

export interface SendOptions {
  /** DB message id; the runner maps it to the pushed SDK message uuid (R4-6) */
  messageId?: number;
  /**
   * The orchestrator's D-30 continuation: push now even between a result and the release
   * (R4-6), starting the next turn of the same session.
   */
  continueTurn?: boolean;
}

export interface AgentSessionHandle {
  readonly events: AsyncIterable<AgentEvent>;
  /**
   * true when a 'queued' answer from send() means the runner holds the message and delivers it
   * itself after the turn; false/absent: 'queued' means not delivered — the orchestrator's D-30
   * path delivers it at turn end (R4-6).
   */
  readonly holdsQueued?: boolean;
  /** Deliver a user message: 'delivered' if it reaches the current turn, 'queued' if it waits. */
  send(text: string, opts?: SendOptions): Promise<'delivered' | 'queued'>;
  setMode(mode: AgentMode): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export interface AgentRunner {
  readonly name: string;
  start(opts: StartSessionOptions): AgentSessionHandle;
  /**
   * M10 review #2: fork a stored Claude session into a new session id (looked up in `dir`).
   * Absent: the orchestrator passes `forkSession: true` on every launch until a new id appears.
   */
  fork?(sessionId: string, dir: string): Promise<string>;
}

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** Map a DB message id to a stable SDK message uuid (R4-6). */
export function messageUuid(id: number): string {
  return `5b0a2d00-0000-4000-8000-${id.toString(16).padStart(12, '0').slice(-12)}`;
}

/** Inverse of messageUuid (null for uuids Specboard did not mint). */
export function messageIdFromUuid(uuid: string): number | null {
  const m = /^5b0a2d00-0000-4000-8000-([0-9a-f]{12})$/i.exec(uuid);
  return m ? parseInt(m[1]!, 16) : null;
}

/** Minimal async queue used by runners to expose `events`. */
export class EventChannel<T> implements AsyncIterable<T> {
  private buf: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(v: T): void {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false });
    else this.buf.push(v);
  }

  end(): void {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.buf.length) return Promise.resolve({ value: this.buf.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((res) => this.waiters.push(res));
      },
    };
  }
}
