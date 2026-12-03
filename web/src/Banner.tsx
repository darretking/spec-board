// Inline banner for conditions not tied to one click (repo read-only, stale base, branch not in
// this checkout, imported demo, server connection). Always an icon plus a text label: never
// colour alone. The caller decides the role (existing banners keep theirs).
import type { ComponentChildren } from 'preact';
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-preact';
import { Icon } from './Icon';

export type BannerTone = 'info' | 'warning' | 'error' | 'success';

const TONE_ICON = { info: Info, warning: TriangleAlert, error: CircleAlert, success: CircleCheck } as const;

export function Banner({
  tone,
  label,
  children,
  actions,
  role,
  class: cls,
  title,
}: {
  tone: BannerTone;
  /** short text label shown first (e.g. "Read-only") */
  label?: string;
  /** one line of explanation */
  children?: ComponentChildren;
  /** at most two actions */
  actions?: ComponentChildren;
  role?: 'status' | 'alert' | 'note';
  class?: string;
  title?: string;
}) {
  return (
    <div class={`banner sb-banner tone-${tone}${cls ? ` ${cls}` : ''}`} role={role} title={title}>
      <Icon icon={TONE_ICON[tone]} />
      <div class="banner-body">
        {label && <strong class="banner-label">{label}</strong>}
        {children !== undefined && children !== null && children !== false && <span class="banner-text">{children}</span>}
      </div>
      {actions && <div class="banner-actions">{actions}</div>}
    </div>
  );
}
