import fs from 'node:fs';
import path from 'node:path';
import { ModelError } from '../model/errors.js';
import { idFromFileName, parseId } from '../model/ids.js';
import { FenceTracker, findUnclosedFence, getSection, normalizeNewlines, parseMarkdownDoc } from '../model/markdown.js';
import { parseFilesSection, proposalPathProblem, readProposalFrontmatter } from '../model/proposal.js';
import { BoardRepo, readTextFile } from '../model/repo.js';
import { invalidReviewFocus, readRequestFrontmatter } from '../model/request.js';
import { specPathProblem } from '../model/specpath.js';
import { FRAGMENT_RE, headings, splitSpecRef } from '../model/slug.js';
import { invalidPlanKeys, readTaskFrontmatter } from '../model/task.js';
import { planPathProblem } from '../model/plan.js';
import type {
  EntityId,
  IdKind,
  ProposalFrontmatter,
  RequestFrontmatter,
  TaskFrontmatter,
  ValidationIssue,
} from '../model/types.js';

interface Loaded<F> {
  fm: F;
  /** repo-relative, forward slashes */
  path: string;
}

type Severity = ValidationIssue['severity'];

/** A proposal file heading line ("### `path`", optionally "(delete)"). */
const FILE_HEADING_LINE_RE = /^### `([^`]+)`(?: \(delete\))?\s*$/;

/** The body (after the closing frontmatter ---) of a frontmatter document. */
function markdownBody(text: string): string {
  const lines = normalizeNewlines(text).split('\n');
  if (lines[0]?.trimEnd() !== '---') throw new Error('no frontmatter');
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (end < 0) throw new Error('unterminated frontmatter');
  return lines.slice(end + 1).join('\n');
}

