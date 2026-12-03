// M15 structured plans: lenient readers of the new frontmatter keys (R15-4), the canonical
// renderings of a task's `## Steps` (R15-2) and a request's plan header (§1.1), and the small
// text rules shared by the tools, the checks and the runners (paths, placeholders, the task plan
// lint of §3).
import { PLAN_FILE_ACTIONS, PLAN_STEP_KINDS } from './types.js';
import type { InterfaceConsumed, InterfaceProduced, PlanFile, PlanStep, TaskInterfaces } from './types.js';

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';

// ------------------------------------------------------------------ lenient readers (R15-4)

/** `files` as typed entries, or undefined when the value has the wrong shape (limits are not checked). */
export function readPlanFiles(v: unknown): PlanFile[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: PlanFile[] = [];
  for (const x of v) {
    if (!isObj(x) || !str(x.path) || !x.path.trim() || !str(x.action) || !(PLAN_FILE_ACTIONS as readonly string[]).includes(x.action) || !str(x.role)) return undefined;
    out.push({ path: x.path, action: x.action as PlanFile['action'], role: x.role });
  }
  return out;
}

export function readInterfaces(v: unknown): TaskInterfaces | undefined {
  if (!isObj(v)) return undefined;
  const consumes: InterfaceConsumed[] = [];
  const produces: InterfaceProduced[] = [];
  const c = v.consumes ?? [];
  const p = v.produces ?? [];
  if (!Array.isArray(c) || !Array.isArray(p)) return undefined;
  for (const x of c) {
    if (!isObj(x) || !str(x.name) || !str(x.signature) || !str(x.from)) return undefined;
    consumes.push({ name: x.name, signature: x.signature, from: x.from });
  }
  for (const x of p) {
    if (!isObj(x) || !str(x.name) || !str(x.signature)) return undefined;
    produces.push({ name: x.name, signature: x.signature });
  }
  return { consumes, produces };
}

export function readSteps(v: unknown): PlanStep[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: PlanStep[] = [];
  for (const x of v) {
    if (!isObj(x) || !str(x.kind) || !(PLAN_STEP_KINDS as readonly string[]).includes(x.kind) || !str(x.text)) return undefined;
    const s: PlanStep = { kind: x.kind as PlanStep['kind'], text: x.text };
    if (x.command !== undefined && x.command !== null) {
      if (!str(x.command)) return undefined;
      s.command = x.command;
    }
    if (x.expect !== undefined && x.expect !== null) {
      if (x.expect !== 'fail' && x.expect !== 'pass') return undefined;
      s.expect = x.expect;
    }
    if (x.focus !== undefined && x.focus !== null) {
      if (!Array.isArray(x.focus) || !x.focus.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 1)) return undefined;
      s.focus = [...(x.focus as number[])];
    }
    if (x.code !== undefined && x.code !== null) {
      if (!str(x.code)) return undefined;
      s.code = x.code;
    }
    out.push(s);
  }
  return out;
}

export function readReviewFocus(v: unknown): string[] | undefined {
  if (!Array.isArray(v) || !v.every((x) => str(x))) return undefined;
  return [...(v as string[])];
}

/** Canonical key order of a step (write order). */
export function normalizeStep(s: PlanStep): PlanStep {
  const o: PlanStep = { kind: s.kind, text: s.text };
  if (s.command !== undefined && s.command !== '') o.command = s.command;
  if (s.expect !== undefined) o.expect = s.expect;
  if (s.focus !== undefined && s.focus.length) o.focus = [...s.focus];
  if (s.code !== undefined && s.code !== '') o.code = s.code;
  return o;
}

// ------------------------------------------------------------------ renderings

/** The longest run of `ch` in `s`. */
function longestRun(s: string, ch: string): number {
  let best = 0;
  let cur = 0;
  for (const c of s) {
    cur = c === ch ? cur + 1 : 0;
    if (cur > best) best = cur;
  }
  return best;
}

/** Inline code whose delimiter is longer than any backtick run inside (CommonMark). */
export function inlineCode(s: string): string {
  const one = s.replace(/[\r\n]+/g, ' ');
  const tick = '`'.repeat(longestRun(one, '`') + 1);
  const pad = one.startsWith('`') || one.endsWith('`') ? ' ' : '';
  return `${tick}${pad}${one}${pad}${tick}`;
}

