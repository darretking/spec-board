// Skeleton blocks for a first load: nothing for the first 300 ms (fast loads never flash), then
// pulsing blocks (static under reduced motion). No live-region role.
import { useEffect, useState } from 'preact/hooks';

export const SKELETON_DELAY_MS = 300;

export function Skeleton({ lines = 3, label = 'Loading…', variant = 'lines' }: { lines?: number; label?: string; variant?: 'lines' | 'board' | 'cards' }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setShow(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <div class={`skeleton skeleton-${variant}`} aria-busy="true">
      <span class="sr-only">{label}</span>
      {show &&
        (variant === 'board' ? (
          <div class="skeleton-board" aria-hidden="true">
            {Array.from({ length: 3 }, (_, r) => (
              <div class="skeleton-row" key={r}>
                <div class="sk sk-lane" />
                {Array.from({ length: 6 }, (_, c) => (
                  <div class="sk-cell" key={c}>
                    {(r + c) % 3 !== 2 && <div class="sk sk-card" />}
                  </div>
                ))}
              </div>
            ))}
          </div>
        ) : (
          <div class="skeleton-lines" aria-hidden="true">
            {Array.from({ length: lines }, (_, i) => (
              <div key={i} class="sk sk-line" style={{ width: `${[92, 76, 84, 60, 70][i % 5]}%` }} />
            ))}
          </div>
        ))}
    </div>
  );
}
