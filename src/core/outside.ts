// M10 outside sessions (m9-m10-contracts B2 as amended by R9-1, R9-14): Claude Code sessions the
// user ran in a registered project's folder, discovered through the Agent SDK's session APIs
// (`listSessions({dir})`, `getSessionMessages(id, {dir})` — verified in sdk.d.ts, see
// docs/design/m10-mcp-notes.md). Transcript text is never persisted; reads are cached in memory
// by (sessionId, lastModified, size).
//
// Continue: the session is resumed read-only (clarifier policy, no tools that write) in its
// folder as an adopted session `OUT-<uuid8>`. Continue as task: a task (`created_via: adopted`)
// whose first launch resumes the session with `forkSession: true` in the task's worktree.
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Store, SessionRow } from '../db/store.js';
import type { ProjectRegistry } from './registry.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import { ServiceError } from './project-service.js';
import { oneLine } from '../model/proposal.js';

/** What the board needs from an SDK session listing (SDKSessionInfo subset). */
export interface SessionInfoLike {
  sessionId: string;
  summary: string;
  lastModified: number;
  fileSize?: number;
  customTitle?: string;
  firstPrompt?: string;
  gitBranch?: string;
  cwd?: string;
}

/** SDK SessionMessage subset. */
export interface SessionMessageLike {
  type: 'user' | 'assistant' | 'system';
  uuid: string;
  message: unknown;
}

export interface SessionSource {
  list(dir: string): Promise<SessionInfoLike[]>;
  messages(sessionId: string, dir: string): Promise<SessionMessageLike[]>;
}

/** The real source: the Agent SDK's session functions (R9-14: `dir` is always passed). */
export const sdkSessionSource: SessionSource = {
  async list(dir) {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    return (await sdk.listSessions({ dir, includeWorktrees: true, includeProgrammatic: false, limit: 200 })) as SessionInfoLike[];
  },
  async messages(sessionId, dir) {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    return (await sdk.getSessionMessages(sessionId, { dir })) as SessionMessageLike[];
  },
};

export interface OutsideUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface OutsideView {
  id: string;
  title: string;
  firstPrompt: string | null;
  lastActivity: string;
  cwd: string | null;
  branch: string | null;
  /** what it is doing: the last assistant text or tool call (untrusted text) */
  doing: string | null;
  usage: OutsideUsage | null;
  /** R9-14: last modified more than 2 minutes ago (Continue needs a fork otherwise) */
  idle: boolean;
}

export interface AdoptedView {
  entityId: string;
  title: string;
  cwd: string;
  status: SessionRow['status'];
  running: boolean;
  queued: boolean;
  sourceSessionId: string | null;
  updated: string;
  forked: boolean;
}

export const OUTSIDE_DAYS = 7;
export const OUTSIDE_MAX = 20;
export const IDLE_MS = 2 * 60_000;

const norm = (p: string) => {
  const r = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
const under = (p: string, dir: string) => p === dir || p.startsWith(dir + '/');

/** Last assistant text / tool call and the usage (deduped by message id, R9-14). */
export function summarizeMessages(ms: readonly SessionMessageLike[]): { doing: string | null; usage: OutsideUsage | null } {
  const seen = new Set<string>();
  const usage: OutsideUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let any = false;
  let doing: string | null = null;
  for (const m of ms) {
    if (m.type !== 'assistant') continue;
    const msg = (m.message ?? {}) as { id?: string; usage?: Record<string, unknown>; content?: unknown };
    const id = msg.id ?? m.uuid;
    if (msg.usage && !seen.has(id)) {
      seen.add(id);
      any = true;
      const u = msg.usage;
      const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0);
      usage.inputTokens += n('input_tokens');
      usage.outputTokens += n('output_tokens');
      usage.cacheReadTokens += n('cache_read_input_tokens');
      usage.cacheWriteTokens += n('cache_creation_input_tokens');
    }
    const blocks = Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : [];
    for (const b of blocks) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) doing = oneLine(b.text).slice(0, 200);
      else if (b.type === 'tool_use' && typeof b.name === 'string') {
        const i = (b.input ?? {}) as Record<string, unknown>;
        const target = String(i.file_path ?? i.path ?? i.command ?? i.pattern ?? '');
        doing = `${b.name}${target ? ` ${oneLine(target).slice(0, 120)}` : ''}`;
      }
    }
  }
  return { doing, usage: any ? usage : null };
}

