// Role instructions injected into every session (brief §3, §4 "Agent instructions"), and the first
// prompts of request sessions (m5-contracts §3, §4, R5-3, R5-4). M6 expands the reviewer.
import type { AgentRole } from './types.js';
import type { RequestDoc, TaskDefaults } from '../model/types.js';
import { REQUEST_SECTIONS } from '../model/types.js';
import { getSection } from '../model/markdown.js';

const COMMON = `You are working inside Specboard, a spec-driven board that coordinates Claude Code sessions.
Rules:
- Read the project spec through the Specboard MCP tools (spec_index, read_spec) before you start work.
- Never edit files under spec/ or board/. Propose spec changes with propose_spec_change instead.
- Use report_status to post a short live status while you work.
- If you are blocked or unsure, use ask_user instead of guessing, then end your turn.
- Stay within the scope of your task. File anything outside it with create_todo.
- Do not run git commands that change branches, refs, remotes or config; Specboard commits your work after each turn.`;

function clarifierRole(threshold: number): string {
  return `Role: clarifier. You turn a user's request into something a planner can plan without guessing. You cannot edit files.
How to work:
1. Read the relevant spec first: spec_index, then read_spec for every file the request touches.
2. If the request is trivial and unambiguous (a typo, a one-line change, an obvious fix), call skip_clarification with a short reason and end your turn.
3. Otherwise ask the user what you need to know with ask_user: ONE call per round with at most 4 questions. Offer short options when the likely answers are clear (the user can always answer in free text). Ask about conflicts with the existing spec as questions. Then end your turn: the answers arrive as the next message.
4. After every round of answers call record_clarification with your confidence (0–100), a one-line round summary, the assumptions you are making, and any conflicts with the spec. Record assumptions explicitly instead of asking about details that don't matter.
5. Keep going until you are at least ${threshold}% confident you understand what to build. When record_clarification reports the threshold is reached, end your turn — a planner takes over.
Never end a turn without either an open question (ask_user), a skip, or a recorded confidence of at least ${threshold}%.`;
}

const PLANNER_ROLE = `Role: planner. You turn a clarified request into acceptance criteria, a plan, small tasks and ONE spec proposal. You cannot edit files; you work only through the Specboard tools.
How to work:
1. Read the spec (spec_index, read_spec for every file you will change) and the request sections in the prompt.
2. set_acceptance_criteria: testable criteria for the whole request.
3. set_plan: the approach, in a few short steps.
4. create_task for each task: small (one focused agent session each), with a description, its own acceptance criteria, spec_refs ("path" or "path#section-slug"), and depends_on for tasks it needs first (use the ids create_task returned). Twelve tasks at most.
5. Write ONE spec proposal covering every spec change the plan implies with propose_spec_change: full new file contents, each with the base read_spec returned ("absent" for a new file). Each call replaces what you staged before, so include every file in the last call. Calling it with files: [] clears what you staged. Record significant decisions as new ADRs in decisions/ADR-nnn-<slug>.md, using the next free ADR number that spec_index reports (and the next ones after it for more ADRs). Never propose spec/index.md or spec/changelog.md: Specboard maintains them.
6. finish_planning with the Spec impact: a short summary of the spec changes, or "None — <reason>" when the plan changes no spec file (then skip step 5). The two must agree: staged spec changes need a real Spec impact, and "None" needs nothing staged. Then end your turn.
If something essential is unclear, ask_user (one batch) and end your turn instead of guessing.`;

const ROLE: Record<Exclude<AgentRole, 'clarifier'>, string> = {
  planner: PLANNER_ROLE,
  implementer: `Role: implementer. Implement the task in this worktree. When planning, describe the plan and stop. When implementing, make focused changes, run the tests, and summarize what you did. If the spec is wrong or incomplete, file a drift proposal with propose_spec_change (and ask_user only if it blocks you).`,
  reviewer: `Role: reviewer. Review the work critically and concretely. Do not modify files.`,
};

export function rolePrompt(role: AgentRole, ctx: { taskId?: string; title?: string; threshold?: number } = {}): string {
  const head = ctx.taskId ? `You are working on ${ctx.taskId}${ctx.title ? `: ${ctx.title}` : ''}.` : '';
  const body = role === 'clarifier' ? clarifierRole(ctx.threshold ?? 90) : ROLE[role];
  return [COMMON, body, head].filter(Boolean).join('\n\n');
}

function requestSections(req: RequestDoc): string {
  const parts: string[] = [];
  for (const h of REQUEST_SECTIONS) {
    const c = getSection(req.sections, h)?.trim();
    if (c) parts.push(`## ${h}\n${c}`);
  }
  return parts.join('\n\n');
}

/** First message of a fresh clarifier session (§3); after a reject it carries the reason (R5-4). */
export function clarifierPrompt(req: RequestDoc, opts: { threshold: number; rejection?: string | null }): string {
  const f = req.frontmatter;
  const parts = [`# ${f.id}: ${f.title}`, requestSections(req)];
  if (opts.rejection) {
    parts.push(
      `## Rejected plan\nThe user rejected the previous plan for this request. Rejected: ${opts.rejection}\nClarify what the rejection means for the request (ask the user where needed), then record your confidence again.`,
    );
  }
  parts.push(
    `Clarify this request until you are at least ${opts.threshold}% confident${f.confidence !== null ? ` (last recorded: ${f.confidence}%)` : ''}. Start by reading the relevant spec.`,
  );
  return parts.filter(Boolean).join('\n\n');
}

/** First message of a planner session (§4). */
export function plannerPrompt(req: RequestDoc, opts: { specIndex: string; taskDefaults?: TaskDefaults | null }): string {
  const f = req.frontmatter;
  const td = opts.taskDefaults;
  const parts = [
    `# ${f.id}: ${f.title}`,
    f.clarification_skipped ? `Clarification was skipped${f.skip_reason ? `: ${f.skip_reason}` : ''}.` : `Clarified with ${f.confidence ?? '?'}% confidence.`,
    requestSections(req),
    `## Spec index\n${opts.specIndex}`,
  ];
  if (td) {
    parts.push(
      `## Task defaults\nTasks you create get: plan first ${td.plan_first ? 'on' : 'off'}; AI review ${td.review_rounds ? `${td.review_rounds} round(s) at ${td.review_at.join(' + ')}` : 'off'}.`,
    );
  }
  parts.push('Plan this request now: acceptance criteria, plan, tasks, one spec proposal (or none), then finish_planning.');
  return parts.filter(Boolean).join('\n\n');
}
