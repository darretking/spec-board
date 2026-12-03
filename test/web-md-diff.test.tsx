// @vitest-environment happy-dom
/** @jsxImportSource preact */
// M15 addition: markdown spec files formatted in the proposal dock — the default view per file
// type, the remembered toggle, a new file's headings and lists, a modified file's added / removed
// blocks with their screen-reader labels, the collapse of unchanged runs, deleted files, and no raw
// HTML injection (escaped exactly like the Spec view).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/preact';
import { FileView } from '../web/src/Proposal';
import { MD_FORMAT_MAX_BYTES, MD_VIEW_KEY, MdBlockDiff, MdFormatted, defaultMdView, diffBlocks, mdBlocks } from '../web/src/MdDiff';
import type { ProposalDetail } from '../web/src/api';

/** A proposed file as the API sends it (one hunk of added lines is enough for the Changes view). */
function diffFile(path: string, oldText: string | null, newText: string | null): ProposalDetail['files'][number] {
  const lines = (newText ?? '').split('\n').filter(Boolean).map((text) => ({ kind: 'add' as const, text }));
  return { path, change: newText === null ? 'deleted' : oldText === null ? 'new' : 'modified', additions: lines.length, deletions: 0, hunks: [{ oldStart: 0, newStart: 1, lines }], oldText, newText };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  try {
    localStorage.clear();
  } catch {
    /* none */
  }
});

const pressed = () => document.querySelector('.md-view-toggle [aria-pressed="true"]')?.textContent;

describe('Formatted / Changes per file', () => {
  it('defaults: Formatted for .md, Changes for other files and for markdown over 200 KB', () => {
    expect(defaultMdView('features/a.md', 10)).toBe('formatted');
    expect(defaultMdView('data/a.json', 10)).toBe('changes');
    expect(defaultMdView('features/a.md', MD_FORMAT_MAX_BYTES + 1)).toBe('changes');
    render(<FileView file={diffFile('features/a.md', null, '# Title\n')} />);
    expect(pressed()).toBe('Formatted');
    cleanup();
    render(<FileView file={diffFile('data/a.json', null, '{}\n')} />);
    expect(pressed()).toBe('Changes');
    expect(document.querySelector('.diff-row')).toBeTruthy(); // the line diff, as today
  });

  it('the choice is remembered per browser (sb.mdView) and survives a failing localStorage', () => {
    render(<FileView file={diffFile('features/a.md', null, '# Title\n')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Changes' }));
    expect(localStorage.getItem(MD_VIEW_KEY)).toBe('changes');
    cleanup();
    render(<FileView file={diffFile('features/b.md', null, '# B\n')} />);
    expect(pressed()).toBe('Changes');
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
    expect(defaultMdView('features/c.md', 10)).toBe('formatted');
  });

  it('a new file renders its headings and lists; a <script> is escaped like the Spec view', () => {
    render(<FileView file={diffFile('features/n.md', null, '# Newsletter\n\n## Sign-up\n\n- email\n- name\n\n<script>alert(1)</script>\n')} />);
    expect(document.querySelector('.md h1')!.textContent).toBe('Newsletter');
    expect(document.querySelector('.md h2')!.textContent).toBe('Sign-up');
    expect([...document.querySelectorAll('.md li')].map((li) => li.textContent)).toEqual(['email', 'name']);
    expect(document.querySelector('script')).toBeNull();
    expect(document.querySelector('.md')!.textContent).toContain('<script>alert(1)</script>');
  });
});

describe('block diff of a modified file', () => {
  it('blocks: paragraphs, headings, list items, table rows, a fence as one block', () => {
    expect(mdBlocks('# H\n\npara one\nstill para\n\n- a\n  more a\n- b\n\n| x | y |\n|---|---|\n\n```\ncode\n\n## not a heading\n```\n')).toEqual([
      '# H',
      'para one\nstill para',
      '- a\n  more a',
      '- b',
      '| x | y |',
      '|---|---|',
      '```\ncode\n\n## not a heading\n```',
    ]);
    expect(diffBlocks(['a', 'b', 'c'], ['a', 'B', 'c'])).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'del', text: 'b' },
      { kind: 'add', text: 'B' },
      { kind: 'same', text: 'c' },
    ]);
  });

  it('added and removed blocks render with their sr labels; a changed block is removed then added', () => {
    render(<MdBlockDiff oldText={'# Title\n\nOld paragraph.\n'} newText={'# Title\n\nNew paragraph.\n\n- added item\n'} />);
    const del = document.querySelector('.md-block.del')!;
    const adds = [...document.querySelectorAll('.md-block.add')];
    expect(del.querySelector('.sr-only')!.textContent).toBe('Removed');
    expect(del.textContent).toContain('Old paragraph.');
    expect(adds.map((a) => a.querySelector('.sr-only')!.textContent)).toEqual(['Added', 'Added']);
    expect(adds[0]!.textContent).toContain('New paragraph.');
    expect(document.querySelector('.md-block.same h1')!.textContent).toBe('Title');
    const order = [...document.querySelectorAll('.md-block')].map((b) => b.className.split(' ')[1]);
    expect(order).toEqual(['same', 'del', 'add', 'add']);
  });

  it('runs of more than 3 unchanged blocks collapse to "… N unchanged sections" and expand', () => {
    const same = ['p1', 'p2', 'p3', 'p4', 'p5'].join('\n\n');
    render(<MdBlockDiff oldText={`${same}\n\nold end`} newText={`${same}\n\nnew end`} />);
    const btn = screen.getByRole('button', { name: '… 5 unchanged sections' });
    expect(document.querySelectorAll('.md-block.same')).toHaveLength(0);
    fireEvent.click(btn);
    expect(document.querySelectorAll('.md-block.same')).toHaveLength(5);
    cleanup();
    render(<MdBlockDiff oldText={'p1\n\np2\n\np3\n\nold'} newText={'p1\n\np2\n\np3\n\nnew'} />);
    expect(document.querySelector('.md-collapsed')).toBeNull(); // 3 stay visible
    expect(document.querySelectorAll('.md-block.same')).toHaveLength(3);
  });

  it('a deleted file shows its old content struck through under a banner', () => {
    render(<MdFormatted change="deleted" oldText={'# Gone\n\ntext'} newText={null} />);
    expect(document.body.textContent).toContain('This file is deleted');
    expect(document.querySelector('.md-block.del h1')!.textContent).toBe('Gone');
  });
});
