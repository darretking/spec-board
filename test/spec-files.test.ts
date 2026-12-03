// Pure helpers for M3: heading slugs (R3-13), index/changelog edits (R3-6), hashes (R3-4/R3-7).
import { describe, it, expect } from 'vitest';
import { headings, headingSlug, Slugger, FRAGMENT_RE, splitSpecRef } from '../src/model/slug.js';
import {
  addIndexEntry,
  baseMarker,
  compareSpecPaths,
  contentHash,
  indexLine,
  insertChangelogEntry,
  parseChangelog,
  removeIndexEntry,
  specPurpose,
} from '../src/core/spec-files.js';
import { initTemplates } from '../src/init/templates.js';
import { proposalCommitMessage, defaultProposalTitle, newProposal, parseProposal, serializeProposal } from '../src/model/proposal.js';
import { specPathProblem } from '../src/model/specpath.js';

const tpl = (p: string) => initTemplates({ name: 'Demo', baseBranch: 'main', date: '2026-01-02' }).find((f) => f.path === p)!.content;

describe('heading slugs (GitHub slugger, R3-13)', () => {
  it('lowercases, drops punctuation, keeps unicode letters, spaces → hyphens', () => {
    expect(headingSlug('Hello World')).toBe('hello-world');
    expect(headingSlug('API: v2.0 (beta)')).toBe('api-v20-beta');
    expect(headingSlug('Über Café')).toBe('über-café');
    expect(headingSlug('snake_case and-dash')).toBe('snake_case-and-dash');
    expect(headingSlug('`code` **bold**')).toBe('code-bold');
    expect(headingSlug('Foo  Bar')).toBe('foo--bar');
    expect(headingSlug('日本語')).toBe('日本語');
  });

  it('numbers duplicates -1, -2 and every produced slug passes the fragment regex', () => {
    const s = new Slugger();
    expect(['Rules', 'Rules', 'Rules', 'Rules 1'].map((h) => s.slug(h))).toEqual(['rules', 'rules-1', 'rules-2', 'rules-1-1']);
    for (const h of ['Rules', 'Über Café', 'API: v2.0', 'a_b']) expect(FRAGMENT_RE.test(headingSlug(h))).toBe(true);
    expect(FRAGMENT_RE.test('has space')).toBe(false);
    expect(FRAGMENT_RE.test('')).toBe(false);
  });

  it('finds ATX headings outside fences, with levels and closing #s removed', () => {
    const md = '# Title\n\n## Rules ##\n```\n## not a heading\n```\n### Sub\n## Rules\n';
    expect(headings(md).map((h) => [h.level, h.heading, h.slug, h.line])).toEqual([
      [1, 'Title', 'title', 0],
      [2, 'Rules', 'rules', 2],
      [3, 'Sub', 'sub', 6],
      [2, 'Rules', 'rules-1', 7],
    ]);
    expect(splitSpecRef('features/auth.md#rules')).toEqual({ path: 'features/auth.md', fragment: 'rules' });
    expect(splitSpecRef('api.md')).toEqual({ path: 'api.md', fragment: null });
  });
});

describe('D-15 additions (R3-8)', () => {
  it('rejects * ? < > | " and #', () => {
    for (const c of ['*', '?', '<', '>', '|', '"', '#']) expect(specPathProblem(`a${c}b.md`), c).not.toBeNull();
    expect(specPathProblem('features/a b.md')).toBeNull();
  });
});

describe('hashes (R3-4, R3-7)', () => {
  it('hash LF-normalized content; absent marker', () => {
    expect(contentHash('a\r\nb\r\n')).toBe(contentHash('a\nb\n'));
    expect(contentHash('﻿a\n')).toBe(contentHash('a\n'));
    expect(contentHash('a\n')).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(baseMarker(null)).toBe('absent');
  });
});

