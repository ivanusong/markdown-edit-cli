export type ThemeMode = 'light' | 'dark';
/** Saved user choice; 'auto' follows the browser/system prefers-color-scheme. */
export type ThemePreference = ThemeMode | 'auto';

const STORAGE_KEY = 'wedit-theme';

const THEME_COLORS: Record<ThemeMode, string> = {
  light: '#ffffff',
  dark: '#191919',
};

function getSystemTheme(): ThemeMode {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function getSavedPreference(): ThemePreference | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === 'light' || saved === 'dark' || saved === 'auto' ? saved : null;
  } catch {
    return null;
  }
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
  try {
    localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // Ignore storage errors in restricted environments
  }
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