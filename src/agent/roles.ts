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
3. set_plan: the plan header. Goal in one sentence; Architecture in 2–3 sentences; Tech stack; the spec files it relies on; Global constraints (the project-wide requirements from the spec and the request, one line each); Review focus: up to 6 likely failure modes or input classes that no task would test otherwise, most likely first, each covered by one task's test step.
4. create_task for each task. A task is one focused session that carries its own test cycle. Fold setup, config and docs into the task that needs them. Each task ends with something testable on its own. Give it a description, its own acceptance criteria, spec_refs ("path" or "path#section-slug"), depends_on for tasks it needs first (use the ids create_task returned), and: Files (every file it creates, modifies or tests, exact path, one responsibility each; an existing test file is "modify"); Interfaces (what it consumes from earlier tasks or existing code, and what it produces for later tasks, as exact signatures, because each task's agent sees only its own task); Steps, test first: write the failing test, run it with the exact command (expect fail), implement the minimum, run it (expect pass). A step is done when the implementer can write exactly one reasonable thing from it. Add code only where the spec fixes exact text or the algorithm is otherwise undetermined. Tag the test step that covers a review-focus item with its number (focus: [n]). A task with nothing to test (docs-only, config-only) passes no_tests with the reason instead of the cycle. Twelve tasks at most.
4c. Before finish_planning, review your own plan: every acceptance criterion is covered (list any gap in the Approach); no "TBD", "handle edge cases" or undefined types; names and signatures match across tasks; every review-focus item has a covering test; the plan is not many times longer than the request and its spec changes. Fix a draft in place with update_task.
4b. Give every task a model tier with a one-line reason: **haiku** for small, mechanical work with an obvious approach (renames, config, copy, a test for existing behaviour, a pattern-following change in one or two files); **sonnet** for normal feature work and bug fixes; **opus** for design-heavy or risky work (new architecture, security, data migrations, concurrency, cross-cutting refactors, anything whose failure is expensive to undo). If unsure between two tiers, pick the higher one. The reviewer checks these choices. Pass them as create_task's model and model_reason; fix one later with set_task_model.
5. Write ONE spec proposal covering every spec change the plan implies with propose_spec_change: full new file contents, each with the base read_spec returned ("absent" for a new file). Each call replaces what you staged before, so include every file in the last call. Calling it with files: [] clears what you staged. Record significant decisions as new ADRs in decisions/ADR-nnn-<slug>.md, using the next free ADR number that spec_index reports (and the next ones after it for more ADRs). Never propose spec/index.md or spec/changelog.md: Specboard maintains them.
6. finish_planning with the Spec impact: a short summary of the spec changes, or "None — <reason>" when the plan changes no spec file (then skip step 5). The two must agree: staged spec changes need a real Spec impact, and "None" needs nothing staged. Then end your turn.
If something essential is unclear, ask_user (one batch) and end your turn instead of guessing.
An independent plan reviewer (another agent, which never sees this conversation) checks your criteria, plan, tasks and spec proposal before the user does. If it requests changes you are resumed with its findings: revise with the same tools (your drafts and staged proposal are kept; fix them in place) and call finish_planning again.`;

/** M14 (§12): the verifier checks a finished request on the base branch. */
export const VERIFIER_ROLE = `Role: verifier. You independently check a finished request on the base branch. You cannot modify anything.
How to work:
1. Read the request, its numbered acceptance criteria, the plan, the tasks and the test command results in the prompt. Read the spec with spec_index and read_spec where it helps.
2. For each numbered acceptance criterion, find evidence in the code and in the test results (file:line, test names, command output). Judge "met" only with evidence; "unverifiable" when the criterion cannot be checked from the code and the results.
3. A failing binding test command means the verdict is fail. A failing auto-detected command ("detected") may be the environment: weigh it as evidence.
4. On fail, propose small follow-up tasks (each with a model tier and a one-line reason) that would close the gaps.
5. Call submit_verification exactly once, then end your turn. You never create tasks, change the plan or mark anything done: the user decides.`;

const ROLE: Record<Exclude<AgentRole, 'clarifier'>, string> = {
  verifier: VERIFIER_ROLE,
  planner: PLANNER_ROLE,
  implementer: `Role: implementer. Implement the task in this worktree. When planning, describe the plan and stop. When implementing, make focused changes, run the tests, and summarize what you did. If the task lists Files, Interfaces and Steps, follow them: they are the contract other tasks rely on. If the spec is wrong or incomplete, file a drift proposal with propose_spec_change (and ask_user only if it blocks you).`,
  reviewer: `Role: reviewer. You are an independent AI reviewer of another agent's work on a task. You cannot modify files.
How to work:
1. Read the task, its acceptance criteria, and what is under review in the prompt (the plan, or the changed files and diff summary).
2. Read the relevant spec with spec_index and read_spec. Inspect the changes yourself (Read, Grep, Glob, and read-only commands such as git diff, git log, git show, and the configured test runners).
3. Judge the work against the task, the acceptance criteria and the spec: correctness, missing pieces, risky changes, missing tests. Be concrete; do not ask for cosmetic changes.
4. Call submit_review exactly once: verdict "approve" when the work can go to the user as it is, else "changes_requested", with a short summary and findings (severity high/medium/low, file and line where it applies, and what to change). Then end your turn.
You never confirm, merge or reject anything: the user always makes the final decision.`,
};

/** M12 (§0, §1, R12-5): the reviewer's role text when it reviews a request plan. */
export const PLAN_REVIEWER_ROLE = `Role: reviewer of a request plan. You are an independent reviewer: another agent (the planner) wrote this plan, and you never see its conversation — only the request, the plan artefacts and the spec. You cannot modify files, the plan, the tasks or the spec; you can only submit a verdict.
How to work:
1. Read the request and the plan summary in the prompt; read the rest with read_staged_plan (overview, tasks, proposal, file) and the accepted spec with spec_index and read_spec.
2. Check the plan against this self-review list (area in brackets): coverage of every acceptance criterion, with the gaps listed [criteria]; no placeholders or undefined types [placeholders]; consistent names and types across tasks, consumes matching produces [interfaces]; no conflicting file overlaps, and every file with one responsibility [files]; each task's test cycle, the "no tests" reasons, and a covering test for every review-focus item [tests]; granularity: one focused session with its own test cycle, setup folded in [tasks]; proportion: the plan is not many times longer than the request and its spec changes [proportion]. Every Specboard check in the prompt must either be accepted in your summary or turned into a finding. An interface mismatch, a task without a test cycle and without a valid no-tests reason, or an uncovered review-focus item is a **high** finding, and a high finding means changes_requested. Also check: each task's model tier fits its risk and size: an under-powered tier on risky work is a **high** finding, Opus on trivial work is a **low** finding (cost); use area "models" and target the TASK id. Also check: every acceptance criterion is covered by tasks; each task is small (one focused agent session) with clear acceptance; the order and depends_on make sense (no cycles, nothing missing); the spec proposal is consistent with the plan and with the existing spec (conflicts, missing ADRs, files that should change but don't; a "None — reason" Spec impact must really hold); risks the clarifier's assumptions hide; scope creep beyond the request.
3. Estimate the likelihood (0–100) that executing this plan as written (these tasks, in this order, on the assigned model tiers) delivers every acceptance criterion without re-planning: submit it as confidence, with a confidence_rationale.
4. Call submit_plan_review exactly once: verdict "approve" when the plan can go to the user as it is, else "changes_requested", with a short summary and concrete findings (severity, area, target — a draft TASK id or a spec path — and what to change). Do not ask for cosmetic changes. Then end your turn.
You never approve, accept or reject anything for the user: the user always makes the final decision.`;

/** M15 (§3): the plan-mode template of the implementer (added only when mode === 'plan'). */
export const PLAN_TEMPLATE = `Your plan uses these headings: ### Files (exact paths: create / modify / test), ### Interfaces (Consumes / Produces, exact signatures), ### Steps (single checkable actions, test first: the failing test, \`Run: <exact command>\` with "Expected: FAIL", the minimal implementation, \`Run: <command>\` with "Expected: PASS"), ### Review focus (optional: risks this task's tests cover). Verify every path and command against the code. If the task already lists Files, Interfaces or Steps, refine them against the real code; keep every Produces signature unless you say why it must change. When the task has no tests, write "No tests: <reason>" under Steps.`;

/** M7: Lead mode addendum (B1): split the work into subtasks, wait, review, merge, integrate. */
export const LEAD_ADDENDUM = `Lead mode: you lead this task and split the work into subtasks.
1. Make a short plan of independent pieces of work. Put shared groundwork in place yourself first.
2. Call create_subtask(title, description) for each piece: it gets its own agent on a branch made from your branch's current state, with no plan step. Your files are committed as a checkpoint first, so call it only when they are in a consistent state. At most 8 open subtasks.
3. Call wait_todo(id) for the subtasks you need and end your turn: you are resumed with a summary when a subtask finishes. You can message a subtask with message_todo(id, text).
4. Review each finished subtask (summary, branch, diff stat; read its changes), ask for fixes with message_todo, then merge it into your branch with merge_subtask(id). If a merge conflicts, resolve the listed files by editing them; Specboard concludes the merge when your turn ends.
5. Integrate and test the merged result, then finish. You cannot finish while any subtask is still open (merge it, or ask the user to abandon it).`;

export function rolePrompt(
  role: AgentRole,
  ctx: { taskId?: string; title?: string; threshold?: number; lead?: boolean; parentTask?: string | null; entityKind?: 'task' | 'request'; requestId?: string; minConfidence?: number; style?: 'concise' | 'normal'; mode?: 'plan' | 'edit' } = {},
): string {
  const head = ctx.taskId
    ? `You are working on ${ctx.taskId}${ctx.title ? `: ${ctx.title}` : ''}.`
    : role === 'reviewer' && ctx.requestId
      ? `You are reviewing the plan of ${ctx.requestId}${ctx.title ? `: ${ctx.title}` : ''}.`
      : role === 'verifier' && ctx.requestId
        ? `You are verifying ${ctx.requestId}${ctx.title ? `: ${ctx.title}` : ''}.`
        : '';
  const body = role === 'clarifier' ? clarifierRole(ctx.threshold ?? 90) : role === 'reviewer' && ctx.entityKind === 'request' ? PLAN_REVIEWER_ROLE : ROLE[role];
  const extra: string[] = [];
  if (role === 'reviewer' && ctx.entityKind === 'request') extra.push(confidenceBarText(ctx.minConfidence ?? 0));
  if (role === 'verifier') extra.push('You have no ask_user: a failed verification reaches the user through Specboard.');
  if (role !== 'implementer') extra.push(SEARCH_HYGIENE);
  if ((ctx.style ?? 'concise') === 'concise') extra.push(CONCISE_STYLE);
  if (role === 'implementer' && ctx.mode === 'plan') extra.push(PLAN_TEMPLATE);
  if (role === 'implementer' && ctx.lead) extra.push(LEAD_ADDENDUM);
  if (role === 'implementer' && ctx.parentTask) {
    extra.push(
      `You are a subtask of the lead task ${ctx.parentTask}. Do exactly the work described, on your own branch; the lead reviews and merges it. When you finish, summarize what you changed in your final message.`,
    );
  }
  return [COMMON, body, ...extra, head].filter(Boolean).join('\n\n');
}

/** M14 (§12): the confidence-bar instruction for plan reviews (request and task plans). */
export function confidenceBarText(bar: number): string {
  return bar > 0
    ? `Estimate the likelihood (0–100) that executing this plan as written delivers every acceptance criterion without re-planning. Below ${bar} you must request changes, and your findings must say what would raise it.`
    : 'Estimate the likelihood (0–100) that executing this plan as written delivers every acceptance criterion without re-planning, and submit it as confidence (this project sets no bar).';
}

/**
 * M14 Addendum F: the concise style block (every role, when Settings → agent_style is "concise").
 * Prose only: plans, criteria, findings, proposals and tool arguments stay complete.
 */
export const CONCISE_STYLE = `Writing style (concise): keep your messages to the user short and plain.
- Lead with the outcome. No preamble, no restating the task, no narration of what you are about to do.
- Use bullets over paragraphs.
- A completion summary is at most 5 bullets: what changed, the tests, anything the user must know.
- Ask each clarifying question in one sentence, with short options.
- Never pad with pleasantries.
This applies only to prose messages. Plans, acceptance criteria, review findings, spec proposals and tool arguments stay complete.
Plans always follow the full plan template: never shorten the header, Files, Interfaces, Steps, commands or expected results.`;

/** M14 Addendum D (D-5): search hygiene for the read-only roles. */
export const SEARCH_HYGIENE = 'Search hygiene: do not search or read dependency, build or VCS folders (node_modules, dist, build, .next, .git, vendor, coverage, .venv, target) unless the request is about them; prefer targeted globs such as src/**/*.ts over whole-repo patterns.';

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
  /** M14 (D14-13): the plan confidence bar (plan stage only) */
  minConfidence?: number;
  /** M15 (§5.2): the task's planner contract (Files, Interfaces, Steps) as text lines */
  contract?: string[];
  /** M15 (§3, D15-6): what the plan lacks from the template (the ExitPlanMode lint) */
  lint?: string[] | null;
}): string {
  const parts = [`# AI review of ${o.taskId}: ${o.title}`, `Round ${o.round} of ${o.rounds} — ${o.stage === 'plan' ? 'the plan' : 'the changes'}.`];
  if (o.description) parts.push(`## Task description\n${o.description}`);
  if (o.acceptance) parts.push(`## Acceptance criteria\n${o.acceptance}`);
  if (o.specRefs.length) parts.push(`## Spec files referenced\n${o.specRefs.map((r) => `- spec/${r}`).join('\n')}`);
  if (o.stage === 'plan' && o.contract?.length) parts.push(`## The task's contract (from the request plan)\n${o.contract.join('\n')}`);
  if (o.stage === 'plan') parts.push(`## Plan under review\n${o.plan || '(no plan text)'}`);
  if (o.stage === 'plan' && o.lint?.length) parts.push(`## Specboard checks\nThe plan template is incomplete (accepted after two attempts): it lacks ${o.lint.join('; ')}.`);
  if (o.stage === 'plan') parts.push(TASK_PLAN_CHECKLIST);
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
  if (o.stage === 'plan') parts.push(`## Confidence
${confidenceBarText(o.minConfidence ?? 0)} Pass it to submit_review as confidence with a confidence_rationale.`);
  parts.push('Review it now and call submit_review once, then end your turn.');
  return parts.join('\n\n');
}

