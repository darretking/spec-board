import { ModelError, withPath } from './errors.js';
import { FieldReader, getSection, normalizeNewlines, parseMarkdownDoc, serializeMarkdownDoc, setSection } from './markdown.js';
import { orderKeys } from './request.js';
import { specPathProblem } from './specpath.js';
import { PROPOSAL_STATUSES } from './types.js';
import type { EntityId, ProposalDoc, ProposalFrontmatter, ProposedFile, Section } from './types.js';

export const PROPOSAL_KEYS = [
  'id',
  'request',
  'origin_task',
  'title',
  'base_commit',
  'status',
  'rejection_reason',
  'created',
  'updated',
] as const satisfies readonly (keyof ProposalFrontmatter)[];

/** Info-string marker for content that does not end with a newline. */
const NO_EOL = 'no-final-newline';
/** Info-string marker for content whose line breaks are all CRLF (stored as LF in the file). */
const CRLF = 'crlf';

/**
 * Why a proposal file path is unsafe, or null if it is fine: the spec path rules
 * (`specPathProblem`, D-15) plus one proposal-format rule: no backticks, which would break the
 * "### `path`" file heading.
 */
export function proposalPathProblem(p: string): string | null {
  const problem = specPathProblem(p);
  if (problem !== null) return problem;
  if (p.includes('`')) return 'path must not contain a backtick';
  return null;
}

export function isSafeProposalPath(p: string): boolean {
  return proposalPathProblem(p) === null;
}

