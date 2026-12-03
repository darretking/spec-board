// @vitest-environment happy-dom
/** @jsxImportSource preact */
// Dry-run fix #5 (chatty refetching): the whole App against a stubbed API and a fake SSE stream.
// A simulated agent turn (200 message + 100 status_line events spread over ~200 s, plus a few
// board_changed bursts) is replayed with fake timers and every request is counted.
// SB_BEFORE=1 runs the same measurement against a copy of the previous UI (web/src-before) and
// only prints the counts.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor, screen } from '@testing-library/preact';
import { makeService, activeRequest, cleanupDirs } from './helpers';
import type { BoardSnapshot, MessageView, SeqEvent } from '../web/src/api';
import { boardRefetcher, patchStatusLine, visibleInterval } from '../web/src/live';

const BEFORE = !!process.env.SB_BEFORE;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setHidden(false);
  cleanupDirs();
});

let hiddenState = false;
function setHidden(h: boolean) {
  hiddenState = h;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hiddenState ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hiddenState });
  document.dispatchEvent(new Event('visibilitychange'));
}

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  seq = 0;
  constructor(readonly url: string) {
    FakeEventSource.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  emit(e: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ ...e, seq: ++this.seq } as unknown as SeqEvent) });
  }
  close() {}
}

/** A controllable IntersectionObserver: `FakeIO.set(true)` puts every observed element on screen. */
class FakeIO {
  static all = new Set<FakeIO>();
  static on = true;
  static set(v: boolean) {
    FakeIO.on = v;
    for (const io of FakeIO.all) io.cb([{ isIntersecting: v }]);
  }
  constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {}
  observe() {
    FakeIO.all.add(this);
    this.cb([{ isIntersecting: FakeIO.on }]);
  }
  disconnect() {
    FakeIO.all.delete(this);
  }
}

async function realSnapshot(): Promise<{ snap: BoardSnapshot; tid: string; rid: string }> {
  const s = makeService();
  const rid = activeRequest(s.svc, 'Export to CSV');
  const tid = s.svc.createTask('user', { request: rid, title: 'Write the exporter', plan_first: false }).frontmatter.id;
  const snap = JSON.parse(JSON.stringify(s.svc.snapshot())) as BoardSnapshot;
  await s.close();
  // the task is mid-turn
  snap.tasks = snap.tasks.map((t) => (t.id === tid ? { ...t, status: 'in_progress', column: 'in_progress', running: true, branch: `specboard/${tid}-x` } : t));
  return { snap, tid, rid };
}

function stubApi(snap: BoardSnapshot) {
  const counts: Record<string, number> = {};
  const log: string[] = [];
  const kind = (method: string, url: string) => {
    const u = url.replace(/\?.*$/, '');
    if (/\/board$/.test(u)) return 'board';
    if (/\/outside$/.test(u)) return 'outside';
    if (/\/messages$/.test(u)) return method === 'GET' ? 'messages' : 'send';
    if (/\/turns$/.test(u)) return 'turns';
    if (/\/pr$/.test(u)) return 'pr';
    if (/\/changes$/.test(u)) return 'changes';
    if (/\/reviews$/.test(u)) return 'reviews';
    if (/\/usage$/.test(u)) return 'usage';
    if (/\/api\/projects$/.test(u)) return 'projects';
    if (/\/api\/settings$/.test(u)) return 'settings';
    return `${method} ${u}`;
  };
  vi.stubGlobal('fetch', async (url: string, init: { method?: string } = {}) => {
    const method = init.method ?? 'GET';
    const k = kind(method, url);
    counts[k] = (counts[k] ?? 0) + 1;
    log.push(k);
    const data =
      k === 'board'
        ? { ...snap, generatedAt: new Date().toISOString() }
        : k === 'projects'
          ? [snap.project]
          : k === 'settings'
            ? { notifications: false }
            : k === 'outside'
              ? { sessions: [], adopted: [] }
              : k === 'messages' || k === 'turns'
                ? []
                : k === 'pr'
                  ? { gh: { available: false, reason: 'test' }, pr: null, disabled: 'test' }
                  : {};
    return { ok: true, status: 200, json: async () => data } as unknown as Response;
  });
  return { counts, log, total: () => log.length };
}

const msg = (id: number, entityId: string, kind: MessageView['kind']): MessageView =>
  ({ id, entityId, sessionId: 's1', turnId: 1, role: kind === 'text' ? 'assistant' : 'tool', kind, content: kind === 'text' ? { text: `thinking ${id}` } : { name: 'Read', input: { file_path: `src/f${id}.ts` } }, delivery: null, createdAt: new Date().toISOString() }) as MessageView;

