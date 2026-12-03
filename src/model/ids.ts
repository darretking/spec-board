import type { EntityId, IdKind } from './types.js';

export const ID_KINDS: readonly IdKind[] = ['REQ', 'TASK', 'PROP', 'ADR'];

const ID_RE = /^(REQ|TASK|PROP|ADR)-(\d{3,})$/;
const FILE_ID_RE = /^((?:REQ|TASK|PROP|ADR)-\d{3,})(?:-[^/\\]*)?\.md$/;

/** formatId('REQ', 1) -> "REQ-001" (zero-padded to at least 3 digits). */
export function formatId(kind: IdKind, n: number): EntityId {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`invalid id number: ${n}`);
  return `${kind}-${String(n).padStart(3, '0')}`;
}

/** "TASK-012" -> { kind: 'TASK', n: 12 }; anything else -> null. */
export function parseId(id: string): { kind: IdKind; n: number } | null {
  const m = ID_RE.exec(id);
  if (!m) return null;
  const n = Number(m[2]);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return { kind: m[1] as IdKind, n };
}

/** Lowercase ASCII slug: "Add user login!" -> "add-user-login". Never empty ("untitled"). */
export function slugify(title: string, maxLen = 40): string {
  let s = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > maxLen) s = s.slice(0, maxLen).replace(/-+$/g, '');
  return s || 'untitled';
}

/** Next free id of `kind`: max existing number + 1 (ids of other kinds and junk are ignored). */
export function nextId(kind: IdKind, existingIds: Iterable<string>): EntityId {
  let max = 0;
  for (const id of existingIds) {
    const p = parseId(id);
    if (p && p.kind === kind && p.n > max) max = p.n;
  }
  return formatId(kind, max + 1);
}

/** fileNameFor("REQ-001", "Add user login") -> "REQ-001-add-user-login.md" */
export function fileNameFor(id: EntityId, title: string): string {
  return `${id}-${slugify(title)}.md`;
}

/** "REQ-001-add-user-login.md" -> "REQ-001"; non-matching names (e.g. ".gitkeep") -> null. */
export function idFromFileName(fileName: string): EntityId | null {
  const m = FILE_ID_RE.exec(fileName);
  if (!m) return null;
  return parseId(m[1]!) ? m[1]! : null;
}