describe('proposal title, base and commit message (R3-4, R3-10)', () => {
  it('stores per-file base comments and parses them back; missing base = unknown', () => {
    const p = newProposal({
      id: 'PROP-001',
      request: 'REQ-001',
      title: 'add profile',
      baseCommit: 'abc1234',
      summary: 'Add the profile page',
      rationale: 'r',
      files: [
        { path: 'a.md', content: 'x\n', base: contentHash('old\n') },
        { path: 'b.md', content: 'y\n', base: 'absent' },
        { path: 'c.md', content: null, base: contentHash('c\n') },
        { path: 'd.md', content: 'z\n' },
      ],
    });
    const text = serializeProposal(p);
    expect(text).toContain(`### \`a.md\`\n<!-- base: ${contentHash('old\n')} -->\n\`\`\`\`markdown\n`);
    expect(text).toContain('### `b.md`\n<!-- base: absent -->\n');
    expect(text).toContain(`### \`c.md\` (delete)\n<!-- base: ${contentHash('c\n')} -->`);
    expect(text).toContain('title: add profile\nbase_commit: abc1234\nstatus: pending');
    const back = parseProposal(text);
    expect(back).toEqual(p);
    expect(back.files[3]!.base).toBeUndefined();
  });

  it('old proposal files without title/base_commit parse with defaults', () => {
    const old = '---\nid: PROP-002\nrequest: REQ-001\norigin_task: null\nstatus: pending\nrejection_reason: null\ncreated: "2026-01-01T00:00:00Z"\nupdated: "2026-01-01T00:00:00Z"\n---\n\n## Summary\n\nA fairly long summary line that is certainly longer than fifty characters in total\n\n## Rationale\n\nr\n\n## Files\n\n### `a.md`\n````markdown\nx\n````\n';
    const p = parseProposal(old);
    expect(p.frontmatter.title.length).toBeLessThanOrEqual(50);
    expect(p.frontmatter.title).toBe(defaultProposalTitle(p.summary, 'REQ-001'));
    expect(p.frontmatter.base_commit).toBeUndefined();
    expect(p.files[0]!.base).toBeUndefined();
  });

  it('one shared commit message', () => {
    expect(proposalCommitMessage({ id: 'PROP-007', title: 'add profile page', request: 'REQ-013' })).toBe('spec: PROP-007 add profile page (REQ-013)');
    const long = proposalCommitMessage({ id: 'PROP-1', title: 'x'.repeat(80), request: 'REQ-1' });
    expect(long.length).toBeLessThanOrEqual('spec: PROP-1  (REQ-1)'.length + 60);
  });
});

