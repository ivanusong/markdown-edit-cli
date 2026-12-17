export type ThemeMode = 'light' | 'dark';

const STORAGE_KEY = 'wedit-theme';

const THEME_COLORS: Record<ThemeMode, string> = {
  light: '#ffffff',
  dark: '#191919',
};

function getSystemTheme(): ThemeMode {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function getSavedTheme(): ThemeMode | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === 'light' || saved === 'dark' ? saved : null;
  } catch {
    return null;
  }
}

export function getInitialTheme(): ThemeMode {
  return getSavedTheme() ?? getSystemTheme();
}

export function applyTheme(theme: ThemeMode): void {
  document.documentElement.dataset.theme = theme;
  const themeColorMeta = document.getElementById('wedit-theme-color');
  if (themeColorMeta) {
    themeColorMeta.setAttribute('content', THEME_COLORS[theme]);
  }
}

export function saveThemePreference(theme: ThemeMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors in restricted environments
  }
}

export function watchSystemTheme(onChange: (theme: ThemeMode) => void): () => void {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const listener = (event: MediaQueryListEvent) => {
    if (getSavedTheme() !== null) return;
    onChange(event.matches ? 'dark' : 'light');
  };
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}