function errorDetail(e: unknown): string {
  if (e instanceof ModelError) return e.detail;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Byte-order comparison (stable across locales). */
function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

class Issues {
  private readonly list: ValidationIssue[] = [];
  private readonly seen = new Set<string>();

  add(severity: Severity, p: string, message: string): void {
    const key = `${severity}\0${p}\0${message}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.list.push({ severity, path: p, message });
  }
  error(p: string, message: string): void {
    this.add('error', p, message);
  }
  warning(p: string, message: string): void {
    this.add('warning', p, message);
  }
  sorted(): ValidationIssue[] {
    return [...this.list].sort(
      (a, b) => cmp(a.path, b.path) || cmp(a.message, b.message) || cmp(a.severity, b.severity),
    );
  }
}

function isFile(abs: string): boolean {
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

function isDir(abs: string): boolean {
  try {
    return fs.statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/** Plain files in `dir` (non-recursive), sorted by name. Missing dir -> []. */
function listDirFiles(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => isFile(path.join(dir, n))).sort(cmp);
}

/**
 * Validate the board/ and spec/ files of the project at `root`. Never throws: unreadable or
 * malformed files become issues carrying the file's repo-relative path.
 * Result is sorted by path, then message.
 */
export function validateProject(root: string): ValidationIssue[] {
  const issues = new Issues();
  try {
    run(root, issues);
  } catch (e) {
    // Defensive: an unexpected failure is reported rather than thrown.
    issues.error('.', `validation aborted: ${errorDetail(e)}`);
  }
  return issues.sorted();
}

function run(root: string, issues: Issues): void {
  const repo = new BoardRepo(root);
  const rel = (abs: string) => repo.rel(abs);

  // ---- Rule 1: config ----
  const configRel = rel(repo.paths.config);
  if (!isFile(repo.paths.config)) {
    issues.error(configRel, 'config file not found');
  } else {
    try {
      repo.readConfig();
    } catch (e) {
      issues.error(configRel, errorDetail(e));
    }
  }

  // ---- Rule 2: parse every board file ----
  /** IDs that exist on disk (from file names or frontmatter), even if their file failed to parse. */
  const existing: Record<IdKind, Set<EntityId>> = {
    REQ: new Set(),
    TASK: new Set(),
    PROP: new Set(),
    ADR: new Set(),
  };

  /** Per kind: id -> paths of every file claiming it (file-name id, plus frontmatter id when parsed). */
  const claims: Record<IdKind, Map<EntityId, string[]>> = {
    REQ: new Map(),
    TASK: new Map(),
    PROP: new Map(),
    ADR: new Map(),
  };
  /** Raw text of every board document that could be read (repo-relative path -> text). */
  const texts = new Map<string, string>();
  const claim = (kind: IdKind, id: EntityId, relPath: string) => {
    const paths = claims[kind].get(id) ?? [];
    if (!paths.includes(relPath)) paths.push(relPath);
    claims[kind].set(id, paths);
  };

  const loadDir = <F extends { id: EntityId }>(
    kind: IdKind,
    dir: string,
    read: (text: string, relPath: string) => F,
    label: string,
  ): Loaded<F>[] => {
    const out: Loaded<F>[] = [];
    for (const name of listDirFiles(dir)) {
      if (name.startsWith('.')) continue; // .gitkeep and other dotfiles
      const abs = path.join(dir, name);
      const relPath = rel(abs);
      const fileId = idFromFileName(name);
      if (!fileId || parseId(fileId)?.kind !== kind) {
        // A name that still starts with an id (wrong case/extension/separator) holds a real id
        // that Specboard would not see: that is an error, not just noise.
        if (new RegExp(`^${kind}-\\d+`, 'i').test(name)) {
          issues.error(relPath, `file name is not "${kind}-NNN-<slug>.md" (lowercase .md, "-" after the id); Specboard ignores this file`);
        } else {
          issues.warning(relPath, `file name does not start with a ${kind} id (expected "${kind}-NNN-<slug>.md"); file ignored`);
        }
        continue;
      }
      existing[kind].add(fileId);
      claim(kind, fileId, relPath);
      let fm: F;
      try {
        const text = readTextFile(abs);
        texts.set(relPath, text);
        fm = read(text, relPath);
      } catch (e) {
        issues.error(relPath, `invalid ${label}: ${errorDetail(e)}`);
        continue;
      }
      if (fm.id !== fileId) {
        issues.error(relPath, `frontmatter id "${fm.id}" does not match the file name id "${fileId}"`);
      }
      existing[kind].add(fm.id);
      claim(kind, fm.id, relPath);
      out.push({ fm, path: relPath });
    }
    return out;
  };

  const requests = loadDir<RequestFrontmatter>(
    'REQ',
    repo.paths.requests,
    (text, p) => readRequestFrontmatter(parseMarkdownDoc(text, p).data, p),
    'request',
  );
  const tasks = loadDir<TaskFrontmatter>(
    'TASK',
    repo.paths.tasks,
    (text, p) => readTaskFrontmatter(parseMarkdownDoc(text, p).data, p),
    'task',
  );
  // Proposals: frontmatter first (so references still resolve), then the Files section (rule 6).
  const proposalFiles = new Map<string, string>(); // relPath -> Files section raw
  const baseCommitWarnings: string[] = [];
  const proposals = loadDir<ProposalFrontmatter>(
    'PROP',
    repo.paths.proposals,
    (text, p) => {
      const doc = parseMarkdownDoc(text, p);
      const fm = readProposalFrontmatter(doc.data, p);
      proposalFiles.set(p, getSection(doc.sections, 'Files') ?? '');
      const raw = (doc.data as Record<string, unknown> | null)?.base_commit;
      if (raw !== undefined && raw !== null && fm.base_commit === null) {
        baseCommitWarnings.push(p);
      }
      return fm;
    },
    'proposal',
  );

  for (const p of baseCommitWarnings) issues.warning(p, 'base_commit is not a commit id (7–64 hex characters); it is ignored');

  // ---- Rule 6: proposal file paths are safe ----
  for (const p of proposals) {
    try {
      parseFilesSection(proposalFiles.get(p.path) ?? '', p.path);
    } catch (e) {
      issues.error(p.path, `invalid proposal files: ${errorDetail(e)}`);
      continue; // already an error; the raw scan below would only repeat it
    }
    // Belt and braces: a broken code fence elsewhere in the file can hide file headings from
    // the section parser, so also check every file-heading-shaped line in the raw text.
    for (const line of normalizeNewlines(texts.get(p.path) ?? '').split('\n')) {
      const m = FILE_HEADING_LINE_RE.exec(line);
      if (!m) continue;
      const problem = proposalPathProblem(m[1]!);
      if (problem) issues.error(p.path, `unsafe proposal file path "${m[1]}": ${problem}`);
    }
  }

  // Unclosed code fences in any board document can swallow later "## " sections.
  for (const [p, text] of texts) {
    let body: string;
    try {
      body = markdownBody(text);
    } catch {
      continue; // already reported as unparseable
    }
    const line = findUnclosedFence(body);
    if (line !== null) {
      issues.error(p, `unclosed code fence (opened on body line ${line}); later "## " sections may not be read`);
    }
  }

  // ---- Rule 3: duplicate IDs (including files that failed to parse) ----
  const checkDuplicates = (byId: Map<EntityId, string[]>) => {
    for (const [id, paths] of byId) {
      if (paths.length < 2) continue;
      for (const p of paths) {
        const others = paths.filter((x) => x !== p);
        issues.error(p, `duplicate id ${id} (also in ${others.join(', ')})`);
      }
    }
  };
  checkDuplicates(claims.REQ);
  checkDuplicates(claims.TASK);
  checkDuplicates(claims.PROP);

  // First document per id is used for reference checks.
  const firstById = <F extends { id: EntityId }>(docs: Loaded<F>[]) => {
    const m = new Map<EntityId, Loaded<F>>();
    for (const d of docs) if (!m.has(d.fm.id)) m.set(d.fm.id, d);
    return m;
  };
  const reqById = firstById(requests);
  const taskById = firstById(tasks);
  const propById = firstById(proposals);

  // ---- M14 (§2.1): model tier fields ----
  for (const t of tasks) {
    const reason = t.fm.model_reason;
    if (reason !== null && reason !== undefined && (/[\r\n]/.test(reason) || reason.length > 200)) issues.error(t.path, 'model_reason must be one line of at most 200 characters');
    if (t.fm.model && !reason?.trim()) issues.warning(t.path, `model ${t.fm.model} is set without a model_reason`);
  }

  // ---- M15 (R15-4): structured plan keys are read leniently; a bad shape is a warning ----
  for (const t of tasks) {
    for (const k of Object.keys(invalidPlanKeys(t.fm))) issues.warning(t.path, `${k} has an invalid shape; it is ignored (kept in the file)`);
    for (const f of t.fm.files ?? []) {
      const pr = planPathProblem(f.path);
      if (pr) issues.warning(t.path, `files entry "${f.path}" ${pr}`);
    }
  }
  for (const r of requests) if (invalidReviewFocus(r.fm) !== undefined) issues.warning(r.path, 'review_focus must be a list of strings; it is ignored (kept in the file)');

  // ---- Rule 4: referential integrity ----
  for (const r of requests) {
    for (const tid of r.fm.tasks) {
      if (!existing.TASK.has(tid)) {
        issues.error(r.path, `tasks entry ${tid} does not exist`);
        continue;
      }
      const t = taskById.get(tid);
      if (t && t.fm.parent !== r.fm.id) {
        issues.error(r.path, `tasks entry ${tid} has parent ${t.fm.parent}, not ${r.fm.id}`);
      }
    }
    if (r.fm.proposal !== null) {
      if (!existing.PROP.has(r.fm.proposal)) {
        issues.error(r.path, `proposal ${r.fm.proposal} does not exist`);
      } else {
        const p = propById.get(r.fm.proposal);
        if (p && p.fm.request !== r.fm.id) {
          issues.error(r.path, `proposal ${r.fm.proposal} belongs to ${p.fm.request}, not ${r.fm.id}`);
        }
        // D-11: request.proposal is the planning proposal, never a spec-drift one.
        if (p && p.fm.origin_task !== null) {
          issues.error(r.path, `proposal ${r.fm.proposal} is a drift proposal from ${p.fm.origin_task}, not the request's planning proposal (origin_task must be null)`);
        }
      }
    }
  }

  for (const p of proposals) {
    if (!existing.REQ.has(p.fm.request)) issues.error(p.path, `request ${p.fm.request} does not exist`);
  }

  for (const t of tasks) {
    const f = t.fm;
    if (!existing.REQ.has(f.parent)) {
      issues.error(t.path, `parent request ${f.parent} does not exist`);
    } else {
      const r = reqById.get(f.parent);
      if (r && !r.fm.tasks.includes(f.id)) {
        issues.warning(t.path, `parent request ${f.parent} does not list ${f.id} in its tasks`);
      }
    }
    if (f.parent_task !== null) {
      if (f.parent_task === f.id) {
        issues.error(t.path, 'parent_task must not be the task itself');
      } else if (!existing.TASK.has(f.parent_task)) {
        issues.error(t.path, `parent_task ${f.parent_task} does not exist`);
      } else {
        const lead = taskById.get(f.parent_task);
        if (lead && !lead.fm.lead) issues.error(t.path, `parent_task ${f.parent_task} is not a lead task`);
        if (lead && lead.fm.parent !== f.parent) {
          issues.error(t.path, `parent_task ${f.parent_task} belongs to ${lead.fm.parent}, not ${f.parent}`);
        }
      }
    }
    for (const dep of f.depends_on) {
      if (!existing.TASK.has(dep)) issues.error(t.path, `depends_on entry ${dep} does not exist`);
    }
  }

  for (const cycle of dependencyCycles(tasks.map((t) => t.fm))) {
    const text = `dependency cycle: ${[...cycle, cycle[0]].join(' -> ')}`;
    for (const id of cycle) {
      const t = taskById.get(id);
      if (t) issues.error(t.path, text);
    }
  }

  // ---- Rule 5: spec index ----
  checkSpecIndex(repo, issues);

  // ---- Rule 7: status consistency ----
  for (const r of requests) {
    if (r.fm.status !== 'done') continue;
    const ids = new Set<EntityId>(r.fm.tasks);
    for (const t of tasks) if (t.fm.parent === r.fm.id) ids.add(t.fm.id);
    for (const id of [...ids].sort(cmp)) {
      const t = taskById.get(id);
      if (t && t.fm.status !== 'done' && t.fm.status !== 'abandoned') {
        issues.error(r.path, `request is done but ${id} is ${t.fm.status}`);
      }
    }
  }
  for (const t of tasks) {
    const f = t.fm;
    if (f.status === 'done' && (f.branch === null || !f.branch.trim())) {
      issues.warning(t.path, 'task is done but has no branch');
    }
    // D-3: only 'todo' forces plan_first.
    if (f.created_via === 'todo' && !f.plan_first) {
      issues.error(t.path, "task created via 'todo' must have plan_first: true");
    }
    // D-3: a subtask needs a lead of the same request (a set-but-wrong parent_task is reported by rule 4).
    if (f.created_via === 'subtask' && f.parent_task === null) {
      issues.error(t.path, "task created via 'subtask' must have a parent_task (a lead task of the same request)");
    }
    // D-1: draft tasks exist exactly while the request has not been activated.
    const r = reqById.get(f.parent);
    if (r) {
      const preActive = r.fm.status === 'intake' || r.fm.status === 'clarifying' || r.fm.status === 'proposed';
      if (f.status !== 'draft' && preActive) {
        issues.error(t.path, `task is ${f.status} but its request ${r.fm.id} is ${r.fm.status} (only draft tasks are allowed before the request is active)`);
      }
      if (f.status === 'draft' && !preActive) {
        issues.error(t.path, `task is draft but its request ${r.fm.id} is ${r.fm.status} (draft tasks must be approved or deleted)`);
      }
    }
    // D-14: dependencies are satisfied only by done; an abandoned one blocks forever.
    for (const dep of f.depends_on) {
      const d = taskById.get(dep);
      if (d && d.fm.status === 'abandoned') {
        issues.warning(t.path, `depends_on entry ${dep} is abandoned, so this task can never start`);
      }
    }
  }

  // ---- Proposals: origin_task (D-11) ----
  for (const p of proposals) {
    const origin = p.fm.origin_task;
    if (origin === null) continue;
    if (!existing.TASK.has(origin)) {
      issues.error(p.path, `origin_task ${origin} does not exist`);
      continue;
    }
    const t = taskById.get(origin);
    if (t && t.fm.parent !== p.fm.request) {
      issues.error(p.path, `origin_task ${origin} belongs to ${t.fm.parent}, not ${p.fm.request}`);
    }
  }

  // ---- spec_refs: spec paths (D-15) that point at existing spec files ----
  // M3: an entry may carry a section fragment ("features/auth.md#rules", R3-13 slugs).
  const specFiles = new Set(listSpecFiles(repo.paths.spec));
  const slugCache = new Map<string, Set<string>>();
  const slugsOf = (rel: string): Set<string> => {
    let s = slugCache.get(rel);
    if (!s) {
      let text = '';
      try {
        text = readTextFile(path.join(repo.paths.spec, ...rel.split('/')));
      } catch {
        /* unreadable: no sections */
      }
      s = new Set(headings(text).map((h) => h.slug));
      slugCache.set(rel, s);
    }
    return s;
  };
  for (const t of tasks) {
    for (const ref of t.fm.spec_refs) {
      const { path: refPath, fragment } = splitSpecRef(ref);
      const problem = specPathProblem(refPath);
      if (problem !== null) {
        issues.error(t.path, `spec_refs entry "${ref}" is not a valid spec path: ${problem}`);
      } else if (fragment !== null && !FRAGMENT_RE.test(fragment)) {
        issues.error(t.path, `spec_refs entry "${ref}" has an invalid section fragment (expected a heading slug)`);
      } else if (!specFiles.has(refPath)) {
        issues.warning(t.path, `spec_refs entry "${ref}" does not match a file in spec/`);
      } else if (fragment !== null && !slugsOf(refPath).has(fragment)) {
        issues.warning(t.path, `spec_refs entry "${ref}": spec/${refPath} has no heading with the slug "${fragment}"`);
      }
    }
  }
}

