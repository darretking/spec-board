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
  reviewer: `Role: reviewer. You are an independent AI reviewer of another agent's work on a task. You cannot modify files.
How to work:
1. Read the task, its acceptance criteria, and what is under review in the prompt (the plan, or the changed files and diff summary).
2. Read the relevant spec with spec_index and read_spec. Inspect the changes yourself (Read, Grep, Glob, and read-only commands such as git diff, git log, git show, and the configured test runners).
3. Judge the work against the task, the acceptance criteria and the spec: correctness, missing pieces, risky changes, missing tests. Be concrete; do not ask for cosmetic changes.
4. Call submit_review exactly once: verdict "approve" when the work can go to the user as it is, else "changes_requested", with a short summary and findings (severity high/medium/low, file and line where it applies, and what to change). Then end your turn.
You never confirm, merge or reject anything: the user always makes the final decision.`,
};

/** M7: Lead mode addendum (B1): split the work into subtasks, wait, review, merge, integrate. */
export const LEAD_ADDENDUM = `Lead mode: you lead this task and split the work into subtasks.
1. Make a short plan of independent pieces of work. Put shared groundwork in place yourself first.
2. Call create_subtask(title, description) for each piece: it gets its own agent on a branch made from your branch's current state, with no plan step. Your files are committed as a checkpoint first, so call it only when they are in a consistent state. At most 8 open subtasks.
3. Call wait_todo(id) for the subtasks you need and end your turn: you are resumed with a summary when a subtask finishes. You can message a subtask with message_todo(id, text).
4. Review each finished subtask (summary, branch, diff stat; read its changes), ask for fixes with message_todo, then merge it into your branch with merge_subtask(id). If a merge conflicts, resolve the listed files by editing them; Specboard concludes the merge when your turn ends.
5. Integrate and test the merged result, then finish. You cannot finish while any subtask is still open (merge it, or ask the user to abandon it).`;

export function rolePrompt(role: AgentRole, ctx: { taskId?: string; title?: string; threshold?: number; lead?: boolean; parentTask?: string | null } = {}): string {
  const head = ctx.taskId ? `You are working on ${ctx.taskId}${ctx.title ? `: ${ctx.title}` : ''}.` : '';
  const body = role === 'clarifier' ? clarifierRole(ctx.threshold ?? 90) : ROLE[role];
  const extra: string[] = [];
  if (role === 'implementer' && ctx.lead) extra.push(LEAD_ADDENDUM);
  if (role === 'implementer' && ctx.parentTask) {
    extra.push(
      `You are a subtask of the lead task ${ctx.parentTask}. Do exactly the work described, on your own branch; the lead reviews and merges it. When you finish, summarize what you changed in your final message.`,
    );
  }
  return [COMMON, body, ...extra, head].filter(Boolean).join('\n\n');
}

const FENCE = '```';

/** M6 (A1): the first message of a reviewer session. */
export function reviewerPrompt(o: {
  taskId: string;
  title: string;
  description: string;
  acceptance: string;
  stage: 'plan' | 'changes';
  round: number;
  rounds: number;
  plan: string;
  specRefs: string[];
  diffStat?: string;
  files?: string[];
  range?: string;
  implementerSummary?: string | null;
  previous?: { round: number; verdict: string; summary: string } | null;
}): string {
  const parts = [`# AI review of ${o.taskId}: ${o.title}`, `Round ${o.round} of ${o.rounds} — ${o.stage === 'plan' ? 'the plan' : 'the changes'}.`];
  if (o.description) parts.push(`## Task description\n${o.description}`);
  if (o.acceptance) parts.push(`## Acceptance criteria\n${o.acceptance}`);
  if (o.specRefs.length) parts.push(`## Spec files referenced\n${o.specRefs.map((r) => `- spec/${r}`).join('\n')}`);
  if (o.stage === 'plan') parts.push(`## Plan under review\n${o.plan || '(no plan text)'}`);
  else {
    if (o.plan) parts.push(`## Confirmed plan\n${o.plan}`);
    const files = o.files && o.files.length ? o.files.map((f) => `- ${f}`).join('\n') : '(no changed files found)';
    const stat = o.diffStat ? `\n\n${FENCE}\n${o.diffStat}\n${FENCE}` : '';
    parts.push(`## Changes under review${o.range ? ` (git diff ${o.range})` : ''}\n${files}${stat}`);
  }
  if (o.implementerSummary) parts.push(`## The implementer's last turn\n${o.implementerSummary}`);
  if (o.previous) {
    parts.push(
      `## Previous round\nRound ${o.previous.round}: ${o.previous.verdict === 'approve' ? 'approved' : 'changes requested'} — ${o.previous.summary}\nCheck whether those findings were addressed.`,
    );
  }
  parts.push('Review it now and call submit_review once, then end your turn.');
  return parts.join('\n\n');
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
