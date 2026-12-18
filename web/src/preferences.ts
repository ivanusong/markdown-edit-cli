export type ThemePreference = 'light' | 'dark' | 'auto';

export type Typography = {
  font_size?: number;
  line_height?: number;
  content_width?: number;
  text_align?: 'left' | 'justify';
};

type AppearanceState = Typography & {
  theme?: ThemePreference;
  wrap?: boolean;
};

const legacyTheme = 'wedit-theme';
const legacyWrap = 'wedit-source-wrap';
let fallback: AppearanceState | undefined;

function sanitize(input: AppearanceState | null): AppearanceState {
  if (!input || typeof input !== 'object') return {};
  const state: AppearanceState = {};
  if (input.theme === 'light' || input.theme === 'dark' || input.theme === 'auto') state.theme = input.theme;
  if (typeof input.wrap === 'boolean') state.wrap = input.wrap;
  for (const key of ['font_size', 'line_height', 'content_width'] as const) {
    const value = input[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) state[key] = value;
  }
  if (input.text_align === 'left' || input.text_align === 'justify') state.text_align = input.text_align;
  return state;
}

function cookieValue() {
  return document.cookie.match(/(?:^|;\s*)wedit_appearance=([^;]*)/)?.[1];
}

function write(state: AppearanceState) {
  fallback = state;
  try {
    const encoded = encodeURIComponent(JSON.stringify(state));
    document.cookie = `wedit_appearance=${encoded}; Path=/; Max-Age=31536000; SameSite=Lax`;
    // Browsers can silently ignore cookie writes.
    if (cookieValue() === encoded) fallback = undefined;
  } catch { /* Keep this page's preferences in memory. */ }
}

function read(): AppearanceState {
  if (fallback) return fallback;
  let state: AppearanceState = {};
  try {
    const raw = cookieValue();
    if (raw !== undefined) state = sanitize(JSON.parse(decodeURIComponent(raw)));
  } catch { return {}; }

  // Different ports can have different legacy settings. Import only missing fields.
  try {
    const theme = localStorage.getItem(legacyTheme);
    const wrap = localStorage.getItem(legacyWrap);
    if (theme === null && wrap === null) return state;
    if (!state.theme && (theme === 'light' || theme === 'dark' || theme === 'auto')) state.theme = theme;
    if (state.wrap === undefined && (wrap === 'true' || wrap === 'false')) state.wrap = wrap === 'true';
    write(state);
    if (!fallback) {
      localStorage.removeItem(legacyTheme);
      localStorage.removeItem(legacyWrap);
    }
  } catch { /* Legacy storage may be disabled. */ }
  return state;
}

export const getThemeField = () => read().theme ?? null;
export const setThemeField = (theme: ThemePreference) => write({ ...read(), theme });
export const getWrapField = () => read().wrap ?? null;
export const setWrapField = (wrap: boolean) => write({ ...read(), wrap });

function typography({ theme: _theme, wrap: _wrap, ...layout }: AppearanceState): Typography {
  return layout;
}

export const readTypography = () => typography(read());
export const saveTypography = (patch: Typography) => write({ ...read(), ...typography(sanitize(patch)) });

export function resetTypography() {
  const { theme, wrap } = read();
  write({ theme, wrap });
}
