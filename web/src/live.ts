// Live-update helpers (D-37): debounced, coalesced board refetches; status lines patched in
// place; polling that pauses while the tab is hidden (or its element is off screen).
import { useEffect, useState } from 'preact/hooks';
import type { BoardSnapshot, MessageView } from './api';

/** Board refetch debounce: a burst of board_changed events costs one request. */
export const BOARD_DEBOUNCE_MS = 300;
/** …but a steady stream still refreshes at least this often. */
export const BOARD_MAX_WAIT_MS = 2000;

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/**
 * Debounced (trailing, with a max wait) and coalesced board refetches: at most one request in
 * flight; changes during it cause exactly one more. While the tab is hidden nothing is fetched;
 * one refetch runs when it becomes visible again.
 */
export function boardRefetcher(load: () => Promise<unknown>, opts: { debounceMs?: number; maxWaitMs?: number } = {}): { schedule: () => void; dispose: () => void } {
  const debounce = opts.debounceMs ?? BOARD_DEBOUNCE_MS;
  const maxWait = opts.maxWaitMs ?? BOARD_MAX_WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstAt = 0;
  let inFlight = false;
  let again = false;
  let missed = false;
  let disposed = false;
  const run = async () => {
    timer = undefined;
    firstAt = 0;
    if (disposed) return;
    if (hidden()) {
      missed = true;
      return;
    }
    if (inFlight) {
      again = true;
      return;
    }
    inFlight = true;
    try {
      await load();
    } catch {
      /* the next event retries */
    } finally {
      inFlight = false;
    }
    if (again && !disposed) {
      again = false;
      schedule();
    }
  };
  const schedule = () => {
    if (disposed) return;
    const now = Date.now();
    if (!firstAt) firstAt = now;
    if (timer !== undefined) clearTimeout(timer);
    const wait = Math.max(0, Math.min(debounce, firstAt + maxWait - now));
    timer = setTimeout(() => void run(), wait);
  };
  const onVisible = () => {
    if (!hidden() && missed) {
      missed = false;
      schedule();
    }
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  return {
    schedule,
    dispose: () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    },
  };
}

/** A status_line event applied to the snapshot in place (no refetch). */
export function patchStatusLine(s: BoardSnapshot, entityId: string, text: string): BoardSnapshot {
  const line = text || null;
  if (entityId.startsWith('REQ-')) {
    const i = s.requests.findIndex((r) => r.id === entityId);
    if (i < 0 || s.requests[i]!.statusLine === line) return s;
    const requests = s.requests.slice();
    requests[i] = { ...requests[i]!, statusLine: line };
    return { ...s, requests };
  }
  const i = s.tasks.findIndex((t) => t.id === entityId);
  if (i < 0 || s.tasks[i]!.statusLine === line) return s;
  const tasks = s.tasks.slice();
  tasks[i] = { ...tasks[i]!, statusLine: line };
  return { ...s, tasks };
}

/** Messages that mark a turn boundary or a state change (not the streamed text/tool output). */
export function isTurnBoundary(m: MessageView): boolean {
  return m.role === 'user' || !['text', 'tool', 'tool_result', 'setup_log'].includes(m.kind);
}

/**
 * setInterval that does not fire while the tab is hidden; on becoming visible again it runs
 * once (if a tick was skipped) and resumes. Returns a stop function.
 */
export function visibleInterval(fn: () => void, ms: number): () => void {
  let t: ReturnType<typeof setInterval> | undefined;
  let skipped = false;
  const start = () => {
    if (t === undefined) t = setInterval(() => (hidden() ? (skipped = true) : fn()), ms);
  };
  const stopTimer = () => {
    if (t !== undefined) clearInterval(t);
    t = undefined;
  };
  const onVis = () => {
    if (hidden()) {
      stopTimer();
      skipped = true;
    } else {
      if (skipped) fn();
      skipped = false;
      start();
    }
  };
  if (!hidden()) start();
  else skipped = true;
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
  return () => {
    stopTimer();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
  };
}

/** Whether an element is on screen (IntersectionObserver; assumed visible where unsupported). */
export function useOnScreen(ref: { current: Element | null }, enabled = true): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) {
      setOn(false);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setOn(true);
      return;
    }
    const io = new IntersectionObserver((entries) => setOn(entries.some((e) => e.isIntersecting)));
    io.observe(el);
    return () => io.disconnect();
  }, [ref, enabled]);
  return on;
}
