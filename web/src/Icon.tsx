// One helper for every Lucide icon: outline, strokeWidth 1.5 with absoluteStrokeWidth (crisp at
// every size), currentColor and aria-hidden (an icon never carries the accessible name).
import type { LucideIcon } from 'lucide-preact';
import { LoaderCircle } from 'lucide-preact';

export function Icon({ icon: I, size = 16, class: cls }: { icon: LucideIcon; size?: 14 | 16 | 20; class?: string }) {
  return <I size={size} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" focusable="false" class={`icon${cls ? ` ${cls}` : ''}`} />;
}

/** The 14px running spinner (static under reduced motion, see styles.css). */
export function Spinner({ size = 14 }: { size?: 14 | 16 }) {
  return <Icon icon={LoaderCircle} size={size} class="spin" />;
}

/**
 * A busy button's label: the idle and busy labels share one grid cell so the button keeps its
 * width; the one not shown is aria-hidden (and visibility: hidden), so the accessible name is
 * always the visible label.
 */
export function BusyLabel({ busy, label, busyLabel }: { busy: boolean; label: preact.ComponentChildren; busyLabel: string }) {
  return (
    <span class="busy-stack">
      <span class="busy-idle" aria-hidden={busy ? 'true' : undefined}>
        {label}
      </span>
      <span class="busy-now" aria-hidden={busy ? undefined : 'true'}>
        <Spinner />
        {busyLabel}
      </span>
    </span>
  );
}
