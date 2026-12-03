// In-app confirm dialog (replaces window.confirm / window.prompt). Accessible: role alertdialog,
// labelled and described, focus moves into it and is trapped there, Escape cancels, Enter confirms
// (unless the Cancel button has focus), focus returns where it was. Destructive actions use the
// Bacchic Burgundy danger style. The message is untrusted-safe: rendered as text, never HTML.
import { render } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { TriangleAlert } from 'lucide-preact';
import { Icon } from './Icon';

export interface ConfirmOptions {
  title: string;
  /** plain text; line breaks are kept */
  message?: string;
  /** an optional list shown under the message (e.g. subtasks, files) — rendered as text */
  items?: string[];
  confirmLabel?: string;
  /** null: an information dialog with a single button (replaces window.alert) */
  cancelLabel?: string | null;
  /** destructive action: the confirm button uses the danger (burgundy) style */
  destructive?: boolean;
  /** M13: an option the user can tick (e.g. "Also delete the folder"); see askConfirmChoice */
  checkbox?: { label: string; checked: boolean; disabled?: boolean; hint?: string };
}

let seq = 0;

/** paths, IDs and branch names: the only parts of a dialog set in mono */
const MONO_TOKEN = /[A-Za-z]:[\\/][^\s,;()]*[^\s,;().:]|(?<=^|\s)\/[^\s,;()]*[^\s,;().:]|\b(?:REQ|TASK|PROP|OUT)-[0-9A-Za-z]+\b|\b(?:specboard|spec)\/[^\s,;()]*[^\s,;().:]/g;

/** Text with its path / ID / branch tokens wrapped in mono spans (still text, never HTML). */
export function withMono(text: string): preact.ComponentChildren {
  const out: preact.ComponentChildren[] = [];
  let last = 0;
  for (const m of text.matchAll(MONO_TOKEN)) {
    const i = m.index ?? 0;
    if (i > last) out.push(text.slice(last, i));
    out.push(
      <span class="mono" key={i}>
        {m[0]}
      </span>,
    );
    last = i + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function ConfirmDialog({
  title,
  message,
  items,
  confirmLabel = 'OK',
  cancelLabel = 'Cancel',
  destructive = false,
  checkbox,
  onResult,
}: ConfirmOptions & { onResult: (ok: boolean, checked: boolean) => void }) {
  const [checked, setChecked] = useState(checkbox?.checked ?? false);
  const result = (ok: boolean) => onResult(ok, checked);
  const ref = useRef<HTMLDivElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const id = useRef(`confirm-${++seq}`).current;
  useLayoutEffect(() => {
    // destructive: focus starts on Cancel (Enter then cancels); otherwise on the action
    (destructive && cancelRef.current ? cancelRef.current : okRef.current)?.focus();
  }, []);
  // acknowledgement dialogs (no Cancel) close with "Close" rather than "OK"
  const okText = cancelLabel === null && confirmLabel === 'OK' ? 'Close' : confirmLabel;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      result(false);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      result(document.activeElement !== cancelRef.current);
      return;
    }
    if (e.key === 'Tab') {
      // focus trap: cycle between the dialog's focusable elements
      const els = [...(ref.current?.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])') ?? [])].filter((x) => !x.hasAttribute('disabled'));
      if (!els.length) return;
      // focus moves only between the dialog's own controls (wrapping at both ends)
      e.preventDefault();
      const i = els.indexOf(document.activeElement as HTMLElement);
      const next = i < 0 ? (e.shiftKey ? els.length - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + els.length) % els.length;
      els[next]!.focus();
    }
  };
  return (
    <div class="backdrop confirm-backdrop" onMouseDown={(e) => e.target === e.currentTarget && result(false)}>
      <div
        class="dialog confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={message || items?.length ? `${id}-msg` : undefined}
        ref={ref}
        onKeyDown={onKeyDown}
      >
        <h2 class="dialog-title">
          {destructive && <Icon icon={TriangleAlert} class="dialog-icon" />}
          <span id={`${id}-title`}>{title}</span>
        </h2>
        {(message || items?.length) && (
          <div id={`${id}-msg`} class="confirm-message">
            {message && <p class="confirm-text">{withMono(message)}</p>}
            {items && items.length > 0 && (
              <ul class="confirm-items">
                {items.map((x, i) => (
                  <li key={i}>{withMono(x)}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {checkbox && (
          <label class="toggle confirm-check">
            <input type="checkbox" checked={checked} disabled={checkbox.disabled} onChange={(e) => setChecked((e.target as HTMLInputElement).checked)} /> <span>{withMono(checkbox.label)}</span>
            {checkbox.hint && <span class="hint"> {checkbox.hint}</span>}
          </label>
        )}
        <div class="dialog-actions">
          {cancelLabel !== null && (
            <button ref={cancelRef} type="button" class="btn big" onClick={() => result(false)}>
              {cancelLabel}
            </button>
          )}
          <button ref={okRef} type="button" class={`btn big ${destructive ? 'danger destructive' : 'primary'}`} onClick={() => result(true)}>
            {okText}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Ask the user to confirm; resolves true on confirm, false on cancel/Escape/backdrop. Mounts its
 * own dialog (works from any component, no provider needed) and restores focus when it closes.
 */
export function askConfirm(opts: ConfirmOptions): Promise<boolean> {
  return askConfirmChoice(opts).then((r) => r.ok);
}

/** askConfirm with the state of the dialog's checkbox (M13: "Also delete the folder"). */
export function askConfirmChoice(opts: ConfirmOptions): Promise<{ ok: boolean; checked: boolean }> {
  return new Promise((resolve) => {
    const prev = document.activeElement as HTMLElement | null;
    const host = document.createElement('div');
    host.setAttribute('data-confirm-host', '');
    document.body.appendChild(host);
    let done = false;
    const finish = (ok: boolean, checked: boolean) => {
      if (done) return;
      done = true;
      render(null, host);
      host.remove();
      try {
        prev?.focus?.();
      } catch {
        /* element gone */
      }
      resolve({ ok, checked });
    };
    render(<ConfirmDialog {...opts} onResult={finish} />, host);
  });
}
