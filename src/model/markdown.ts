import YAML from 'yaml';
import { ModelError } from './errors.js';
import type { Section } from './types.js';

export interface ParsedMarkdown {
  data: unknown;
  preamble: string;
  sections: Section[];
}

/** Strip a BOM and convert CRLF / lone CR to LF. */
export function normalizeNewlines(text: string): string {
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Tracks fenced code blocks line by line (CommonMark rules: a fence closes on a line of the
 * same character, at least as long, with nothing but whitespace after it).
 */
export class FenceTracker {
  private fence: string | null = null;

  get inFence(): boolean {
    return this.fence !== null;
  }

  /** Feed one line; returns true if this line is part of (or opens/closes) a fence. */
  feed(line: string): boolean {
    if (this.fence === null) {
      const m = FENCE_OPEN_RE.exec(line);
      if (!m) return false;
      const fence = m[1]!;
      // Backtick fences may not have backticks in their info string.
      if (fence[0] === '`' && m[2]!.includes('`')) return false;
      this.fence = fence;
      return true;
    }
    if (this.closes(line)) this.fence = null;
    return true;
  }

  /** True if `line` would close the currently open fence. */
  closes(line: string): boolean {
    if (this.fence === null) return false;
    const t = line.replace(/^ {0,3}/, '').trimEnd();
    const ch = this.fence[0]!;
    return t.length >= this.fence.length && t === ch.repeat(t.length);
  }

  /** The fence string that would close the open fence (e.g. "```"), or null. */
  get closer(): string | null {
    return this.fence;
  }

  /** Forget the open fence (treat it as unclosed). */
  reset(): void {
    this.fence = null;
  }
}

/**
 * Close any fence left open at the end of `block` by appending a closing fence line, so a
 * block written as one section can never swallow the headings that follow it.
 */
export function closeOpenFence(block: string): string {
  const tracker = new FenceTracker();
  for (const line of block.split('\n')) tracker.feed(line);
  const closer = tracker.closer;
  return closer === null ? block : `${block}\n${closer}`;
}

/**
 * 1-based line number (within `body`) of the first code fence that is never closed, or null.
 * Such a fence would otherwise swallow every later "## " heading.
 */
export function findUnclosedFence(body: string): number | null {
  const lines = normalizeNewlines(body).split('\n');
  const tracker = new FenceTracker();
  let openedAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const was = tracker.inFence;
    tracker.feed(lines[i]!);
    if (!was && tracker.inFence) openedAt = i;
  }
  return tracker.inFence ? openedAt + 1 : null;
}

/** Trim leading blank lines and trailing whitespace. */
function trimBlock(s: string): string {
  return s.replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');
}

const HEADING_RE = /^## (.+)$/;

/**
 * Split a markdown body into preamble + level-2 sections, ignoring "## " inside fences.
 * A fence that is never closed anywhere later in the body does not hide headings: when a
 * "## " line is reached inside a fence that has no closing line in the rest of the body, the
 * fence is treated as unclosed and the line starts a new section.
 */
export function splitSections(body: string): { preamble: string; sections: Section[] } {
  const lines = normalizeNewlines(body).split('\n');
  const tracker = new FenceTracker();
  const pre: string[] = [];
  const sections: { heading: string; lines: string[] }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (tracker.inFence && HEADING_RE.test(line) && !lines.slice(i + 1).some((l) => tracker.closes(l))) {
      tracker.reset();
    }
    const fenced = tracker.feed(line);
    const m = fenced ? null : HEADING_RE.exec(line);
    if (m) {
      sections.push({ heading: m[1]!.trim(), lines: [] });
    } else if (sections.length) {
      sections[sections.length - 1]!.lines.push(line);
    } else {
      pre.push(line);
    }
  }
  return {
    preamble: trimBlock(pre.join('\n')),
    sections: sections.map((s) => ({ heading: s.heading, content: trimBlock(s.lines.join('\n')) })),
  };
}

