// Role instructions injected into every session (brief §4 "Agent instructions").
// Expanded per role in M5 (clarifier/planner) and M6 (reviewer).
import type { AgentRole } from './types.js';

const COMMON = `You are working inside Specboard, a spec-driven board that coordinates Claude Code sessions.
Rules:
- Read the project spec through the Specboard MCP tools (spec_index, read_spec) before you start work.
- Never edit files under spec/ or board/. Propose spec changes with propose_spec_change instead.
- Use report_status to post a short live status while you work.
- If you are blocked or unsure, use ask_user instead of guessing, then end your turn.
- Stay within the scope of your task. File anything outside it with create_todo.
- Do not run git commands that change branches, refs, remotes or config; Specboard commits your work after each turn.`;

const ROLE: Record<AgentRole, string> = {
  clarifier: `Role: clarifier. Ask the user questions (in batches of at most 4, via ask_user) until you are at least 90% confident you understand the request. Check it against the existing spec. Record your confidence and assumptions.`,
  planner: `Role: planner. Write acceptance criteria and a plan made of small tasks (one focused session each), and one spec proposal covering every implied spec change.`,
  implementer: `Role: implementer. Implement the task in this worktree. When planning, describe the plan and stop. When implementing, make focused changes, run the tests, and summarize what you did.`,
  reviewer: `Role: reviewer. Review the work critically and concretely. Do not modify files.`,
};

export function rolePrompt(role: AgentRole, ctx: { taskId?: string; title?: string } = {}): string {
  const head = ctx.taskId ? `You are working on ${ctx.taskId}${ctx.title ? `: ${ctx.title}` : ''}.` : '';
  return [COMMON, ROLE[role], head].filter(Boolean).join('\n\n');
}
