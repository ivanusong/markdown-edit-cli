import { describe, expect, test } from 'bun:test';
import { languages as languageData } from '@codemirror/language-data';
import { detectLanguage, isMarkdown, languages } from '../src/languages.ts';

describe('languages', () => {
  test('exports every CodeMirror language-data entry', () => {
    expect(languages).toBe(languageData);
    expect(languages.length).toBeGreaterThan(0);
    expect(languages.map((lang) => lang.name)).toEqual(languageData.map((lang) => lang.name));
  });

  test('all language descriptions can load', async () => {
    for (const lang of languages) {
      expect(await lang.load()).toBeTruthy();
    }
  });
});

describe('isMarkdown', () => {
  test.each([
    'README.md',
    'notes.markdown',
    'docs/index.mkd',
    'notes.mdown',
    'README.MD',
  ])('recognizes %s', (filename) => {
    expect(isMarkdown(filename)).toBe(true);
  });

  test.each(['draft.mdx', 'config.json', 'script.ts', 'notes.txt', 'README', 'makefile'])('rejects %s', (filename) => {
    expect(isMarkdown(filename)).toBe(false);
  });
});

describe('detectLanguage', () => {
  test('matches common languages and special extensions', () => {
    expect(detectLanguage('README.md')?.name).toBe('Markdown');
    expect(detectLanguage('draft.mdx')?.name).toBe('Markdown');
    expect(detectLanguage('index.js')?.name).toBe('JavaScript');
    expect(detectLanguage('docs/guide.mdown')?.name).toBe('Markdown');
    expect(detectLanguage('config.json')?.name).toBe('JSON');
    expect(detectLanguage('tsconfig.jsonc')?.name).toBe('JSON');
    expect(detectLanguage('settings.JSONC')?.name).toBe('JSON');
    expect(detectLanguage('~/.config/fish/config.fish')?.name).toBe('Shell');
    expect(detectLanguage('deploy.sh')?.name).toBe('Shell');
    expect(detectLanguage('app.ts')?.name).toBe('TypeScript');
    expect(detectLanguage('App.TS')?.name).toBe('TypeScript');
    expect(detectLanguage('settings.yaml')?.name).toBe('YAML');
    expect(detectLanguage('Dockerfile')?.name).toBe('Dockerfile');
  });

  test('returns null for unknown filenames', () => {
    expect(detectLanguage('unknown.zzz')).toBeNull();
    expect(detectLanguage('README')).toBeNull();
    expect(detectLanguage('')).toBeNull();
  });
});