/** Strongly connected components with more than one node (or a self-loop), each as an ordered id list. */
function dependencyCycles(tasks: TaskFrontmatter[]): EntityId[][] {
  const edges = new Map<EntityId, EntityId[]>();
  for (const t of tasks) if (!edges.has(t.id)) edges.set(t.id, t.depends_on);
  const index = new Map<EntityId, number>();
  const low = new Map<EntityId, number>();
  const onStack = new Set<EntityId>();
  const stack: EntityId[] = [];
  const out: EntityId[][] = [];
  let counter = 0;

  const strong = (v: EntityId): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter++;
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!edges.has(w)) continue;
      if (!index.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
    }
    if (low.get(v) === index.get(v)) {
      const comp: EntityId[] = [];
      let w: EntityId;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || (edges.get(v) ?? []).includes(v)) out.push(comp.sort(cmp));
    }
  };
  for (const id of [...edges.keys()].sort(cmp)) if (!index.has(id)) strong(id);
  return out;
}

/** All spec/**\/*.md files relative to spec/ (forward slashes), excluding _proposals/ and index.md. */
function listSpecFiles(specDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const relName = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!prefix && e.name === '_proposals') continue;
        walk(path.join(dir, e.name), relName);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
        if (relName === 'index.md') continue;
        out.push(relName);
      }
    }
  };
  walk(specDir, '');
  return out.sort(cmp);
}

