// Spec file helpers for M3 (m3-contracts §2, R3-4, R3-6, R3-7, R3-8): content hashes, safe
// paths inside spec/, spec/index.md and spec/changelog.md edits, changelog parsing.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeNewlines } from '../model/markdown.js';
import { oneLine } from '../model/proposal.js';
import { specIndexEntries } from '../validate/validate.js';

// ------------------------------------------------------------------ hashes (R3-4, R3-7)

/** LF line endings, no BOM. Every comparison and hash of spec text uses this form. */
export function toLf(text: string): string {
  return normalizeNewlines(text);
}

/** "sha256:<hex>" of the LF-normalized text. */
export function contentHash(text: string): string {
  return `sha256:${createHash('sha256').update(toLf(text), 'utf8').digest('hex')}`;
}

/** The base marker for what is on disk now: a content hash, or "absent". */
export function baseMarker(content: string | null): string {
  return content === null ? 'absent' : contentHash(content);
}

// ------------------------------------------------------------------ safe paths (R3-8)

export class SpecPathError extends Error {}

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

function isInside(child: string, parent: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Absolute path of `rel` (a valid spec path) under `specDir`, after checking that the nearest
 * existing ancestor of the target resolves inside spec/ and that the target itself is not a
 * symlink. Throws SpecPathError otherwise.
 */
export function safeSpecTarget(specDir: string, rel: string): string {
  const abs = path.join(specDir, ...rel.split('/'));
  const specReal = realOrNull(specDir);
  if (!specReal) throw new SpecPathError('spec/ does not exist');
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(abs);
  } catch {
    st = null;
  }
  if (st && st.isSymbolicLink()) throw new SpecPathError(`spec/${rel} is a symbolic link`);
  if (st && !st.isFile()) throw new SpecPathError(`spec/${rel} is not a file`);
  let dir = path.dirname(abs);
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  const dirReal = realOrNull(dir);
  if (!dirReal || !isInside(dirReal, specReal)) throw new SpecPathError(`spec/${rel} resolves outside spec/`);
  // R3-8 / 8.3 names: the real parent must not be spec/_proposals, and an existing target's
  // real name must be the requested name (case-insensitively).
  const proposalsReal = realOrNull(path.join(specDir, '_proposals'));
  if (proposalsReal && isInside(dirReal, proposalsReal)) throw new SpecPathError(`spec/${rel} resolves into spec/_proposals/`);
  if (st) {
    const real = realOrNull(abs);
    if (!real || !isInside(real, specReal)) throw new SpecPathError(`spec/${rel} resolves outside spec/`);
    if (proposalsReal && isInside(real, proposalsReal)) throw new SpecPathError(`spec/${rel} resolves into spec/_proposals/`);
    if (path.basename(real).toLowerCase() !== path.basename(abs).toLowerCase()) {
      throw new SpecPathError(`spec/${rel} resolves to a file with another name (${path.basename(real)})`);
    }
  }
  // Every existing segment between spec/ and the target must be a real directory, not a link.
  let cur = path.dirname(abs);
  while (isInside(cur, specDir) && cur.length > specDir.length) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) throw new SpecPathError(`spec/${rel}: a parent folder is a symbolic link`);
    } catch (e) {
      if (e instanceof SpecPathError) throw e;
    }
    cur = path.dirname(cur);
  }
  return abs;
}

/** Content of spec/<rel> (null if absent). Throws SpecPathError for unsafe targets. */
export function readSpecFile(specDir: string, rel: string): string | null {
  const abs = safeSpecTarget(specDir, rel);
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * The exact spelling of an existing file whose path equals `rel` case-insensitively but not
 * exactly (a case collision), or null. Directory names are compared the same way.
 */
export function caseCollision(specDir: string, rel: string): string | null {
  const segs = rel.split('/');
  let dir = specDir;
  const actual: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return null;
    }
    const want = segs[i]!;
    if (names.includes(want)) {
      actual.push(want);
      dir = path.join(dir, want);
      continue;
    }
    const folded = names.find((n) => n.toLowerCase() === want.toLowerCase());
    if (folded === undefined) return null;
    actual.push(folded);
    return [...actual, ...segs.slice(i + 1)].join('/');
  }
  return null;
}

/** Every spec/**\/*.md path (relative, forward slashes) except _proposals/. */
export function listSpecPaths(specDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!prefix && e.name.toLowerCase() === '_proposals') continue;
        walk(path.join(dir, e.name), rel);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(rel);
    }
  };
  walk(specDir, '');
  return out;
}

const FIXED_ORDER = ['index.md', 'overview.md', 'architecture.md', 'data-model.md', 'api.md', 'glossary.md'];

/**
 * R3-13 tree order: index.md, the fixed list, other top-level files alphabetically, then folders
 * alphabetically (their files alphabetically, recursively), changelog.md last.
 */
