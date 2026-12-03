import { ModelError, withPath } from './errors.js';
import { FieldReader, getSection, normalizeNewlines, parseMarkdownDoc, serializeMarkdownDoc, setSection } from './markdown.js';
import { orderKeys } from './request.js';
import { PROPOSAL_STATUSES } from './types.js';
import type { EntityId, ProposalDoc, ProposalFrontmatter, ProposedFile, Section } from './types.js';

export const PROPOSAL_KEYS = [
  'id',
  'request',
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
 * Why a proposal file path is unsafe, or null if it is fine. Paths are relative to spec/,
 * forward slashes, no "..", not absolute, no drive letter, not inside _proposals/.
 */
export function proposalPathProblem(p: string): string | null {
  if (typeof p !== 'string' || !p.trim()) return 'path is empty';
  if (p !== p.trim()) return 'path has leading/trailing whitespace';
  if (p.includes('\\')) return 'path must use forward slashes';
  if (p.startsWith('/')) return 'path must be relative to spec/ (starts with /)';
  if (/^[A-Za-z]:/.test(p)) return 'path must be relative to spec/ (has a drive letter)';
  if (/[`\n\r\0]/.test(p)) return 'path contains an invalid character';
  const segs = p.split('/');
  if (segs.some((s) => s === '..')) return 'path must not contain ".."';
  if (segs.some((s) => s === '' || s === '.')) return 'path has an empty or "." segment';
  if (segs[0]!.toLowerCase() === '_proposals') return 'path must not target _proposals/';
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
  if (f.content === null) return `### \`${f.path}\` (delete)`;
  const normalized = normalizeProposedContent(f.content);
  const crlf = isUniformCrlf(normalized);
  const content = crlf ? normalized.replace(/\r\n/g, '\n') : normalized;
  const fence = '`'.repeat(Math.max(4, longestBacktickRun(content) + 1));
  const eol = content.endsWith('\n');
  const flags = [...(crlf ? [CRLF] : []), ...(eol ? [] : [NO_EOL])];
  const info = ['markdown', ...flags].join(' ');
  return `### \`${f.path}\`\n${fence}${info}\n${content}${eol ? '' : '\n'}${fence}`;
}

const FILE_HEADING_RE = /^### `([^`]+)`( \(delete\))?\s*$/;
const OPEN_FENCE_RE = /^(`{3,})([^`]*)$/;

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
    if (h[2]) {
      files.push({ path: filePath, content: null });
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
    files.push({ path: filePath, content });
  }
  return files;
}

/** Validate/normalize proposal frontmatter data (throws ModelError with `path`). */
export function readProposalFrontmatter(data: unknown, path?: string): ProposalFrontmatter {
  const f = new FieldReader(data, path);
  const fm: ProposalFrontmatter = {
    id: f.id('id', 'PROP'),
    request: f.id('request', 'REQ'),
    status: f.oneOf('status', PROPOSAL_STATUSES),
    rejection_reason: f.stringOrNull('rejection_reason'),
    created: f.string('created'),
    updated: f.string('updated'),
  };
  return orderKeys({ ...fm, ...f.extras(PROPOSAL_KEYS) }, PROPOSAL_KEYS) as unknown as ProposalFrontmatter;
}

/** Parse a spec/_proposals/PROP-*.md file. Throws ModelError (with `path`) on bad data or unsafe paths. */
export function parseProposal(text: string, path?: string): ProposalDoc {
  try {
    const { data, preamble, sections } = parseMarkdownDoc(text, path);
    const doc: ProposalDoc = {
      frontmatter: readProposalFrontmatter(data, path),
      summary: getSection(sections, 'Summary') ?? '',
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
  summary: string;
  rationale: string;
  files: ProposedFile[];
  now?: () => Date;
}

/** A fresh `pending` proposal. Throws ModelError on unsafe or duplicate file paths. */
export function newProposal({ id, request, summary, rationale, files, now = () => new Date() }: NewProposalInput): ProposalDoc {
  const seen = new Set<string>();
  for (const f of files) {
    const problem = proposalPathProblem(f.path);
    if (problem) throw new ModelError(`unsafe proposal file path "${f.path}": ${problem}`);
    if (seen.has(f.path)) throw new ModelError(`duplicate proposal file path "${f.path}"`);
    seen.add(f.path);
  }
  const ts = now().toISOString();
  return {
    frontmatter: { id, request, status: 'pending', rejection_reason: null, created: ts, updated: ts },
    summary: summary.trim(),
    rationale: rationale.trim(),
    files: files.map((f) => ({ path: f.path, content: f.content === null ? null : normalizeProposedContent(f.content) })),
  };
}