/**
 * Spec paths referenced by spec/index.md: markdown link targets and inline-code spans ending
 * in ".md" (outside fenced blocks). Returned as written (normalized), relative to spec/.
 */
export function specIndexEntries(indexText: string): string[] {
  const out: string[] = [];
  const tracker = new FenceTracker();
  /** `whole`: the text is a full path (code span or <...> destination), so keep spaces. */
  const add = (raw: string, whole = false) => {
    let t = raw.trim();
    if (t.startsWith('<')) {
      const close = t.indexOf('>');
      if (close < 0) return;
      t = t.slice(1, close).trim(); // <dest with spaces> "optional title"
    } else if (!whole) {
      t = t.split(/\s+/)[0] ?? ''; // dest "optional title"
    }
    t = t.replace(/[#?].*$/, '');
    if (!t || /^[a-z][a-z0-9+.-]*:/i.test(t)) return; // URLs (http:, mailto:, ...)
    try {
      t = decodeURI(t);
    } catch {
      /* keep as is */
    }
    t = t.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
    if (!t.toLowerCase().endsWith('.md')) return;
    out.push(t);
  };
  for (const line of normalizeNewlines(indexText).split('\n')) {
    if (tracker.feed(line)) continue;
    for (const m of line.matchAll(/\]\(([^)]*)\)/g)) add(m[1]!);
    for (const m of line.matchAll(/^\s*\[[^\]]+\]:\s*(<[^>]*>|\S+)/g)) add(m[1]!); // reference definitions
    for (const m of line.matchAll(/(`+)([^`]+?)\1/g)) add(m[2]!, true);
  }
  return [...new Set(out)];
}