describe('spec/index.md edits (R3-6)', () => {
  const index = tpl('spec/index.md');

  it('uses the init template line format; <…> for spaces and parentheses', () => {
    expect(index).toContain(indexLine('overview.md', 'What the product is, who it is for, and the problems it solves.'));
    expect(indexLine('features/a b.md', 'x')).toBe('- [`features/a b.md`](<features/a b.md>) — x');
    expect(indexLine('features/a(b).md', 'x # y\nz')).toBe('- [`features/a(b).md`](<features/a(b).md>) — x y z');
  });

  it('features/ under ## Features, decisions/ under ## Decisions (created), others after the last top-level item', () => {
    let t = addIndexEntry(index, 'features/profile.md', 'Profile editing.');
    t = addIndexEntry(t, 'features/billing.md', 'Billing.');
    t = addIndexEntry(t, 'decisions/ADR-002-x.md', 'Use X.');
    t = addIndexEntry(t, 'security.md', 'Threat model.');
    const lines = t.split('\n');
    const at = (s: string) => lines.findIndex((l) => l.includes(s));
    expect(at('features/profile.md')).toBeGreaterThan(at('## Features'));
    expect(at('features/billing.md')).toBe(at('features/profile.md') + 1);
    expect(at('## Decisions')).toBeGreaterThan(at('features/billing.md'));
    expect(at('decisions/ADR-002-x.md')).toBeGreaterThan(at('## Decisions'));
    expect(at('`security.md`')).toBe(at('decisions/ADR-001-use-specboard.md') + 1);
    expect(at('`security.md`')).toBeLessThan(at('## Features'));
    expect(t.endsWith('\n')).toBe(true);
    // no duplicates, also for paths listed in another form
    expect(addIndexEntry(t, 'features/profile.md', 'Other')).toBe(t);
    expect(addIndexEntry('# I\n\n- [x](overview.md)\n', 'overview.md', 'y')).toBe('# I\n\n- [x](overview.md)\n');
  });

  it('preserves CRLF line endings', () => {
    const crlf = index.replace(/\n/g, '\r\n');
    const t = addIndexEntry(crlf, 'features/p.md', 'P.');
    expect(t).toContain('- [`features/p.md`](features/p.md) — P.\r\n');
    expect(t.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('removes only lines in the generated format', () => {
    const t = addIndexEntry(index, 'features/p.md', 'P.');
    const r = removeIndexEntry(t, 'features/p.md');
    expect(r.removed).toBe(true);
    expect(r.text).not.toContain('features/p.md');
    const hand = '# I\n\n- see [p](features/p.md) for details\n';
    expect(removeIndexEntry(hand, 'features/p.md')).toEqual({ text: hand, removed: false });
  });

  it('purpose = first non-heading sentence (≤ 100 chars), else the fallback', () => {
    expect(specPurpose('# Feature: user profile\n\nUsers edit their own profile. More text.\n', 'fb')).toBe('Users edit their own profile.');
    expect(specPurpose('# T\n\n<!-- guidance -->\n\n```\ncode\n```\n- A list item\n', 'fb')).toBe('A list item');
    expect(specPurpose('# Only a heading\n', 'Summary # with\nnewline')).toBe('Summary with newline');
    expect(specPurpose(`# T\n\n${'word '.repeat(40)}\n`, 'fb').length).toBeLessThanOrEqual(100);
  });
});

describe('spec/changelog.md (R3-6)', () => {
  const entry = {
    date: '2026-02-03',
    proposalId: 'PROP-007',
    title: 'add profile page',
    requestId: 'REQ-013',
    requestTitle: 'User profile page',
    files: [
      { path: 'data-model.md', change: 'changed' as const },
      { path: 'features/profile.md', change: 'added' as const },
    ],
  };

  it('the init template documents the entry format', () => {
    const log = tpl('spec/changelog.md');
    expect(log).toContain('## YYYY-MM-DD — PROP-NNN: <title>');
    expect(log).toContain('Request: REQ-NNN <request title>');
  });

  it('inserts newest entries directly before the first H2, after the intro comment', () => {
    const log = tpl('spec/changelog.md');
    const t = insertChangelogEntry(log, entry);
    const lines = t.split('\n');
    const i = lines.indexOf('## 2026-02-03 — PROP-007: add profile page');
    expect(i).toBeGreaterThan(lines.findIndex((l) => l.includes('-->')));
    expect(i).toBeLessThan(lines.findIndex((l) => l.startsWith('## 2026-01-02')));
    expect(t).toContain('## 2026-02-03 — PROP-007: add profile page\n\nRequest: REQ-013 User profile page\n\n- changed spec/data-model.md\n- added spec/features/profile.md\n\n## 2026-01-02 — Initial spec');
    const crlf = insertChangelogEntry(log.replace(/\n/g, '\r\n'), entry);
    expect(crlf.replace(/\r\n/g, '')).not.toContain('\n');
    expect(insertChangelogEntry('# Log\n', entry)).toBe('# Log\n\n' + '## 2026-02-03 — PROP-007: add profile page\n\nRequest: REQ-013 User profile page\n\n- changed spec/data-model.md\n- added spec/features/profile.md\n');
  });

  it('parses H2 blocks, newest date first', () => {
    const text = '# Log\n\n<!-- c -->\n\n## 2026-01-01 — Initial\n\n- a\n\n## 2026-03-01 — PROP-002: b\n\nbody b\n\n## Undated\n\nx\n\n## 2026-03-01 — PROP-003: c\n';
    expect(parseChangelog(text)).toEqual([
      { date: '2026-03-01', title: 'PROP-002: b', body: 'body b' },
      { date: '2026-03-01', title: 'PROP-003: c', body: '' },
      { date: '2026-01-01', title: 'Initial', body: '- a' },
      { date: '', title: 'Undated', body: 'x' },
    ]);
  });
});

describe('tree order (R3-13)', () => {
  it('index, fixed list, other top-level files, folders, changelog last', () => {
    const paths = ['changelog.md', 'features/b.md', 'zeta.md', 'api.md', 'decisions/ADR-001.md', 'index.md', 'alpha.md', 'overview.md', 'features/a.md', 'glossary.md', 'data-model.md', 'architecture.md', 'features/sub/x.md'];
    expect([...paths].sort(compareSpecPaths)).toEqual([
      'index.md',
      'overview.md',
      'architecture.md',
      'data-model.md',
      'api.md',
      'glossary.md',
      'alpha.md',
      'zeta.md',
      'decisions/ADR-001.md',
      'features/a.md',
      'features/b.md',
      'features/sub/x.md',
      'changelog.md',
    ]);
  });
});
