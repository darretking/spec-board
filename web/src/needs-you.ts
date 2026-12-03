// Needs-you signals (brief §5): tab title count, favicon badge, browser notifications.

let baseIcon: HTMLImageElement | null = null;

function drawFavicon(count: number): string {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d');
  if (!g) return 'data:,';
  // Logo: the mark's rounded square with its inner square; colours come from tokens.css.
  const css = getComputedStyle(document.documentElement);
  const tok = (name: string) => css.getPropertyValue(name).trim() || 'currentColor';
  g.fillStyle = tok('--favicon-mark');
  roundRect(g, 4, 4, 56, 56, 12);
  g.fill();
  g.fillStyle = tok('--favicon-accent');
  roundRect(g, 22, 22, 20, 20, 4);
  g.fill();
  if (count > 0) {
    g.fillStyle = tok('--favicon-badge');
    g.beginPath();
    g.arc(46, 18, 17, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = tok('--favicon-badge-text');
    g.font = "600 22px 'IBM Plex Sans', system-ui, sans-serif";
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(count > 9 ? '9+' : String(count), 46, 19);
  }
  void baseIcon;
  return c.toDataURL('image/png');
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

let lastCount = -1;
export function setNeedsYouCount(count: number, title = 'Specboard'): void {
  document.title = count > 0 ? `(${count}) ${title}` : title;
  if (count === lastCount) return;
  lastCount = count;
  const link = document.getElementById('favicon') as HTMLLinkElement | null;
  if (link) link.href = drawFavicon(count);
}

const PERMISSION_KEY = 'sb.notify.asked';

/** Ask for notification permission once, from a user gesture. */
export function maybeAskNotificationPermission(): void {
  if (!('Notification' in window) || Notification.permission !== 'default') return;
  try {
    if (localStorage.getItem(PERMISSION_KEY)) return;
    localStorage.setItem(PERMISSION_KEY, '1');
  } catch {
    /* storage blocked: still ask */
  }
  void Notification.requestPermission();
}

const REASON_TEXT: Record<string, string> = {
  plan: 'has a plan for you to confirm',
  question: 'has a question for you',
  proposal: 'has a spec proposal for you',
  approve: 'needs your approval',
  review: 'finished work for your review',
  error: 'hit an error',
  verify: 'failed verification',
};

/** M14 (§14): short labels of needs-you reasons. */
export const REASON_LABEL: Record<string, string> = {
  plan: 'Plan to confirm',
  question: 'Question',
  proposal: 'Spec proposal',
  approve: 'Approval',
  review: 'Review',
  error: 'Error',
  verify: 'Verification failed',
};

export function notify(entityId: string, title: string, reason: string, detail: string, onClick: () => void): void {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  const t = notificationText(entityId, title, reason, detail);
  const n = new Notification(t.title, { body: t.body, tag: `${entityId}:${reason}` });
  n.onclick = () => {
    window.focus();
    onClick();
    n.close();
  };
}

// ------------------------------------------------------------------ M6 (A3): pure helpers (component-tested)

/** The notification text for a flag: it names the card and why it needs you (brief §5). */
export function notificationText(entityId: string, title: string, reason: string, detail: string): { title: string; body: string } {
  return { title: `${entityId} ${REASON_TEXT[reason] ?? 'needs you'}`, body: [title, detail].filter(Boolean).join(' — ') };
}

/** `J` = next card that needs you (oldest flag first), Shift+J = next project with flags. */
export function needsYouKeyAction(e: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'> & { target?: EventTarget | null }): 'next' | 'next_project' | null {
  if (e.key !== 'j' && e.key !== 'J') return null;
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const el = (e.target ?? null) as HTMLElement | null;
  const tag = el?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return null;
  // menus (the project switcher's type-to-select) and dialogs own their keys
  if (typeof el?.closest === 'function' && el.closest('[role="menu"], [role="dialog"], [role="alertdialog"]')) return null;
  return e.shiftKey ? 'next_project' : 'next';
}

/** The oldest open flag (flags come ordered by raised time; this re-sorts defensively). */
export function oldestFlag<T extends { raisedAt: string }>(flags: readonly T[]): T | undefined {
  return [...flags].sort((a, b) => (a.raisedAt < b.raisedAt ? -1 : a.raisedAt > b.raisedAt ? 1 : 0))[0];
}

/** Shift+J: the next project after `current` (in list order, wrapping) that has flags. */
export function nextProjectWithFlags(projects: readonly { id: string; needsYou: number }[], current: string | null): string | null {
  if (!projects.length) return null;
  const i = Math.max(-1, projects.findIndex((p) => p.id === current));
  for (let k = 1; k <= projects.length; k++) {
    const p = projects[(i + k) % projects.length]!;
    if (p.id !== current && p.needsYou > 0) return p.id;
  }
  return null;
}