function longestBacktickRun(s: string): number {
  let max = 0;
  for (const m of s.matchAll(/`+/g)) max = Math.max(max, m[0].length);
  return max;
}

/** True if every line break in `s` is CRLF (and there is at least one) and there are no lone CRs. */
function isUniformCrlf(s: string): boolean {
  return s.includes('\r\n') && s.replace(/\r\n/g, '').indexOf('\r') < 0 && s.replace(/\r\n/g, '').indexOf('\n') < 0;
}

/**
 * Proposal files are stored with LF line endings. Content whose line breaks are all CRLF is
 * kept byte-for-byte (marked with the `crlf` info-string flag and restored on parse). Any
 * other CR (lone CRs, mixed endings) is normalized to LF; `newProposal` applies the same rule
 * so the in-memory document always equals what a parse of the written file returns.
 */
export function normalizeProposedContent(content: string): string {
  if (!content.includes('\r') || isUniformCrlf(content)) return content;
  return content.replace(/\r\n?/g, '\n');
}

function serializeFile(f: ProposedFile): string {
  const problem = proposalPathProblem(f.path);
  if (problem) throw new ModelError(`unsafe proposal file path "${f.path}": ${problem}`);
  const base = f.base !== undefined ? `\n<!-- base: ${f.base} -->` : '';
  if (f.content === null) return `### \`${f.path}\` (delete)${base}`;
  const normalized = normalizeProposedContent(f.content);
  const crlf = isUniformCrlf(normalized);
  const content = crlf ? normalized.replace(/\r\n/g, '\n') : normalized;
  const fence = '`'.repeat(Math.max(4, longestBacktickRun(content) + 1));
  const eol = content.endsWith('\n');
  const flags = [...(crlf ? [CRLF] : []), ...(eol ? [] : [NO_EOL])];
  const info = ['markdown', ...flags].join(' ');
  return `### \`${f.path}\`${base}\n${fence}${info}\n${content}${eol ? '' : '\n'}${fence}`;
}

const FILE_HEADING_RE = /^### `([^`]+)`( \(delete\))?\s*$/;
const OPEN_FENCE_RE = /^(`{3,})([^`]*)$/;
const BASE_RE = /^<!-- base: (sha256:[0-9a-f]{64}|absent) -->\s*$/;

/** R3-4: "sha256:<hex>" or "absent" (anything else is not a valid base marker). */
export function isBaseMarker(v: unknown): v is string {
  return typeof v === 'string' && (v === 'absent' || /^sha256:[0-9a-f]{64}$/.test(v));
}

/** Parse the raw text of the "## Files" section. */
export function parseFilesSection(raw: string, path?: string): ProposedFile[] {
  const lines = normalizeNewlines(raw).split('\n');
  const files: ProposedFile[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = FILE_HEADING_RE.exec(line);
    if (!h) throw new ModelError(`unexpected line in "## Files" (expected "### \`path\`"): ${line}`, path);
    const filePath = h[1]!;
    const problem = proposalPathProblem(filePath);
    if (problem) throw new ModelError(`unsafe proposal file path "${filePath}": ${problem}`, path);
    if (seen.has(filePath)) throw new ModelError(`duplicate proposal file path "${filePath}"`, path);
    seen.add(filePath);
    i++;
    const b = BASE_RE.exec(lines[i] ?? '');
    const base = b ? b[1]! : undefined;
    if (b) i++;
    const withBase = (f: ProposedFile): ProposedFile => (base !== undefined ? { ...f, base } : f);
    if (h[2]) {
      files.push(withBase({ path: filePath, content: null }));
      continue;
    }
    const open = OPEN_FENCE_RE.exec(lines[i] ?? '');
    if (!open) throw new ModelError(`file "${filePath}" must be followed by a fenced block`, path);
    const fence = open[1]!;
    const flags = open[2]!.trim().split(/\s+/);
    const noEol = flags.includes(NO_EOL);
    const crlf = flags.includes(CRLF);
    i++;
    const body: string[] = [];
    let closed = false;
    for (; i < lines.length; i++) {
      const t = lines[i]!.trimEnd();
      if (t.length >= fence.length && /^`+$/.test(t)) {
        closed = true;
        i++;
        break;
      }
      body.push(lines[i]!);
    }
    if (!closed) throw new ModelError(`unclosed fence for file "${filePath}"`, path);
    let content = body.length ? body.join('\n') + '\n' : '';
    if (noEol) content = content.replace(/\n$/, '');
    if (crlf) content = content.replace(/\n/g, '\r\n');
    files.push(withBase({ path: filePath, content }));
  }
  return files;
}

/** Validate/normalize proposal frontmatter data (throws ModelError with `path`). */
export function readProposalFrontmatter(data: unknown, path?: string): ProposalFrontmatter {
  const f = new FieldReader(data, path);
  const fm: ProposalFrontmatter = {
    id: f.id('id', 'PROP'),
    request: f.id('request', 'REQ'),
    origin_task: f.idOrNull('origin_task', 'TASK'),
    // Older files have no title: the parser fills it from the summary.
    title: f.has('title') && f.obj.title !== null ? oneLine(String(f.string('title'))) : '',
    status: f.oneOf('status', PROPOSAL_STATUSES),
    rejection_reason: f.stringOrNull('rejection_reason'),
    created: f.string('created'),
    updated: f.string('updated'),
  };
  // R9: only a plain hex object id is kept; anything else is treated as null (validate warns).
  if (f.has('base_commit')) fm.base_commit = asCommitId(f.obj.base_commit);
  return orderKeys({ ...fm, ...f.extras(PROPOSAL_KEYS) }, PROPOSAL_KEYS) as unknown as ProposalFrontmatter;
}

/** Parse a spec/_proposals/PROP-*.md file. Throws ModelError (with `path`) on bad data or unsafe paths. */
export function parseProposal(text: string, path?: string): ProposalDoc {
  try {
    const { data, preamble, sections } = parseMarkdownDoc(text, path);
    const summary = getSection(sections, 'Summary') ?? '';
    const frontmatter = readProposalFrontmatter(data, path);
    if (!frontmatter.title) frontmatter.title = defaultProposalTitle(summary, frontmatter.request);
    const doc: ProposalDoc = {
      frontmatter,
      summary,
      rationale: getSection(sections, 'Rationale') ?? '',
      files: parseFilesSection(getSection(sections, 'Files') ?? '', path),
    };
    // Keep a preamble and any non-canonical (or repeated) sections so a read-modify-write
    // never drops content. A plain proposal keeps the minimal shape newProposal produces.
    if (preamble) doc.preamble = preamble;
    const headings = sections.map((s) => s.heading);
    const plain = headings.every((h, i) => (PROPOSAL_SECTIONS as readonly string[]).includes(h) && headings.indexOf(h) === i);
    if (!plain) doc.sections = sections;
    return doc;
  } catch (e) {
    throw withPath(e, path);
  }
}

/** Canonical proposal body sections, in order. */
export const PROPOSAL_SECTIONS = ['Summary', 'Rationale', 'Files'] as const;

/** Serialize a proposal. Throws ModelError if a file path is unsafe. */
export function serializeProposal(doc: ProposalDoc): string {
  const files = doc.files.map(serializeFile).join('\n\n');
  let sections: Section[] = (doc.sections ?? []).map((s) => ({ ...s }));
  sections = setSection(sections, 'Summary', doc.summary, PROPOSAL_SECTIONS);
  sections = setSection(sections, 'Rationale', doc.rationale, PROPOSAL_SECTIONS);
  sections = setSection(sections, 'Files', files, PROPOSAL_SECTIONS);
  return serializeMarkdownDoc(orderKeys(doc.frontmatter, PROPOSAL_KEYS), doc.preamble ?? '', sections);
}

export interface NewProposalInput {
  id: EntityId;
  request: EntityId;
  /** null (default) = the request's planning proposal; a task id = spec-drift proposal (D-11) */
  originTask?: EntityId | null;
  /** R3-10: short title (≤ 50 chars); defaults to the summary's first line, shortened */
  title?: string;
  /** M3: base-branch commit the proposal was written against (omitted when undefined) */
  baseCommit?: string | null;
  summary: string;
  rationale: string;
  files: ProposedFile[];
  now?: () => Date;
}

/** A fresh `pending` proposal. Throws ModelError on unsafe or duplicate file paths. */
export function newProposal({
  id,
  request,
  originTask = null,
  title,
  baseCommit,
  summary,
  rationale,
  files,
  now = () => new Date(),
}: NewProposalInput): ProposalDoc {
  const seen = new Set<string>();
  for (const f of files) {
    const problem = proposalPathProblem(f.path);
    if (problem) throw new ModelError(`unsafe proposal file path "${f.path}": ${problem}`);
    if (seen.has(f.path)) throw new ModelError(`duplicate proposal file path "${f.path}"`);
    seen.add(f.path);
    if (f.base !== undefined && !isBaseMarker(f.base)) throw new ModelError(`invalid base for "${f.path}" (expected sha256:<hex> or absent)`);
  }
  const ts = now().toISOString();
  const t = title !== undefined ? oneLine(title) : '';
  const frontmatter: ProposalFrontmatter = {
    id,
    request,
    origin_task: originTask,
    title: t || defaultProposalTitle(summary, request),
    status: 'pending',
    rejection_reason: null,
    created: ts,
    updated: ts,
  };
  if (baseCommit !== undefined) frontmatter.base_commit = asCommitId(baseCommit);
  return {
    frontmatter: orderKeys(frontmatter, PROPOSAL_KEYS) as unknown as ProposalFrontmatter,
    summary: summary.trim(),
    rationale: rationale.trim(),
    files: files.map((f) => {
      const out: ProposedFile = { path: f.path, content: f.content === null ? null : normalizeProposedContent(f.content) };
      if (f.base !== undefined) out.base = f.base;
      return out;
    }),
  };
}

/** Collapse to one line: newlines and "#" removed, whitespace runs folded (R3-6). */
export function oneLine(s: string): string {
  return s.replace(/[\r\n#]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export const PROPOSAL_TITLE_MAX = 50;

/** Title fallback for proposals without one: the summary's first line, at most 50 chars. */
export function defaultProposalTitle(summary: string, request: string): string {
  const first = oneLine(summary.split(/\r?\n/).find((l) => l.trim()) ?? '');
  if (!first) return request;
  if (first.length <= PROPOSAL_TITLE_MAX) return first;
  const cut = first.slice(0, PROPOSAL_TITLE_MAX);
  const sp = cut.lastIndexOf(' ');
  return (sp > 20 ? cut.slice(0, sp) : cut).replace(/[\s,.;:—-]+$/, '');
}

/**
 * R3-10: the one commit message for accepting a proposal, used for the preview and the commit:
 * `spec: <PROP-id> <title> (<REQ-id>)`, title shortened to 60 chars.
 */
export function proposalCommitMessage(fm: Pick<ProposalFrontmatter, 'id' | 'title' | 'request'>): string {
  let t = oneLine(fm.title);
  if (t.length > 60) t = `${t.slice(0, 59).trimEnd()}…`;
  return `spec: ${fm.id} ${t} (${fm.request})`;
}

/** R5-6: commit subject of a plan-only (zero-file) planning proposal accept: board/ changes only. */
export function planOnlyCommitMessage(fm: Pick<ProposalFrontmatter, 'id' | 'title' | 'request'>): string {
  let t = oneLine(fm.title);
  if (t.length > 60) t = `${t.slice(0, 59).trimEnd()}…`;
  return `board: ${fm.id} ${t} (${fm.request}) — plan approved, no spec changes`;
}

/** A git object id as stored in base_commit (7–64 lowercase hex), or null. Never passes options to git. */
export function asCommitId(v: unknown): string | null {
  return typeof v === 'string' && COMMIT_ID_RE.test(v) ? v : null;
}

export const COMMIT_ID_RE = /^[0-9a-f]{7,64}$/;
