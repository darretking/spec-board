// Specboard MCP tools (m5-contracts §2 as amended by R5-1 … R5-15).
//
// `createToolset(deps, caller)` returns the transport-neutral toolset for one caller (R5-7): the
// caller identity lives in the closure, every scope check runs here (server side), and results are
// short text. ClaudeAgentRunner serves it in-process as the `specboard` MCP server; the fake
// runner calls the handlers directly. Arguments are validated with the same Zod shapes on both
// paths. Errors become tool errors with a human-readable message (never a stack trace).
import { z } from 'zod';
import type { SpecboardTool, SpecboardToolset } from '../agent/types.js';
import type { Store } from '../db/store.js';
import type { ProjectRegistry } from '../core/registry.js';
import { RepoStateError, ServiceError, type ProjectService } from '../core/project-service.js';
import { ModelError } from '../model/errors.js';
import { normalizeSpecPath } from '../model/specpath.js';
import { oneLine, PROPOSAL_TITLE_MAX } from '../model/proposal.js';
import { getSection } from '../model/markdown.js';
import { createPatch } from 'diff';
import { PLAN_REVIEW_AREAS, type PlanReviewArea } from '../db/store.js';
import { baseMarker, listSpecPaths, readSpecFile, SpecPathError, specTitle, toLf } from '../core/spec-files.js';
import type { EntityId, RequestDoc, TaskDoc } from '../model/types.js';
import type { McpCaller, SessionCaller, ToolAudience } from './types.js';
import { MODEL_TIERS, type ModelTier } from '../model/types.js';
import { escalateOnChangesRequested, type StepResult } from '../core/escalation.js';
import { tierIndex, tierLabel } from '../agent/models.js';
import { parseCriteria, verificationProblem, type VerificationSubmission } from '../core/verify.js';
import { checkLine, fileMap, planChecks, taskContractProblems } from '../core/plan-checks.js';
import { hasPlanHeader, renderSteps } from '../model/plan.js';
import type { PlanFile, PlanStep, TaskInterfaces } from '../model/types.js';

export interface ToolDeps {
  registry: ProjectRegistry;
  store: Store;
  /** HEAD of a session cwd (recorded as the planning proposal's base_commit); optional */
  head?: (cwd: string) => Promise<string | null>;
  /** review #4: the orchestrator's view — is this session the entity's live, non-stale handle? */
  isLive?: (projectId: string, entityId: string, sessionId: string) => boolean;
  /** M7: git and orchestration work of the lead tools (create_subtask, merge_subtask, …) */
  lead?: LeadOps;
}

/** M7: what the lead tools need from the orchestrator (git in the lead's worktree, queueing). */
export interface LeadOps {
  /** R6-8/R6-10: snapshot-commit the lead worktree ("<TASK>: checkpoint for subtasks"); HEAD after, null outside git */
  checkpoint(caller: SessionCaller): Promise<string | null>;
  /** R6-10: create the subtask branch at the checkpoint sha */
  forkBranch(projectId: string, subtaskId: string, sha: string): Promise<void>;
  /** system `start` + enqueue */
  start(projectId: string, taskId: string): void;
  /** R6-7: deliver a lead's message to its subtask */
  message(projectId: string, subtaskId: string, text: string, leadId: string): Promise<string>;
  /** R6-8: merge a finished subtask into the lead's worktree */
  merge(caller: SessionCaller, subtaskId: string): Promise<{ text: string; isError?: boolean }>;
  /** completion summary + branch + diff stat of a finished subtask */
  report(projectId: string, subtaskId: string): Promise<string>;
  /** review fix #10: the task waits in the queue and every agent slot is taken */
  waitingForSlot(projectId: string, taskId: string): boolean;
}

/** M7: open subtasks per lead. */
export const MAX_OPEN_SUBTASKS = 8;
/** M6: findings per review. */
export const MAX_FINDINGS = 50;

/** R5-12: drafts per planning round. */
export const MAX_PLANNER_TASKS = 12;
/** R5-13: create_todo calls per session. */
export const MAX_TODOS_PER_SESSION = 5;
/** ask_user batch size and options (R5-5). */
export const MAX_QUESTIONS = 4;
export const MAX_OPTIONS = 6;

/** M15 (R15-10): create_task / update_task arguments above this size (serialized JSON) are refused. */
export const MAX_TASK_ARGS_BYTES = 16 * 1024;

// M15 (§1.2 as amended by R15-6, R15-10): the structured plan shapes
const planFileShape = z.object({
  path: z.string().min(1).max(300).describe('repo-relative, forward slashes'),
  action: z.enum(['create', 'modify', 'test', 'delete']),
  role: z.string().min(1).max(200).describe('its single responsibility'),
});
const interfacesShape = z
  .object({
    consumes: z.array(z.object({ name: z.string().min(1).max(120), signature: z.string().min(1).max(500), from: z.string().regex(/^(TASK-\d+|existing)$/) })).max(12).default([]),
    produces: z.array(z.object({ name: z.string().min(1).max(120), signature: z.string().min(1).max(500) })).max(12).default([]),
  })
  .describe('consumes: what this task uses from an earlier task (from: TASK-n) or existing code (from: "existing"); produces: what later tasks use. Exact signatures.');
const stepShape = z.object({
  kind: z.enum(['test', 'run', 'implement', 'other']),
  text: z.string().min(1).max(600).describe('one checkable action'),
  command: z.string().max(300).optional().describe('kind "run": the exact command'),
  expect: z.enum(['fail', 'pass']).optional().describe('kind "run": the expected result'),
  focus: z.array(z.number().int().min(1).max(6)).max(6).optional().describe('the review-focus item numbers this test step covers'),
  code: z.string().max(2000).optional().describe('only exact text the spec fixes, or an otherwise undetermined algorithm'),
});
const contractShape = {
  files: z.array(planFileShape).max(25).optional().describe('every file the task creates, modifies, tests or deletes (an existing test file is "modify")'),
  interfaces: interfacesShape.optional(),
  steps: z.array(stepShape).max(20).optional().describe('test first: test → run (expect fail) → implement → run (expect pass)'),
  no_tests: z.string().max(300).optional().describe('"no tests" escape: the reason (≥ 10 characters), e.g. docs-only'),
};

/** A refusal shown to the agent as a tool error. */
export class ToolError extends Error {}

interface Ctx {
  deps: ToolDeps;
  caller: McpCaller;
  svc: ProjectService;
}

type Result = string | { text: string; isError?: boolean };

interface ToolDef {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  audience: readonly ToolAudience[];
  /** M7: only for implementer sessions of a lead task (subtasks never get it) */
  leadOnly?: boolean;
  /** M12 (R12-5): only for sessions of this entity kind (the reviewer reviews tasks or request plans) */
  entity?: 'task' | 'request';
  run(ctx: Ctx, args: Record<string, unknown>): Promise<Result> | Result;
}

const ALL: readonly ToolAudience[] = ['clarifier', 'planner', 'implementer', 'reviewer', 'verifier'];
const ALL_AND_TERMINAL: readonly ToolAudience[] = [...ALL, 'terminal'];
/** M6 (A1): the reviewer gets spec_index, read_spec and submit_review only. */
const WORKERS: readonly ToolAudience[] = ['clarifier', 'planner', 'implementer'];
const WORKERS_AND_TERMINAL: readonly ToolAudience[] = [...WORKERS, 'terminal'];

// ------------------------------------------------------------------ helpers

function session(ctx: Ctx): SessionCaller {
  if (ctx.caller.kind !== 'session') throw new ToolError('This tool is only available to board agent sessions.');
  return ctx.caller;
}

/** R5-2: the calling session must be the entity's current session. */
function assertCurrent(ctx: Ctx): SessionCaller {
  const c = session(ctx);
  const latest = ctx.deps.store.latestSessionFor(c.projectId, c.entityId, { role: c.role }); // R6-1: role-filtered
  if (!latest || latest.id !== c.sessionId) throw new ToolError(`This session is no longer the current session of ${c.entityId}; end your turn.`);
  // review #4: a stopped/ended session cannot act any more (it is no longer running)
  if (latest.status !== 'running' && latest.status !== 'starting') throw new ToolError(`This session was ${latest.status === 'interrupted' ? 'stopped' : latest.status}; end your turn.`);
  if (ctx.deps.isLive && !ctx.deps.isLive(c.projectId, c.entityId, c.sessionId)) throw new ToolError('This session is no longer live; end your turn.');
  return c;
}

/** R5-2: planner mutators — current planner session of a request that is still being planned. */
function gatePlanner(ctx: Ctx): { c: SessionCaller; req: RequestDoc } {
  const c = assertCurrent(ctx);
  if (c.role !== 'planner' || !c.entityId.startsWith('REQ-')) throw new ToolError('Only the planner of a request can do this.');
  const req = ctx.svc.getRequest(c.entityId);
  const st = req.frontmatter.status;
  if (!(st === 'clarifying' || (st === 'intake' && req.frontmatter.clarification_skipped === true))) {
    throw new ToolError(`${c.entityId} is ${st}; planning tools work only while the request is being planned.`);
  }
  const rr = ctx.deps.store.requestRound(c.projectId, c.entityId);
  if (rr.round !== c.round) throw new ToolError('This planning round is over (the plan was rejected meanwhile); end your turn.');
  // R12-3: gated on the revision, not the round — a changes_requested verdict reopens the tools
  if (rr.planState === 'reviewing') throw new ToolError('Your plan is being reviewed by an independent reviewer; end your turn.');
  if (rr.finishedRevision !== null && rr.finishedRevision === rr.revision) throw new ToolError('finish_planning already succeeded in this round; end your turn.');
  return { c, req };
}

