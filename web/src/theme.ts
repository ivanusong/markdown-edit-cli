import { getThemeField, setThemeField, type ThemePreference } from './preferences.ts';

export type ThemeMode = 'light' | 'dark';
/** Saved user choice; 'auto' follows the browser/system prefers-color-scheme. */
export type { ThemePreference };

const THEME_COLORS: Record<ThemeMode, string> = {
  light: '#ffffff',
  dark: '#191919',
};

function getSystemTheme(): ThemeMode {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function getSavedPreference(): ThemePreference | null {
  return getThemeField();
}

export function getInitialPreference(): ThemePreference {
  return getSavedPreference() ?? 'auto';
}

export function resolveTheme(preference: ThemePreference): ThemeMode {
  return preference === 'auto' ? getSystemTheme() : preference;
}

export function applyTheme(theme: ThemeMode): void {
  document.documentElement.dataset.theme = theme;
  const themeColorMeta = document.getElementById('wedit-theme-color');
  if (themeColorMeta) {
    themeColorMeta.setAttribute('content', THEME_COLORS[theme]);
  }
}

export function saveThemePreference(preference: ThemePreference): void {
  setThemeField(preference);
}

export function watchSystemTheme(onChange: (theme: ThemeMode) => void): () => void {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const listener = (event: MediaQueryListEvent) => {
    // Explicit light/dark choices pin the theme; only auto (or unset) follows the system.
    const saved = getSavedPreference();
    if (saved === 'light' || saved === 'dark') return;
    onChange(event.matches ? 'dark' : 'light');
  };
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}
