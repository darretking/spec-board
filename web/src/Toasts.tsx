// Toast stack (bottom right): at most 3; a success dismisses itself after 4 s (paused while hovered
// or focused); an error stays until dismissed. One always-mounted polite live region announces
// them; an error toast carries role="alert" while it is shown. Keeps the toast(text, error) API.
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { CircleAlert, CircleCheck, X } from 'lucide-preact';
import { Icon } from './Icon';

export interface ToastItem {
  id: number;
  text: string;
  error: boolean;
}

export const TOAST_MAX = 3;
export const TOAST_MS = 4000;

let seq = 0;

/** State for the stack: push(text, error) and dismiss(id). */
export function useToasts() {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((text: string, error = false) => {
    setItems((xs) => {
      const next = [...xs, { id: ++seq, text, error }];
      // over the limit: drop the oldest success first, else the oldest toast
      while (next.length > TOAST_MAX) {
        const i = next.findIndex((t) => !t.error);
        next.splice(i >= 0 && i < next.length - 1 ? i : 0, 1);
      }
      return next;
    });
  }, []);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((t) => t.id !== id)), []);
  return { items, push, dismiss };
}

export function ToastStack({ items, onDismiss }: { items: ToastItem[]; onDismiss: (id: number) => void }) {
  return (
    <div class="toasts" aria-live="polite">
      {items.map((t) => (
        <Toast key={t.id} t={t} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function Toast({ t, onDismiss }: { t: ToastItem; onDismiss: (id: number) => void }) {
  const paused = useRef(false);
  const left = useRef(TOAST_MS);
  const started = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const start = () => {
    if (t.error || paused.current) return;
    started.current = Date.now();
    timer.current = window.setTimeout(() => onDismiss(t.id), left.current);
  };
  const pause = () => {
    if (t.error || paused.current) return;
    paused.current = true;
    window.clearTimeout(timer.current);
    left.current = Math.max(500, left.current - (Date.now() - started.current));
  };
  const resume = () => {
    if (t.error || !paused.current) return;
    paused.current = false;
    start();
  };
  useEffect(() => {
    start();
    return () => window.clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div
      class={`toast${t.error ? ' error' : ''}`}
      role={t.error ? 'alert' : undefined}
      onMouseEnter={pause}
      onMouseLeave={resume}
      onFocusIn={pause}
      onFocusOut={resume}
    >
      <span class="toast-status">
        <Icon icon={t.error ? CircleAlert : CircleCheck} />
        <span class="toast-label">{t.error ? 'Failed' : 'Done'}</span>
      </span>
      <span class="toast-text">{t.text}</span>
      <button class="icon-btn toast-close" aria-label="Dismiss" title="Dismiss" onClick={() => onDismiss(t.id)}>
        <Icon icon={X} />
      </button>
    </div>
  );
}