/** Parse "---\nYAML\n---\nbody". Throws ModelError if the frontmatter is missing or bad YAML. */
export function parseMarkdownDoc(text: string, path?: string): ParsedMarkdown {
  const src = normalizeNewlines(text);
  const lines = src.split('\n');
  if (lines[0]?.trimEnd() !== '---') throw new ModelError('missing frontmatter (file must start with ---)', path);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trimEnd() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) throw new ModelError('unterminated frontmatter (no closing ---)', path);
  const yamlText = lines.slice(1, end).join('\n');
  let data: unknown;
  try {
    // Default (core) schema: ISO timestamps stay strings.
    data = YAML.parse(yamlText);
  } catch (e) {
    throw new ModelError(`invalid YAML frontmatter: ${(e as Error).message.split('\n')[0]}`, path);
  }
  const { preamble, sections } = splitSections(lines.slice(end + 1).join('\n'));
  return { data: data ?? {}, preamble, sections };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;

/** YAML text for frontmatter/config: date-like strings quoted, scalar lists in flow style. LF, trailing newline. */
export function stringifyYaml(data: unknown): string {
  const doc = new YAML.Document(data);
  YAML.visit(doc, {
    Scalar(_key, node) {
      if (typeof node.value === 'string' && ISO_DATE_RE.test(node.value)) node.type = 'QUOTE_DOUBLE';
    },
    Seq(_key, node) {
      if (node.items.every((it) => YAML.isScalar(it))) node.flow = true;
    },
  });
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false });
}

/** Serialize frontmatter + preamble + sections. Always LF, single trailing newline. */
export function serializeMarkdownDoc(data: unknown, preamble: string, sections: readonly Section[]): string {
  const parts: string[] = [];
  // Each block is written with its fences closed, so it can never swallow the next heading.
  const pre = closeOpenFence(trimBlock(normalizeNewlines(preamble ?? '')));
  if (pre) parts.push(pre);
  for (const s of sections) {
    const content = closeOpenFence(trimBlock(normalizeNewlines(s.content ?? '')));
    parts.push(content ? `## ${s.heading.trim()}\n\n${content}` : `## ${s.heading.trim()}`);
  }
  const body = parts.length ? `\n${parts.join('\n\n')}\n` : '';
  return `---\n${stringifyYaml(data)}---\n${body}`;
}

/** Content of the section with this heading, or undefined. */
export function getSection(sections: readonly Section[], heading: string): string | undefined {
  return sections.find((s) => s.heading === heading)?.content;
}

/**
 * Return a new section list with `heading` set to `content`. A missing heading is inserted
 * before the first existing section that comes later in `canonicalOrder`, else appended.
 */
export function setSection(
  sections: readonly Section[],
  heading: string,
  content: string,
  canonicalOrder?: readonly string[],
): Section[] {
  const out = sections.map((s) => ({ ...s }));
  const existing = out.find((s) => s.heading === heading);
  if (existing) {
    existing.content = content;
    return out;
  }
  const entry = { heading, content };
  const idx = canonicalOrder ? canonicalOrder.indexOf(heading) : -1;
  if (idx >= 0 && canonicalOrder) {
    const pos = out.findIndex((s) => canonicalOrder.indexOf(s.heading) > idx);
    if (pos >= 0) {
      out.splice(pos, 0, entry);
      return out;
    }
  }
  out.push(entry);
  return out;
}

// ---------- Frontmatter field readers (shared by the entity parsers) ----------

/** Typed access to a frontmatter object; every failure throws ModelError with `path`. */
export class FieldReader {
  readonly obj: Record<string, unknown>;

