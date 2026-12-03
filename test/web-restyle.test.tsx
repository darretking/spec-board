// @vitest-environment happy-dom
/** @jsxImportSource preact */
// UI restyle (docs/ui-restyle-prompt.md + docs/design/ui-restyle-decisions.md): the project
// switcher (keyboard, same handlers), the toast stack, theme/density persistence when storage
// throws, the connection banner, the confirm dialog's focus rules, and no raw colours outside
// tokens.css.
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/preact';
import { ProjectSwitcher } from '../web/src/ProjectSwitcher';
import { ToastStack, useToasts, TOAST_MS } from '../web/src/Toasts';
import { AppearanceSection, DISCONNECT_BANNER_MS, RECONNECTED_MS } from '../web/src/App';
import { applyDensity, applyTheme, DENSITY_KEY, getDensity, getTheme, initPrefs, setDensity, setTheme, THEME_KEY } from '../web/src/prefs';
import { askConfirm, ConfirmDialog } from '../web/src/ConfirmDialog';
import type { ProjectSummary, SeqEvent } from '../web/src/api';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await new Promise((r) => setTimeout(r, 30));
  document.querySelectorAll('[data-confirm-host]').forEach((n) => n.remove());
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-density');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const proj = (id: string, name: string, demo = false): ProjectSummary => ({
  id,
  name,
  root: `C:/x/${id}`,
  autoPickup: false,
  needsYou: 0,
  running: 0,
  ...(demo ? { demo: { installedAt: '2026-12-01T00:00:00.000Z' } } : {}),
});

// ------------------------------------------------------------------ project switcher

