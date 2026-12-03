// @vitest-environment happy-dom
/** @jsxImportSource preact */
// M9/M10 UI: the Changes tab (files, merge-block flag, per-hunk Revert call), the "Outside the board"
// row (untrusted text rendered as text) and the terminal-token section (command shown once with the
// shell-history warning).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/preact';
import { ChangesTab } from '../web/src/GitTabs';
import { OutsideRow } from '../web/src/Outside';
import { TerminalSection } from '../web/src/SettingsExtra';
import type { ChangesView, TaskView } from '../web/src/api';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubFetch(routes: Record<string, (body: unknown) => unknown>) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const key = Object.keys(routes).find((k) => `${method} ${url}`.startsWith(k));
    const data = key ? routes[key]!(body) : { error: 'nope' };
    return { ok: !!key, status: key ? 200 : 404, json: async () => data } as unknown as Response;
  });
  return calls;
}

const task = { id: 'TASK-001', status: 'review', running: false, queuePosition: null, updated: 'x', branch: 'specboard/TASK-001-x' } as unknown as TaskView;

const changes: ChangesView = {
  base: 'main',
  branch: 'specboard/TASK-001-x',
  head: 'a'.repeat(40),
  mergeBase: 'b'.repeat(40),
  source: 'worktree',
  worktree: true,
  files: [
    {
      path: 'src/app.ts',
      change: 'modified',
      additions: 1,
      deletions: 1,
      binary: false,
      wholeFileOnly: false,
      large: false,
      blocked: false,
      hunks: [{ index: 0, header: '@@ -1 +1 @@', oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ t: '-', text: 'old <b>line</b>' }, { t: '+', text: 'new line' }] }],
    },
    { path: 'spec/overview.md', change: 'modified', additions: 1, deletions: 0, binary: false, wholeFileOnly: false, large: false, blocked: true, hunks: [] },
  ],
};

describe('Changes tab (A1)', () => {
  it('lists files with +/- counts, flags spec/ changes as merge-blocked, and reverts one hunk with the loaded headSha', async () => {
    const calls = stubFetch({
      'GET /api/projects/p/tasks/TASK-001/changes': () => changes,
      'POST /api/projects/p/tasks/TASK-001/changes/revert': () => ({ ok: true, commit: 'c', turnId: 1 }),
    });
    const toasts: string[] = [];
    const { container } = render(<ChangesTab pid="p" task={task} refreshKey="1" toast={(m) => toasts.push(m)} />);
    await waitFor(() => expect(screen.getAllByText(/src\/app\.ts/).length).toBeGreaterThan(0));
    expect(screen.getByRole('alert').textContent).toContain('Merge blocked: this branch changes spec/overview.md');
    // diff text is rendered as text, never as HTML
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByText('old <b>line</b>')).toBeTruthy();
    fireEvent.click(screen.getAllByText('Revert')[0]!);
    // the in-app confirm dialog (no window.confirm)
    const dlg = await screen.findByRole('alertdialog');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Revert' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ path: 'src/app.ts', hunkIndex: 0, headSha: 'a'.repeat(40) });
    await waitFor(() => expect(toasts).toContain('Change reverted'));
  });

  it('Revert is disabled while the agent runs', async () => {
    stubFetch({ 'GET /api/projects/p/tasks/TASK-001/changes': () => changes });
    render(<ChangesTab pid="p" task={{ ...task, running: true } as TaskView} refreshKey="1" toast={() => undefined} />);
    await waitFor(() => expect(screen.getAllByText('Revert').length).toBe(1));
    expect((screen.getByText('Revert') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Outside the board (B2)', () => {
  it('renders one card per session with untrusted titles as text, and continued sessions first', () => {
    const opened: unknown[] = [];
    const { container } = render(
      <OutsideRow
        data={{
          sessions: [{ id: 's1', title: '<img src=x onerror=alert(1)>', firstPrompt: null, lastActivity: new Date().toISOString(), cwd: null, branch: null, doing: 'Edit src/a.ts', usage: null, idle: true }],
          adopted: [{ entityId: 'OUT-12345678', title: 'Continued one', cwd: '/x', status: 'idle', running: false, queued: false, sourceSessionId: 's0', updated: new Date().toISOString(), forked: false }],
        }}
        selected={null}
        onOpen={(s) => opened.push(s)}
      />,
    );
    expect(screen.getByText('Outside the board')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    const cards = [...container.querySelectorAll('.outside-cards .card')].map((c) => c.textContent);
    expect(cards[0]).toContain('OUT-12345678');
    fireEvent.click(screen.getByText('Edit src/a.ts'));
    expect(opened).toEqual([{ kind: 'outside', id: 's1' }]);
  });
});

describe('Use from your terminal (B1, R9-13)', () => {
  it('creates a project token and shows the local-scope command once, with the shell-history warning', async () => {
    const calls = stubFetch({
      'GET /api/terminal-tokens': () => ({ tokens: [] }),
      'POST /api/terminal-tokens': () => ({
        token: 'sbt_x',
        tokenInfo: { id: 1, label: 'laptop', projectId: 'p', scope: 'project', createdAt: '', lastUsedAt: null, revokedAt: null },
        command: 'claude mcp add --transport http --scope local specboard http://127.0.0.1:4317/mcp --header "Authorization: Bearer sbt_x"',
        cwd: 'C:/work/app',
        warning: 'The token is shown once. Running this command stores it in Claude Code’s configuration and in your shell history; revoke it here if it leaks.',
      }),
    });
    render(<TerminalSection projects={[{ id: 'p', name: 'App', root: 'C:/work/app', autoPickup: false, needsYou: 0, running: 0 }]} toast={() => undefined} />);
    fireEvent.input(screen.getByPlaceholderText('e.g. my laptop'), { target: { value: 'laptop' } });
    fireEvent.click(screen.getByText('Create token'));
    await waitFor(() => expect(screen.getByText(/claude mcp add --transport http --scope local/)).toBeTruthy());
    expect(screen.getByText(/shell history/)).toBeTruthy();
    expect(screen.getByText('C:/work/app')).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ label: 'laptop', scope: 'project', projectId: 'p' });
  });
});