/** R15-2: a fence longer than any backtick run inside `code` (at least 3). */
export function codeFence(code: string): string {
  return '`'.repeat(Math.max(3, longestRun(code, '`') + 1));
}

const KIND_LABEL: Record<PlanStep['kind'], string> = { test: 'Test', run: 'Run', implement: 'Implement', other: 'Step' };

/** R15-2: the canonical `## Steps` markdown, regenerated from frontmatter `steps` on every write. */
export function renderSteps(steps: readonly PlanStep[], noTests?: string | null): string {
  const lines: string[] = [];
  steps.forEach((s, i) => {
    const focus = s.focus?.length ? ` (review focus ${s.focus.join(', ')})` : '';
    lines.push(`${i + 1}. **${KIND_LABEL[s.kind]}:** ${s.text.replace(/\s*\n\s*/g, ' ').trim()}${focus}`);
    if (s.command) lines.push(`   Run: ${inlineCode(s.command)}${s.expect ? ` — Expected: ${s.expect.toUpperCase()}` : ''}`);
    else if (s.expect) lines.push(`   Expected: ${s.expect.toUpperCase()}`);
    if (s.code) {
      const fence = codeFence(s.code);
      lines.push(`   ${fence}`);
      for (const l of s.code.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')) lines.push(l ? `   ${l}` : '');
      lines.push(`   ${fence}`);
    }
  });
  if (noTests?.trim()) {
    if (lines.length) lines.push('');
    lines.push(`No tests: ${noTests.trim()}`);
  }
  return lines.join('\n');
}

/** M15 (§1.2): the plan header as `set_plan` receives it (R15-6: review focus items are plain text). */
export interface PlanHeader {
  goal: string;
  architecture: string;
  tech_stack?: string;
  spec: string[];
  global_constraints: string[];
  review_focus: string[];
  approach?: string;
}

/** The fixed `###` headings of a structured Plan section, in order. */
export const PLAN_HEADINGS = ['Goal', 'Architecture', 'Tech stack', 'Spec', 'Global constraints', 'Review focus', 'Approach'] as const;

/** A spec reference as a link from board/requests/ to spec/ ("path" or "path#slug"). */
function specLink(ref: string): string {
  const clean = ref.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^spec\//i, '');
  return `[spec/${clean}](../../spec/${clean.replace(/ /g, '%20')})`;
}

/** §1.1: the request's `## Plan` section, rendered under fixed headings. */
export function renderPlanHeader(h: PlanHeader): string {
  const one = (s: string) => s.replace(/\s*\n\s*/g, ' ').trim();
  const parts = [`### Goal\n\n${one(h.goal)}`, `### Architecture\n\n${h.architecture.trim()}`];
  if (h.tech_stack?.trim()) parts.push(`### Tech stack\n\n${one(h.tech_stack)}`);
  if (h.spec.length) parts.push(`### Spec\n\n${h.spec.map((r) => `- ${specLink(r)}`).join('\n')}`);
  if (h.global_constraints.length) parts.push(`### Global constraints\n\n${h.global_constraints.map((c) => `- ${one(c)}`).join('\n')}`);
  if (h.review_focus.length) parts.push(`### Review focus\n\n${h.review_focus.map((c, i) => `${i + 1}. ${one(c)}`).join('\n')}`);
  if (h.approach?.trim()) parts.push(`### Approach\n\n${h.approach.trim()}`);
  return parts.join('\n\n');
}

/** A Plan section written by `set_plan` since M15 (an old prose Plan has no `### Goal`). */
export function hasPlanHeader(plan: string | undefined | null): boolean {
  return !!plan && /^### Goal[ \t]*$/m.test(plan.replace(/\r\n?/g, '\n'));
}

/** The structured header read back from the Plan section (UI and executor context), or null. */
export function parsePlanHeader(plan: string | undefined | null): { goal: string; architecture: string; techStack: string; spec: string[]; constraints: string[]; approach: string } | null {
  if (!hasPlanHeader(plan)) return null;
  const blocks = new Map<string, string>();
  let cur: string | null = null;
  for (const line of plan!.replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^### (.+?)\s*$/.exec(line);
    if (m && (PLAN_HEADINGS as readonly string[]).includes(m[1]!)) {
      cur = m[1]!;
      blocks.set(cur, '');
      continue;
    }
    if (cur) blocks.set(cur, `${blocks.get(cur)}${line}\n`);
  }
  const b = (k: string) => (blocks.get(k) ?? '').trim();
  const items = (k: string) =>
    b(k)
      .split('\n')
      .map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim())
      .filter(Boolean);
  return {
    goal: b('Goal'),
    architecture: b('Architecture'),
    techStack: b('Tech stack'),
    spec: items('Spec').map((l) => /^\[([^\]]+)\]/.exec(l)?.[1] ?? l).map((l) => l.replace(/^spec\//, '')),
    constraints: items('Global constraints'),
    approach: b('Approach'),
  };
}

// ------------------------------------------------------------------ text rules

/**
 * §4 / R15-5: why a planned file path is invalid, or null. Backslashes are normalised first;
 * absolute (drive, UNC, rooted) paths and any `..` segment are refused; spec/ and board/ are
 * refused case-insensitively (spec changes go through the proposal).
 */
export function planPathProblem(raw: string): string | null {
  const p = raw.trim();
  if (!p) return 'is empty';
  if (/^[a-zA-Z]:/.test(p) || /^[\\/]/.test(p)) return 'must be relative to the repository (no drive letter, UNC or leading slash)';
  const n = normalizePlanPath(p);
  if (n.split('/').some((seg) => seg === '..')) return 'must not contain ".."';
  if (/^(spec|board)(\/|$)/i.test(n)) return 'lies under spec/ or board/ (spec changes go through the spec proposal; Specboard maintains board/)';
  return null;
}

export function normalizePlanPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/');
}

