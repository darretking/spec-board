// @vitest-environment happy-dom
/** @jsxImportSource preact */
// M13 UI: the welcome screen's "Try the demo project" (with progress), "Remove this project" with
// the R13-5 checks in the in-app confirm dialog, the project menu, and the R13-10 notices
// (branch not in this checkout, imported demo history).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/preact';
import { Welcome } from '../web/src/App';
import { ChangesTab, GitActions } from '../web/src/GitTabs';
import { removeProjectFlow } from '../web/src/SettingsExtra';
import { importedDemo } from '../web/src/Dock';
import type { BoardSnapshot, ChangesView, ProjectSummary, RemovalPlan, SeqEvent, TaskView } from '../web/src/api';

afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 50));
  document.querySelectorAll('[data-confirm-host]').forEach((n) => n.remove());
  vi.unstubAllGlobals();
});

function stubFetch(routes: Record<string, (body: unknown) => unknown>) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const key = Object.keys(routes)
      .filter((k) => `${method} ${url}` === k || `${method} ${url}`.startsWith(`${k}?`))
      .sort((a, b) => b.length - a.length)[0];
    const data = key ? routes[key]!(body) : { error: 'nope' };
    return { ok: !!key, status: key ? 200 : 404, json: async () => data } as unknown as Response;
  });
  return calls;
}

const demoProject: ProjectSummary = { id: 'dream-app-demo', name: 'Dream App (demo)', root: 'C:/x/specboard-demo', autoPickup: false, needsYou: 0, running: 0, demo: { installedAt: '2026-12-04T00:00:00.000Z' } };

describe('Welcome screen (§2)', () => {
  it('offers Try the demo project next to Add project, with the one-line explanation and progress', () => {
    const onDemo = vi.fn();
    const onAdd = vi.fn();
    const { rerender } = render(<Welcome onAdd={onAdd} onDemo={onDemo} />);
    expect(screen.getByText(/Clones a small sample app with one request already through the whole flow\. Remove it any time\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try the demo project' }));
    expect(onDemo).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Add project…' }));
    expect(onAdd).toHaveBeenCalledTimes(1);
    rerender(<Welcome onAdd={onAdd} onDemo={onDemo} busy stage="cloning" />);
    expect((screen.getByRole('button', { name: 'Try the demo project' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('copying the repository');
  });
});

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  constructor() {
    FakeEventSource.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  emit(e: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ ...e, seq: 1 } as unknown as SeqEvent) });
  }
  close() {}
}

describe('App: demo entry points', () => {
  it('the welcome button installs the demo (progress from demo_progress events) and opens it; the menu item is hidden once a demo exists', async () => {
    let installed = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { method?: string } = {}) => {
      const k = `${init.method ?? 'GET'} ${url}`;
      calls.push(k);
      let data: unknown = {};
      if (k === 'GET /api/projects') data = installed ? [demoProject] : [];
      else if (k === 'POST /api/projects/demo') {
        await gate;
        installed = true;
        data = { projectId: demoProject.id, dir: demoProject.root, source: 'bundled', existing: false };
      } else if (k === 'GET /api/settings') data = { notifications: false };
      else if (k.startsWith('GET /api/projects/dream-app-demo/board')) data = { project: demoProject, config: { base_branch: 'main' }, repoState: { state: 'ok', branch: 'main' }, baseBehind: [], requests: [], tasks: [], proposals: [], needsYou: [], questions: [], agents: { running: 0, max: 3 }, generatedAt: '' };
      else if (k.startsWith('GET /api/projects/dream-app-demo/outside')) data = { sessions: [], adopted: [] };
      return { ok: true, status: 200, json: async () => data } as unknown as Response;
    });
    vi.stubGlobal('EventSource', FakeEventSource);
    const { App } = await import('../web/src/App');
    render(<App />);
    const btn = await screen.findByRole('button', { name: 'Try the demo project' });
    // the project switcher: a menu button (closed by default) whose menu offers the demo
    const switcher = screen.getByRole('button', { name: /^Project/ });
    expect(switcher.getAttribute('aria-haspopup')).toBe('menu');
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(switcher);
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Try the demo project' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(btn);
    fireEvent.click(btn); // double click: one install
    FakeEventSource.last!.emit({ type: 'demo_progress', stage: 'validating', dir: 'x' });
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('validating the board and spec'));
    release();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Try the demo project' })).toBeNull());
    expect(calls.filter((c) => c === 'POST /api/projects/demo')).toHaveLength(1);
    // the button's accessible name: the hidden "Project" label plus the current project
    await waitFor(() => expect(screen.getByRole('button', { name: 'Project Dream App (demo)' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /^Project/ }));
    const menu2 = screen.getByRole('menu');
    expect(within(menu2).getByRole('menuitemradio', { name: /Dream App \(demo\)/ }).getAttribute('aria-checked')).toBe('true');
    expect(within(menu2).queryByRole('menuitem', { name: 'Try the demo project' })).toBeNull();
    expect(within(menu2).getByRole('menuitem', { name: 'Remove this project…' })).toBeTruthy();
  });
});

