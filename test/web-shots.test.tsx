// @vitest-environment happy-dom
/** @jsxImportSource preact */
// Screenshots in the conversation: a tool_result with images becomes its own row (shown even with
// agent activity hidden, not counted as activity) and renders thumbnails linking to full size.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/preact';
import { buildConvoRows } from '../web/src/Activity';
import { Shots } from '../web/src/Dock';
import type { MessageView } from '../web/src/api';

afterEach(() => cleanup());

const msg = (id: number, kind: MessageView['kind'], content: unknown): MessageView =>
  ({ id, entityId: 'TASK-001', sessionId: 's', turnId: 1, role: kind === 'text' ? 'assistant' : 'tool', kind, content, delivery: null, createdAt: '2026-12-03T10:00:00Z' }) as MessageView;

describe('screenshots in the conversation', () => {
  it('a tool_result with images is a shots row; one without is not', () => {
    const { rows } = buildConvoRows(
      [
        msg(1, 'tool', { name: 'browser_screenshot', input: {} }),
        msg(2, 'tool_result', { name: 'browser_screenshot', ok: true, summary: null, images: ['TASK-001-20261203-100000-abcdef12.png'] }),
        msg(3, 'tool', { name: 'Edit', input: { file_path: 'a.ts' } }),
        msg(4, 'tool_result', { name: 'Edit', ok: true, summary: null }),
      ],
      { threshold: 90 },
    );
    expect(rows.filter((r) => r.kind === 'shots')).toEqual([{ kind: 'shots', id: 2, name: 'browser_screenshot', files: ['TASK-001-20261203-100000-abcdef12.png'] }]);
  });

  it('thumbnails load from the shots API and open full size in a new tab', () => {
    render(<Shots pid="my proj" name="browser_screenshot" files={['TASK-001-20261203-100000-abcdef12.png']} />);
    const img = screen.getByAltText('Image from browser_screenshot') as HTMLImageElement;
    const url = '/api/projects/my%20proj/shots/TASK-001-20261203-100000-abcdef12.png';
    expect(img.getAttribute('src')).toBe(url);
    const a = img.closest('a')!;
    expect(a.getAttribute('href')).toBe(url);
    expect(a.getAttribute('target')).toBe('_blank');
  });
});
