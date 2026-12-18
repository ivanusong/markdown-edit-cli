import { afterEach, expect, test } from 'bun:test';
import { loadWrapPreference, saveWrapPreference } from '../src/editor-preferences.ts';
import {
  readTypography,
  resetTypography,
  saveTypography,
} from '../src/preferences.ts';
import { getInitialPreference, getSavedPreference, saveThemePreference } from '../src/theme.ts';

interface CookieMock {
  cookie: string;
  _cookie: string;
  lastWrite?: string;
  _cookie?: string;
}

function installStorage(cookie = '', legacy: Record<string, string> = {}) {
  const values = new Map(Object.entries(legacy));
  const doc: CookieMock = {
    get cookie() {
      return this._cookie ?? '';
    },
    set cookie(input: string) {
      this.lastWrite = input;
      const pair = input.split(';')[0];
      const name = pair.slice(0, pair.indexOf('=')).trim();
      const value = pair.slice(pair.indexOf('=') + 1).trim();
      const existing = (this._cookie ?? '')
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part && !part.startsWith(`${name}=`));
      existing.push(`${name}=${value}`);
      this._cookie = existing.join('; ');
    },
    _cookie: cookie,
  };
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).localStorage = storage;
  return { doc, values };
}

function readCookieState(doc: CookieMock): Record<string, unknown> {
  const raw = doc.cookie.match(/(?:^|;\s*)wedit_appearance=([^;]*)/)?.[1] ?? '';
  return JSON.parse(decodeURIComponent(raw));
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).document;
  delete (globalThis as Record<string, unknown>).localStorage;
});

test('migrates legacy theme and wrap into one cookie and clears old keys', () => {
  const { doc, values } = installStorage('', {
    'wedit-theme': 'dark',
    'wedit-source-wrap': 'true',
  });

  expect(getSavedPreference()).toBe('dark');
  expect(loadWrapPreference()).toBe(true);
  expect(readCookieState(doc)).toEqual({ theme: 'dark', wrap: true });
  expect(values.has('wedit-theme')).toBe(false);
  expect(values.has('wedit-source-wrap')).toBe(false);
  expect(doc.lastWrite).toContain('Path=/');
  expect(doc.lastWrite).toContain('Max-Age=31536000');
  expect(doc.lastWrite).not.toContain('Domain=');
});

test('cookie wins over stale localStorage values', () => {
  const { doc } = installStorage('', {
    'wedit-theme': 'light',
    'wedit-source-wrap': 'false',
  });
  saveThemePreference('dark');
  saveWrapPreference(true);

  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (key: string) => (key === 'wedit-theme' ? 'light' : 'false'),
    setItem: () => {},
    removeItem: () => {},
  };

  expect(getSavedPreference()).toBe('dark');
  expect(getInitialPreference()).toBe('dark');
  expect(loadWrapPreference()).toBe(true);
  expect(readCookieState(doc)).toEqual({ theme: 'dark', wrap: true });
});

test('typography patches merge by field and preserve theme/wrap', () => {
  const { doc } = installStorage();
  saveThemePreference('auto');
  saveWrapPreference(false);
  saveTypography({ font_size: 18, line_height: 1.8 });
  saveTypography({ text_align: 'justify' });
  saveTypography({ content_width: 820 });

  expect(readTypography()).toEqual({
    font_size: 18,
    line_height: 1.8,
    content_width: 820,
    text_align: 'justify',
  });
  expect(getSavedPreference()).toBe('auto');
  expect(loadWrapPreference()).toBe(false);

  resetTypography();
  expect(readTypography()).toEqual({});
  expect(getSavedPreference()).toBe('auto');
  expect(loadWrapPreference()).toBe(false);
  expect(readCookieState(doc)).toEqual({ theme: 'auto', wrap: false });
});

test('drops invalid stored and patched values', () => {
  const bad = encodeURIComponent(
    JSON.stringify({
      theme: 'neon',
      wrap: 'true',
      font_size: -1,
      line_height: 'big',
      content_width: 0,
      text_align: 'center',
    }),
  );
  const { doc } = installStorage(`wedit_appearance=${bad}`);
  expect(getSavedPreference()).toBeNull();
  expect(readTypography()).toEqual({});
  expect(getInitialPreference()).toBe('auto');

  saveTypography({
    font_size: 18,
    line_height: Number.NaN,
    content_width: -5,
    text_align: 'justify',
  });
  expect(readTypography()).toEqual({ font_size: 18, text_align: 'justify' });
  expect(readCookieState(doc)).toEqual({ font_size: 18, text_align: 'justify' });

  saveTypography({ font_size: 0, line_height: Infinity });
  expect(readTypography()).toEqual({ font_size: 18, text_align: 'justify' });
});

test('malformed cookie is ignored without resurrecting legacy storage', () => {
  const { doc } = installStorage('wedit_appearance=%7Bbroken', {
    'wedit-theme': 'dark',
  });
  expect(getSavedPreference()).toBeNull();
  expect(doc.cookie).toContain('wedit_appearance=%7Bbroken');
});

test('legacy values fill only missing fields across ports', () => {
  const raw = encodeURIComponent(JSON.stringify({ theme: 'auto', font_size: 19 }));
  const { doc } = installStorage(`wedit_appearance=${raw}`, {
    'wedit-theme': 'dark', 'wedit-source-wrap': 'false',
  });
  expect(loadWrapPreference()).toBe(false);
  expect(readCookieState(doc)).toEqual({ theme: 'auto', wrap: false, font_size: 19 });
});

test('silently blocked cookies leave legacy values intact', async () => {
  const { doc, values } = installStorage('', { 'wedit-theme': 'dark' });
  Object.defineProperty(doc, 'cookie', { get: () => '', set: () => {} });
  const prefs = await import('../src/preferences.ts?blocked');
  expect(prefs.getThemeField()).toBe('dark');
  prefs.setThemeField('light');
  expect(prefs.getThemeField()).toBe('light');
  expect(values.get('wedit-theme')).toBe('dark');
});

test('works in memory when storage is unavailable', () => {
  delete (globalThis as Record<string, unknown>).document;
  delete (globalThis as Record<string, unknown>).localStorage;

  saveThemePreference('dark');
  saveWrapPreference(true);
  saveTypography({ font_size: 20, line_height: 1.7 });
  expect(getSavedPreference()).toBe('dark');
  expect(loadWrapPreference()).toBe(true);
  expect(readTypography()).toEqual({ font_size: 20, line_height: 1.7 });

  resetTypography();
  expect(readTypography()).toEqual({});
  expect(getSavedPreference()).toBe('dark');
  expect(loadWrapPreference()).toBe(true);

});