describe('project switcher', () => {
  const projects = [proj('alpha', 'Alpha'), proj('beta', 'Beta app'), proj('gamma', 'Gamma')];
  const setup = (extra: Partial<Parameters<typeof ProjectSwitcher>[0]> = {}) => {
    const h = { onSelect: vi.fn(), onAdd: vi.fn(), onDemo: vi.fn(), onRemove: vi.fn() };
    render(<ProjectSwitcher projects={projects} current={projects[1]!} baseBranch="main" hasDemo={false} demoBusy={false} {...h} {...extra} />);
    return h;
  };

  it('is a closed menu button named "Project <name>", showing the base branch', () => {
    setup();
    const btn = screen.getByRole('button', { name: 'Project Beta app' });
    expect(btn.getAttribute('aria-haspopup')).toBe('menu');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.textContent).toContain('main');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keyboard: ArrowDown opens on the current project, arrows move, Enter selects, focus returns', async () => {
    const h = setup();
    const btn = screen.getByRole('button', { name: 'Project Beta app' });
    btn.focus();
    fireEvent.keyDown(btn, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu');
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    const radios = within(menu).getAllByRole('menuitemradio');
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    await waitFor(() => expect(document.activeElement).toBe(radios[1]));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Gamma'));
    fireEvent.keyDown(menu, { key: 'Enter' });
    expect(h.onSelect).toHaveBeenCalledWith('gamma');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(btn);
  });

  it('keyboard: type-to-select, Home/End, Escape closes and returns focus without acting', async () => {
    const h = setup();
    const btn = screen.getByRole('button', { name: 'Project Beta app' });
    btn.focus();
    fireEvent.keyDown(btn, { key: 'Enter' });
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'a' }); // the next item starting with "a": Alpha, then Add project…
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Add project…'));
    fireEvent.keyDown(menu, { key: 'Home' });
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Alpha'));
    fireEvent.keyDown(menu, { key: 'End' });
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Remove this project…'));
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(btn);
    expect(h.onSelect).not.toHaveBeenCalled();
    expect(h.onRemove).not.toHaveBeenCalled();
  });

  it('the actions call the same handlers: Add project…, Try the demo project, Remove this project… (last)', () => {
    const h = setup();
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'Project Beta app' }));
    open();
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['Add project…', 'Try the demo project', 'Remove this project…']);
    fireEvent.click(items[0]!);
    expect(h.onAdd).toHaveBeenCalledTimes(1);
    open();
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Try the demo project' }));
    expect(h.onDemo).toHaveBeenCalledTimes(1);
    open();
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Remove this project…' }));
    expect(h.onRemove).toHaveBeenCalledTimes(1);
    open();
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitemradio', { name: 'Alpha' }));
    expect(h.onSelect).toHaveBeenCalledWith('alpha');
  });

  it('the demo row is aria-disabled while the demo installs; the demo project gets a Demo tag and hides the row', () => {
    const h = setup({ demoBusy: true });
    fireEvent.click(screen.getByRole('button', { name: 'Project Beta app' }));
    const demo = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Try the demo project' });
    expect(demo.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(demo);
    expect(h.onDemo).not.toHaveBeenCalled();
    cleanup();
    const withDemo = [...projects, proj('dream', 'Dream App (demo)', true)];
    render(<ProjectSwitcher projects={withDemo} current={withDemo[3]!} hasDemo demoBusy={false} onSelect={vi.fn()} onAdd={vi.fn()} onDemo={vi.fn()} onRemove={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Project Dream App (demo)' }));
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitemradio', { name: /Dream App \(demo\)/ }).textContent).toContain('Demo');
    expect(within(menu).queryByRole('menuitem', { name: 'Try the demo project' })).toBeNull();
  });
});

// ------------------------------------------------------------------ toasts

function ToastHarness({ onApi }: { onApi: (push: (t: string, e?: boolean) => void) => void }) {
  const t = useToasts();
  onApi(t.push);
  return <ToastStack items={t.items} onDismiss={t.dismiss} />;
}

describe('toast stack', () => {
  it('keeps at most 3; success dismisses after 4 s, errors stay until dismissed and use role=alert', () => {
    vi.useFakeTimers();
    let push: (t: string, e?: boolean) => void = () => undefined;
    const { container } = render(<ToastHarness onApi={(p) => (push = p)} />);
    const region = container.querySelector('.toasts')!;
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.getAttribute('role')).toBeNull();
    act(() => push('Saved'));
    act(() => push('Merge failed', true));
    act(() => push('Copied'));
    act(() => push('Task added'));
    const texts = () => [...container.querySelectorAll('.toast-text')].map((x) => x.textContent);
    expect(texts()).toHaveLength(3);
    expect(texts()).toEqual(['Merge failed', 'Copied', 'Task added']); // the oldest success made room
    expect(screen.getByRole('alert').textContent).toContain('Merge failed');
    expect(screen.getByRole('alert').textContent).toContain('Failed');
    expect(container.querySelector('.toast:not(.error)')!.textContent).toContain('Done');
    act(() => vi.advanceTimersByTime(TOAST_MS + 50));
    expect(texts()).toEqual(['Merge failed']);
    act(() => vi.advanceTimersByTime(60_000));
    expect(texts()).toEqual(['Merge failed']);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(texts()).toEqual([]);
    expect(container.querySelector('.toasts')).not.toBeNull(); // the live region stays mounted
  });

  it('a success toast pauses while hovered', () => {
    vi.useFakeTimers();
    let push: (t: string, e?: boolean) => void = () => undefined;
    const { container } = render(<ToastHarness onApi={(p) => (push = p)} />);
    act(() => push('Saved'));
    const t = container.querySelector('.toast')!;
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.mouseEnter(t);
    act(() => vi.advanceTimersByTime(TOAST_MS * 3));
    expect(container.querySelectorAll('.toast')).toHaveLength(1);
    fireEvent.mouseLeave(t);
    act(() => vi.advanceTimersByTime(TOAST_MS));
    expect(container.querySelectorAll('.toast')).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ theme and density

describe('theme and density (client-only, localStorage may throw)', () => {
  it('persists to sb.theme / sb.density and applies the <html> attributes before render', () => {
    localStorage.removeItem(THEME_KEY);
    localStorage.removeItem(DENSITY_KEY);
    expect(getTheme()).toBe('system');
    expect(getDensity()).toBe('comfortable');
    setTheme('dark');
    setDensity('compact');
    expect(localStorage.getItem(THEME_KEY)).toBe('dark');
    expect(localStorage.getItem(DENSITY_KEY)).toBe('compact');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-density');
    initPrefs();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(document.documentElement.getAttribute('data-density')).toBe('compact');
    applyTheme('system');
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    applyDensity('comfortable');
    localStorage.removeItem(THEME_KEY);
    localStorage.removeItem(DENSITY_KEY);
  });

  it('works when localStorage throws: defaults on read, the toggles still apply (aria-pressed)', () => {
    const boom = () => {
      throw new Error('SecurityError');
    };
    vi.stubGlobal('localStorage', { getItem: boom, setItem: boom, removeItem: boom });
    expect(getTheme()).toBe('system');
    expect(getDensity()).toBe('comfortable');
    expect(() => initPrefs()).not.toThrow();
    render(<AppearanceSection />);
    const theme = within(screen.getByRole('group', { name: 'Theme' }));
    expect(theme.getByRole('button', { name: 'System' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(theme.getByRole('button', { name: 'Dark' }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(theme.getByRole('button', { name: 'Dark' }).getAttribute('aria-pressed')).toBe('true');
    expect(theme.getByRole('button', { name: 'System' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(theme.getByRole('button', { name: 'Light' }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    fireEvent.click(theme.getByRole('button', { name: 'System' }));
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    const density = within(screen.getByRole('group', { name: 'Density' }));
    fireEvent.click(density.getByRole('button', { name: 'Compact' }));
    expect(document.documentElement.getAttribute('data-density')).toBe('compact');
    expect(density.getByRole('button', { name: 'Compact' }).getAttribute('aria-pressed')).toBe('true');
  });
});

// ------------------------------------------------------------------ connection banner

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeEventSource.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  emit(e: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ ...e, seq: 1 } as unknown as SeqEvent) });
  }
  close() {}
}

describe('connection banner', () => {
  it('appears only after 2 s of disconnect, then shows "Reconnected" briefly on reopen', async () => {
    const p = proj('p', 'Proj');
    vi.stubGlobal('fetch', async (url: string, init: { method?: string } = {}) => {
      const k = `${init.method ?? 'GET'} ${url}`;
      let data: unknown = {};
      if (k === 'GET /api/projects') data = [p];
      else if (k === 'GET /api/settings') data = { notifications: false };
      else if (k.startsWith('GET /api/projects/p/board'))
        data = { project: p, config: { base_branch: 'main' }, repoState: { state: 'ok', branch: 'main' }, baseBehind: [], requests: [], tasks: [], proposals: [], needsYou: [], questions: [], agents: { running: 1, max: 3 }, generatedAt: '' };
      else if (k.startsWith('GET /api/projects/p/outside')) data = { sessions: [], adopted: [] };
      return { ok: true, status: 200, json: async () => data } as unknown as Response;
    });
    vi.stubGlobal('EventSource', FakeEventSource);
    const { App } = await import('../web/src/App');
    render(<App />);
    await screen.findByText('Watching repo');
    expect(screen.getByText('1 / 3 running')).toBeTruthy();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => FakeEventSource.last!.onerror?.());
    act(() => vi.advanceTimersByTime(DISCONNECT_BANNER_MS - 100));
    expect(screen.queryByText('Disconnected')).toBeNull();
    act(() => FakeEventSource.last!.onerror?.()); // repeated errors don't restart the wait
    act(() => vi.advanceTimersByTime(150));
    const down = screen.getByRole('alert');
    expect(down.textContent).toContain('Disconnected');
    expect(down.textContent).toContain('reconnecting');
    act(() => FakeEventSource.last!.onopen?.());
    expect(screen.queryByText('Disconnected')).toBeNull();
    expect(screen.getByText('Reconnected')).toBeTruthy();
    act(() => vi.advanceTimersByTime(RECONNECTED_MS + 10));
    expect(screen.queryByText('Reconnected')).toBeNull();
    // a blip shorter than 2 s never shows the banner
    act(() => FakeEventSource.last!.onerror?.());
    act(() => vi.advanceTimersByTime(500));
    act(() => FakeEventSource.last!.onopen?.());
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.queryByText('Disconnected')).toBeNull();
    expect(screen.queryByText('Reconnected')).toBeNull();
  });
});

// ------------------------------------------------------------------ confirm dialog focus

describe('confirm dialog focus rules', () => {
  it('destructive: focus starts on Cancel (Enter then cancels); acknowledgement dialogs say Close', async () => {
    const results: boolean[] = [];
    render(<ConfirmDialog title="Remove Dream App?" destructive confirmLabel="Remove project" onResult={(ok) => results.push(ok)} />);
    const dlg = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(within(dlg).getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(dlg, { key: 'Enter' });
    expect(results).toEqual([false]);
    cleanup();
    const p = askConfirm({ title: 'Merge refused', message: 'x', confirmLabel: 'OK', cancelLabel: null });
    const ack = await screen.findByRole('alertdialog');
    expect(within(ack).queryByRole('button', { name: 'OK' })).toBeNull();
    fireEvent.click(within(ack).getByRole('button', { name: 'Close' }));
    expect(await p).toBe(true);
  });
});

// ------------------------------------------------------------------ tokens

describe('colours come only from tokens.css', () => {
  it('no hex, rgb() or hsl() values anywhere in web/src outside tokens.css', () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.(tsx?|css|js)$/.test(e.name) && e.name !== 'tokens.css') files.push(f);
      }
    };
    walk(WEB);
    expect(files.length).toBeGreaterThan(10);
    const bad: string[] = [];
    for (const f of files) {
      fs.readFileSync(f, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/#[0-9a-f]{3,8}\b(?![-\w])/i.test(line.replace(/#\{|#\$\{|#diff-|#\d{1,2}\b/g, '')) || /\b(rgba?|hsla?)\s*\(/i.test(line)) bad.push(`${path.relative(WEB, f)}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(bad).toEqual([]);
    // and tokens.css defines both themes
    const tokens = fs.readFileSync(path.join(WEB, 'tokens.css'), 'utf8');
    expect(tokens).toContain(':root[data-theme="dark"]');
    expect(tokens).toContain('@media (prefers-color-scheme: dark)');
    expect(tokens).toContain(':root:not([data-theme="light"])');
  });
});

// ------------------------------------------------------------------ review fixes (regressions)

describe('review fix 1: keys in the switcher menu never reach the J / Shift+J shortcuts', () => {
  it('typing "j" / "J" in the open menu stays in the menu', () => {
    const onWindowKey = vi.fn();
    window.addEventListener('keydown', onWindowKey);
    const projects = [proj('alpha', 'Alpha'), proj('jay', 'Jay')];
    const onSelect = vi.fn();
    render(<ProjectSwitcher projects={projects} current={projects[0]!} hasDemo demoBusy={false} onSelect={onSelect} onAdd={vi.fn()} onDemo={vi.fn()} onRemove={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Project Alpha' }));
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'j' });
    fireEvent.keyDown(menu, { key: 'J', shiftKey: true });
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(onWindowKey).not.toHaveBeenCalled();
    window.removeEventListener('keydown', onWindowKey);
  });

  it('needsYouKeyAction ignores keys whose target is inside a menu or a dialog', async () => {
    const { needsYouKeyAction } = await import('../web/src/needs-you');
    const k = (target: EventTarget) => needsYouKeyAction({ key: 'j', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, target });
    for (const role of ['menu', 'dialog', 'alertdialog']) {
      const box = document.createElement('div');
      box.setAttribute('role', role);
      const item = document.createElement('button');
      box.appendChild(item);
      document.body.appendChild(box);
      expect(k(item), role).toBeNull();
      box.remove();
    }
    expect(k(document.body)).toBe('next');
  });
});

describe('review fix 2: switcher actions from the drawer close it first', () => {
  const p = proj('p', 'Proj');
  const boot = async () => {
    // below 1024px: the side menu is a drawer
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width: 1023.98px'), media: q, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('fetch', async (url: string, init: { method?: string } = {}) => {
      const k = `${init.method ?? 'GET'} ${url}`;
      let data: unknown = {};
      if (k === 'GET /api/projects') data = [p];
      else if (k === 'GET /api/settings') data = { notifications: false };
      else if (k.startsWith('GET /api/projects/p/board'))
        data = { project: p, config: { base_branch: 'main' }, repoState: { state: 'ok', branch: 'main' }, baseBehind: [], requests: [], tasks: [], proposals: [], needsYou: [], questions: [], agents: { running: 0, max: 3 }, generatedAt: '' };
      else if (k.startsWith('GET /api/projects/p/outside')) data = { sessions: [], adopted: [] };
      else if (k.startsWith('GET /api/projects/p/removal')) data = { projectId: 'p', name: 'Proj', root: 'C:/x/p', isDemo: false, worktrees: [], folder: null };
      return { ok: true, status: 200, json: async () => data } as unknown as Response;
    });
    vi.stubGlobal('EventSource', FakeEventSource);
    const { App } = await import('../web/src/App');
    const { container } = render(<App />);
    await screen.findByText('Watching repo');
    const nav = container.querySelector('nav.sidebar')!;
    expect(nav.hasAttribute('inert')).toBe(true); // closed drawer: no focus inside
    const menuBtn = screen.getByRole('button', { name: 'Open menu' });
    fireEvent.click(menuBtn);
    await waitFor(() => expect(nav.hasAttribute('inert')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Project Proj' }));
    return { container, nav, menuBtn };
  };

  it('Add project…: the drawer closes; Shift+Tab stays in the dialog; Escape closes only the dialog, focus on the menu button', async () => {
    const { container, nav, menuBtn } = await boot();
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Add project…' }));
    const dlg = await screen.findByRole('dialog', { name: 'Add project' });
    expect(container.querySelector('.app')!.classList.contains('nav-open')).toBe(false);
    expect(nav.hasAttribute('inert')).toBe(true);
    const els = [...dlg.querySelectorAll<HTMLElement>('input, button:not([disabled])')];
    els[0]!.focus();
    fireEvent.keyDown(els[0]!, { key: 'Tab', shiftKey: true });
    expect(dlg.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(dlg.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(menuBtn);
    expect(nav.contains(document.activeElement)).toBe(false);
  });

  it('Remove this project…: Shift+Tab never leaves the confirm dialog', async () => {
    const { nav } = await boot();
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Remove this project…' }));
    const dlg = await screen.findByRole('alertdialog');
    expect(nav.hasAttribute('inert')).toBe(true);
    for (let i = 0; i < 3; i++) {
      fireEvent.keyDown(document.activeElement ?? dlg, { key: 'Tab', shiftKey: true });
      expect(dlg.contains(document.activeElement)).toBe(true);
    }
    fireEvent.keyDown(dlg, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});

describe('review fix 3: the fixed switcher menu follows its button', () => {
  it('re-measures on scroll (capture) and resize while open; the listeners go when it closes', () => {
    const projects = [proj('alpha', 'Alpha')];
    render(<ProjectSwitcher projects={projects} current={projects[0]!} hasDemo demoBusy={false} onSelect={vi.fn()} onAdd={vi.fn()} onDemo={vi.fn()} onRemove={vi.fn()} />);
    const btn = screen.getByRole('button', { name: 'Project Alpha' });
    let rect = { top: 60, bottom: 100, left: 12, right: 200, width: 188, height: 40, x: 12, y: 60 };
    btn.getBoundingClientRect = () => ({ ...rect, toJSON() {} }) as DOMRect;
    const removed = vi.spyOn(window, 'removeEventListener');
    fireEvent.click(btn);
    const menu = () => screen.getByRole('menu');
    expect(menu().style.top).toBe('104px');
    rect = { ...rect, top: 20, bottom: 60 };
    const scroller = document.createElement('div');
    document.body.appendChild(scroller);
    act(() => {
      scroller.dispatchEvent(new Event('scroll')); // does not bubble: only a capture listener sees it
    });
    expect(menu().style.top).toBe('64px');
    rect = { ...rect, left: 40 };
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(menu().style.left).toBe('40px');
    fireEvent.keyDown(menu(), { key: 'Escape' });
    expect(removed.mock.calls.some(([t, , c]) => t === 'scroll' && c === true)).toBe(true);
    expect(removed.mock.calls.some(([t]) => t === 'resize')).toBe(true);
    scroller.remove();
  });
});

describe('review fix 4: tab dots are announced through text, not aria-label on a span', () => {
  it('the running request’s Conversation tab is named "Conversation (running)" and its dot is aria-hidden', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      const data = url.includes('/messages') ? [] : url.includes('/usage') ? { requestId: 'REQ-001', totals: { turns: 0 } } : {};
      return { ok: true, status: 200, json: async () => data } as unknown as Response;
    });
    const { RequestDetail } = await import('../web/src/Dock');
    const request = {
      id: 'REQ-001', title: 'Search', status: 'clarifying', running: true, queuePosition: null, needsYou: null, statusLine: null, confidence: null,
      clarification_skipped: false, planState: null, round: 0, session: { role: 'clarifier', round: 0, status: 'running' }, progress: { done: 0, total: 0 },
      sections: [], created: '2026-12-03T00:00:00.000Z', updated: 'x', proposal: null,
    };
    const snap = { project: proj('p', 'P'), config: { base_branch: 'main' }, requests: [request], tasks: [], proposals: [], questions: [], needsYou: [] };
    render(<RequestDetail pid="p" request={request as never} snap={snap as never} onClose={() => undefined} onSelectTask={() => undefined} onOpenProposal={() => undefined} toast={() => undefined} />);
    const tab = screen.getByRole('tab', { name: 'Conversation (running)' });
    const dot = tab.querySelector('.tab-dot')!;
    expect(dot.getAttribute('aria-hidden')).toBe('true');
    expect(dot.hasAttribute('aria-label')).toBe(false);
  });
});

describe('W15: the icon rail is the default at every width from 1024px', () => {
  it('starts as the rail (nothing stored), Expand opens the full menu and is remembered in sb.rail; the footer collapses to the state dot', async () => {
    try {
      localStorage.removeItem('sb.rail');
    } catch {
      /* none */
    }
    const p = proj('p', 'Proj');
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })); // 1440px: no drawer
    vi.stubGlobal('fetch', async (url: string, init: { method?: string } = {}) => {
      const k = `${init.method ?? 'GET'} ${url}`;
      let data: unknown = {};
      if (k === 'GET /api/projects') data = [p];
      else if (k === 'GET /api/settings') data = { notifications: false };
      else if (k.startsWith('GET /api/projects/p/board'))
        data = { project: p, config: { base_branch: 'main' }, repoState: { state: 'ok', branch: 'main' }, baseBehind: [], requests: [], tasks: [], proposals: [], needsYou: [], questions: [], agents: { running: 1, max: 3 }, generatedAt: '' };
      else if (k.startsWith('GET /api/projects/p/outside')) data = { sessions: [], adopted: [] };
      return { ok: true, status: 200, json: async () => data } as unknown as Response;
    });
    vi.stubGlobal('EventSource', FakeEventSource);
    const { App } = await import('../web/src/App');
    const { container } = render(<App />);
    await screen.findByText('Watching repo');
    const toggle = screen.getByRole('button', { name: 'Expand menu' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.foot-state')!.getAttribute('title')).toMatch(/Branch: main/);
    expect(screen.getByRole('button', { name: 'Board' }).getAttribute('title')).toBe('Board');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Collapse menu' }).getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem('sb.rail')).toBe('expanded');
    const css = fs.readFileSync(path.join(__dirname, '..', 'web', 'src', 'styles.css'), 'utf8');
    expect(css).toMatch(/@media \(min-width: 1024px\) \{\n[^@]*\.app:not\(\[data-rail='expanded'\]\) \.sidebar \{ flex-basis: 56px/);
    expect(css).not.toMatch(/and \(max-width: 1279\.98px\) \{\n\s*\.app:not\(\[data-rail='expanded'\]\) \.sidebar/);
  });
});