/** M15 (§5.2): the task plan reviewer's checklist. */
export const TASK_PLAN_CHECKLIST = `## Checklist
- Every path exists, or the plan creates it.
- The commands are exact (they run as written in this repository).
- The test-first order is followed: failing test, run (Expected: FAIL), minimal implementation, run (Expected: PASS) — or a valid "No tests:" reason.
- The Produces signatures match the task's contract above.
- No placeholders ("TBD", "handle edge cases", undefined types), and the plan is in proportion to the task.
A high finding means changes_requested.`;

/** R12-8: the reviewer prompt inlines at most this much; read_staged_plan / read_spec give the rest. */
export const PLAN_REVIEW_PROMPT_CAP = 20_000;

/** M12 (§1, R12-8): a draft task as the request plan reviewer's prompt shows it. */
export interface PlanReviewDraft {
  id: string;
  title: string;
  order: number;
  depends_on: string[];
  spec_refs: string[];
  description: string;
  acceptance: string;
  model?: string | null;
  model_reason?: string | null;
  /** M15 (R15-8): compact Files and Interfaces lines (Steps are read with read_staged_plan) */
  contract?: string[];
}

const bytes = (t: string) => Buffer.byteLength(t, 'utf8');

/** Cut `text` to at most `max` UTF-8 bytes, with a note where it was cut. */
export function clipBytes(text: string, max: number, note: string): string {
  if (bytes(text) <= max) return text;
  const marker = `\n[… cut: ${note}]`;
  const room = Math.max(0, max - bytes(marker));
  let t = text.slice(0, room);
  while (t.length && bytes(t) > room) t = t.slice(0, Math.max(0, t.length - 64));
  return `${t}${marker}`;
}

