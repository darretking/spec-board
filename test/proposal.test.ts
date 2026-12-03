import { describe, it, expect } from 'vitest';
import { ModelError } from '../src/model/errors.js';
import { isSafeProposalPath, newProposal, parseProposal, proposalPathProblem, serializeProposal } from '../src/model/proposal.js';
import { specPathProblem } from '../src/model/specpath.js';
import type { ProposedFile } from '../src/model/types.js';

const now = () => new Date('2026-03-04T05:06:07.000Z');

const tricky: ProposedFile[] = [
  { path: 'features/profile.md', content: '# Profile\n\n## Fields\n\n```ts\nconst x = 1;\n```\n' },
  { path: 'features/four.md', content: 'Has ````four```` backticks\n````\n## heading in content\n````' },
  { path: 'empty.md', content: '' },
  { path: 'just-newline.md', content: '\n' },
  { path: 'trailing-blank.md', content: 'x\n\n\n' },
  { path: 'tilde.md', content: '~~~\n## h\n' },
  { path: 'old/thing.md', content: null },
];

describe('proposal', () => {
  it('round-trips file contents byte-for-byte', () => {
    const p = newProposal({ id: 'PROP-001', request: 'REQ-001', summary: 'Sum', rationale: 'Why', files: tricky, now });
    const text = serializeProposal(p);
    const parsed = parseProposal(text);
    expect(parsed).toEqual(p);
    for (const [i, f] of tricky.entries()) expect(parsed.files[i]!.content).toBe(f.content);
    expect(serializeProposal(parsed)).toBe(text);
  });

  it('uses a fence longer than any backtick run in content', () => {
    const text = serializeProposal(
      newProposal({ id: 'PROP-002', request: 'REQ-001', summary: 's', rationale: 'r', files: [tricky[1]!], now }),
    );
    expect(text).toContain('`````markdown no-final-newline\n');
    expect(text.trimEnd().endsWith('`````')).toBe(true);
  });

  it('writes the documented layout', () => {
    const text = serializeProposal(
      newProposal({
        id: 'PROP-003',
        request: 'REQ-001',
        summary: 'S',
        rationale: 'R',
        files: [
          { path: 'features/profile.md', content: 'hi\n' },
          { path: 'old/thing.md', content: null },
        ],
        now,
      }),
    );
    expect(text).toBe(
      '---\nid: PROP-003\nrequest: REQ-001\norigin_task: null\ntitle: S\nstatus: pending\nrejection_reason: null\ncreated: "2026-03-04T05:06:07.000Z"\nupdated: "2026-03-04T05:06:07.000Z"\n---\n\n' +
        '## Summary\n\nS\n\n## Rationale\n\nR\n\n## Files\n\n### `features/profile.md`\n````markdown\nhi\n````\n\n### `old/thing.md` (delete)\n',
    );
  });

  it('parses CRLF files', () => {
    const p = newProposal({ id: 'PROP-004', request: 'REQ-001', summary: 's', rationale: 'r', files: [{ path: 'a.md', content: 'a\nb\n' }], now });
    const parsed = parseProposal(serializeProposal(p).replace(/\n/g, '\r\n'));
    expect(parsed.files).toEqual([{ path: 'a.md', content: 'a\nb\n' }]);
  });

  it('rejects unsafe paths', () => {
    for (const bad of ['../x.md', 'a/../b.md', '/etc/x.md', 'C:\\x.md', 'C:/x.md', 'a\\b.md', '_proposals/PROP-001.md', '', 'a//b.md', 'a.txt', 'CON.md', 'a`b.md']) {
      expect(proposalPathProblem(bad), bad).not.toBeNull();
      expect(isSafeProposalPath(bad)).toBe(false);
      expect(() =>
        newProposal({ id: 'PROP-005', request: 'REQ-001', summary: 's', rationale: 'r', files: [{ path: bad, content: 'x' }], now }),
      ).toThrow(ModelError);
    }
    expect(isSafeProposalPath('features/a..b.md')).toBe(true);
    const ok = serializeProposal(
      newProposal({ id: 'PROP-006', request: 'REQ-001', summary: 's', rationale: 'r', files: [{ path: 'x.md', content: 'x' }], now }),
    );
    expect(() => parseProposal(ok.replace('### `x.md`', '### `../x.md`'), 'spec/_proposals/PROP-006.md')).toThrow(/\.\./);
    expect(() => parseProposal(ok.replace('### `x.md`', '### `_proposals/x.md`'))).toThrow(/_proposals/);
  });

  it('proposalPathProblem is specPathProblem plus the backtick rule', () => {
    expect(proposalPathProblem('a`b.md')).toBe('path must not contain a backtick');
    expect(proposalPathProblem('a.txt')).toBe(specPathProblem('a.txt'));
    expect(proposalPathProblem('features/ok.md')).toBeNull();
  });

  it('origin_task: required, defaults to null in newProposal, round-trips a task id', () => {
    const planning = newProposal({ id: 'PROP-020', request: 'REQ-001', summary: 's', rationale: 'r', files: [], now });
    expect(planning.frontmatter.origin_task).toBeNull();
    const drift = newProposal({ id: 'PROP-021', request: 'REQ-001', originTask: 'TASK-004', summary: 's', rationale: 'r', files: [], now });
    expect(drift.frontmatter.origin_task).toBe('TASK-004');
    const text = serializeProposal(drift);
    expect(text).toContain('request: REQ-001\norigin_task: TASK-004\ntitle: s\nstatus: pending');
    expect(parseProposal(text)).toEqual(drift);
    expect(() => parseProposal(text.replace('origin_task: TASK-004\n', ''))).toThrow(/missing required field "origin_task"/);
    expect(() => parseProposal(text.replace('origin_task: TASK-004', 'origin_task: REQ-001'))).toThrow(/origin_task/);
  });

  it('rejects duplicate paths and malformed file blocks', () => {
    expect(() =>
      newProposal({
        id: 'PROP-007',
        request: 'REQ-001',
        summary: 's',
        rationale: 'r',
        files: [
          { path: 'a.md', content: 'x' },
          { path: 'a.md', content: null },
        ],
        now,
      }),
    ).toThrow(/duplicate/);
    const ok = serializeProposal(
      newProposal({ id: 'PROP-008', request: 'REQ-001', summary: 's', rationale: 'r', files: [{ path: 'x.md', content: 'x\n' }], now }),
    );
    expect(() => parseProposal(ok.replace(/````\n$/, ''))).toThrow(/unclosed/);
    expect(() => parseProposal(ok.replace('````markdown\n', 'no fence\n'))).toThrow(ModelError);
  });

  it('preserves the preamble, extra sections and "## " lines inside Summary on round-trip', () => {
    const base = serializeProposal(
      newProposal({ id: 'PROP-010', request: 'REQ-001', summary: 'S', rationale: 'R', files: [{ path: 'a.md', content: 'a\n' }], now }),
    );
    const text = base
      .replace('---\n\n## Summary\n\nS', '---\n\n# Title preamble\n\n## Summary\n\nIntro\n\n## Details\n\nmore')
      .concat('\n## Notes\n\nkeep me\n');
    const parsed = parseProposal(text);
    expect(parsed.summary).toBe('Intro');
    const out = serializeProposal(parsed);
    expect(out).toBe(text);
    // A read-modify-write (status change) keeps everything else.
    parsed.frontmatter.status = 'accepted';
    const changed = serializeProposal(parsed);
    for (const s of ['# Title preamble', '## Details\n\nmore', '## Notes\n\nkeep me']) expect(changed).toContain(s);
    expect(serializeProposal(parseProposal(changed))).toBe(changed);
  });

  it('a Summary with an unclosed fence does not hide the Files section', () => {
    const p = newProposal({
      id: 'PROP-011',
      request: 'REQ-001',
      summary: 'See:\n~~~\nexample',
      rationale: 'r',
      files: [{ path: 'x.md', content: 'x\n' }],
      now,
    });
    const text = serializeProposal(p);
    expect(parseProposal(text).files).toEqual([{ path: 'x.md', content: 'x\n' }]);
    // Hand-written file with the fence never closed: Files is still found.
    const hand = text.replace('example\n~~~\n', 'example\n');
    expect(hand).not.toBe(text);
    expect(parseProposal(hand).files).toEqual([{ path: 'x.md', content: 'x\n' }]);
  });

  it('keeps CRLF content byte-for-byte; other CRs are normalized to LF consistently', () => {
    const files: ProposedFile[] = [
      { path: 'crlf.md', content: 'a\r\nb\r\n' },
      { path: 'crlf-noeol.md', content: 'a\r\nb' },
      { path: 'lone-cr.md', content: 'abc\r' },
      { path: 'mixed.md', content: 'a\r\nb\nc' },
    ];
    const p = newProposal({ id: 'PROP-012', request: 'REQ-001', summary: 's', rationale: 'r', files, now });
    expect(p.files.map((f) => f.content)).toEqual(['a\r\nb\r\n', 'a\r\nb', 'abc\n', 'a\nb\nc']);
    const text = serializeProposal(p);
    expect(text).not.toContain('\r');
    expect(text).toContain('````markdown crlf\na\nb\n````');
    const parsed = parseProposal(text);
    expect(parsed).toEqual(p);
    expect(serializeProposal(parsed)).toBe(text);
  });
});