export class OutsideSessions {
  private cache = new Map<string, { key: string; doing: string | null; usage: OutsideUsage | null }>();
  /** review #13: a session being continued (find + create run as one unit per session id) */
  private inFlight = new Set<string>();

  private async guarded<T>(projectId: string, sessionId: string, fn: () => Promise<T>): Promise<T> {
    const k = `\u0000`;
    if (this.inFlight.has(k)) throw new ServiceError(`Session  is already being continued.`, 'busy', 409);
    this.inFlight.add(k);
    try {
      return await fn();
    } finally {
      this.inFlight.delete(k);
    }
  }

  constructor(
    private readonly o: {
      registry: ProjectRegistry;
      store: Store;
      orchestrator: Orchestrator;
      home: string;
      source?: SessionSource;
      now?: () => number;
    },
  ) {}

  private get source(): SessionSource {
    return this.o.source ?? sdkSessionSource;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** B2: recent outside sessions of a project (last 7 days, max 20), Specboard's own excluded. */
  async list(projectId: string): Promise<OutsideView[]> {
    const svc = this.o.registry.get(projectId);
    let infos: SessionInfoLike[];
    try {
      infos = await this.source.list(svc.root);
    } catch {
      return [];
    }
    const known = this.o.store.knownClaudeSessionIds(projectId);
    const ours = norm(path.join(this.o.home, 'worktrees'));
    const cutoff = this.now() - OUTSIDE_DAYS * 86_400_000;
    const rows = infos
      .filter((s) => s && typeof s.sessionId === 'string' && !known.has(s.sessionId) && s.lastModified >= cutoff && !(s.cwd && under(norm(s.cwd), ours)))
      .sort((a, b) => b.lastModified - a.lastModified)
      .slice(0, OUTSIDE_MAX);
    const out: OutsideView[] = [];
    for (const s of rows) {
      const key = `${s.sessionId}:${s.lastModified}:${s.fileSize ?? ''}`;
      let c = this.cache.get(s.sessionId);
      if (!c || c.key !== key) {
        let ms: SessionMessageLike[] = [];
        try {
          ms = await this.source.messages(s.sessionId, svc.root);
        } catch {
          ms = [];
        }
        c = { key, ...summarizeMessages(ms) };
        this.cache.set(s.sessionId, c);
      }
      out.push({
        id: s.sessionId,
        title: oneLine(s.customTitle || s.summary || s.firstPrompt || s.sessionId).slice(0, 140),
        firstPrompt: s.firstPrompt ? oneLine(s.firstPrompt).slice(0, 300) : null,
        lastActivity: new Date(s.lastModified).toISOString(),
        cwd: s.cwd ?? null,
        branch: s.gitBranch ?? null,
        doing: c.doing,
        usage: c.usage,
        idle: this.now() - s.lastModified > IDLE_MS,
      });
    }
    return out;
  }

  private async find(projectId: string, sessionId: string): Promise<OutsideView> {
    const s = (await this.list(projectId)).find((x) => x.id === sessionId);
    if (!s) throw new ServiceError(`Session ${sessionId} is not a recent outside session of this project.`, 'not_found', 404);
    return s;
  }

  /**
   * R9-1 / R9-14: Continue — resume the session read-only in its folder. Only idle sessions, or
   * with `fork: true` after the UI warned that the session is still active.
   */
  async continue(projectId: string, sessionId: string, input: { text: string; fork?: boolean }): Promise<{ entityId: string; forked: boolean }> {
    const text = input.text?.trim();
    if (!text) throw new ServiceError('Type what you want to say to the session.', 'invalid', 400);
    return this.guarded(projectId, sessionId, () => this.continueUnit(projectId, sessionId, text, input.fork === true));
  }

  private async continueUnit(projectId: string, sessionId: string, text: string, forkAsked: boolean): Promise<{ entityId: string; forked: boolean }> {
    const svc = this.o.registry.get(projectId);
    const s = await this.find(projectId, sessionId);
    if (!s.idle && !forkAsked) {
      throw new ServiceError('This session was active in the last 2 minutes (it may still be running in your terminal). Continue it as a fork, or wait until it is idle.', 'session_active', 409);
    }
    const forked = !s.idle;
    const entityId = `OUT-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const cwd = s.cwd ?? svc.root;
    const row = this.o.store.createSession({ projectId, entityId, requestId: null, role: 'clarifier', cwd, mode: 'edit', origin: 'adopted', claudeSessionId: s.id });
    this.o.store.updateSession(row.id, { status: 'idle' });
    this.o.store.setSessionMeta(row.id, { title: s.title, fork: forked });
    svc.appendMessage({
      entityId,
      role: 'system',
      kind: 'status',
      content: { text: `Continued "${s.title}" from outside the board${forked ? ' as a fork' : ''}. It runs read-only in ${cwd.replace(/\\/g, '/')} (your checkout): it can read and answer but not change files.` },
    });
    svc.appendMessage({ entityId, role: 'user', kind: 'text', content: { text }, delivery: 'queued' });
    this.o.orchestrator.enqueue(projectId, entityId, 'clarifier', 'resume');
    return { entityId, forked };
  }

  /** R9-1: Continue as task — a task with a worktree whose first launch forks the session there. */
  async continueAsTask(projectId: string, sessionId: string, input: { text: string; title?: string; request?: string | null }): Promise<{ taskId: string; requestId: string }> {
    return this.guarded(projectId, sessionId, () => this.continueAsTaskUnit(projectId, sessionId, input));
  }

  private async continueAsTaskUnit(projectId: string, sessionId: string, input: { text: string; title?: string; request?: string | null }): Promise<{ taskId: string; requestId: string }> {
    const svc = this.o.registry.get(projectId);
    const s = await this.find(projectId, sessionId);
    const text = input.text?.trim() || 'Continue the work from this conversation.';
    const title = oneLine(input.title?.trim() || s.title).slice(0, 100) || 'Continued session';
    let rid = input.request?.trim() || null;
    if (rid) {
      const st = svc.getRequest(rid).frontmatter.status;
      if (st !== 'active') throw new ServiceError(`${rid} is ${st}; pick an active request or a new one.`, 'request_not_active');
    } else {
      rid = svc.createRequest('user', { text: `${title}\n\nContinued from an outside Claude Code session (${s.id}).` }).frontmatter.id;
      const act = svc.requestEvent('user', rid, { type: 'activate_direct', reason: 'Continued from an outside Claude Code session' });
      if (!act.ok) throw new ServiceError(act.reason, act.code);
    }
    const task = svc.createTask('user', {
      request: rid,
      title,
      description: `Continued from an outside Claude Code session (${s.id}${s.cwd ? ` in ${s.cwd.replace(/\\/g, '/')}` : ''}).\n\n${text}`,
      createdVia: 'adopted',
      plan_first: false,
      lead: false,
    });
    const tid = task.frontmatter.id;
    this.o.store.adoptTask(projectId, tid, s.id, s.cwd);
    svc.appendMessage({ entityId: tid, role: 'user', kind: 'text', content: { text }, delivery: 'queued' });
    const r = svc.taskEvent('user', tid, { type: 'start' });
    if (r.ok) this.o.orchestrator.enqueue(projectId, tid, 'implementer', 'start');
    return { taskId: tid, requestId: rid };
  }

  /** Sessions continued from the board (one entry per OUT- entity, newest first). */
  adopted(projectId: string): AdoptedView[] {
    const rows = this.o.store.adoptedSessions(projectId);
    const by = new Map<string, SessionRow[]>();
    for (const r of rows) if (r.entityId) by.set(r.entityId, [...(by.get(r.entityId) ?? []), r]);
    const out: AdoptedView[] = [];
    for (const [eid, list] of by) {
      const latest = list[0]!;
      const first = list[list.length - 1]!;
      const meta = this.o.store.sessionMeta(first.id);
      const q = this.o.store.queue().some((x) => x.projectId === projectId && x.entityId === eid);
      out.push({
        entityId: eid,
        title: meta.title ?? eid,
        cwd: latest.cwd,
        status: latest.status,
        running: latest.status === 'running' || latest.status === 'starting',
        queued: q,
        sourceSessionId: first.claudeSessionId,
        updated: latest.updatedAt,
        forked: meta.fork,
      });
    }
    return out.sort((a, b) => (a.updated < b.updated ? 1 : -1));
  }
}
