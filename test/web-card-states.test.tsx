// @vitest-environment happy-dom
/** @jsxImportSource preact */
// Card state colours (M15 user request): amber = needs you (hand), blue = running (spinning loader,
// breathing), grey + faded = done (check), red = failed (alert). Each state has an icon, never
// colour alone; green stays the colour of actions.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render, cleanup } from '@testing-library/preact';
import { CardNote, cardRail, cardState } from '../web/src/Board';

afterEach(() => cleanup());

const WEB = path.join(import.meta.dirname, '..', 'web', 'src');
const css = fs.readFileSync(path.join(WEB, 'styles.css'), 'utf8');
const tokens = fs.readFileSync(path.join(WEB, 'tokens.css'), 'utf8');

describe('card states', () => {
  it('cardRail and cardState: error, needs you, done (faded), running, idle', () => {
    expect(cardRail({ needsYou: 'error', note: '', kind: '' })).toBe('rail-red');
    expect(cardRail({ needsYou: 'plan', note: 'Confirm plan', kind: 'wait' })).toBe('rail-amber');
    expect(cardRail({ note: '', kind: '', done: true })).toBe('rail-done done');
    expect(cardRail({ note: 'x', kind: 'live' })).toBe('');
    expect(cardState('rail-red', '')).toBe('error');
    expect(cardState('', 'live')).toBe('live');
    expect(cardState('rail-amber', 'wait')).toBe('needs');
    expect(cardState('rail-done done', '')).toBe('done');
    expect(cardState('', '')).toBe('');
  });

  it('each state renders its icon in the note; running spins', () => {
    const note = (o: Parameters<typeof CardNote>[0]) => {
      cleanup();
      const { container } = render(<CardNote {...o} />);
      return container.querySelector('.card-note') as HTMLElement | null;
    };
    const live = note({ text: 'Editing src/a.ts', kind: 'live' })!;
    expect(live.className).toContain('state-live');
    expect(live.querySelector('svg.spin')).toBeTruthy();
    expect(live.textContent).toBe('Running · Editing src/a.ts');
    expect(live.querySelector('.live-dot')).toBeNull(); // the green dot is gone
    const needs = note({ text: 'Confirm plan', kind: 'wait', rail: 'rail-amber' })!;
    expect(needs.className).toContain('state-needs');
    expect(needs.querySelector('svg')).toBeTruthy();
    const done = note({ text: '', kind: '', rail: 'rail-done done' })!;
    expect(done.className).toContain('state-done');
    expect(done.textContent).toBe('Done');
    expect(done.querySelector('svg')).toBeTruthy();
    const err = note({ text: 'Fix: error', kind: '', rail: 'rail-red' })!;
    expect(err.className).toContain('state-error');
    expect(err.querySelector('svg')).toBeTruthy();
    const idle = note({ text: 'Queued #2', kind: '' })!;
    expect(idle.className).toBe('card-note');
    expect(idle.querySelector('svg')).toBeNull();
  });

  it('styles: blue running class with the run-tint heartbeat, faded done cards, state tokens in every theme', () => {
    expect(css).toMatch(/\.card\.live \{ border-left-color: var\(--state-run-rail\); animation: sb-heartbeat/);
    expect(css).toMatch(/50% \{ background: var\(--state-run-tint\); border-color: var\(--state-run-rail\); opacity: 0\.72; \}/);
    expect(css).toMatch(/\.card\.done \{ opacity: 0\.7;/);
    expect(css).toMatch(/\.card\.done:hover, \.card\.done:focus-within, \.card\.done:focus-visible, \.card\.done\.selected \{ opacity: 1; \}/);
    expect(css).toMatch(/\.tab-dot\.live \{ background: var\(--state-run-rail\)/);
    expect(css).toMatch(/\.slot\.on \{ background: var\(--state-run-rail\); \}/);
    expect(css).not.toMatch(/\.card\.rail-green/);
    for (const t of ['--state-needs-rail', '--state-run-rail', '--state-run-tint', '--state-done-rail', '--state-error-bg']) {
      expect(tokens.split(t).length - 1).toBe(3); // light, dark, and the system-dark block
    }
  });
});