describe('Remove this project (R13-5, R13-6)', () => {
  const plan = (folder: RemovalPlan['folder'], extra: Partial<RemovalPlan> = {}): RemovalPlan => ({
    projectId: demoProject.id,
    name: demoProject.name,
    root: demoProject.root,
    isDemo: true,
    worktrees: [],
    folder,
    ...extra,
  });
  const summary = { projectId: demoProject.id, root: demoProject.root, isDemo: true, removed: { worktrees: [], branches: [], folder: true }, kept: { worktrees: [], branches: [], folder: null, folderReasons: [] }, leftovers: [] };

  it('safe demo: "Also delete the folder" starts ticked and is sent', async () => {
    const calls = stubFetch({
      'GET /api/projects/dream-app-demo/removal': () => plan({ safe: true, blocked: [], warnings: [] }),
      'DELETE /api/projects/dream-app-demo': () => summary,
    });
    const p = removeProjectFlow(demoProject, () => undefined);
    const dlg = await screen.findByRole('alertdialog');
    const box = within(dlg).getByRole('checkbox') as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(dlg.textContent).toContain('specboard/* branches are deleted');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Remove project' }));
    expect(await p).toBe(true);
    expect(calls.find((c) => c.method === 'DELETE')!.body).toEqual({ deleteFolder: true, forceFolder: false, discardDirtyWorktrees: false });
  });

  it('unsafe demo: unticked with the reasons listed; ticking it needs a second confirmation', async () => {
    const warnings = ['Uncommitted or untracked changes: notes.txt'];
    const calls = stubFetch({
      'GET /api/projects/dream-app-demo/removal': () => plan({ safe: false, blocked: [], warnings }),
      'DELETE /api/projects/dream-app-demo': () => summary,
    });
    const p = removeProjectFlow(demoProject, () => undefined);
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg.textContent).toContain('Not safe to delete the folder: Uncommitted or untracked changes: notes.txt');
    const box = within(dlg).getByRole('checkbox') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    fireEvent.click(within(dlg).getByRole('button', { name: 'Remove project' }));
    const second = await screen.findByRole('alertdialog', { name: 'Delete the folder anyway?' });
    expect(second.textContent).toContain('notes.txt');
    fireEvent.click(within(second).getByRole('button', { name: 'Delete the folder anyway' }));
    expect(await p).toBe(true);
    expect(calls.find((c) => c.method === 'DELETE')!.body).toEqual({ deleteFolder: true, forceFolder: true, discardDirtyWorktrees: false });
  });

  it('dirty demo worktrees: confirming the folder warnings does not discard them; discarding is asked separately, naming them', async () => {
    const wt = { entityId: 'TASK-003', path: 'C:/h/worktrees/dream-app-demo/TASK-003', branch: 'specboard/TASK-003-x', exists: true, dirty: true };
    let calls = stubFetch({
      'GET /api/projects/dream-app-demo/removal': () => plan({ safe: false, blocked: [], warnings: ['Ignored files that would be deleted: .env'] }, { worktrees: [wt] }),
      'DELETE /api/projects/dream-app-demo': () => summary,
    });
    let p = removeProjectFlow(demoProject, () => undefined);
    let dlg = await screen.findByRole('alertdialog');
    expect(dlg.textContent).toContain(`Kept (uncommitted changes): ${wt.path}`);
    fireEvent.click(within(dlg).getByRole('checkbox'));
    fireEvent.click(within(dlg).getByRole('button', { name: 'Remove project' }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Delete the folder anyway?' })).getByRole('button', { name: 'Delete the folder anyway' }));
    const ask = await screen.findByRole('alertdialog', { name: 'Discard the uncommitted changes in these worktrees?' });
    expect(ask.textContent).toContain(`TASK-003: ${wt.path}`);
    fireEvent.click(within(ask).getByRole('button', { name: 'Keep them' }));
    expect(await p).toBe(true);
    expect(calls.find((c) => c.method === 'DELETE')!.body).toEqual({ deleteFolder: true, forceFolder: true, discardDirtyWorktrees: false });
    await new Promise((r) => setTimeout(r, 20));

    calls = stubFetch({
      'GET /api/projects/dream-app-demo/removal': () => plan({ safe: true, blocked: [], warnings: [] }, { worktrees: [wt] }),
      'DELETE /api/projects/dream-app-demo': () => summary,
    });
    p = removeProjectFlow(demoProject, () => undefined);
    dlg = await screen.findByRole('alertdialog');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Remove project' }));
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Discard the uncommitted changes in these worktrees?' })).getByRole('button', { name: 'Discard changes' }));
    expect(await p).toBe(true);
    expect(calls.find((c) => c.method === 'DELETE')!.body).toEqual({ deleteFolder: true, forceFolder: false, discardDirtyWorktrees: true });
  });

  it('blocked folder: the box is disabled; unticked removal keeps the folder', async () => {
    const calls = stubFetch({
      'GET /api/projects/dream-app-demo/removal': () => plan({ safe: false, blocked: ['The project folder is a symbolic link or junction.'], warnings: [] }),
      'DELETE /api/projects/dream-app-demo': () => summary,
    });
    const p = removeProjectFlow(demoProject, () => undefined);
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg.textContent).toContain('Folder can’t be deleted: The project folder is a symbolic link or junction.');
    expect((within(dlg).getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(dlg).getByRole('button', { name: 'Remove project' }));
    expect(await p).toBe(true);
    expect(calls.find((c) => c.method === 'DELETE')!.body).toEqual({ deleteFolder: false, forceFolder: false, discardDirtyWorktrees: false });
  });

  it('normal project: no folder option; kept worktrees are listed', async () => {
    const normal: ProjectSummary = { ...demoProject, id: 'mine', name: 'Mine', demo: null };
    const calls = stubFetch({
      'GET /api/projects/mine/removal': () => plan(null, { projectId: 'mine', name: 'Mine', isDemo: false, worktrees: [{ entityId: 'TASK-001', path: 'C:/h/worktrees/mine/TASK-001', branch: 'specboard/TASK-001-x', exists: true, dirty: true }] }),
      'DELETE /api/projects/mine': () => ({ ...summary, isDemo: false, removed: { worktrees: [], branches: [], folder: false } }),
    });
    const p = removeProjectFlow(normal, () => undefined);
    const dlg = await screen.findByRole('alertdialog');
    expect(within(dlg).queryByRole('checkbox')).toBeNull();
    expect(dlg.textContent).toContain('Specboard never deletes your repository');
    expect(dlg.textContent).toContain('Kept: C:/h/worktrees/mine/TASK-001 (specboard/TASK-001-x)');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Remove project' }));
    expect(await p).toBe(true);
    expect(calls.find((c) => c.method === 'DELETE')!.body).toEqual({ deleteFolder: false, forceFolder: false, discardDirtyWorktrees: false });
  });
});

describe('R13-10 notices', () => {
  const done = { id: 'TASK-001', status: 'done', running: false, queuePosition: null, updated: 'x', branch: 'specboard/TASK-001-auth', branchMissing: true } as unknown as TaskView;

  it('a done task whose branch is missing: "Branch not in this checkout", no branch actions', async () => {
    stubFetch({ 'GET /api/projects/p/tasks/TASK-001/pr': () => ({ pr: null, gh: { available: true }, disabled: null }) });
    render(<GitActions pid="p" task={done} target="main" refreshKey="0" toast={() => undefined} />);
    expect(screen.getByText('Branch not in this checkout')).toBeTruthy();
    for (const name of ['Open PR', 'Open in editor', 'Open in terminal', 'Clean up…', 'Merge']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('Changes tab: notice when the branch is missing and no merge was found', async () => {
    const view: ChangesView = { base: 'main', branch: done.branch, head: null, mergeBase: null, source: 'missing', worktree: false, files: [] };
    stubFetch({ 'GET /api/projects/p/tasks/TASK-001/changes': () => view });
    render(<ChangesTab pid="p" task={done} refreshKey="0" toast={() => undefined} />);
    expect(await screen.findByText(/Branch not in this checkout/)).toBeTruthy();
  });

  it('imported demo history: entities created before the install', () => {
    const snap = { project: demoProject } as unknown as BoardSnapshot;
    expect(importedDemo(snap, '2026-12-03T10:29:34.724Z')).toBe(true);
    expect(importedDemo(snap, '2026-12-05T00:00:00.000Z')).toBe(false);
    expect(importedDemo({ project: { ...demoProject, demo: null } } as unknown as BoardSnapshot, '2026-12-03T10:29:34.724Z')).toBe(false);
  });
});