/** §4 / R15-5: placeholder phrases (warnings, never errors). */
const PLACEHOLDERS: { re: RegExp; label: string }[] = [
  { re: /\bTBD\b/, label: 'TBD' },
  // "TODO" as a placeholder, not a TODO app / TODO list (R15 tests: a TODO-app step is accepted)
  { re: /\bTODO\b(?![-\w]|\s+(?:apps?|lists?|items?|entr(?:y|ies))\b)/, label: 'TODO' },
  { re: /handle (?:all )?edge cases/i, label: '"handle edge cases"' },
  { re: /add (?:appropriate|proper) error handling/i, label: '"add appropriate error handling"' },
  { re: /similar to (?:task|step)\b/i, label: '"similar to task/step"' },
];

export function placeholderHit(text: string): string | null {
  for (const p of PLACEHOLDERS) if (p.re.test(text)) return p.label;
  return null;
}

/** Code file extensions (a `no_tests` task touching one raises a warning, §4). */
const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|kts|scala|cs|fs|swift|m|mm|c|cc|cpp|cxx|h|hpp|php|lua|dart|ex|exs|erl|clj|vue|svelte|sh|ps1|sql)$/i;
export function isCodePath(p: string): boolean {
  return CODE_EXT.test(p);
}

/**
 * §3 / R15-3: what a task plan (markdown) is missing from the plan template, [] when complete:
 * a Files heading, a Steps heading, and under Steps both "Expected: FAIL" and "Expected: PASS", or
 * a "No tests:" line.
 */
export function taskPlanLint(plan: string): string[] {
  const text = plan.replace(/\r\n?/g, '\n');
  const missing: string[] = [];
  const heading = (name: string) => new RegExp(`^#{1,6}\\s+${name}\\b`, 'im');
  if (!heading('Files').test(text)) missing.push('a "### Files" heading');
  const sm = /^#{1,6}\s+Steps\b.*$/im.exec(text);
  if (!sm) missing.push('a "### Steps" heading');
  const steps = sm ? text.slice(sm.index) : text;
  const noTests = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?\**No tests:/im.test(steps);
  if (!noTests) {
    if (!/Expected:\s*\**\s*FAIL/i.test(steps)) missing.push('a step "Expected: FAIL" (run the new test before implementing)');
    if (!/Expected:\s*\**\s*PASS/i.test(steps)) missing.push('a step "Expected: PASS" (run it after implementing)');
  }
  return missing;
}
