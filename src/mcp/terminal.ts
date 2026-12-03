// M10 terminal integration (m9-m10-contracts B1 as amended by R9-13, R9-15): terminal tokens and
// the tools a terminal Claude Code client gets over the HTTP endpoint `/mcp`.
//
// Tokens are project-bound by default (a user-scope token is an explicit opt-in), stored as
// sha256, shown once, revocable. Each token is rate limited (30 calls/min, 10 creates/hour).
// Terminal-created requests are `intake`, `created_by: agent`, `created_via: terminal` (+ the token
// label) and are never auto-clarified; terminal todos under a parent are `created_via: todo` tasks
// (they always plan first). wait_todo / message_todo work only on items the same token created.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Store, TerminalTokenRow } from '../db/store.js';
import type { ProjectRegistry } from '../core/registry.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import { RepoStateError, ServiceError, type ProjectService } from '../core/project-service.js';
import { ModelError } from '../model/errors.js';
import { oneLine } from '../model/proposal.js';
import { getSection } from '../model/markdown.js';
import type { SpecboardTool } from '../agent/types.js';

export const TOKEN_PREFIX = 'sbt_';
export const CALLS_PER_MINUTE = 30;
export const CREATES_PER_HOUR = 10;

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** The identity a terminal token maps to (identity is always derived from the token). */
export interface TerminalIdentity {
  tokenId: number;
  label: string;
  /** null = user-scope token (may name any registered project) */
  projectId: string | null;
}

export class TerminalTokens {
  private calls = new Map<number, number[]>();
  private creates = new Map<number, number[]>();

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  /** Mint a token (shown once); only its sha256 is stored. */
  mint(label: string, projectId: string | null): { token: string; row: TerminalTokenRow } {
    const clean = oneLine(label).slice(0, 60);
    if (!clean) throw new ServiceError('A token needs a label.', 'invalid', 400);
    const token = TOKEN_PREFIX + randomBytes(32).toString('hex');
    const row = this.store.addTerminalToken({ label: clean, hash: hashToken(token), projectId });
    return { token, row };
  }

