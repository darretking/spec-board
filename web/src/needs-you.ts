// Needs-you signals (brief §5): tab title count, favicon badge, browser notifications.

let baseIcon: HTMLImageElement | null = null;

function drawFavicon(count: number): string {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d');
  if (!g) return 'data:,';
  // Logo: Smoky Black rounded square with a Merin's Fire square.
  g.fillStyle = '#100C08';
  roundRect(g, 4, 4, 56, 56, 12);
  g.fill();
  g.fillStyle = '#FF9408';
  roundRect(g, 22, 22, 20, 20, 4);
  g.fill();
  if (count > 0) {
    g.fillStyle = '#CA3F16';
    g.beginPath();
    g.arc(46, 18, 17, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#FFFFFF';
    g.font = 'bold 22px Inter, system-ui, sans-serif';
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
};

export function notify(entityId: string, title: string, reason: string, detail: string, onClick: () => void): void {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  const n = new Notification(`${entityId} ${REASON_TEXT[reason] ?? 'needs you'}`, {
    body: [title, detail].filter(Boolean).join(' — '),
    tag: `${entityId}:${reason}`,
  });
  n.onclick = () => {
    window.focus();
    onClick();
    n.close();
  };
}