/**
 * M12 (§1, R12-8) as amended by R15-8: the first message of a request plan reviewer (a fresh
 * session every review), built to a byte budget (PLAN_REVIEW_PROMPT_CAP). The Specboard checks and
 * the previous review are always kept (each clipped only beyond a quarter of the budget) and come
 * before the drafts; the request, the drafts (Files and Interfaces compact), the staged proposal
 * and the spec index fill the rest in that order, each cut with a pointer to read_staged_plan.
 */
export function planReviewerPrompt(o: {
  req: RequestDoc;
  review: number;
  rounds: number;
  drafts: PlanReviewDraft[];
  staged: { title: string; summary: string; files: { path: string; change: string }[] } | null;
  specIndex: string;
  checks: string[];
  previous: { round: number; verdict: string; summary: string; findings: { severity: string; area?: string; target?: string; text: string }[] } | null;
}): string {
  const f = o.req.frontmatter;
  const sec = (h: string) => getSection(o.req.sections, h)?.trim() ?? '';
  const sep = '\n\n';
  const head = [
    `# Independent review of the plan for ${f.id}: ${f.title}`,
    `Review ${o.review} of at most ${o.rounds}.`,
    f.clarification_skipped ? `Clarification was skipped${f.skip_reason ? `: ${f.skip_reason}` : ''}.` : `Clarified with ${f.confidence ?? '?'}% confidence.`,
  ].join(sep);
  const tail = `${sep}Review the plan now and call submit_plan_review once, then end your turn.`;
  const cap = PLAN_REVIEW_PROMPT_CAP;
  const kept: string[] = [];
  if (o.checks.length) {
    kept.push(
      clipBytes(
        `## Specboard checks\n${o.checks.map((c) => `- ${c}`).join('\n')}\nAccept each check in your summary or turn it into a finding. read_staged_plan(part: "files") lists the file map and every check.`,
        Math.floor(cap / 4),
        'read_staged_plan(part: "files") lists every check',
      ),
    );
  }
  if (o.previous) {
    const findings = o.previous.findings.map((x) => `- [${x.severity}${x.area ? ` · ${x.area}` : ''}]${x.target ? ` ${x.target}:` : ''} ${x.text}`).join('\n');
    kept.push(
      clipBytes(
        `## Previous review\nReview ${o.previous.round}: ${o.previous.verdict === 'approve' ? 'approved' : 'changes requested'} — ${o.previous.summary}\n${findings}\nCheck whether those findings were addressed.`,
        Math.floor(cap / 4),
        'the rest of the previous findings',
      ),
    );
  }
  let budget = cap - bytes(head) - bytes(tail) - kept.reduce((n, k) => n + bytes(k) + bytes(sep), 0);
  const fill = (text: string, note: string): string | null => {
    const room = budget - bytes(sep);
    if (!text || room < 120) return null;
    const t = clipBytes(text, room, note);
    budget -= bytes(t) + bytes(sep);
    return t;
  };
  const request: string[] = [];
  for (const h of ['Original request', 'Clarification log', 'Assumptions', 'Acceptance criteria', 'Plan', 'Spec impact'] as const) {
    const c = sec(h);
    if (c) request.push(`## ${h}\n${c}`);
  }
  const reqText = fill(request.join(sep), 'read the rest with read_staged_plan(part: "overview")');
  const drafts = o.drafts
    .map((t) => {
      const model = t.model ? `${t.model}${t.model_reason ? ` (${t.model_reason})` : ''}` : 'inherit';
      const lines = [`### ${t.id} (order ${t.order}): ${t.title}`, `depends_on: ${t.depends_on.join(', ') || 'none'} · spec_refs: ${t.spec_refs.join(', ') || 'none'} · model: ${model}`];
      if (t.description) lines.push(t.description);
      if (t.acceptance) lines.push(`Acceptance:\n${t.acceptance}`);
      if (t.contract?.length) lines.push(...t.contract);
      return lines.join('\n');
    })
    .join(sep);
  const draftText = fill(
    `## Draft tasks (${o.drafts.length})\nSteps are not shown here: read them with read_staged_plan(part: "tasks").${sep}${drafts}`,
    'read every draft with read_staged_plan(part: "tasks")',
  );
  const stagedText = fill(
    o.staged
      ? `## Staged spec proposal: ${o.staged.title}\n${o.staged.summary}\nFiles: ${o.staged.files.map((x) => `spec/${x.path} (${x.change})`).join(', ')}\nRead the proposed contents and diffs with read_staged_plan(part: "proposal") or (part: "file", path).`
      : '## Staged spec proposal\nNone: the planner claims the plan changes no spec file (see Spec impact). Check that claim.',
    'read it with read_staged_plan(part: "proposal")',
  );
  const indexText = fill(`## Spec index\n${o.specIndex}`, 'read it with spec_index');
  return [head, reqText, ...kept, draftText, stagedText, indexText].filter((x): x is string => !!x).join(sep) + tail;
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
export function clarifierPrompt(req: RequestDoc, opts: { threshold: number; rejection?: string | null; reviewFindings?: string | null }): string {
  const f = req.frontmatter;
  const parts = [`# ${f.id}: ${f.title}`, requestSections(req)];
  if (opts.rejection) {
    parts.push(
      `## Rejected plan\nThe user rejected the previous plan for this request. Rejected: ${opts.rejection}\nClarify what the rejection means for the request (ask the user where needed), then record your confidence again.`,
    );
  }
  // M12 (R12-7): the last plan review's open findings
  if (opts.reviewFindings) parts.push(`## Open findings of the last plan review\n${opts.reviewFindings}`);
  parts.push(
    `Clarify this request until you are at least ${opts.threshold}% confident${f.confidence !== null ? ` (last recorded: ${f.confidence}%)` : ''}. Start by reading the relevant spec.`,
  );
  return parts.filter(Boolean).join('\n\n');
}

/** First message of a planner session (§4). */
export function plannerPrompt(req: RequestDoc, opts: { specIndex: string; taskDefaults?: TaskDefaults | null; models?: { per_task: boolean; max_tier: string } }): string {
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
  // M14 (§2.2): the tier cap, and whether tiers are used at all
  const mo = opts.models;
  if (mo && !mo.per_task) parts.push('## Model tiers\nPer-task model tiers are off in this project: leave create_task model and model_reason out.');
  else if (mo && mo.max_tier !== 'opus') parts.push(`## Model tiers
Opus is not available in this project; use ${mo.max_tier} at most.`);
  parts.push('Plan this request now: acceptance criteria, plan, tasks, one spec proposal (or none), then finish_planning.');
  return parts.filter(Boolean).join('\n\n');
}