  /** Resolve a bearer token (constant-time hash comparison); null when unknown or revoked. */
  verify(token: string): TerminalIdentity | null {
    if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
    const h = hashToken(token);
    const row = this.store.terminalTokenByHash(h);
    if (!row || row.revokedAt) return null;
    const a = Buffer.from(row.hash, 'hex');
    const b = Buffer.from(h, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    this.store.touchTerminalToken(row.id);
    return { tokenId: row.id, label: row.label, projectId: row.projectId };
  }

  private hit(map: Map<number, number[]>, id: number, windowMs: number, max: number): boolean {
    const t = this.now();
    const list = (map.get(id) ?? []).filter((x) => t - x < windowMs);
    if (list.length >= max) {
      map.set(id, list);
      return false;
    }
    list.push(t);
    map.set(id, list);
    return true;
  }

  /** R9-13: 30 calls per minute per token. */
  allowCall(tokenId: number): boolean {
    return this.hit(this.calls, tokenId, 60_000, CALLS_PER_MINUTE);
  }

  /** R9-13: 10 creates per hour per token. */
  allowCreate(tokenId: number): boolean {
    return this.hit(this.creates, tokenId, 3_600_000, CREATES_PER_HOUR);
  }
}

/**
 * R9-13 / verified `claude mcp add` syntax (Claude Code docs, mcp.md): options first, then name and
 * URL; `--scope local` stores the server for the current project folder only.
 */
export function claudeMcpAddCommand(port: number, token: string, scope: 'local' | 'user'): string {
  return `claude mcp add --transport http --scope ${scope} specboard http://127.0.0.1:${port}/mcp --header "Authorization: Bearer ${token}"`;
}

/** R9-15: wait_todo long-poll = min(50 s, MCP tool timeout − 5 s). */
export function waitLimitMs(env: NodeJS.ProcessEnv = process.env): number {
  const t = Number(env.MCP_TOOL_TIMEOUT);
  const tool = Number.isFinite(t) && t > 0 ? t : Infinity;
  return Math.max(1000, Math.min(50_000, tool - 5000));
}

export interface TerminalDeps {
  registry: ProjectRegistry;
  store: Store;
  orchestrator: Orchestrator;
  tokens: TerminalTokens;
  /** test hook: the wait_todo limit (default waitLimitMs()) */
  waitMs?: number;
  /** test hook: poll interval of wait_todo (default 250 ms) */
  pollMs?: number;
}

class TermError extends Error {}

interface TermTool {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  run(deps: TerminalDeps, who: TerminalIdentity, args: Record<string, unknown>): Promise<string> | string;
}

const projectArg = z.string().optional().describe('project id (see list_projects); optional for a project-bound token');

function projectFor(deps: TerminalDeps, who: TerminalIdentity, project: unknown): ProjectService {
  const asked = typeof project === 'string' && project.trim() ? project.trim() : null;
  if (who.projectId) {
    if (asked && asked !== who.projectId) throw new TermError(`This token is bound to project ${who.projectId}.`);
    return deps.registry.get(who.projectId);
  }
  if (!asked) throw new TermError('Name the project (see list_projects).');
  return deps.registry.get(asked);
}

function createAllowed(deps: TerminalDeps, who: TerminalIdentity): void {
  if (!deps.tokens.allowCreate(who.tokenId)) throw new TermError(`Rate limit: at most ${CREATES_PER_HOUR} requests/todos per hour per token.`);
}

function ownItem(deps: TerminalDeps, who: TerminalIdentity, svc: ProjectService, id: string): string {
  const eid = id.trim();
  if (!/^(REQ|TASK)-\d+$/.test(eid)) throw new TermError(`"${eid}" is not a REQ- or TASK- id.`);
  if (!deps.store.terminalOwns(who.tokenId, svc.id, eid)) throw new TermError(`${eid} was not created by this terminal token; you can only wait for or message your own items.`);
  return eid;
}

/** A short report of a request or task for the terminal. */
function report(deps: TerminalDeps, svc: ProjectService, eid: string): string {
  const flags = deps.store.openNeedsYou(svc.id).filter((n) => n.entityId === eid);
  const line = deps.store.statusLines(svc.id).get(eid);
  const lines: string[] = [];
  if (eid.startsWith('REQ-')) {
    const r = svc.getRequest(eid).frontmatter;
    lines.push(`${r.id} [${r.status}] ${r.title}`, `tasks: ${r.tasks.join(', ') || 'none'}`);
  } else {
    const t = svc.getTask(eid);
    lines.push(`${t.frontmatter.id} [${t.frontmatter.status}] ${t.frontmatter.title}`);
    if (t.frontmatter.branch) lines.push(`branch: ${t.frontmatter.branch}`);
    const sum = getSection(t.sections, 'Completion summary')?.trim();
    if (sum) lines.push(`summary: ${sum.slice(0, 2000)}`);
  }
  if (line) lines.push(`status: ${line}`);
  for (const f of flags) lines.push(`needs the user: ${f.reason}${f.detail ? ` — ${f.detail}` : ''}`);
  return lines.join('\n');
}

function settled(deps: TerminalDeps, svc: ProjectService, eid: string): boolean {
  const busy = deps.orchestrator.entityBusy(svc.id, eid);
  if (!busy) return true;
  return deps.store.openNeedsYou(svc.id).some((n) => n.entityId === eid);
}

const TOOLS: TermTool[] = [
  {
    name: 'list_projects',
    description: 'List the Specboard projects this token can use.',
    shape: {},
    run: (deps, who) => {
      const rows = deps.registry.list().filter((p) => !who.projectId || p.id === who.projectId);
      return rows.length ? rows.map((p) => `${p.id} — ${p.name} (${p.rootPath})`).join('\n') : 'No projects.';
    },
  },
  {
    name: 'create_request',
    description: 'File a new request on the Specboard board (it waits in Intake for the user).',
    shape: { project: projectArg, text: z.string().min(1).max(20_000) },
    run: (deps, who, a) => {
      const svc = projectFor(deps, who, a.project);
      createAllowed(deps, who);
      const doc = svc.createRequest('agent', { text: String(a.text), terminalLabel: who.label });
      deps.store.addTerminalItem(who.tokenId, svc.id, doc.frontmatter.id);
      return `Filed ${doc.frontmatter.id} in ${svc.id}. It waits in Intake for the user.`;
    },
  },
  {
    name: 'create_todo',
    description: 'File follow-up work. Without parent: a new request. With parent (an active request, or a task of one): a task that always plans first.',
    shape: { project: projectArg, title: z.string().min(1).max(200), description: z.string().max(20_000), parent: z.string().optional() },
    run: (deps, who, a) => {
      const svc = projectFor(deps, who, a.project);
      createAllowed(deps, who);
      const title = oneLine(String(a.title));
      const description = String(a.description ?? '').trim();
      const parent = typeof a.parent === 'string' && a.parent.trim() ? a.parent.trim() : null;
      let id: string;
      if (!parent) {
        id = svc.createRequest('agent', { title, text: description ? `${title}\n\n${description}` : title, terminalLabel: who.label }).frontmatter.id;
      } else {
        let rid: string;
        if (/^REQ-\d+$/.test(parent)) rid = svc.getRequest(parent).frontmatter.id;
        else if (/^TASK-\d+$/.test(parent)) rid = svc.getTask(parent).frontmatter.parent;
        else throw new TermError(`parent must be a REQ- or TASK- id, not "${parent}".`);
        const st = svc.getRequest(rid).frontmatter.status;
        if (st !== 'active') throw new TermError(`${rid} is ${st}; todos can only go under an active request. File it without a parent to make a new request.`);
        id = svc.createTask('agent', { request: rid, title, description, createdVia: 'todo', plan_first: true, lead: false }).frontmatter.id;
      }
      deps.store.addTerminalItem(who.tokenId, svc.id, id);
      return `Filed ${id} in ${svc.id}.`;
    },
  },
  {
    name: 'list_todos',
    description: 'List the board: requests and tasks (optionally filtered by status and/or request id).',
    shape: { project: projectArg, status: z.string().optional(), request: z.string().optional() },
    run: (deps, who, a) => {
      const svc = projectFor(deps, who, a.project);
      const st = typeof a.status === 'string' ? a.status : undefined;
      const rq = typeof a.request === 'string' ? a.request : undefined;
      const reqs = svc.repo.listRequests().filter((r) => (!rq || r.frontmatter.id === rq) && (!st || r.frontmatter.status === st));
      const tasks = svc.repo.listTasks().filter((t) => t.frontmatter.status !== 'draft' && (!rq || t.frontmatter.parent === rq) && (!st || t.frontmatter.status === st));
      return [
        `Requests (${reqs.length}):`,
        ...reqs.map((r) => `${r.frontmatter.id} [${r.frontmatter.status}] ${r.frontmatter.title}`),
        `Tasks (${tasks.length}):`,
        ...tasks.map((t) => `${t.frontmatter.id} [${t.frontmatter.status}] (${t.frontmatter.parent}) ${t.frontmatter.title}`),
      ].join('\n');
    },
  },
  {
    name: 'get_todo',
    description: 'Read one request or task.',
    shape: { project: projectArg, id: z.string().min(1) },
    run: (deps, who, a) => {
      const svc = projectFor(deps, who, a.project);
      const id = String(a.id).trim();
      if (!/^(REQ|TASK)-\d+$/.test(id)) throw new TermError(`"${id}" is not a REQ- or TASK- id.`);
      const doc = id.startsWith('REQ-') ? svc.getRequest(id) : svc.getTask(id);
      return [report(deps, svc, id), ...doc.sections.filter((s) => s.content.trim()).map((s) => `## ${s.heading}\n${s.content.slice(0, 4000)}`)].join('\n\n');
    },
  },
  {
    name: 'wait_todo',
    description:
      'Wait (up to ~50 s) until one of your items stops working or needs the user, then report it. If it is still running when the wait ends, call wait_todo again.',
    shape: { project: projectArg, id: z.string().min(1) },
    run: async (deps, who, a) => {
      const svc = projectFor(deps, who, a.project);
      const id = ownItem(deps, who, svc, String(a.id));
      const limit = deps.waitMs ?? waitLimitMs();
      const t0 = Date.now();
      while (!settled(deps, svc, id)) {
        if (Date.now() - t0 >= limit) return `Still running.\n${report(deps, svc, id)}\nCall wait_todo again to keep waiting.`;
        await new Promise((r) => setTimeout(r, deps.pollMs ?? 250));
      }
      return report(deps, svc, id);
    },
  },
  {
    name: 'message_todo',
    description: 'Send a message to one of your items (a running task gets it now; a finished one in review starts another turn).',
    shape: { project: projectArg, id: z.string().min(1), text: z.string().min(1).max(20_000) },
    run: async (deps, who, a) => {
      const svc = projectFor(deps, who, a.project);
      const id = ownItem(deps, who, svc, String(a.id));
      const d = await deps.orchestrator.sendMessage(svc.id, id, `From terminal (${who.label}): ${String(a.text).trim()}`);
      return d === 'delivered' ? `Delivered to ${id}.` : `Queued for ${id}; it gets the message with its next turn.`;
    },
  },
];

function errorText(e: unknown): string {
  if (e instanceof TermError || e instanceof ServiceError || e instanceof RepoStateError || e instanceof ModelError) return e.message;
  if (e instanceof z.ZodError) return e.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ');
  return `Specboard could not run the tool: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`;
}

/** The terminal toolset of one identity (handlers never throw; refusals are tool errors). */
export function terminalToolset(deps: TerminalDeps, who: TerminalIdentity): SpecboardTool[] {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.shape as Record<string, unknown>,
    handler: async (args: unknown) => {
      try {
        const parsed = z.object(t.shape).safeParse(args ?? {});
        if (!parsed.success) return { text: `Invalid arguments: ${errorText(parsed.error)}`, isError: true };
        return { text: await t.run(deps, who, parsed.data as Record<string, unknown>) };
      } catch (e) {
        return { text: errorText(e), isError: true };
      }
    },
  }));
}

export const TERMINAL_TOOL_NAMES = TOOLS.map((t) => t.name);
export const TERMINAL_SHAPES: Record<string, z.ZodRawShape> = Object.fromEntries(TOOLS.map((t) => [t.name, t.shape]));