/** Clarifier mutators: current clarifier session of a clarifying request. */
function gateClarifier(ctx: Ctx): { c: SessionCaller; req: RequestDoc } {
  const c = assertCurrent(ctx);
  if (c.role !== 'clarifier' || !c.entityId.startsWith('REQ-')) throw new ToolError('Only the clarifier of a request can do this.');
  const req = ctx.svc.getRequest(c.entityId);
  const st = req.frontmatter.status;
  if (st !== 'clarifying' && st !== 'intake') throw new ToolError(`${c.entityId} is ${st}; clarification is over.`);
  return { c, req };
}

/** The REQ a request session works on (its staged ADRs don't count against itself, review #9). */
function ownRequestOf(ctx: Ctx): string | null {
  return ctx.caller.kind === 'session' && ctx.caller.entityId.startsWith('REQ-') ? ctx.caller.entityId : null;
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function specIndexText(svc: ProjectService, ownRequest: string | null = null): string {
  const dir = svc.repo.paths.spec;
  const index = readSpecFile(dir, 'index.md');
  const files = listSpecPaths(dir)
    .sort()
    .map((p) => `- ${p} — ${specTitle(p, readSpecFile(dir, p))}`);
  const next = pad3(svc.nextAdrNumber({ excludeRequestDraft: ownRequest }));
  return [
    '# spec/index.md',
    '',
    index === null ? '(spec/index.md does not exist)' : toLf(index).trim(),
    '',
    `# Spec files (${files.length})`,
    ...files,
    '',
    `Next free ADR number: ADR-${next} (a new decision goes in decisions/ADR-${next}-<slug>.md).`,
  ].join('\n');
}

function taskLine(t: TaskDoc): string {
  const f = t.frontmatter;
  return `${f.id} [${f.status}] (${f.parent}${f.parent_task ? ` · subtask of ${f.parent_task}` : ''}${f.lead ? ' · lead' : ''}) ${f.title}`;
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** M14 (§2.2): a planner tier clamped to models.max_tier (the result text says so). */
function clampTier(ctx: Ctx, t: ModelTier): { tier: ModelTier; note: string } {
  const max = ctx.svc.config().models.max_tier;
  if (tierIndex(t) > tierIndex(max)) return { tier: max, note: ` (${tierLabel(t)} is above this project's max tier: capped at ${tierLabel(max)})` };
  return { tier: t, note: '' };
}

/** M14: write the escalation step's status message after the verdict's transaction. */
function noteStep(ctx: Ctx, entityId: string, step: StepResult | null): void {
  if (step && step.message) ctx.svc.appendMessage({ entityId, role: 'system', kind: 'status', content: step.content });
}

/** M14 (§4, D14-14): the confidence bar of plan reviews (0 = off). */
function confidenceBar(ctx: Ctx): number {
  return ctx.svc.config().plan_review.min_confidence;
}

// ------------------------------------------------------------------ tools

const fileShape = z.object({
  path: z.string().describe('path relative to spec/, e.g. "features/auth.md"'),
  content: z.string().nullable().describe('the full new file content, or null to delete the file'),
  base: z.string().describe('the base read_spec returned for this path ("sha256:<hex>" or "absent")'),
});

const TOOLS: ToolDef[] = [
  {
    name: 'spec_index',
    description: 'Read spec/index.md and the list of files in the accepted spec (with titles), plus the next free ADR number.',
    shape: {},
    audience: ALL_AND_TERMINAL,
    run: (ctx) => specIndexText(ctx.svc, ownRequestOf(ctx)),
  },
  {
    name: 'read_spec',
    description:
      'Read one accepted spec file (path relative to spec/). Returns JSON {path, exists, base, content}. Pass `base` back unchanged in propose_spec_change. Without a path it returns spec_index.',
    shape: { path: z.string().optional().describe('e.g. "features/auth.md"') },
    audience: ALL_AND_TERMINAL,
    run: (ctx, a) => {
      const p = a.path as string | undefined;
      if (p === undefined || p === '') return specIndexText(ctx.svc, ownRequestOf(ctx));
      normalizeSpecPath(p);
      const content = readSpecFile(ctx.svc.repo.paths.spec, p);
      return JSON.stringify({ path: p, exists: content !== null, base: baseMarker(content), content: content === null ? null : toLf(content) });
    },
  },
  {
    name: 'report_status',
    // M14 (§12): the verifier reports status too (it has no ask_user)
    description: 'Post a short live status line (≤ 140 characters) on your card.',
    shape: { text: z.string().min(1) },
    audience: [...WORKERS, 'verifier'],
    run: (ctx, a) => {
      const c = assertCurrent(ctx);
      ctx.svc.setStatusLine(c.entityId, String(a.text));
      return 'Status updated.';
    },
  },
  {
    name: 'ask_user',
    description:
      'Ask the user up to 4 questions in ONE batch (one call per round). Each question may offer up to 6 short options; the user can always answer in free text. After calling it, end your turn: the answers arrive as the next message.',
    shape: {
      questions: z
        .array(z.object({ text: z.string().min(1), options: z.array(z.string().min(1)).max(MAX_OPTIONS).optional() }))
        .min(1)
        .max(MAX_QUESTIONS),
    },
    audience: WORKERS,
    run: (ctx, a) => {
      const c = assertCurrent(ctx);
      const { store, svc } = { store: ctx.deps.store, svc: ctx.svc };
      if (c.entityId.startsWith('REQ-')) {
        const f = svc.getRequest(c.entityId).frontmatter;
        const st = f.status;
        if (st !== 'intake' && st !== 'clarifying') throw new ToolError(`${c.entityId} is ${st}; questions can no longer be asked here.`);
        // review #3: once clarification is decided the clarifier hands over instead of asking
        if (c.role === 'clarifier' && (f.clarification_skipped || (f.confidence ?? -1) >= svc.config().confidence_threshold)) {
          throw new ToolError('Clarification is already decided (confidence reached or skipped); end your turn — the planner takes over.');
        }
      }
      const open = store.openQuestions(c.projectId, c.entityId);
      if (open.length) throw new ToolError(`Round ${open[0]!.round} of questions is still open. End your turn and wait for the answers.`);
      const qs = (a.questions as { text: string; options?: string[] }[]).map((q) => ({
        text: q.text.trim(),
        options: q.options?.map((o) => oneLine(o)).filter(Boolean) ?? null,
      }));
      const turn = store.runningTurn(c.sessionId);
      const rows = store.addQuestions(c.projectId, c.entityId, c.sessionId, turn?.id ?? null, qs);
      const round = rows[0]!.round;
      svc.appendMessage({
        entityId: c.entityId,
        sessionId: c.sessionId,
        turnId: turn?.id ?? null,
        role: 'assistant',
        kind: 'question',
        content: { round, questions: rows.map((r) => ({ id: r.id, text: r.text, options: r.options })) },
      });
      svc.setStatusLine(c.entityId, `${rows.length} question${rows.length === 1 ? '' : 's'} waiting for you · Round ${round}`);
      return `Posted ${rows.length} question${rows.length === 1 ? '' : 's'} (round ${round}). End your turn now; the answers will arrive as the next message.`;
    },
  },
  {
    name: 'propose_spec_change',
    description:
      'Propose spec changes. Planner: stages the ONE planning proposal of this round (each call replaces the staged files; finish_planning submits it). Implementer: files a spec-drift proposal for your task right away. Every file carries the base read_spec returned.',
    shape: {
      files: z.array(fileShape).max(40).describe('planner: [] clears the staged proposal'),
      title: z.string().min(1).describe(`short title, at most ${PROPOSAL_TITLE_MAX} characters`),
      summary: z.string().min(1),
      rationale: z.string(),
    },
    audience: ['planner', 'implementer'],
    run: (ctx, a) => {
      const c = session(ctx);
      const files = a.files as { path: string; content: string | null; base: string }[];
      const title = oneLine(String(a.title));
      if (!title || title.length > PROPOSAL_TITLE_MAX) throw new ToolError(`title must be 1–${PROPOSAL_TITLE_MAX} characters.`);
      if (c.role === 'planner') {
        const { req } = gatePlanner(ctx);
        const rid = req.frontmatter.id;
        if (files.length === 0) {
          ctx.deps.store.deletePlanningDrafts(c.projectId, rid);
          return 'Cleared the staged planning proposal; finish_planning now needs a Spec impact of "None — <reason>".';
        }
        const checked = ctx.svc.validateProposalFiles('agent', files);
        // R5-1: base markers are checked at staging — the planner must have read what it changes.
        const stale = checked.filter((f) => f.base !== baseMarker(readSpecFile(ctx.svc.repo.paths.spec, f.path)));
        if (stale.length) {
          throw new ToolError(
            `The base of ${stale.map((f) => `spec/${f.path}`).join(', ')} does not match the accepted spec. Read the file again with read_spec and pass its base (or "absent" for a new file).`,
          );
        }
        const adr = ctx.svc.adrConflicts(checked, { requestId: rid });
        if (adr.length) throw new ToolError(adr.join(' '));
        ctx.deps.store.stagePlanningDraft({
          projectId: c.projectId,
          requestId: rid,
          round: c.round,
          title,
          summary: String(a.summary).trim(),
          rationale: String(a.rationale ?? '').trim(),
          files: checked.map((f) => ({ path: f.path, content: f.content, base: f.base! })),
        });
        return `Staged ${checked.length} file${checked.length === 1 ? '' : 's'} for the planning proposal "${title}". It is submitted by finish_planning; calling propose_spec_change again replaces it.`;
      }
      // implementer: a drift proposal for its own task (direct path)
      const cur = assertCurrent(ctx);
      if (!cur.taskId) throw new ToolError('A drift proposal needs a task session.');
      if (!files.length) throw new ToolError('A drift proposal needs at least one file.');
      const doc = ctx.svc.createProposal(
        { actor: 'agent', callerEntityId: cur.taskId, callerTaskId: cur.taskId },
        { title, summary: String(a.summary), rationale: String(a.rationale ?? ''), files },
      );
      return `Created ${doc.frontmatter.id}; the user reviews it. Keep working unless the drift blocks you (then ask_user).`;
    },
  },
  {
    name: 'record_clarification',
    description:
      'After each round of answers: record your confidence (0–100), a one-line round summary, the assumptions you are making, and any conflicts with the existing spec. Reaching the threshold ends clarification.',
    shape: {
      confidence: z.number().int().min(0).max(100),
      round_summary: z.string().min(1),
      assumptions: z.array(z.string()).default([]),
      conflicts: z.array(z.string()).default([]),
    },
    audience: ['clarifier'],
    run: (ctx, a) => {
      const { req } = gateClarifier(ctx);
      const rid = req.frontmatter.id;
      if (req.frontmatter.status !== 'clarifying') throw new ToolError(`${rid} is ${req.frontmatter.status}, not clarifying.`);
      const r = ctx.svc.recordClarification(rid, {
        confidence: Number(a.confidence),
        summary: String(a.round_summary),
        assumptions: (a.assumptions as string[]) ?? [],
        conflicts: (a.conflicts as string[]) ?? [],
      });
      if (!r.reached) return `Recorded round ${r.round} at ${a.confidence}% (threshold ${r.threshold}%). Ask the next batch of questions with ask_user, then end your turn.`;
      const ev = ctx.svc.requestEvent('system', rid, { type: 'clarified' });
      if (!ev.ok) throw new ToolError(ev.reason);
      ctx.svc.setStatusLine(rid, `Clarified · ${a.confidence}% sure`);
      return 'Confidence reached; end your turn — the planner takes over.';
    },
  },
  {
    name: 'skip_clarification',
    description: 'The request is trivial and needs no questions: skip clarification with a short reason. End your turn afterwards; the planner takes over.',
    shape: { reason: z.string().min(1) },
    audience: ['clarifier'],
    run: (ctx, a) => {
      const { c, req } = gateClarifier(ctx);
      const rid = req.frontmatter.id;
      const ev = ctx.svc.requestEvent('agent', rid, { type: 'skip_clarification', reason: String(a.reason).trim() }, { callerEntityId: c.entityId });
      if (!ev.ok) throw new ToolError(ev.reason);
      return 'Clarification skipped; end your turn — the planner takes over.';
    },
  },
  {
    name: 'set_acceptance_criteria',
    description: "Write the request's Acceptance criteria section (Markdown; replaces it).",
    shape: { markdown: z.string().min(1) },
    audience: ['planner'],
    run: (ctx, a) => {
      const { req } = gatePlanner(ctx);
      ctx.svc.setRequestSection(req.frontmatter.id, 'Acceptance criteria', String(a.markdown));
      return 'Acceptance criteria saved.';
    },
  },
  {
    name: 'set_plan',
    description:
      "Write the plan header (replaces the whole header): goal (one sentence), architecture (2–3 sentences), tech_stack (one line), spec (the spec files it relies on, \"path\" or \"path#slug\"), global_constraints (project-wide requirements from the spec and the request, one line each), review_focus (up to 6 likely failure modes no task would otherwise test, most likely first; tag the covering test step with focus: [n]) and an optional short approach.",
    shape: {
      goal: z.string().min(1).max(300),
      architecture: z.string().min(1).max(1200),
      tech_stack: z.string().max(300).optional(),
      spec: z.array(z.string()).max(20).default([]),
      global_constraints: z.array(z.string().min(1).max(200)).max(12).default([]),
      review_focus: z.array(z.string().min(1).max(300)).max(6).default([]),
      approach: z.string().max(4000).default(''),
    },
    audience: ['planner'],
    run: (ctx, a) => {
      const { req } = gatePlanner(ctx);
      const spec = (a.spec as string[]) ?? [];
      for (const r of spec) {
        const [p, frag, extra] = r.split('#');
        if (extra !== undefined || (frag !== undefined && !/^[\p{L}\p{N}_-]+$/u.test(frag))) throw new ToolError(`spec: "${r}" is not "path" or "path#section-slug".`);
        normalizeSpecPath(p!.replace(/^spec\//i, ''));
      }
      const focus = ((a.review_focus as string[]) ?? []).map((x) => oneLine(x));
      ctx.svc.setRequestPlan(req.frontmatter.id, {
        goal: String(a.goal),
        architecture: String(a.architecture),
        tech_stack: a.tech_stack === undefined ? undefined : String(a.tech_stack),
        spec: spec.map((x) => x.replace(/^spec\//i, '')),
        global_constraints: ((a.global_constraints as string[]) ?? []).map((x) => oneLine(x)),
        review_focus: focus,
        approach: String(a.approach ?? ''),
      });
      // R15-6: the item numbers are what test steps tag
      const list = focus.length ? ` Review focus: ${focus.map((x, i) => `${i + 1}. ${clip(x, 60)}`).join(' · ')}. Tag the test step that covers item n with focus: [n]; renumbering the list means re-tagging those steps (update_task).` : '';
      return `Plan header saved (it replaces the whole header).${list}`;
    },
  },
  {
    name: 'create_task',
    description: `Create one draft task (one focused session that carries its own test cycle) under this request, with its Files, Interfaces and Steps (test first) — or no_tests with a reason. depends_on may name tasks you created earlier in this round. At most ${MAX_PLANNER_TASKS} tasks.`,
    shape: {
      title: z.string().min(1),
      description: z.string(),
      acceptance: z.string().default(''),
      spec_refs: z.array(z.string()).default([]),
      depends_on: z.array(z.string()).default([]),
      order: z.number().int().min(1).optional(),
      model: z.enum(MODEL_TIERS).optional().describe('model tier for this task: haiku = small mechanical, sonnet = normal, opus = design-heavy or risky'),
      model_reason: z.string().max(200).optional().describe('one line: why this tier'),
      ...contractShape,
    },
    audience: ['planner'],
    run: (ctx, a) => {
      const { req } = gatePlanner(ctx);
      argsSize(a);
      const rid = req.frontmatter.id;
      const tasks = req.frontmatter.tasks.map((t) => ctx.svc.repo.readTask(t)).filter((t): t is TaskDoc => !!t);
      const drafts = tasks.filter((t) => t.frontmatter.status === 'draft');
      if (drafts.length >= MAX_PLANNER_TASKS) throw new ToolError(`This request already has ${drafts.length} draft tasks (the limit is ${MAX_PLANNER_TASKS}). Make the tasks bigger or the plan smaller.`);
      const deps = [...new Set((a.depends_on as string[]) ?? [])];
      for (const d of deps) {
        if (!drafts.some((t) => t.frontmatter.id === d)) throw new ToolError(`depends_on: ${d} is not a draft task of ${rid}.`);
      }
      const refs = (a.spec_refs as string[]) ?? [];
      for (const r of refs) {
        const [p, frag, extra] = r.split('#');
        if (extra !== undefined || (frag !== undefined && !/^[\p{L}\p{N}_-]+$/u.test(frag))) throw new ToolError(`spec_refs: "${r}" is not "path" or "path#section-slug".`);
        normalizeSpecPath(p!);
      }
      const order = a.order as number | undefined;
      if (order !== undefined && order > drafts.length + 1) throw new ToolError(`order must be between 1 and ${drafts.length + 1}.`);
      const contract = contractOf(a);
      contractCheck(ctx, contract, new Set(drafts.map((t) => t.frontmatter.id)));
      const td = req.frontmatter.task_defaults;
      // M14 (§2.2): tiers are required when per-task tiers are on, ignored when off
      let tier: ModelTier | null = null;
      let reason: string | null = null;
      let capNote = '';
      if (ctx.svc.config().models.per_task) {
        if (!a.model) throw new ToolError('model is required: give every task a tier (haiku, sonnet or opus) with a one-line model_reason.');
        const rs = String(a.model_reason ?? '').replace(/[\r\n]+/g, ' ').trim();
        if (!rs) throw new ToolError('model_reason is required: one line saying why this tier.');
        const c = clampTier(ctx, a.model as ModelTier);
        tier = c.tier;
        capNote = c.note;
        reason = rs.slice(0, 200);
      }
      // R2-15d: planner tasks take plan_first and review settings from the request, never lead/start_now.
      const doc = ctx.svc.createTask('agent', {
        request: rid,
        title: String(a.title),
        description: String(a.description ?? ''),
        acceptance: String(a.acceptance ?? ''),
        createdVia: 'planner',
        plan_first: td?.plan_first,
        lead: false,
        review_rounds: td?.review_rounds,
        review_at: td?.review_at,
        depends_on: deps,
        spec_refs: refs,
        order,
        model: tier,
        model_reason: reason,
        model_set_by: tier ? 'planner' : null,
        ...definedContract(contract),
      });
      return `Created ${doc.frontmatter.id} (draft): ${doc.frontmatter.title}${tier ? ` · ${tier}${capNote}` : ''}`;
    },
  },
  {
    name: 'set_task_model',
    description: "Change one draft task's model tier and its one-line reason (for example to fix a plan reviewer's models finding). Only the model fields change.",
    shape: {
      task: z.string().regex(/^TASK-\d+$/),
      model: z.enum(MODEL_TIERS),
      model_reason: z.string().min(1).max(200),
    },
    audience: ['planner'],
    run: (ctx, a) => {
      const { req } = gatePlanner(ctx);
      const id = String(a.task);
      const t = ctx.svc.repo.readTask(id);
      if (!t || t.frontmatter.parent !== req.frontmatter.id || t.frontmatter.status !== 'draft') throw new ToolError(`${id} is not a draft task of ${req.frontmatter.id}.`);
      // S4: the user's tier choice is final; the planner never overwrites it
      if (t.frontmatter.model_set_by === 'user') throw new ToolError(`The user set ${id}'s model to ${t.frontmatter.model ?? 'inherit'}; it stays as the user chose.`);
      const c = clampTier(ctx, a.model as ModelTier);
      ctx.svc.setDraftTaskModel(id, c.tier, String(a.model_reason));
      return `${id} now runs on ${c.tier}${c.note}.`;
    },
  },
  {
    name: 'update_task',
    description:
      'Change one draft task in place (for example to fix a plan reviewer finding): any of title, description, acceptance, spec_refs, depends_on, files, interfaces, steps, no_tests ("" clears it). Fields you leave out stay. Model fields change only with set_task_model.',
    shape: {
      task: z.string().regex(/^TASK-\d+$/),
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      acceptance: z.string().optional(),
      spec_refs: z.array(z.string()).optional(),
      depends_on: z.array(z.string()).optional(),
      ...contractShape,
      model: z.unknown().optional().describe('not accepted: use set_task_model'),
      model_reason: z.unknown().optional().describe('not accepted: use set_task_model'),
    },
    audience: ['planner'],
    run: (ctx, a) => {
      const { req } = gatePlanner(ctx);
      argsSize(a);
      const rid = req.frontmatter.id;
      const id = String(a.task);
      const t = ctx.svc.repo.readTask(id);
      if (!t || t.frontmatter.parent !== rid || t.frontmatter.status !== 'draft') throw new ToolError(`${id} is not a draft task of ${rid}.`);
      if ((a as { model?: unknown }).model !== undefined || (a as { model_reason?: unknown }).model_reason !== undefined) throw new ToolError('update_task never changes the model; use set_task_model.');
      const drafts = req.frontmatter.tasks.map((x) => ctx.svc.repo.readTask(x)).filter((x): x is TaskDoc => x?.frontmatter.status === 'draft');
      const ids = new Set(drafts.map((x) => x.frontmatter.id));
      const deps = a.depends_on === undefined ? undefined : [...new Set(a.depends_on as string[])];
      if (deps) {
        for (const d of deps) if (d === id || !ids.has(d)) throw new ToolError(`depends_on: ${d} is not another draft task of ${rid}.`);
        // no cycles: nothing `id` would depend on may (transitively) depend on `id`
        const dep = new Map(drafts.map((x) => [x.frontmatter.id, x.frontmatter.id === id ? deps : x.frontmatter.depends_on]));
        const seen = new Set<string>();
        const stack = [...deps];
        while (stack.length) {
          const n = stack.pop()!;
          if (n === id) throw new ToolError(`depends_on: that would make a cycle through ${id}.`);
          if (seen.has(n)) continue;
          seen.add(n);
          stack.push(...(dep.get(n) ?? []));
        }
      }
      const refs = a.spec_refs as string[] | undefined;
      for (const r of refs ?? []) {
        const [p, frag, extra] = r.split('#');
        if (extra !== undefined || (frag !== undefined && !/^[\p{L}\p{N}_-]+$/u.test(frag))) throw new ToolError(`spec_refs: "${r}" is not "path" or "path#section-slug".`);
        normalizeSpecPath(p!);
      }
      const given = contractOf(a);
      const f = t.frontmatter;
      const merged = {
        files: given.files ?? f.files ?? [],
        interfaces: given.interfaces ?? f.interfaces ?? { consumes: [], produces: [] },
        steps: given.steps ?? f.steps ?? [],
        no_tests: given.no_tests !== undefined ? (given.no_tests.trim() ? given.no_tests : undefined) : f.no_tests,
      };
      contractCheck(ctx, merged, new Set([...ids].filter((x) => x !== id)));
      ctx.svc.updateDraftTask(id, {
        title: a.title === undefined ? undefined : String(a.title),
        description: a.description === undefined ? undefined : String(a.description),
        acceptance: a.acceptance === undefined ? undefined : String(a.acceptance),
        spec_refs: refs,
        depends_on: deps,
        ...definedContract(given),
      });
      const changed = Object.keys(a).filter((k) => k !== 'task' && a[k] !== undefined);
      return `Updated ${id}: ${changed.join(', ') || 'nothing'}.`;
    },
  },
  {
    name: 'finish_planning',
    description:
      'Submit the plan: needs ≥ 1 draft task, a Plan and Acceptance criteria. Pass the Spec impact text (e.g. "None — <reason>" when no spec file changes). An independent reviewer checks the plan first (when plan review is on); then the staged proposal (or a "No spec changes" proposal) goes to the user for approval. End your turn afterwards.',
    shape: { spec_impact: z.string().min(1).describe('what the plan changes in the spec, or "None — <reason>"') },
    audience: ['planner'],
    run: async (ctx, a) => {
      // async part first (git), then one synchronous unit (R5-1)
      const c0 = session(ctx);
      const baseCommit = c0.cwd && ctx.deps.head ? await ctx.deps.head(c0.cwd).catch(() => null) : null;
      const { c, req } = gatePlanner(ctx);
      const rid = req.frontmatter.id;
      const drafts = req.frontmatter.tasks.map((t) => ctx.svc.repo.readTask(t)).filter((t): t is TaskDoc => t?.frontmatter.status === 'draft');
      if (!drafts.length) throw new ToolError('Create at least one task with create_task first.');
      if (!getSection(req.sections, 'Plan')?.trim()) throw new ToolError('Write the plan with set_plan first.');
      if (!getSection(req.sections, 'Acceptance criteria')?.trim()) throw new ToolError('Write the acceptance criteria with set_acceptance_criteria first.');
      // M15 (§4, D15-4, R15-5): mechanical contract errors are refused here (also with plan review off)
      if (ctx.svc.config().plans.structured) {
        if (!hasPlanHeader(getSection(req.sections, 'Plan'))) throw new ToolError('The Plan has no structured header (it was written before structured plans, or as prose). Call set_plan with goal, architecture, tech_stack, spec, global_constraints and review_focus, then finish_planning again.');
        const errors = planChecks({ req, drafts, staged: ctx.svc.stagedForChecks(req) }).filter((x) => x.level === 'error');
        if (errors.length) throw new ToolError(`The plan has ${errors.length} contract error${errors.length === 1 ? '' : 's'}; fix them (update_task, set_plan) and call finish_planning again:\n${errors.map((x) => `- ${x.text}`).join('\n')}`);
      }
      const impact = String(a.spec_impact).trim();
      const staged = ctx.deps.store.planningDraft(c.projectId, rid, c.round);
      // review #7: staged files ⇔ a Spec impact that is not "None"
      const none = /^none(?![a-z])/i.test(impact);
      if (none && staged?.files.length) throw new ToolError('spec_impact says "None" but spec changes are staged. Describe the spec impact, or clear them with propose_spec_change(files: []).');
      if (!none && !staged?.files.length) throw new ToolError('No spec changes are staged. Stage them with propose_spec_change, or pass a spec_impact starting with "None — <reason>".');
      const title = staged?.title ?? clip(oneLine(`Plan: ${req.frontmatter.title}`), PROPOSAL_TITLE_MAX);
      const rr = ctx.deps.store.requestRound(c.projectId, rid);
      if (ctx.svc.config().plan_review.rounds > 0) {
        // M12 (R12-1): no proposal yet — validate as createProposal would, record Spec impact and
        // the base commit, keep the staged draft, and hand the plan to an independent reviewer.
        if (staged?.files.length) {
          const checked = ctx.svc.validateProposalFiles('agent', staged.files);
          const adr = ctx.svc.adrConflicts(checked, { requestId: rid });
          if (adr.length) throw new ToolError(adr.join(' '));
        }
        ctx.svc.setRequestSection(rid, 'Spec impact', impact);
        ctx.deps.store.setPlanState(c.projectId, rid, { planState: 'reviewing', finishedRevision: rr.revision, finishedRound: c.round, baseCommit });
        const used = ctx.deps.store.planReviewsUsed(c.projectId, rid, c.round, rr.planEpoch);
        ctx.svc.setStatusLine(rid, `Plan + ${drafts.length} task${drafts.length === 1 ? '' : 's'} drafted — independent review next`);
        return `Submitted: the plan (${staged?.files.length ? `${staged.files.length} spec file${staged.files.length === 1 ? '' : 's'}` : 'no spec changes'}, ${drafts.length} task${drafts.length === 1 ? '' : 's'}) goes to an independent plan reviewer (review ${used + 1} of ${ctx.svc.config().plan_review.rounds}) before the user sees it. End your turn now.`;
      }
      const doc = ctx.svc.createProposal(
        { actor: 'agent', callerEntityId: rid },
        {
          title,
          summary: staged?.summary ?? `No spec changes. ${impact}`,
          rationale: staged?.rationale ?? impact,
          files: staged?.files ?? [],
          baseCommit,
          specImpact: impact,
        },
      );
      ctx.deps.store.deletePlanningDrafts(c.projectId, rid);
      ctx.deps.store.setFinishedRound(c.projectId, rid, c.round);
      ctx.deps.store.setPlanState(c.projectId, rid, { planState: 'proposed', finishedRevision: rr.revision });
      ctx.svc.setStatusLine(rid, `Plan + ${drafts.length} task${drafts.length === 1 ? '' : 's'} drafted`);
      return `Done: ${doc.frontmatter.id} (${doc.files.length ? `${doc.files.length} spec file${doc.files.length === 1 ? '' : 's'}` : 'no spec changes'}) and ${drafts.length} task${drafts.length === 1 ? '' : 's'} wait for the user's approval. End your turn.`;
    },
  },
  {
    name: 'create_todo',
    description:
      'File follow-up work outside your scope. Without parent: a new request. With parent (an active request, or a task of one): a task that always plans first. At most 5 per session.',
    shape: { title: z.string().min(1), description: z.string(), parent: z.string().optional() },
    audience: WORKERS_AND_TERMINAL,
    run: (ctx, a) => {
      const c = ctx.caller;
      const { store, svc } = { store: ctx.deps.store, svc: ctx.svc };
      if (c.kind === 'session') {
        assertCurrent(ctx);
        const n = store.getSession(c.sessionId)?.todoCount ?? 0;
        if (n >= MAX_TODOS_PER_SESSION) throw new ToolError(`This session already filed ${n} todos (the limit is ${MAX_TODOS_PER_SESSION}).`);
      }
      const title = oneLine(String(a.title));
      const description = String(a.description ?? '').trim();
      const parent = (a.parent as string | undefined)?.trim() || null;
      let id: string;
      if (!parent) {
        const doc = svc.createRequest('agent', { title, text: description ? `${title}\n\n${description}` : title });
        id = doc.frontmatter.id;
      } else {
        let rid: EntityId;
        if (/^REQ-\d+$/.test(parent)) rid = svc.getRequest(parent).frontmatter.id;
        else if (/^TASK-\d+$/.test(parent)) rid = svc.getTask(parent).frontmatter.parent;
        else throw new ToolError(`parent must be a REQ- or TASK- id, not "${parent}".`);
        const req = svc.getRequest(rid);
        // review #2: only under an active request; a request being planned gets tasks through create_task
        if (req.frontmatter.status !== 'active' && req.frontmatter.status !== 'verifying') {
          throw new ToolError(
            `${rid} is ${req.frontmatter.status}; todos can only go under an active request${c.kind === 'session' && c.requestId === rid ? ' (the planner adds tasks to a request being planned with create_task)' : ''}. File it without a parent to make a new request.`,
          );
        }
        const doc = svc.createTask('agent', { request: rid, title, description, createdVia: 'todo', plan_first: true, lead: false });
        id = doc.frontmatter.id;
      }
      if (c.kind === 'session') store.bumpTodoCount(c.sessionId);
      return `Filed ${id}.`;
    },
  },
  {
    name: 'list_todos',
    description: 'List the board: requests and tasks (optionally filtered by status and/or request id).',
    shape: { filter: z.object({ status: z.string().optional(), request: z.string().optional() }).optional() },
    audience: WORKERS_AND_TERMINAL,
    run: (ctx, a) => {
      const f = (a.filter ?? {}) as { status?: string; request?: string };
      const reqs = ctx.svc.repo.listRequests().filter((r) => (!f.request || r.frontmatter.id === f.request) && (!f.status || r.frontmatter.status === f.status));
      const tasks = ctx.svc.repo.listTasks().filter((t) => (!f.request || t.frontmatter.parent === f.request) && (!f.status || t.frontmatter.status === f.status));
      const lines = [
        `Requests (${reqs.length}):`,
        ...reqs.map((r) => `${r.frontmatter.id} [${r.frontmatter.status}] ${r.frontmatter.title}`),
        `Tasks (${tasks.length}):`,
        ...tasks.map(taskLine),
      ];
      return lines.join('\n');
    },
  },
  {
    name: 'get_todo',
    description: 'Read one request or task (status, sections).',
    shape: { id: z.string().min(1) },
    audience: WORKERS_AND_TERMINAL,
    run: (ctx, a) => {
      const id = String(a.id).trim();
      if (/^REQ-\d+$/.test(id)) {
        const r = ctx.svc.getRequest(id);
        const f = r.frontmatter;
        return [
          `${f.id} [${f.status}] ${f.title}`,
          `confidence: ${f.confidence ?? 'unset'} · tasks: ${f.tasks.join(', ') || 'none'} · proposal: ${f.proposal ?? 'none'}`,
          ...r.sections.filter((s) => s.content.trim()).map((s) => `## ${s.heading}\n${clip(s.content, 4000)}`),
        ].join('\n\n');
      }
      if (/^TASK-\d+$/.test(id)) {
        const t = ctx.svc.getTask(id);
        const f = t.frontmatter;
        return [
          taskLine(t),
          `depends_on: ${f.depends_on.join(', ') || 'none'} · spec_refs: ${f.spec_refs.join(', ') || 'none'} · plan_first: ${f.plan_first}`,
          ...t.sections.filter((s) => s.content.trim()).map((s) => `## ${s.heading}\n${clip(s.content, 4000)}`),
        ].join('\n\n');
      }
      throw new ToolError(`"${id}" is not a REQ- or TASK- id.`);
    },
  },
  // ---------------------------------------------------------------- M6: reviewer
  {
    name: 'submit_review',
    description:
      'Submit your review verdict for this round: "approve" or "changes_requested", a short summary, and concrete findings (severity high/medium/low, optional file and line, text). Call it exactly once, then end your turn.',
    shape: {
      verdict: z.enum(['approve', 'changes_requested']),
      summary: z.string().min(1),
      findings: z
        .array(z.object({ severity: z.enum(['high', 'medium', 'low']), file: z.string().optional(), line: z.number().int().min(1).optional(), text: z.string().min(1) }))
        .max(MAX_FINDINGS)
        .default([]),
      confidence: z.number().int().min(0).max(100).optional().describe('plan stage: estimated % likelihood the plan succeeds as written'),
      confidence_rationale: z.string().max(1000).optional(),
    },
    audience: ['reviewer'],
    entity: 'task',
    run: (ctx, a) => {
      const c = assertCurrent(ctx);
      if (c.role !== 'reviewer' || !c.taskId) throw new ToolError('Only the AI reviewer of a task can submit a review.');
      const t = ctx.svc.getTask(c.taskId).frontmatter;
      const stage = t.status === 'ai_review_plan' ? 'plan' : t.status === 'ai_review_changes' ? 'changes' : null;
      if (!stage) throw new ToolError(`${t.id} is ${t.status}; there is no AI review round to submit.`);
      const findings = ((a.findings as { severity: 'high' | 'medium' | 'low'; file?: string; line?: number; text: string }[]) ?? []).map((f) => ({
        severity: f.severity,
        ...(f.file ? { file: oneLine(f.file).slice(0, 300) } : {}),
        ...(f.line ? { line: f.line } : {}),
        text: f.text.trim().slice(0, 2000),
      }));
      // M14 (§4, D14-13, D14-14): the confidence bar at the plan stage; no score at the changes stage
      const bar = confidenceBar(ctx);
      const conf = a.confidence as number | undefined;
      if (stage === 'changes' && conf !== undefined) throw new ToolError('confidence is only for plan reviews; leave it out at the changes stage.');
      if (stage === 'plan' && bar > 0 && conf === undefined) throw new ToolError('confidence is required for a plan review: your estimated % likelihood that the plan succeeds as written.');
      if (stage === 'plan' && bar > 0 && conf !== undefined && conf < bar && a.verdict === 'approve')
        throw new ToolError(`Your confidence ${conf} is below the bar ${bar}: submit changes_requested with findings that would raise it.`);
      // M15 (D15-7, R15-13): at the plan stage a high finding always means changes requested
      if (stage === 'plan' && a.verdict === 'approve' && findings.some((f) => f.severity === 'high')) throw new ToolError(HIGH_FINDING_REFUSAL);
      const belowBar = stage === 'plan' && bar > 0 && conf !== undefined && conf < bar;
      let r;
      let step: StepResult | null = null;
      try {
        r = ctx.deps.store.addReview({
          projectId: c.projectId,
          taskId: t.id,
          stage,
          verdict: a.verdict as 'approve' | 'changes_requested',
          summary: String(a.summary).trim().slice(0, 4000),
          findings,
          sessionId: c.sessionId,
          confidence: stage === 'plan' ? (conf ?? null) : null,
          belowBar,
          // M14 (§3.2, R6-1): the escalation step is written in the same unit as the verdict
          then: (review) => {
            step = escalateOnChangesRequested(ctx.deps.store, ctx.svc, { entityId: t.id, review });
          },
        });
      } catch (e) {
        throw new ToolError(e instanceof Error ? e.message : String(e));
      }
      const turn = ctx.deps.store.runningTurn(c.sessionId);
      ctx.svc.appendMessage({
        entityId: t.id,
        sessionId: c.sessionId,
        turnId: turn?.id ?? null,
        role: 'assistant',
        kind: 'review',
        content: { reviewId: r.review.id, stage, round: r.review.round, rounds: t.review_rounds, verdict: r.review.verdict, summary: r.review.summary, findings, ...(stage === 'plan' && conf !== undefined ? { confidence: conf, bar, belowBar, confidenceRationale: String(a.confidence_rationale ?? '').slice(0, 1000) } : {}) },
      });
      noteStep(ctx, t.id, step);
      return `Review recorded (round ${r.review.round} of ${t.review_rounds}, ${stage} stage)${belowBar ? ' — below the bar → changes requested' : ''}. End your turn now.`;
    },
  },
  // ---------------------------------------------------------------- M12: request plan reviewer (R12-5)
  {
    name: 'read_staged_plan',
    description:
      'Read the plan under review (read-only, paged): part "overview" (request, acceptance criteria, plan header with review focus, Spec impact), "tasks" (every draft task in full: Files, Interfaces, Steps, no-tests reason), "files" (the file map and every Specboard check), "proposal" (the staged spec proposal: per file the proposed content and the diff against the accepted spec), or "file" with a spec path (one proposed file in full). Long parts are split into pages; pass page to continue.',
    shape: {
      part: z.enum(['overview', 'tasks', 'files', 'proposal', 'file']).default('overview'),
      path: z.string().optional().describe('part "file": the spec path, e.g. "features/auth.md"'),
      page: z.number().int().min(1).default(1),
    },
    audience: ['reviewer'],
    entity: 'request',
    run: (ctx, a) => {
      const c = gatePlanReviewer(ctx, { reading: true });
      return stagedPlanPage(ctx, c, String(a.part ?? 'overview') as StagedPart, a.path as string | undefined, Number(a.page ?? 1));
    },
  },
  {
    name: 'submit_plan_review',
    description:
      'Submit your verdict on the plan: "approve" or "changes_requested", a short summary, concrete findings (severity high/medium/low; area criteria/tasks/dependencies/spec/scope/risk/models/interfaces/files/tests/placeholders/proportion; optional target: a draft TASK id or a spec path; text), and your confidence (0–100) that the plan succeeds as written with a rationale. A high finding means changes_requested. Call it exactly once, then end your turn.',
    shape: {
      verdict: z.enum(['approve', 'changes_requested']),
      summary: z.string().min(1),
      findings: z
        .array(
          z.object({
            severity: z.enum(['high', 'medium', 'low']),
            area: z.enum(PLAN_REVIEW_AREAS),
            target: z.string().optional(),
            text: z.string().min(1),
          }),
        )
        .max(MAX_FINDINGS)
        .default([]),
      confidence: z.number().int().min(0).max(100).optional().describe('estimated % likelihood the plan succeeds as written, on the assigned models'),
      confidence_rationale: z.string().max(1000).optional(),
    },
    audience: ['reviewer'],
    entity: 'request',
    run: (ctx, a) => {
      const c = gatePlanReviewer(ctx, { reading: false });
      // M14 (§4, D14-14): enforced in the tool — an approval below the bar is never stored
      const bar = confidenceBar(ctx);
      const conf = a.confidence as number | undefined;
      const rationale = String(a.confidence_rationale ?? '').trim();
      if (bar > 0 && conf === undefined) throw new ToolError('confidence is required: your estimated % likelihood (0–100) that the plan succeeds as written, with a confidence_rationale.');
      if (bar > 0 && !rationale) throw new ToolError('confidence_rationale is required: say why, and what would raise the number.');
      if (bar > 0 && conf !== undefined && conf < bar && a.verdict === 'approve') throw new ToolError(`Your confidence ${conf} is below the bar ${bar}: submit changes_requested with findings that would raise it.`);
      // M15 (D15-7): a high finding always means changes requested
      if (a.verdict === 'approve' && ((a.findings as { severity: string }[]) ?? []).some((f) => f.severity === 'high')) throw new ToolError(HIGH_FINDING_REFUSAL);
      const belowBar = bar > 0 && conf !== undefined && conf < bar;
      let step: StepResult | null = null;
      const rid = c.entityId;
      const rr = ctx.deps.store.requestRound(c.projectId, rid);
      const findings = ((a.findings as { severity: 'high' | 'medium' | 'low'; area: PlanReviewArea; target?: string; text: string }[]) ?? []).map((f) => ({
        severity: f.severity,
        area: f.area,
        ...(f.target?.trim() ? { target: oneLine(f.target).slice(0, 300) } : {}),
        text: f.text.trim().slice(0, 2000),
      }));
      let r;
      try {
        r = ctx.deps.store.addPlanReview({
          projectId: c.projectId,
          requestId: rid,
          planningRound: rr.round,
          revision: rr.revision,
          planEpoch: rr.planEpoch,
          verdict: a.verdict as 'approve' | 'changes_requested',
          summary: String(a.summary).trim().slice(0, 4000),
          findings,
          sessionId: c.sessionId,
          confidence: conf ?? null,
          belowBar,
          then: (review) => {
            step = escalateOnChangesRequested(ctx.deps.store, ctx.svc, { entityId: rid, review });
          },
        });
      } catch (e) {
        throw new ToolError(e instanceof Error ? e.message : String(e));
      }
      const rounds = ctx.svc.config().plan_review.rounds;
      const turn = ctx.deps.store.runningTurn(c.sessionId);
      ctx.svc.appendMessage({
        entityId: rid,
        sessionId: c.sessionId,
        turnId: turn?.id ?? null,
        role: 'assistant',
        kind: 'review',
        content: { reviewId: r.review.id, stage: 'request_plan', round: r.review.round, rounds, revision: rr.revision, verdict: r.review.verdict, summary: r.review.summary, findings, ...(conf !== undefined ? { confidence: conf, bar, belowBar, confidenceRationale: rationale.slice(0, 1000) } : {}) },
      });
      noteStep(ctx, rid, step);
      return `Plan review recorded (review ${r.review.round} of ${rounds}${conf !== undefined ? `, confidence ${conf}%` : ''})${belowBar ? ' — below the bar → changes requested' : ''}. End your turn now.`;
    },
  },
  // ---------------------------------------------------------------- M14: verifier (§12)
  {
    name: 'submit_verification',
    description:
      'Submit the verification verdict once: "pass" or "fail", a summary, one entry per numbered acceptance criterion (index, met/not_met/unverifiable, evidence: file:line, test names, output), and on fail up to 6 small follow-up tasks (title, description, acceptance, model tier, model_reason). Then end your turn.',
    shape: {
      verdict: z.enum(['pass', 'fail']),
      summary: z.string().min(1).max(4000),
      criteria: z
        .array(z.object({ index: z.number().int().min(1), status: z.enum(['met', 'not_met', 'unverifiable']), evidence: z.string().min(1).max(2000) }))
        .min(1)
        .max(30),
      followups: z
        .array(
          z.object({
            title: z.string().min(1).max(120),
            description: z.string().min(1).max(4000),
            acceptance: z.string().max(4000).default(''),
            model: z.enum(MODEL_TIERS),
            model_reason: z.string().min(1).max(200),
          }),
        )
        .max(6)
        .default([]),
    },
    audience: ['verifier'],
    entity: 'request',
    run: (ctx, a) => {
      const c = assertCurrent(ctx);
      if (c.role !== 'verifier' || !c.entityId.startsWith('REQ-')) throw new ToolError('Only the verifier of a request can do this.');
      const req = ctx.svc.getRequest(c.entityId);
      if (req.frontmatter.status !== 'verifying') throw new ToolError(`${c.entityId} is ${req.frontmatter.status}; there is nothing to verify.`);
      const run = ctx.deps.store.verificationForSession(c.sessionId);
      if (!run || run.state !== 'reviewing') throw new ToolError('This verification run is not waiting for a verdict; end your turn.');
      if (run.verdict) throw new ToolError('You already submitted your verdict; end your turn.');
      const texts = parseCriteria(getSection(req.sections, 'Acceptance criteria'));
      const sub = a as unknown as VerificationSubmission;
      const problem = verificationProblem(sub, texts.length, run.results ?? []);
      if (problem) throw new ToolError(problem);
      const criteria = [...sub.criteria].sort((x, y) => x.index - y.index).map((x) => ({ index: x.index, text: texts[x.index - 1] ?? '', status: x.status, evidence: x.evidence.trim().slice(0, 2000) }));
      const followups = (sub.followups ?? []).map((f) => ({ title: oneLine(f.title).slice(0, 120), description: f.description.trim(), acceptance: (f.acceptance ?? '').trim(), model: f.model, model_reason: oneLine(f.model_reason).slice(0, 200) }));
      const ok = ctx.deps.store.recordVerificationVerdict(run.id, { verdict: sub.verdict, summary: sub.summary.trim(), criteria, followups, sessionId: c.sessionId });
      if (!ok) throw new ToolError('The verdict could not be recorded (the run changed meanwhile); end your turn.');
      const turn = ctx.deps.store.runningTurn(c.sessionId);
      ctx.svc.appendMessage({ entityId: c.entityId, sessionId: c.sessionId, turnId: turn?.id ?? null, role: 'assistant', kind: 'status', content: { text: `Verification verdict: ${sub.verdict} — ${sub.summary.trim().slice(0, 300)}`, verification: { run: run.run, verdict: sub.verdict } } });
      return `Verification recorded (${sub.verdict}, run ${run.run}). End your turn now.`;
    },
  },
  // ---------------------------------------------------------------- M7: lead tools
  {
    name: 'create_subtask',
    description:
      "Start a subtask: its own agent on a branch made from your branch's current state, with no plan step. Call it only when your files are in a consistent state (they are committed as a checkpoint first). At most 8 open subtasks. Returns the subtask id.",
    shape: { title: z.string().min(1), description: z.string().min(1) },
    audience: ['implementer'],
    leadOnly: true,
    run: async (ctx, a) => {
      const c = assertCurrent(ctx);
      const lead = leadTask(ctx, c);
      if (lead.status !== 'in_progress') throw new ToolError(`${lead.id} is ${lead.status}; subtasks can be created only while implementing.`);
      const open = ctx.svc.repo.listTasks().filter((t) => t.frontmatter.parent_task === lead.id && !['done', 'abandoned'].includes(t.frontmatter.status));
      if (open.length >= MAX_OPEN_SUBTASKS) throw new ToolError(`${lead.id} already has ${open.length} open subtasks (the limit is ${MAX_OPEN_SUBTASKS}). Wait for some to finish and merge them first.`);
      const ops = leadOps(ctx);
      // async part first (git checkpoint), then synchronous board writes
      const sha = await ops.checkpoint(c);
      // review fix #5: the lead may have been stopped or moved on during the checkpoint
      assertCurrent(ctx);
      const now = ctx.svc.getTask(lead.id).frontmatter.status;
      if (now !== 'in_progress') throw new ToolError(`${lead.id} is ${now} now; no subtask was created.`);
      const doc = ctx.svc.createTask('agent', {
        request: lead.parent,
        title: String(a.title),
        description: String(a.description),
        createdVia: 'subtask',
        parent_task: lead.id,
        plan_first: false,
        lead: false,
        review_rounds: 0,
        review_at: ['changes'],
      });
      const sid = doc.frontmatter.id;
      const turn = ctx.deps.store.runningTurn(c.sessionId);
      ctx.deps.store.addSubtaskMerge({ projectId: c.projectId, leadTask: lead.id, subtask: sid, kind: 'checkpoint', mergeSha: sha, turnId: turn?.id ?? null });
      if (sha) {
        await ops.forkBranch(c.projectId, sid, sha);
        ctx.deps.store.setForkSha(c.projectId, sid, sha);
      }
      ops.start(c.projectId, sid);
      // review fix #10: no free slot → the subtask cannot start until this turn ends
      const slot = ops.waitingForSlot(c.projectId, sid) ? ` End your turn now — ${sid} cannot start until you do (no free agent slot).` : '';
      return `Created and started ${sid}: ${doc.frontmatter.title}${sha ? ` (branch from ${sha.slice(0, 10)})` : ''}. Use wait_todo(${sid}) and end your turn; you will be resumed when it finishes.${slot}`;
    },
  },
  {
    name: 'wait_todo',
    description: 'Wait for one of your subtasks. If it is finished you get its summary, branch and diff stat now; otherwise end your turn and you will be resumed when it finishes.',
    shape: { id: z.string().min(1) },
    audience: ['implementer'],
    leadOnly: true,
    run: async (ctx, a) => {
      const c = assertCurrent(ctx);
      const lead = leadTask(ctx, c);
      const sub = ownSubtask(ctx, lead.id, String(a.id).trim());
      const st = sub.frontmatter.status;
      if (st === 'review' || st === 'done' || st === 'abandoned') return leadOps(ctx).report(c.projectId, sub.frontmatter.id);
      ctx.deps.store.addWait(c.projectId, lead.id, sub.frontmatter.id);
      if (leadOps(ctx).waitingForSlot(c.projectId, sub.frontmatter.id)) return `Waiting. End your turn now — ${sub.frontmatter.id} cannot start until you do (no free agent slot). You will be resumed when it finishes.`;
      return `Waiting. End your turn; you will be resumed when ${sub.frontmatter.id} finishes.`;
    },
  },
  {
    name: 'message_todo',
    description: 'Send a message to one of your subtasks (a running one gets it now; a finished one in review starts another turn with it).',
    shape: { id: z.string().min(1), text: z.string().min(1) },
    audience: ['implementer'],
    leadOnly: true,
    run: async (ctx, a) => {
      const c = assertCurrent(ctx);
      const lead = leadTask(ctx, c);
      const sub = ownSubtask(ctx, lead.id, String(a.id).trim());
      const st = sub.frontmatter.status;
      if (st === 'done' || st === 'abandoned') throw new ToolError(`${sub.frontmatter.id} is ${st}; it can't take messages.`);
      return leadOps(ctx).message(c.projectId, sub.frontmatter.id, String(a.text).trim(), lead.id);
    },
  },
  {
    name: 'merge_subtask',
    description:
      "Merge a finished subtask (in review) into your branch, in your worktree. On a conflict the merge stays in progress: resolve the listed files by editing them; Specboard concludes the merge when your turn ends.",
    shape: { id: z.string().min(1) },
    audience: ['implementer'],
    leadOnly: true,
    run: async (ctx, a) => {
      const c = assertCurrent(ctx);
      const lead = leadTask(ctx, c);
      const sub = ownSubtask(ctx, lead.id, String(a.id).trim());
      if (sub.frontmatter.status !== 'review') throw new ToolError(`${sub.frontmatter.id} is ${sub.frontmatter.status}; only a finished subtask (in review) can be merged.`);
      return leadOps(ctx).merge(c, sub.frontmatter.id);
    },
  },
];

/** M15 (D15-7): the refusal of an approval that carries a high finding. */
export const HIGH_FINDING_REFUSAL = 'Request changes: you reported a high finding.';

interface Contract {
  files?: PlanFile[];
  interfaces?: TaskInterfaces;
  steps?: PlanStep[];
  no_tests?: string;
}

function contractOf(a: Record<string, unknown>): Contract {
  const out: Contract = {};
  if (a.files !== undefined) out.files = a.files as PlanFile[];
  if (a.interfaces !== undefined) {
    const i = a.interfaces as Partial<TaskInterfaces>;
    out.interfaces = { consumes: i.consumes ?? [], produces: i.produces ?? [] };
  }
  if (a.steps !== undefined) out.steps = (a.steps as PlanStep[]).map((s) => ({ ...s, text: s.text.trim() }));
  if (a.no_tests !== undefined) out.no_tests = String(a.no_tests);
  return out;
}

function definedContract(c: Contract): Contract {
  return Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)) as Contract;
}

/** R15-10: a create_task / update_task call over 16 KB (serialized) is refused. */
function argsSize(a: Record<string, unknown>): void {
  const n = Buffer.byteLength(JSON.stringify(a), 'utf8');
  if (n > MAX_TASK_ARGS_BYTES) throw new ToolError(`These task arguments are ${Math.round(n / 1024)} KB; the limit is 16 KB. Make the task smaller (split it), shorten the steps, or drop code that is not exact copy.`);
}

/** §4 (structured plans on): the contract rules of create_task / update_task. */
function contractCheck(ctx: Ctx, c: { files?: PlanFile[]; interfaces?: TaskInterfaces; steps?: PlanStep[]; no_tests?: string | null }, drafts: ReadonlySet<string>): void {
  if (!ctx.svc.config().plans.structured) return;
  const no = c.no_tests === undefined || c.no_tests === null ? undefined : c.no_tests;
  const problems = taskContractProblems({ files: c.files ?? [], interfaces: c.interfaces ?? { consumes: [], produces: [] }, steps: c.steps ?? [], no_tests: no }, drafts);
  if (problems.length) throw new ToolError(`The task contract is incomplete:\n${problems.map((p) => `- ${p}`).join('\n')}`);
}

/** M12 (R12-5): the current reviewer session of a request whose plan is under review. */
function gatePlanReviewer(ctx: Ctx, opts: { reading: boolean }): SessionCaller {
  const c = assertCurrent(ctx);
  if (c.role !== 'reviewer' || !c.entityId.startsWith('REQ-')) throw new ToolError('Only the plan reviewer of a request can do this.');
  const f = ctx.svc.getRequest(c.entityId).frontmatter;
  if (!(f.status === 'clarifying' || (f.status === 'intake' && f.clarification_skipped === true))) throw new ToolError(`${c.entityId} is ${f.status}; there is no plan under review.`);
  const rr = ctx.deps.store.requestRound(c.projectId, c.entityId);
  if (rr.round !== c.round || rr.planState !== 'reviewing') throw new ToolError('The plan is no longer under review; end your turn.');
  if (!opts.reading && ctx.deps.store.reviewForSession(c.sessionId)) throw new ToolError('You already submitted your verdict; end your turn.');
  return c;
}

type StagedPart = 'overview' | 'tasks' | 'files' | 'proposal' | 'file';
/** Page size of read_staged_plan (characters). */
export const STAGED_PAGE_CHARS = 16_000;

function paged(text: string, page: number, what: string): string {
  const pages = Math.max(1, Math.ceil(text.length / STAGED_PAGE_CHARS));
  const p = Math.min(Math.max(1, page), pages);
  const body = text.slice((p - 1) * STAGED_PAGE_CHARS, p * STAGED_PAGE_CHARS);
  return pages === 1 ? body : `${body}\n\n[${what}: page ${p} of ${pages}${p < pages ? `; call again with page: ${p + 1}` : ''}]`;
}

function draftTaskText(t: TaskDoc): string {
  const f = t.frontmatter;
  const sec = (h: string) => getSection(t.sections, h)?.trim() ?? '';
  return [
    `### ${f.id} (order ${f.order}): ${f.title}`,
    `depends_on: ${f.depends_on.join(', ') || 'none'} · spec_refs: ${f.spec_refs.join(', ') || 'none'} · model: ${f.model ? `${f.model}${f.model_reason ? ` (${f.model_reason})` : ''}` : 'inherit'}`,
    sec('Description') ? `Description:\n${sec('Description')}` : 'Description: (none)',
    sec('Acceptance criteria') ? `Acceptance criteria:\n${sec('Acceptance criteria')}` : 'Acceptance criteria: (none)',
    ...contractText(f),
  ].join('\n');
}

/** M15 (§5.1): a task's Files, Interfaces, Steps and no-tests reason as reviewers read them. */
export function contractText(f: TaskDoc['frontmatter'], opts: { steps?: boolean } = {}): string[] {
  const out: string[] = [];
  if (f.files?.length) out.push(`Files:\n${f.files.map((x) => `- ${x.action} ${x.path} — ${x.role}`).join('\n')}`);
  const i = f.interfaces;
  if (i?.consumes.length) out.push(`Consumes:\n${i.consumes.map((x) => `- ${x.name}: ${x.signature} (from ${x.from})`).join('\n')}`);
  if (i?.produces.length) out.push(`Produces:\n${i.produces.map((x) => `- ${x.name}: ${x.signature}`).join('\n')}`);
  if (opts.steps !== false && (f.steps?.length || f.no_tests)) out.push(`Steps:\n${renderSteps(f.steps ?? [], f.no_tests)}`);
  else if (f.no_tests) out.push(`No tests: ${f.no_tests}`);
  return out;
}

/** M12 (R12-5, R12-8): one page of the staged plan for the reviewer. */
export function stagedPlanText(svc: ProjectService, store: Store, rid: string, part: StagedPart, specPath?: string): string {
  const req = svc.getRequest(rid);
  const rr = store.requestRound(svc.id, rid);
  const staged = store.planningDraft(svc.id, rid, rr.round);
  const sec = (h: string) => getSection(req.sections, h)?.trim() ?? '';
  if (part === 'overview') {
    return [
      `# ${rid}: ${req.frontmatter.title}`,
      `## Original request\n${sec('Original request') || '(none)'}`,
      `## Acceptance criteria\n${sec('Acceptance criteria') || '(none)'}`,
      `## Plan\n${sec('Plan') || '(none)'}`,
      `## Spec impact\n${sec('Spec impact') || '(none)'}`,
    ].join('\n\n');
  }
  if (part === 'tasks') {
    const drafts = req.frontmatter.tasks.map((t) => svc.repo.readTask(t)).filter((t): t is TaskDoc => t?.frontmatter.status === 'draft');
    const focus = req.frontmatter.review_focus ?? [];
    const head = focus.length ? `Review focus (tag numbers):\n${focus.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n\n` : '';
    return drafts.length ? head + drafts.map(draftTaskText).join('\n\n') : '(no draft tasks)';
  }
  if (part === 'files') {
    // M15 (R15-8): the file map and every check
    const drafts = req.frontmatter.tasks.map((t) => svc.repo.readTask(t)).filter((t): t is TaskDoc => t?.frontmatter.status === 'draft');
    const map = fileMap(drafts);
    const checks = svc.config().plans.structured ? planChecks({ req, drafts, staged: svc.stagedForChecks(req) }) : [];
    return [
      `# File map (${map.length} file${map.length === 1 ? '' : 's'})`,
      map.length ? map.map((e) => `- ${e.path}: ${e.uses.map((u) => `${u.task} ${u.action} (${u.role})`).join('; ')}${e.overlap ? ` — OVERLAP: ${e.overlap}` : ''}`).join('\n') : '(no files listed)',
      `# Specboard checks (${checks.length})`,
      checks.length ? checks.map((x) => `- ${checkLine(x)}`).join('\n') : '(none)',
    ].join('\n\n');
  }
  if (!staged?.files.length) return `No spec changes are staged. The planner's Spec impact claims: ${sec('Spec impact') || '(none)'}\nCheck that claim against the plan and the spec.`;
  if (part === 'file') {
    if (!specPath) throw new ToolError('part "file" needs a path.');
    const f = staged.files.find((x) => x.path.toLowerCase() === specPath.toLowerCase());
    if (!f) throw new ToolError(`spec/${specPath} is not in the staged proposal (it has: ${staged.files.map((x) => x.path).join(', ')}).`);
    return f.content === null ? `spec/${f.path} is deleted by the proposal.` : `# spec/${f.path} (proposed)\n\n${toLf(f.content)}`;
  }
  const out = [`# Staged spec proposal: ${staged.title}`, `Summary: ${staged.summary}`, staged.rationale ? `Rationale: ${staged.rationale}` : ''];
  for (const f of staged.files) {
    const cur = readSpecFile(svc.repo.paths.spec, f.path);
    const kind = f.content === null ? 'deleted' : cur === null ? 'new' : 'modified';
    const diff = createPatch(`spec/${f.path}`, cur === null ? '' : toLf(cur), f.content === null ? '' : toLf(f.content), 'accepted', 'proposed', { context: 3 });
    out.push(`## spec/${f.path} (${kind})\n\`\`\`diff\n${diff.split('\n').slice(2).join('\n')}\n\`\`\``);
  }
  return out.filter(Boolean).join('\n\n');
}

function stagedPlanPage(ctx: Ctx, c: SessionCaller, part: StagedPart, specPath: string | undefined, page: number): string {
  return paged(stagedPlanText(ctx.svc, ctx.deps.store, c.entityId, part, specPath), page, part);
}

/** M7: the caller's own task, which must be a lead. */
function leadTask(ctx: Ctx, c: SessionCaller): TaskDoc['frontmatter'] {
  if (c.role !== 'implementer' || !c.taskId) throw new ToolError('Only a lead task can use subtasks.');
  const t = ctx.svc.getTask(c.taskId).frontmatter;
  if (!t.lead) throw new ToolError(`${t.id} is not a lead task; only lead tasks can use subtasks.`);
  return t;
}

/** M7 (R6-5, D-7): `id` must be a subtask of the caller's lead task. */
function ownSubtask(ctx: Ctx, leadId: string, id: string): TaskDoc {
  if (!/^TASK-\d+$/.test(id)) throw new ToolError(`"${id}" is not a TASK- id.`);
  const t = ctx.svc.repo.readTask(id);
  if (!t || t.frontmatter.parent_task !== leadId) throw new ToolError(`${id} is not a subtask of ${leadId}.`);
  return t;
}

function leadOps(ctx: Ctx): LeadOps {
  if (!ctx.deps.lead) throw new ToolError('Subtasks are not available in this session.');
  return ctx.deps.lead;
}

/** The per-kind tool registry (R5-15): names available to a caller. */
export function toolNamesFor(caller: McpCaller): string[] {
  const who: ToolAudience = caller.kind === 'terminal' ? 'terminal' : caller.role;
  const kind = caller.kind === 'session' ? (caller.entityId.startsWith('REQ-') ? 'request' : 'task') : null;
  return TOOLS.filter((t) => t.audience.includes(who) && (!t.entity || t.entity === kind)).map((t) => t.name);
}

function errorText(e: unknown): string {
  if (e instanceof ToolError || e instanceof ServiceError || e instanceof RepoStateError || e instanceof ModelError || e instanceof SpecPathError) return e.message;
  if (e instanceof z.ZodError) return e.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ');
  return `Specboard could not run the tool: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`;
}

/** Build the toolset for one caller (R5-7). Handlers never throw; refusals are tool errors. */
export function createToolset(deps: ToolDeps, caller: McpCaller): SpecboardToolset {
  const names = new Set(toolNamesFor(caller));
  // M7: lead tools only for a lead task's implementer (subtasks never get create_subtask)
  let isLead = false;
  if (caller.kind === 'session' && caller.taskId) {
    try {
      isLead = deps.registry.get(caller.projectId).repo.readTask(caller.taskId)?.frontmatter.lead === true;
    } catch {
      isLead = false;
    }
  }
  return TOOLS.filter((t) => names.has(t.name) && (!t.leadOnly || isLead)).map(
    (t): SpecboardTool => ({
      name: t.name,
      description: t.description,
      inputSchema: t.shape as Record<string, unknown>,
      handler: async (args: unknown) => {
        try {
          const parsed = z.object(t.shape).safeParse(args ?? {});
          if (!parsed.success) return { text: `Invalid arguments: ${errorText(parsed.error)}`, isError: true };
          const svc = deps.registry.get(caller.projectId);
          const r = await t.run({ deps, caller, svc }, parsed.data as Record<string, unknown>);
          return typeof r === 'string' ? { text: r } : r;
        } catch (e) {
          return { text: errorText(e), isError: true };
        }
      },
    }),
  );
}
