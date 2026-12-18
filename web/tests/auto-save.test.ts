import { expect, test } from 'bun:test';
import { shouldAutoSave } from '../src/editor-preferences.ts';

test('autosave defaults to Markdown and follows the file type, independent of editor view', () => {
  for (const file of ['README.MD', 'compose.yaml', 'main.js', 'unknown']) {
    expect(shouldAutoSave(undefined, file)).toBe(file === 'README.MD');
    expect(shouldAutoSave('off', file)).toBe(false);
    expect(shouldAutoSave('all', file)).toBe(true);
    expect(shouldAutoSave('md', file)).toBe(file === 'README.MD');
  }
});