export function compareSpecPaths(a: string, b: string): number {
  const rank = (p: string): [number, string] => {
    if (p === 'changelog.md') return [4, ''];
    const fixed = FIXED_ORDER.indexOf(p);
    if (fixed >= 0) return [0, String(fixed).padStart(2, '0')];
    if (!p.includes('/')) return [1, p.toLowerCase()];
    return [2, p.toLowerCase()];
  };
  const [ra, ka] = rank(a);
  const [rb, kb] = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 2) {
    // folders: compare segment by segment, files of a folder before its subfolders
    const sa = a.toLowerCase().split('/');
    const sb = b.toLowerCase().split('/');
    for (let i = 0; i < Math.min(sa.length, sb.length); i++) {
      if (sa[i] === sb[i]) continue;
      const aFile = i === sa.length - 1;
      const bFile = i === sb.length - 1;
      if (aFile !== bFile) return aFile ? -1 : 1;
      return sa[i]! < sb[i]! ? -1 : 1;
    }
    return sa.length - sb.length;
  }
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/** The first H1 text of a markdown file, else its file name. */
export function specTitle(rel: string, content: string | null): string {
  if (content) {
    for (const line of toLf(content).split('\n')) {
      const m = /^#\s+(.+?)\s*#*\s*$/.exec(line);
      if (m) return m[1]!;
    }
  }
  return rel.split('/').pop()!;
}

// ------------------------------------------------------------------ index.md (R3-6)

/** Link destination for an index line: wrapped in <…> when it has spaces or parentheses. */
function linkTarget(p: string): string {
  return /[\s()]/.test(p) ? `<${p}>` : p;
}

/** ``- [`<path>`](<path>) — <purpose>`` (the init template's format). */
export function indexLine(p: string, purpose: string): string {
  return `- [\`${p}\`](${linkTarget(p)}) — ${oneLine(purpose)}`;
}

/** Purpose for a new spec file: its first non-heading sentence (≤ 100 chars), else `fallback`. */
export function specPurpose(content: string, fallback: string): string {
  const lines = toLf(content).split('\n');
  let inFence: string | null = null;
  let inComment = false;
  for (const raw of lines) {
    const line = raw.trim();
    const f = /^(`{3,}|~{3,})/.exec(line);
    if (inFence) {
      if (f && f[1]![0] === inFence[0] && f[1]!.length >= inFence.length) inFence = null;
      continue;
    }
    if (f) {
      inFence = f[1]!;
      continue;
    }
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (line.startsWith('<!--')) {
      if (!line.includes('-->')) inComment = true;
      continue;
    }
    if (!line || line.startsWith('#') || line.startsWith('|') || /^[-*_]{3,}$/.test(line)) continue;
    const text = oneLine(line.replace(/^([-*+]|\d+\.|>)\s+/, ''));
    if (!text) continue;
    const m = /^(.+?[.!?])(\s|$)/.exec(text);
    let s = (m ? m[1]! : text).trim();
    if (s.length > 100) s = `${s.slice(0, 99).trimEnd()}…`;
    return s;
  }
  const fb = oneLine(fallback);
  return fb.length > 100 ? `${fb.slice(0, 99).trimEnd()}…` : fb;
}

function splitLines(text: string): { lines: string[]; eol: string; bom: boolean } {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const bom = text.startsWith('\uFEFF');
  return { lines: (bom ? text.slice(1) : text).split(/\r?\n/), eol, bom };
}

/** Join with the file's own line ending, restoring a UTF-8 BOM if it had one (R3-6). */
function joinLines(lines: string[], eol: string, bom: boolean): string {
  return (bom ? '\uFEFF' : '') + lines.join(eol);
}

/** Indexes of lines outside fenced blocks that are "## " headings. */
function h2Lines(lines: string[]): { idx: number; title: string }[] {
  const out: { idx: number; title: string }[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(l);
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && !l.trim().slice(f[1]!.length).trim()) fence = null;
      continue;
    }
    if (f) {
      fence = f[1]!;
      continue;
    }
    const m = /^## +(.*?)\s*#*\s*$/.exec(l);
    if (m) out.push({ idx: i, title: m[1]! });
  }
  return out;
}

/** Insert `line` after the last list item in [start, end), else after the last non-blank line. */
function insertIntoRange(lines: string[], start: number, end: number, line: string): void {
  let lastItem = -1;
  let lastText = -1;
  for (let i = start; i < end; i++) {
    if (/^[-*+] /.test(lines[i]!)) lastItem = i;
    if (lines[i]!.trim()) lastText = i;
  }
  if (lastItem >= 0) {
    lines.splice(lastItem + 1, 0, line);
  } else if (lastText >= 0) {
    lines.splice(lastText + 1, 0, '', line);
  } else {
    lines.splice(start, 0, line);
  }
}

/** True if spec/index.md already lists `p` (any link or code-span form). */
export function indexLists(indexText: string, p: string): boolean {
  return specIndexEntries(indexText).some((e) => e === p || e === `spec/${p}`);
}

/**
 * Add an index line for a new spec file (R3-6): features/… under "## Features", decisions/…
 * under "## Decisions" (created if missing), others after the last top-level list item.
 * No-op when the path is already listed. Line endings are preserved.
 */
export function addIndexEntry(indexText: string, p: string, purpose: string): string {
  if (indexLists(indexText, p)) return indexText;
  const { lines, eol, bom } = splitLines(indexText);
  const line = indexLine(p, purpose);
  const heads = h2Lines(lines);
  const folder = p.startsWith('features/') ? 'Features' : p.startsWith('decisions/') ? 'Decisions' : null;
  // trailing newline is represented by a final '' element; keep it last
  const hadEol = lines.length > 1 && lines[lines.length - 1] === '';
  if (hadEol) lines.pop();
  if (folder) {
    const h = heads.find((x) => x.title.toLowerCase() === folder.toLowerCase());
    if (h) {
      const next = heads.find((x) => x.idx > h.idx);
      insertIntoRange(lines, h.idx + 1, next ? next.idx : lines.length, line);
    } else {
      while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
      lines.push('', `## ${folder}`, '', line);
    }
  } else {
    const first = heads[0]?.idx ?? lines.length;
    let lastItem = -1;
    for (let i = 0; i < first; i++) if (/^[-*+] /.test(lines[i]!)) lastItem = i;
    if (lastItem >= 0) lines.splice(lastItem + 1, 0, line);
    else if (heads.length) lines.splice(first, 0, line, '');
    else {
      while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
      lines.push('', line);
    }
  }
  lines.push('');
  return joinLines(lines, eol, bom);
}

