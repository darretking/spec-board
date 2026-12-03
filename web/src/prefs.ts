// Client-only appearance preferences (theme, density, side rail). Stored in localStorage when it
// is available; every access is wrapped because storage can throw (private mode, blocked site data).

export type ThemePref = 'system' | 'light' | 'dark';
export type DensityPref = 'comfortable' | 'compact';
export type RailPref = 'auto' | 'expanded' | 'collapsed';

export const THEME_KEY = 'sb.theme';
export const DENSITY_KEY = 'sb.density';
export const RAIL_KEY = 'sb.rail';

export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: the choice lasts for this page only */
  }
}

export function getTheme(): ThemePref {
  const v = readPref(THEME_KEY);
  return v === 'light' || v === 'dark' ? v : 'system';
}

export function getDensity(): DensityPref {
  return readPref(DENSITY_KEY) === 'compact' ? 'compact' : 'comfortable';
}

export function getRail(): RailPref {
  const v = readPref(RAIL_KEY);
  return v === 'expanded' || v === 'collapsed' ? v : 'auto';
}

/** Set the theme attribute on <html> ("system" removes it so prefers-color-scheme decides). */
export function applyTheme(t: ThemePref, root: HTMLElement = document.documentElement): void {
  if (t === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', t);
}

export function applyDensity(d: DensityPref, root: HTMLElement = document.documentElement): void {
  root.setAttribute('data-density', d);
}

export function setTheme(t: ThemePref): void {
  writePref(THEME_KEY, t);
  applyTheme(t);
}

export function setDensity(d: DensityPref): void {
  writePref(DENSITY_KEY, d);
  applyDensity(d);
}

/** Called in main.tsx before the first render. */
export function initPrefs(): void {
  applyTheme(getTheme());
  applyDensity(getDensity());
}