describe('#5 live updates: requests during a simulated agent turn', () => {
  it('message / status_line bursts do not refetch the board; board_changed bursts coalesce; hidden tab and off-screen outside row do not poll', async () => {
    const { snap, tid } = await realSnapshot();
    const api = stubApi(snap);
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('IntersectionObserver', FakeIO);
    FakeIO.on = false; // the outside row is below the fold
    const mod = (BEFORE ? await import(/* @vite-ignore */ ['..', 'web', 'src-before', 'App'].join('/')) : await import('../web/src/App')) as typeof import('../web/src/App');
    render(<mod.App />);
    await waitFor(() => expect(screen.getByText('Write the exporter')).toBeTruthy());
    fireEvent.click(screen.getByText('Write the exporter')); // the task dock (conversation) is open
    await waitFor(() => expect(api.counts.turns ?? 0).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 400));
    const es = FakeEventSource.last!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const start = { ...api.counts };
    const startTotal = api.total();
    const delta = () => Object.fromEntries(Object.entries(api.counts).map(([k, v]) => [k, v - (start[k] ?? 0)]).filter(([, v]) => (v as number) > 0));

    // --- the agent turn: start burst, 200 streamed messages + 100 status lines over ~200 s, end burst
    const board = () => es.emit({ type: 'board_changed', projectId: snap.project.id, entityIds: [tid] });
    board();
    board();
    await vi.advanceTimersByTimeAsync(1000);
    for (let i = 1; i <= 200; i++) {
      es.emit({ type: 'message', projectId: snap.project.id, entityId: tid, message: msg(1000 + i, tid, i % 2 ? 'text' : 'tool') });
      if (i % 2 === 0) es.emit({ type: 'status_line', projectId: snap.project.id, entityId: tid, text: `Editing src/f${i}.ts` });
      await vi.advanceTimersByTimeAsync(1000);
    }
    // status lines patched the card in place (no refetch)
    if (!BEFORE) expect(document.body.textContent).toContain('Editing src/f200.ts');
    board();
    es.emit({ type: 'needs_you', projectId: snap.project.id, entityId: tid, reason: 'review', detail: 'Needs your OK', count: 1 });
    board();
    board();
    await vi.advanceTimersByTimeAsync(3000);
    const turn = delta();
    const turnTotal = api.total() - startTotal;
    // eslint-disable-next-line no-console
    console.log(`[#5 ${BEFORE ? 'BEFORE' : 'AFTER'}] simulated agent turn (~205 s, 200 messages, 100 status lines, 7 board events): ${turnTotal} requests`, JSON.stringify(turn));

    if (!BEFORE) {
      expect(turn.board ?? 0).toBeLessThanOrEqual(3);
      expect(turn.turns ?? 0).toBeLessThanOrEqual(3);
      expect(turn.outside ?? 0).toBe(0); // the row is off screen
      expect(turn.messages ?? 0).toBe(0);
      expect(turnTotal).toBeLessThanOrEqual(10);
    }

    // --- outside row on screen: polled every 30 s; tab hidden: nothing at all
    if (!BEFORE) {
      FakeIO.set(true);
      await vi.advanceTimersByTimeAsync(61_000);
      const onScreen = (api.counts.outside ?? 0) - (start.outside ?? 0);
      expect(onScreen).toBe(2);
      setHidden(true);
      const hiddenFrom = api.total();
      board();
      es.emit({ type: 'status_line', projectId: snap.project.id, entityId: tid, text: 'x' });
      await vi.advanceTimersByTimeAsync(180_000);
      expect(api.total() - hiddenFrom).toBe(0);
      setHidden(false);
      await vi.advanceTimersByTimeAsync(1000);
      // back: one board refetch (missed while hidden) and one outside refresh (skipped ticks)
      expect(api.log.slice(hiddenFrom).filter((k) => k === 'board')).toHaveLength(1);
      expect(api.log.slice(hiddenFrom).filter((k) => k === 'outside')).toHaveLength(1);
    }
  });
});

describe('#5 live helpers', () => {
  it('boardRefetcher: debounced (300 ms), coalesced while in flight, max wait under a steady stream', async () => {
    vi.useFakeTimers();
    let calls = 0;
    let release: () => void = () => undefined;
    const r = boardRefetcher(() => {
      calls++;
      return new Promise<void>((res) => (release = res));
    });
    for (let i = 0; i < 50; i++) r.schedule();
    await vi.advanceTimersByTimeAsync(299);
    expect(calls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(1);
    // events while the request is in flight → exactly one more after it
    for (let i = 0; i < 20; i++) r.schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toBe(2);
    release();
    // a steady stream every 100 ms still refreshes (max wait 2 s)
    for (let i = 0; i < 25; i++) {
      r.schedule();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(calls).toBe(3);
    release();
    r.dispose();
  });

  it('patchStatusLine updates one card in place; visibleInterval skips while hidden and catches up once', async () => {
    const snap = { tasks: [{ id: 'TASK-001', statusLine: null }], requests: [{ id: 'REQ-001', statusLine: 'a' }] } as unknown as BoardSnapshot;
    const t = patchStatusLine(snap, 'TASK-001', 'Reading');
    expect(t.tasks[0]!.statusLine).toBe('Reading');
    expect(t.requests).toBe(snap.requests);
    expect(patchStatusLine(t, 'REQ-001', '').requests[0]!.statusLine).toBeNull();
    expect(patchStatusLine(t, 'TASK-001', 'Reading')).toBe(t);
    vi.useFakeTimers();
    let n = 0;
    const stop = visibleInterval(() => n++, 1000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(n).toBe(3);
    setHidden(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(n).toBe(3);
    setHidden(false);
    expect(n).toBe(4);
    stop();
  });
});