/**
 * Remove the index line for a deleted file, only when it exactly matches the generated format
 * (any purpose text). Returns the new text and whether a line was removed; the caller warns
 * when the path is still listed some other way.
 */
export function removeIndexEntry(indexText: string, p: string): { text: string; removed: boolean } {
  const { lines, eol, bom } = splitLines(indexText);
  const prefix = `- [\`${p}\`](${linkTarget(p)}) — `;
  const kept = lines.filter((l) => !l.startsWith(prefix));
  if (kept.length === lines.length) return { text: indexText, removed: false };
  return { text: joinLines(kept, eol, bom), removed: true };
}

// ------------------------------------------------------------------ changelog.md (R3-6)

/** Today's date in the server's local time zone (YYYY-MM-DD). */
export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export interface ChangelogEntryInput {
  date: string;
  proposalId: string;
  title: string;
  requestId: string;
  requestTitle: string;
  files: { path: string; change: 'added' | 'changed' | 'deleted' }[];
}

export function changelogEntryLines(e: ChangelogEntryInput): string[] {
  return [
    `## ${e.date} — ${e.proposalId}: ${oneLine(e.title)}`,
    '',
    `Request: ${e.requestId} ${oneLine(e.requestTitle)}`,
    '',
    ...e.files.map((f) => `- ${f.change} spec/${f.path}`),
  ];
}

/** Insert an entry before the first H2 (newest first; after any intro/comment). EOLs preserved. */
export function insertChangelogEntry(text: string, e: ChangelogEntryInput): string {
  const { lines, eol, bom } = splitLines(text);
  const entry = changelogEntryLines(e);
  const heads = h2Lines(lines);
  if (heads.length) {
    lines.splice(heads[0]!.idx, 0, ...entry, '');
  } else {
    const hadEol = lines.length > 1 && lines[lines.length - 1] === '';
    if (hadEol) lines.pop();
    while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
    if (lines.length) lines.push('');
    lines.push(...entry, '');
  }
  return joinLines(lines, eol, bom);
}

export interface ChangelogEntry {
  date: string;
  title: string;
  body: string;
}

/** H2 blocks of spec/changelog.md, newest date first (file order among equal dates). */
export function parseChangelog(text: string): ChangelogEntry[] {
  const lines = toLf(text).split('\n');
  const heads = h2Lines(lines);
  const out: (ChangelogEntry & { i: number })[] = heads.map((h, i) => {
    const end = heads[i + 1]?.idx ?? lines.length;
    const m = /^(\d{4}-\d{2}-\d{2})\s*(?:[—–-]\s*)?(.*)$/.exec(h.title);
    return {
      i,
      date: m ? m[1]! : '',
      title: m ? m[2]!.trim() : h.title,
      body: lines
        .slice(h.idx + 1, end)
        .join('\n')
        .replace(/^\s*\n/, '')
        .trimEnd(),
    };
  });
  out.sort((a, b) => (a.date === b.date ? a.i - b.i : !a.date ? 1 : !b.date ? -1 : a.date < b.date ? 1 : -1));
  return out.map(({ date, title, body }) => ({ date, title, body }));
}
