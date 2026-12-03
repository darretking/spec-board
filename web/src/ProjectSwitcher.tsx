// Project switcher (replaces the native project select): a button with the current project's
// name and base branch that opens a menu of projects, then the actions Add project…, Try the
// demo project (only while no demo exists) and Remove this project…. Same handlers as the old
// select. Keyboard: Enter/Space/ArrowDown/ArrowUp open, arrows/Home/End move, type-to-select,
// Enter/Space choose, Escape/Tab close; focus returns to the button.
import { useEffect, useRef, useState } from 'preact/hooks';
import { Check, ChevronsUpDown, FlaskConical, FolderPlus, Trash2 } from 'lucide-preact';
import type { ProjectSummary } from './api';
import { Icon } from './Icon';

export interface ProjectSwitcherProps {
  projects: ProjectSummary[];
  current: ProjectSummary | null;
  /** the current project's base branch (from the board snapshot), shown in mono */
  baseBranch?: string | null;
  hasDemo: boolean;
  demoBusy: boolean;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onDemo: () => void;
  onRemove: () => void;
}

type Item = { key: string; label: string; disabled?: boolean; run: () => void };

export function ProjectSwitcher({ projects, current, baseBranch, hasDemo, demoBusy, onSelect, onAdd, onDemo, onRemove }: ProjectSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  /** the menu is fixed-positioned under the button so the side menu's scroll box never clips it */
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const items: Item[] = [
    ...projects.map((p) => ({ key: `p:${p.id}`, label: p.name, run: () => onSelect(p.id) })),
    { key: 'add', label: 'Add project…', run: onAdd },
    ...(!hasDemo ? [{ key: 'demo', label: 'Try the demo project', disabled: demoBusy, run: onDemo }] : []),
    ...(current ? [{ key: 'remove', label: 'Remove this project…', run: onRemove }] : []),
  ];

  const measure = () => {
    const r = btnRef.current?.getBoundingClientRect();
    setPos(r && r.width ? { top: Math.round(r.bottom + 4), left: Math.round(r.left) } : null);
  };
  const openAt = (i: number) => {
    setActive(Math.max(0, Math.min(items.length - 1, i)));
    measure();
    setOpen(true);
  };
  const close = (focusButton = true) => {
    setOpen(false);
    if (focusButton) btnRef.current?.focus();
  };
  const choose = (i: number) => {
    const it = items[i];
    if (!it || it.disabled) return;
    close();
    it.run();
  };

  // focus follows the active item while open
  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]')[active]?.focus();
  }, [open, active]);

  // the menu is fixed: it follows the button when anything scrolls (capture) or the window resizes
  useEffect(() => {
    if (!open) return;
    const onMove = () => measure();
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // a click outside closes the menu (without stealing focus back)
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const currentIndex = Math.max(
    0,
    projects.findIndex((p) => p.id === current?.id),
  );

  const onButtonKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      openAt(currentIndex);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      openAt(items.length - 1);
    }
  };

  const onMenuKey = (e: KeyboardEvent) => {
    const n = items.length;
    // every key the menu handles stays in the menu (e.g. "j" for type-to-select must not reach
    // the window-level J / Shift+J needs-you shortcuts); Tab still moves on (and closes it)
    if (e.key !== 'Tab') e.stopPropagation();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (a + 1) % n);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (a - 1 + n) % n);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActive(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActive(n - 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Tab') {
      close(false);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      choose(active);
    } else if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // type-to-select: the next item starting with the typed character
      const ch = e.key.toLowerCase();
      for (let k = 1; k <= n; k++) {
        const i = (active + k) % n;
        if (items[i]!.label.toLowerCase().startsWith(ch)) {
          setActive(i);
          break;
        }
      }
    }
  };

  const name = current?.name ?? (projects.length ? 'Choose a project' : 'No project yet');
  const initial = (current?.name ?? '?').trim().charAt(0).toUpperCase() || '?';

  return (
    <div class="switcher" ref={wrapRef}>
      <span id="proj-label" class="sr-only">
        Project
      </span>
      <button
        ref={btnRef}
        type="button"
        class="switcher-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? 'project-menu' : undefined}
        aria-labelledby="proj-label proj-name"
        title={current ? `${current.name} — switch project` : 'Switch project'}
        onClick={() => (open ? close() : openAt(currentIndex))}
        onKeyDown={onButtonKey}
      >
        <span class="switcher-initial" aria-hidden="true">
          {initial}
        </span>
        <span class="switcher-text">
          <span id="proj-name" class="switcher-name">
            {name}
          </span>
          {baseBranch && <span class="switcher-branch mono">{baseBranch}</span>}
        </span>
        <Icon icon={ChevronsUpDown} class="switcher-chev" />
      </button>
      {open && (
        <div class="menu" role="menu" id="project-menu" aria-label="Projects" ref={menuRef} onKeyDown={onMenuKey} style={pos ? { position: 'fixed', top: `${pos.top}px`, left: `${pos.left}px` } : undefined}>
          {items.map((it, i) => {
            const proj = it.key.startsWith('p:') ? projects.find((p) => `p:${p.id}` === it.key) : undefined;
            const divider = it.key === 'add' && projects.length > 0;
            const row = proj ? (
              <button
                key={it.key}
                type="button"
                role="menuitemradio"
                aria-checked={proj.id === current?.id}
                tabIndex={i === active ? 0 : -1}
                class="menu-item"
                onClick={() => choose(i)}
                onMouseMove={() => i !== active && setActive(i)}
              >
                <span class="menu-check">{proj.id === current?.id && <Icon icon={Check} />}</span>
                <span class="menu-label">{proj.name}</span>
                {proj.demo && <span class="tag-demo">Demo</span>}
              </button>
            ) : (
              <button
                key={it.key}
                type="button"
                role="menuitem"
                aria-disabled={it.disabled ? 'true' : undefined}
                tabIndex={i === active ? 0 : -1}
                class={`menu-item${it.key === 'remove' ? ' danger' : ''}`}
                onClick={() => choose(i)}
                onMouseMove={() => i !== active && setActive(i)}
              >
                <span class="menu-check">
                  <Icon icon={it.key === 'add' ? FolderPlus : it.key === 'demo' ? FlaskConical : Trash2} />
                </span>
                <span class="menu-label">{it.label}</span>
              </button>
            );
            return divider ? [<div key="sep" class="menu-sep" role="separator" />, row] : row;
          })}
        </div>
      )}
    </div>
  );
}