  constructor(
    data: unknown,
    readonly path?: string,
  ) {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new ModelError('frontmatter must be a YAML mapping', path);
    }
    this.obj = data as Record<string, unknown>;
  }

  fail(message: string): never {
    throw new ModelError(message, this.path);
  }

  has(key: string): boolean {
    return this.obj[key] !== undefined;
  }

  private req(key: string): unknown {
    if (!(key in this.obj) || this.obj[key] === undefined) this.fail(`missing required field "${key}"`);
    return this.obj[key];
  }

  string(key: string): string {
    const v = this.req(key);
    if (typeof v !== 'string') this.fail(`field "${key}" must be a string`);
    return v;
  }

  nonEmptyString(key: string): string {
    const v = this.string(key);
    if (!v.trim()) this.fail(`field "${key}" must not be empty`);
    return v;
  }

  stringOrNull(key: string): string | null {
    const v = this.req(key);
    if (v !== null && typeof v !== 'string') this.fail(`field "${key}" must be a string or null`);
    return v;
  }

  optStringOrNull(key: string): string | null | undefined {
    return this.has(key) ? this.stringOrNull(key) : undefined;
  }

  number(key: string, opts: { integer?: boolean; min?: number; max?: number } = {}): number {
    const v = this.req(key);
    if (typeof v !== 'number' || !Number.isFinite(v)) this.fail(`field "${key}" must be a number`);
    this.checkRange(key, v, opts);
    return v;
  }

  numberOrNull(key: string, opts: { integer?: boolean; min?: number; max?: number } = {}): number | null {
    const v = this.req(key);
    if (v === null) return null;
    if (typeof v !== 'number' || !Number.isFinite(v)) this.fail(`field "${key}" must be a number or null`);
    this.checkRange(key, v, opts);
    return v;
  }

  private checkRange(key: string, v: number, opts: { integer?: boolean; min?: number; max?: number }): void {
    if (opts.integer && !Number.isInteger(v)) this.fail(`field "${key}" must be an integer`);
    if (opts.min !== undefined && v < opts.min) this.fail(`field "${key}" must be >= ${opts.min}`);
    if (opts.max !== undefined && v > opts.max) this.fail(`field "${key}" must be <= ${opts.max}`);
  }

  boolean(key: string): boolean {
    const v = this.req(key);
    if (typeof v !== 'boolean') this.fail(`field "${key}" must be true or false`);
    return v;
  }

  optBoolean(key: string): boolean | undefined {
    return this.has(key) ? this.boolean(key) : undefined;
  }

  stringArray(key: string): string[] {
    const v = this.req(key);
    if (v === null) return [];
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
      this.fail(`field "${key}" must be a list of strings`);
    }
    return [...v];
  }

  oneOf<T extends string>(key: string, allowed: readonly T[]): T {
    const v = this.req(key);
    if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
      this.fail(`field "${key}" has unknown value ${JSON.stringify(v)} (expected one of: ${allowed.join(', ')})`);
    }
    return v as T;
  }

  enumArray<T extends string>(key: string, allowed: readonly T[]): T[] {
    const arr = this.stringArray(key);
    for (const x of arr) {
      if (!(allowed as readonly string[]).includes(x)) {
        this.fail(`field "${key}" has unknown entry ${JSON.stringify(x)} (expected: ${allowed.join(', ')})`);
      }
    }
    return arr as T[];
  }

  /** A field that must be a well-formed id of `kind` (e.g. "REQ-001"). */
  id(key: string, kind: string): string {
    const v = this.string(key);
    if (!new RegExp(`^${kind}-[0-9]{3,}$`).test(v)) this.fail(`field "${key}" must be a ${kind} id like ${kind}-001`);
    return v;
  }

  idOrNull(key: string, kind: string): string | null {
    const v = this.stringOrNull(key);
    if (v !== null && !new RegExp(`^${kind}-[0-9]{3,}$`).test(v)) {
      this.fail(`field "${key}" must be a ${kind} id like ${kind}-001 or null`);
    }
    return v;
  }

  idArray(key: string, kind: string): string[] {
    const arr = this.stringArray(key);
    const re = new RegExp(`^${kind}-[0-9]{3,}$`);
    for (const x of arr) if (!re.test(x)) this.fail(`field "${key}" entry ${JSON.stringify(x)} is not a ${kind} id`);
    return arr;
  }

  /** Keys not in `known`, in file order (preserved on round-trip). */
  extras(known: readonly string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.obj)) if (!known.includes(k)) out[k] = v;
    return out;
  }
}