function checkSpecIndex(repo: BoardRepo, issues: Issues): void {
  const specDir = repo.paths.spec;
  const indexRel = repo.rel(repo.paths.specIndex);
  const files = listSpecFiles(specDir);
  if (!isFile(repo.paths.specIndex)) {
    if (isDir(specDir) || files.length) issues.warning(indexRel, 'spec index not found');
    return;
  }
  let text: string;
  try {
    text = readTextFile(repo.paths.specIndex);
  } catch (e) {
    issues.error(indexRel, `cannot read spec index: ${errorDetail(e)}`);
    return;
  }
  // Entries are matched against the real file names (not fs.stat), so case-insensitive
  // filesystems cannot make an entry "exist" while its file still counts as unlisted.
  const listed = new Set<string>();
  const fileSet = new Set(files);
  for (const entry of specIndexEntries(text)) {
    const candidates = [entry, ...(entry.startsWith('spec/') ? [entry.slice(5)] : [])].filter(
      (t) => !t.split('/').includes('..') && !t.startsWith('/'),
    );
    const exact = candidates.find((t) => fileSet.has(t));
    if (exact !== undefined) {
      listed.add(exact);
      continue;
    }
    let folded: string | undefined;
    for (const t of candidates) {
      folded = files.find((f) => f.toLowerCase() === t.toLowerCase());
      if (folded !== undefined) break;
    }
    if (folded !== undefined) {
      issues.warning(indexRel, `index entry "${entry}" does not match the case of spec/${folded}`);
      listed.add(folded);
      continue;
    }
    // Existing files outside the listing (index.md itself, _proposals/) are not errors.
    if (candidates.some((t) => isFile(path.join(specDir, ...t.split('/'))))) continue;
    issues.error(indexRel, `index entry "${entry}" points to a file that does not exist`);
  }
  for (const f of files) {
    if (!listed.has(f)) issues.warning(indexRel, `spec/${f} is not listed in the index`);
  }
}
