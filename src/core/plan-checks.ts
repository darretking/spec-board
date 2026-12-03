// M15 (§4, R15-5, R15-9, R15-14): the mechanical part of the plan self-review, computed by
// Specboard. Pure: it reads a request and its draft tasks (and, for proportion, the staged spec
// proposal) and returns error- and warning-level checks. finish_planning refuses errors; warnings
// go to the reviewer as `checks` and to the UI. Also: the file map (§0) and the review-focus view.
import { getSection } from '../model/markdown.js';
import { hasPlanHeader, isCodePath, normalizePlanPath, placeholderHit, planPathProblem } from '../model/plan.js';
import type { PlanFile, PlanStep, RequestDoc, TaskDoc, TaskInterfaces } from '../model/types.js';

export interface PlanCheck {
  level: 'error' | 'warning';
  kind: 'header' | 'focus' | 'interfaces' | 'dependencies' | 'files' | 'tests' | 'placeholders' | 'proportion' | 'code';
  text: string;
  /** the task the check is about, when there is one */
  task?: string;
}

/** R15-9: proportion warns above 6× the source AND above 15 KB. */
export const PROPORTION_RATIO = 6;
export const PROPORTION_MIN_BYTES = 15_000;

export interface FileMapEntry {
  path: string;
  /** one row per task touching the path */
  uses: { task: string; action: PlanFile['action']; role: string }[];
  /** the overlap warning text, when tasks share the path in a risky way */
  overlap: string | null;
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The transitive depends_on closure of every task (ids reachable from it). */
function closure(tasks: TaskDoc[]): Map<string, Set<string>> {
  const deps = new Map(tasks.map((t) => [t.frontmatter.id, t.frontmatter.depends_on]));
  const out = new Map<string, Set<string>>();
  const visit = (id: string, seen: Set<string>) => {
    for (const d of deps.get(id) ?? []) {
      if (seen.has(d)) continue;
      seen.add(d);
      visit(d, seen);
    }
  };
  for (const t of tasks) {
    const seen = new Set<string>();
    visit(t.frontmatter.id, seen);
    out.set(t.frontmatter.id, seen);
  }
  return out;
}

/** §0: the file map, derived from the tasks' Files (never written twice). */
export function fileMap(tasks: TaskDoc[]): FileMapEntry[] {
  const reach = closure(tasks);
  const byPath = new Map<string, { key: string; path: string; uses: FileMapEntry['uses'] }>();
  for (const t of tasks) {
    for (const f of t.frontmatter.files ?? []) {
      const p = normalizePlanPath(f.path);
      const key = p.toLowerCase();
      const e = byPath.get(key) ?? { key, path: p, uses: [] };
      e.uses.push({ task: t.frontmatter.id, action: f.action, role: f.role });
      byPath.set(key, e);
    }
  }
  const ordered = (a: string, b: string) => !!reach.get(a)?.has(b) || !!reach.get(b)?.has(a);
  return [...byPath.values()]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((e) => {
      let overlap: string | null = null;
      const creators = [...new Set(e.uses.filter((u) => u.action === 'create').map((u) => u.task))];
      if (creators.length > 1) overlap = `created by ${creators.join(' and ')}`;
      else {
        const writers = [...new Set(e.uses.filter((u) => u.action !== 'test').map((u) => u.task))];
        const pairs: string[] = [];
        for (let i = 0; i < writers.length; i++) for (let j = i + 1; j < writers.length; j++) if (!ordered(writers[i]!, writers[j]!)) pairs.push(`${writers[i]} and ${writers[j]}`);
        if (pairs.length) overlap = `changed by ${pairs.join(', ')} with no depends_on path between them (a parallel merge conflict risk)`;
      }
      return { path: e.path, uses: e.uses, overlap };
    });
}

/** Review-focus items with the tasks whose test steps tag them (R15-6: the owner is the tagger). */
export function reviewFocusView(req: RequestDoc, tasks: TaskDoc[]): { index: number; text: string; tasks: string[] }[] {
  return (req.frontmatter.review_focus ?? []).map((text, i) => ({
    index: i + 1,
    text,
    tasks: tasks.filter((t) => (t.frontmatter.steps ?? []).some((s) => s.kind === 'test' && s.focus?.includes(i + 1))).map((t) => t.frontmatter.id),
  }));
}

/** Size of a task's planned contract and prose (proportion, §4). */
function taskSize(t: TaskDoc): number {
  const f = t.frontmatter;
  const sec = (h: string) => getSection(t.sections, h)?.length ?? 0;
  let n = sec('Description') + sec('Acceptance criteria') + f.title.length + (f.no_tests?.length ?? 0);
  for (const s of f.steps ?? []) n += s.text.length + (s.command?.length ?? 0) + (s.code?.length ?? 0);
  for (const x of f.files ?? []) n += x.path.length + x.role.length;
  for (const x of [...(f.interfaces?.consumes ?? []), ...(f.interfaces?.produces ?? [])]) n += x.name.length + x.signature.length;
  return n;
}

/** Lines that differ between two texts (a cheap measure of a proposal's changed text). */
function changedText(before: string | null, after: string | null): number {
  const a = (before ?? '').replace(/\r\n?/g, '\n').split('\n');
  const b = (after ?? '').replace(/\r\n?/g, '\n').split('\n');
  const inA = new Map<string, number>();
  for (const l of a) inA.set(l, (inA.get(l) ?? 0) + 1);
  const inB = new Map<string, number>();
  for (const l of b) inB.set(l, (inB.get(l) ?? 0) + 1);
  let n = 0;
  for (const l of b) {
    const c = inA.get(l) ?? 0;
    if (c > 0) inA.set(l, c - 1);
    else n += l.length + 1;
  }
  for (const l of a) {
    const c = inB.get(l) ?? 0;
    if (c > 0) inB.set(l, c - 1);
    else n += l.length + 1;
  }
  return n;
}

export interface PlanCheckInput {
  req: RequestDoc;
  /** the request's draft tasks */
  drafts: TaskDoc[];
  /** the staged spec proposal: each file's proposed content and the accepted one (null = absent) */
  staged?: { path: string; content: string | null; current: string | null }[] | null;
}

/** §4 as amended by R15-5, R15-6 and R15-9. */
export function planChecks(input: PlanCheckInput): PlanCheck[] {
  const { req, drafts } = input;
  const out: PlanCheck[] = [];
  const err = (kind: PlanCheck['kind'], text: string, task?: string) => out.push({ level: 'error', kind, text, ...(task ? { task } : {}) });
  const warn = (kind: PlanCheck['kind'], text: string, task?: string) => out.push({ level: 'warning', kind, text, ...(task ? { task } : {}) });
  const plan = getSection(req.sections, 'Plan');
  if (!hasPlanHeader(plan)) err('header', 'The plan header is missing: write it with set_plan (Goal, Architecture, Tech stack, Spec, Global constraints, Review focus).');
  const ids = new Set(drafts.map((t) => t.frontmatter.id));
  const reach = closure(drafts);

  // review focus (R15-6: owner = the task whose test step tags the item)
  const focus = req.frontmatter.review_focus ?? [];
  focus.forEach((text, i) => {
    const owners = drafts.filter((t) => (t.frontmatter.steps ?? []).some((s) => s.kind === 'test' && s.focus?.includes(i + 1)));
    if (!owners.length) err('focus', `Review focus ${i + 1} ("${text.slice(0, 80)}") has no test step tagged with focus ${i + 1}.`);
  });
  for (const t of drafts) {
    (t.frontmatter.steps ?? []).forEach((s, si) => {
      for (const n of s.focus ?? []) {
        if (n > focus.length) err('focus', `${t.frontmatter.id} step ${si + 1} tags review focus ${n}, but the plan has ${focus.length} review-focus item${focus.length === 1 ? '' : 's'} (renumbering needs re-tagging).`, t.frontmatter.id);
        else if (s.kind !== 'test') warn('focus', `${t.frontmatter.id} step ${si + 1} tags review focus ${n} but is a ${s.kind} step, not a test step.`, t.frontmatter.id);
      }
    });
  }

  // interfaces
  const producers = new Map<string, { task: string; signature: string }[]>();
  for (const t of drafts) for (const p of t.frontmatter.interfaces?.produces ?? []) producers.set(p.name, [...(producers.get(p.name) ?? []), { task: t.frontmatter.id, signature: p.signature }]);
  for (const [name, ps] of producers) {
    const tasks = [...new Set(ps.map((p) => p.task))];
    if (tasks.length > 1) warn('interfaces', `${name} is produced by ${tasks.join(' and ')}: one producer per name keeps the contract unambiguous.`);
  }
  for (const t of drafts) {
    const id = t.frontmatter.id;
    for (const c of t.frontmatter.interfaces?.consumes ?? []) {
      if (c.from === 'existing') continue;
      if (!ids.has(c.from)) {
        err('interfaces', `${id} consumes ${c.name} from ${c.from}, which is not a draft task of this request.`, id);
        continue;
      }
      const prod = (producers.get(c.name) ?? []).find((p) => p.task === c.from);
      if (!prod) err('interfaces', `${id} consumes ${c.name} from ${c.from}, but ${c.from} does not produce it.`, id);
      else if (norm(prod.signature) !== norm(c.signature)) warn('interfaces', `${id} consumes ${c.name} as \`${norm(c.signature)}\`, but ${c.from} produces \`${norm(prod.signature)}\`.`, id);
      if (!reach.get(id)?.has(c.from)) err('dependencies', `${id} consumes ${c.name} from ${c.from} but does not depend on it (add ${c.from} to depends_on).`, id);
    }
  }

  // files
  for (const e of fileMap(drafts)) {
    const creators = [...new Set(e.uses.filter((u) => u.action === 'create').map((u) => u.task))];
    if (creators.length > 1) err('files', `${e.path} is created by ${creators.join(' and ')}: only one task can create a file.`);
    else if (e.overlap) warn('files', `${e.path} is ${e.overlap}.`);
  }
  for (const t of drafts) {
    for (const f of t.frontmatter.files ?? []) {
      const pr = planPathProblem(f.path);
      if (pr) err('files', `${t.frontmatter.id} file "${f.path}" ${pr}.`, t.frontmatter.id);
    }
  }

  // tests, placeholders, code
  let steps = 0;
  let withCode = 0;
  for (const t of drafts) {
    const f = t.frontmatter;
    if (f.no_tests !== undefined) {
      const code = (f.files ?? []).filter((x) => (x.action === 'create' || x.action === 'modify') && isCodePath(x.path)).map((x) => x.path);
      if (code.length) warn('tests', `${f.id} has no tests ("${f.no_tests}") but changes code: ${code.join(', ')}.`, f.id);
    }
    const texts: [string, string][] = [
      ['title', f.title],
      ['description', getSection(t.sections, 'Description') ?? ''],
      ['acceptance criteria', getSection(t.sections, 'Acceptance criteria') ?? ''],
      ...(f.steps ?? []).map((s: PlanStep, i): [string, string] => [`step ${i + 1}`, s.text]),
    ];
    for (const [where, text] of texts) {
      const hit = placeholderHit(text);
      if (hit) warn('placeholders', `${f.id} ${where} contains the placeholder ${hit}: say exactly what to do.`, f.id);
    }
    for (const s of f.steps ?? []) {
      steps++;
      if (s.code) withCode++;
    }
  }
  if (steps > 0 && withCode * 3 > steps) warn('code', `${withCode} of ${steps} steps carry code: add code only where the spec fixes exact text or the algorithm is otherwise undetermined.`);

  // proportion (R15-9)
  const sec = (h: string) => getSection(req.sections, h)?.length ?? 0;
  const source = sec('Original request') + sec('Clarification log') + sec('Assumptions') + sec('Acceptance criteria') + (input.staged ?? []).reduce((n, f) => n + changedText(f.current, f.content), 0);
  const size = (plan?.length ?? 0) + drafts.reduce((n, t) => n + taskSize(t), 0);
  if (size > PROPORTION_RATIO * Math.max(1, source) && size > PROPORTION_MIN_BYTES) {
    warn('proportion', `The plan (${Math.round(size / 1000)} KB) is more than ${PROPORTION_RATIO}× the request and its spec changes (${Math.round(source / 100) / 10} KB): trim it to what the executors need.`);
  }
  return out;
}

/** One line per check (reviewer prompt, read_staged_plan, finish_planning errors). */
export function checkLine(c: PlanCheck): string {
  return `[${c.level}] ${c.text}`;
}

/**
 * §4 (structured on): why a task's contract arguments are invalid, [] when valid. `drafts` are
 * the request's other draft ids (consumes `from`), checked by the tools before writing.
 */
export function taskContractProblems(c: { files: PlanFile[]; interfaces: TaskInterfaces; steps: PlanStep[]; no_tests?: string | null }, drafts: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (!c.files.length) out.push('files: list every file the task creates, modifies, tests or deletes (an existing test file is "modify").');
  c.files.forEach((f, i) => {
    const pr = planPathProblem(f.path);
    if (pr) out.push(`files[${i}] "${f.path}" ${pr}.`);
  });
  if (!c.steps.length) {
    out.push(
      c.no_tests !== undefined && c.no_tests !== null
        ? "steps: give at least one step (for example one 'other' step describing the change)."
        : 'steps: give the steps, test first (or no_tests with a reason).',
    );
  }
  c.steps.forEach((s, i) => {
    if (s.kind === 'run' && (!s.command?.trim() || !s.expect)) out.push(`steps[${i}] (step ${i + 1}) is a run step: it needs the exact command and expect ("fail" or "pass").`);
  });
  for (const x of c.interfaces.consumes) {
    if (x.from !== 'existing' && !drafts.has(x.from)) out.push(`interfaces.consumes "${x.name}": from ${x.from} is not a draft task of this request (use "existing" for code that already exists).`);
  }
  const reason = c.no_tests?.trim();
  if (c.no_tests !== undefined && c.no_tests !== null) {
    if ((reason ?? '').length < 10) out.push('no_tests: give a reason of at least 10 characters (e.g. "docs-only change, nothing to execute").');
  } else if (c.steps.length) {
    // the test cycle as an ordered subsequence: test → run fail → implement → run pass
    const want: ((s: PlanStep) => boolean)[] = [(s) => s.kind === 'test', (s) => s.kind === 'run' && s.expect === 'fail', (s) => s.kind === 'implement', (s) => s.kind === 'run' && s.expect === 'pass'];
    let k = 0;
    for (const s of c.steps) if (k < want.length && want[k]!(s)) k++;
    if (k < want.length) out.push('steps: follow the test cycle in order — a test step (write the failing test), a run step with expect "fail", an implement step, and a run step with expect "pass" — or pass no_tests with a reason.');
  }
  return out;
}
