import { withPath } from './errors.js';
import { FieldReader, parseMarkdownDoc, serializeMarkdownDoc } from './markdown.js';
import { REQUEST_SECTIONS, REQUEST_STATUSES } from './types.js';
import type { EntityId, RequestDoc, RequestFrontmatter } from './types.js';

/** Frontmatter keys in interface order (write order). */
export const REQUEST_KEYS = [
  'id',
  'title',
  'status',
  'confidence',
  'tasks',
  'proposal',
  'clarification_skipped',
  'skip_reason',
  'created',
  'updated',
] as const satisfies readonly (keyof RequestFrontmatter)[];

/** Order frontmatter keys as in types.ts; drop undefined optionals; keep unknown keys last. */
export function orderKeys(obj: object, keys: readonly string[]): Record<string, unknown> {
  const src = obj as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  for (const [k, v] of Object.entries(src)) if (!keys.includes(k) && v !== undefined) out[k] = v;
  return out;
}

/** Validate/normalize request frontmatter data (throws ModelError with `path`). */
export function readRequestFrontmatter(data: unknown, path?: string): RequestFrontmatter {
  const f = new FieldReader(data, path);
  const fm: RequestFrontmatter = {
    id: f.id('id', 'REQ'),
    title: f.nonEmptyString('title'),
    status: f.oneOf('status', REQUEST_STATUSES),
    confidence: f.numberOrNull('confidence', { min: 0, max: 100 }),
    tasks: f.idArray('tasks', 'TASK'),
    proposal: f.idOrNull('proposal', 'PROP'),
    created: f.string('created'),
    updated: f.string('updated'),
  };
  const skipped = f.optBoolean('clarification_skipped');
  if (skipped !== undefined) fm.clarification_skipped = skipped;
  const reason = f.optStringOrNull('skip_reason');
  if (reason !== undefined) fm.skip_reason = reason;
  return orderKeys({ ...fm, ...f.extras(REQUEST_KEYS) }, REQUEST_KEYS) as unknown as RequestFrontmatter;
}

/** Parse a board/requests/REQ-*.md file. Throws ModelError (with `path`) on bad data. */
export function parseRequest(text: string, path?: string): RequestDoc {
  try {
    const { data, preamble, sections } = parseMarkdownDoc(text, path);
    return { frontmatter: readRequestFrontmatter(data, path), preamble, sections };
  } catch (e) {
    throw withPath(e, path);
  }
}

export function serializeRequest(doc: RequestDoc): string {
  return serializeMarkdownDoc(orderKeys(doc.frontmatter, REQUEST_KEYS), doc.preamble, doc.sections);
}

export interface NewRequestInput {
  id: EntityId;
  title: string;
  /** the user's original request text */
  text: string;
  now?: () => Date;
}

/** A fresh request in `intake` with the "Original request" section filled in. */
export function newRequest({ id, title, text, now = () => new Date() }: NewRequestInput): RequestDoc {
  const ts = now().toISOString();
  return {
    frontmatter: {
      id,
      title,
      status: 'intake',
      confidence: null,
      tasks: [],
      proposal: null,
      created: ts,
      updated: ts,
    },
    preamble: `# ${title}`,
    sections: [{ heading: REQUEST_SECTIONS[0], content: text.trim() }],
  };
}
