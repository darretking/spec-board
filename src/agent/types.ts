// AgentRunner interface (architecture.md "AgentRunner"). Fixed in M2; ClaudeAgentRunner in M4.

export type AgentRole = 'clarifier' | 'planner' | 'implementer' | 'reviewer';
export type AgentMode = 'plan' | 'edit';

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
  model?: string;
  resumeSessionId?: string;
  resumeAtMessageId?: string;
  mcp?: { url: string; token: string };
  env?: Record<string, string>;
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
  | { type: 'tool_result'; name: string; ok: boolean; summary?: string }
  | { type: 'plan'; plan: string }
  | { type: 'user_delivered'; text: string }
  | { type: 'turn_end'; summary: string; usage: Usage; costUsd: number | null; isError: boolean; lastMessageId?: string }
  | { type: 'rate_limit'; info: unknown }
  | { type: 'error'; message: string }
  | { type: 'exit' };

export interface AgentSessionHandle {
  readonly events: AsyncIterable<AgentEvent>;
  /** Deliver a user message: 'delivered' if it reaches the current turn, 'queued' if it waits. */
  send(text: string): Promise<'delivered' | 'queued'>;
  setMode(mode: AgentMode): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export interface AgentRunner {
  readonly name: string;
  start(opts: StartSessionOptions): AgentSessionHandle;
}

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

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
