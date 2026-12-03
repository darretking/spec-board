// Heading slugs (m3-contracts §1, R3-13): the GitHub slugger algorithm, shared by the server
// (spec file sections, validate) and the UI (anchors next to rendered sections).
//
// github-slugger: lowercase, remove every character that is not a letter, mark, number,
// connector punctuation, space or hyphen, then turn each space into "-". Duplicates in one
// document get "-1", "-2", … (the first occurrence keeps the bare slug).

const STRIP_RE = /[^\p{L}\p{M}\p{N}\p{Pc} -]/gu;

/** Slug of one heading's source text (no duplicate handling). */
export function headingSlug(heading: string): string {
  return heading.toLowerCase().replace(STRIP_RE, '').replace(/ /g, '-');
}

/** Stateful slugger for one document (duplicate headings get -1, -2, …). */
export class Slugger {
  private occurrences = new Map<string, number>();

  slug(heading: string): string {
    let slug = headingSlug(heading);
    const original = slug;
    while (this.occurrences.has(slug)) {
      const n = this.occurrences.get(original)! + 1;
      this.occurrences.set(original, n);
      slug = `${original}-${n}`;
    }
    this.occurrences.set(slug, 0);
    return slug;
  }
}

/** A section fragment as written in spec_refs ("features/auth.md#rules"): any non-empty slug. */
export const FRAGMENT_RE = /^[\p{L}\p{M}\p{N}\p{Pc}-]+$/u;

export interface HeadingInfo {
  slug: string;
  /** heading source text (closing #s and surrounding spaces removed) */
  heading: string;
  level: number;
  /** 0-based line index in the LF-normalized text */
  line: number;
}

const ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Every ATX heading outside fenced code blocks, with GitHub-style slugs. */
export function headings(markdown: string): HeadingInfo[] {
  const lines = markdown.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const out: HeadingInfo[] = [];
  const slugger = new Slugger();
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const f = FENCE_RE.exec(line);
    if (fence === null) {
      if (f && !(f[1]![0] === '`' && f[2]!.includes('`'))) {
        fence = f[1]!;
        continue;
      }
    } else {
      const t = line.replace(/^ {0,3}/, '').trimEnd();
      if (t.length >= fence.length && t === fence[0]!.repeat(t.length)) fence = null;
      continue;
    }
    const m = ATX_RE.exec(line);
    if (!m) continue;
    // Closing sequence: a run of #s preceded by a space (or the whole content).
    const text = (m[2] ?? '').replace(/(^|[ \t]+)#+$/, '').trim();
    out.push({ slug: slugger.slug(text), heading: text, level: m[1]!.length, line: i });
  }
  return out;
}

/** Split "path#fragment" (fragment null when absent). */
export function splitSpecRef(ref: string): { path: string; fragment: string | null } {
  const i = ref.indexOf('#');
  return i < 0 ? { path: ref, fragment: null } : { path: ref.slice(0, i), fragment: ref.slice(i + 1) };
}
