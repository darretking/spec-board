import { describe, it, expect } from 'vitest';
import { ModelError } from '../src/model/errors.js';
import { findUnclosedFence, getSection, parseMarkdownDoc, serializeMarkdownDoc, setSection } from '../src/model/markdown.js';
import { REQUEST_SECTIONS } from '../src/model/types.js';

const DOC = `---
id: REQ-001
created: "2026-01-02T03:04:05.000Z"
---

# Title

## Original request

Hello

\`\`\`md
## Not a heading
\`\`\`

~~~
## Also not a heading
~~~

## Custom notes

keep me

## Plan

1. do it
`;

describe('markdown', () => {
  it('splits sections outside fenced code blocks only', () => {
    const doc = parseMarkdownDoc(DOC);
    expect(doc.preamble).toBe('# Title');
    expect(doc.sections.map((s) => s.heading)).toEqual(['Original request', 'Custom notes', 'Plan']);
    expect(getSection(doc.sections, 'Original request')).toContain('## Not a heading');
    expect(getSection(doc.sections, 'Original request')).toContain('## Also not a heading');
  });

  it('keeps ISO dates as strings (unquoted too)', () => {
    const doc = parseMarkdownDoc('---\ncreated: 2026-01-02T03:04:05+02:00\nd: 2026-01-02\n---\n');
    expect(doc.data).toEqual({ created: '2026-01-02T03:04:05+02:00', d: '2026-01-02' });
  });

  it('quotes dates on write', () => {
    const text = serializeMarkdownDoc({ created: '2026-01-02T03:04:05.000Z' }, '', []);
    expect(text).toBe('---\ncreated: "2026-01-02T03:04:05.000Z"\n---\n');
  });

  it('parses CRLF input', () => {
    const doc = parseMarkdownDoc(DOC.replace(/\n/g, '\r\n'));
    expect(doc.sections.map((s) => s.heading)).toEqual(['Original request', 'Custom notes', 'Plan']);
    expect(getSection(doc.sections, 'Plan')).toBe('1. do it');
    expect(JSON.stringify(doc)).not.toContain('\\r');
  });

  it('round-trips, preserving unknown sections', () => {
    const doc = parseMarkdownDoc(DOC);
    const once = serializeMarkdownDoc(doc.data, doc.preamble, doc.sections);
    expect(once).toContain('## Custom notes\n\nkeep me');
    const again = parseMarkdownDoc(once);
    expect(serializeMarkdownDoc(again.data, again.preamble, again.sections)).toBe(once);
    expect(once).not.toContain('\r');
  });

  it('throws ModelError on missing or unterminated frontmatter', () => {
    expect(() => parseMarkdownDoc('# no frontmatter')).toThrow(ModelError);
    expect(() => parseMarkdownDoc('---\na: 1\n')).toThrow(ModelError);
    expect(() => parseMarkdownDoc('---\na: [\n---\n', 'x.md')).toThrow(/x\.md/);
  });

  it('setSection replaces existing and inserts at canonical position', () => {
    let s = [
      { heading: 'Original request', content: 'x' },
      { heading: 'Custom', content: 'c' },
      { heading: 'Plan', content: 'p' },
    ];
    s = setSection(s, 'Plan', 'p2', REQUEST_SECTIONS);
    expect(getSection(s, 'Plan')).toBe('p2');
    s = setSection(s, 'Assumptions', 'a', REQUEST_SECTIONS);
    expect(s.map((x) => x.heading)).toEqual(['Original request', 'Custom', 'Assumptions', 'Plan']);
    s = setSection(s, 'Spec impact', 'si', REQUEST_SECTIONS);
    expect(s.at(-1)?.heading).toBe('Spec impact');
    s = setSection(s, 'Other', 'o');
    expect(s.at(-1)?.heading).toBe('Other');
  });

  it('an unclosed fence does not swallow later sections', () => {
    const fm = '---\nid: TASK-001\n---\n\n';
    for (const fence of ['```', '~~~']) {
      const doc = parseMarkdownDoc(`${fm}## Description\n\nSee:\n${fence}\nexample\n\n## Acceptance criteria\n\n- ok\n\n## Plan\n\np\n`);
      expect(doc.sections.map((s) => s.heading)).toEqual(['Description', 'Acceptance criteria', 'Plan']);
      expect(getSection(doc.sections, 'Acceptance criteria')).toBe('- ok');
    }
    // An unclosed fence in the preamble does not hide sections either.
    expect(parseMarkdownDoc(`${fm}\`\`\`\npre\n\n## A\n\na\n`).sections.map((s) => s.heading)).toEqual(['A']);
    // A properly closed fence still hides headings inside it.
    expect(parseMarkdownDoc(`${fm}## A\n\n\`\`\`\n## not\n\`\`\`\n`).sections.map((s) => s.heading)).toEqual(['A']);
  });

  it('serialize closes a fence left open in a section, so setSection appends stay readable', () => {
    let sections = [{ heading: 'Original request', content: 'pasted:\n```js\nconst x = 1;' }];
    sections = setSection(sections, 'Clarification log', 'Q1', REQUEST_SECTIONS);
    const text = serializeMarkdownDoc({ id: 'REQ-001' }, '# T', sections);
    const doc = parseMarkdownDoc(text);
    expect(doc.sections.map((s) => s.heading)).toEqual(['Original request', 'Clarification log']);
    expect(getSection(doc.sections, 'Clarification log')).toBe('Q1');
    expect(findUnclosedFence(text)).toBeNull();
    expect(serializeMarkdownDoc(doc.data, doc.preamble, doc.sections)).toBe(text);
  });

  it('findUnclosedFence reports the opening line', () => {
    expect(findUnclosedFence('a\n```\nb')).toBe(2);
    expect(findUnclosedFence('a\n```\nb\n```')).toBeNull();
  });
});
