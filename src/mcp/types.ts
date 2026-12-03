// MCP caller identity (R5-7, R5-15): tools are bound to a caller in a closure, never to arguments.
import type { AgentRole } from '../agent/types.js';

/** A board agent session (clarifier, planner, implementer, reviewer) — in-process toolset. */
export interface SessionCaller {
  kind: 'session';
  projectId: string;
  /** Specboard session row id */
  sessionId: string;
  /** the entity the session works on (REQ- for clarifier/planner, TASK- for implementer/reviewer) */
  entityId: string;
  role: AgentRole;
  /** the task of a task session, else null */
  taskId: string | null;
  /** the request the entity belongs to (the entity itself for REQ- sessions) */
  requestId: string;
  /** the request round the session belongs to (R5-4) */
  round: number;
  /** the session's working directory (planning proposals record its HEAD as base_commit) */
  cwd?: string;
}

/** A terminal Claude Code client (M7/M10): a limited tool set, no entity. */
export interface TerminalCaller {
  kind: 'terminal';
  projectId: string;
}

export type McpCaller = SessionCaller | TerminalCaller;

/** Who may call a tool: a session role, or a terminal client. */
export type ToolAudience = AgentRole | 'terminal';
