import type { FileConfig } from './api.ts';
import { isMarkdown } from './languages.ts';
import { getWrapField, setWrapField } from './preferences.ts';

export function shouldAutoSave(mode: FileConfig['auto_save'], filename: string): boolean {
  return mode === 'all' || ((mode ?? 'md') === 'md' && isMarkdown(filename));
}

export function isTouchDevice(): boolean {
  try {
    return window.matchMedia('(pointer: coarse), (hover: none)').matches;
  } catch {
    return false;
  }
}

export function loadWrapPreference(): boolean {
  const saved = getWrapField();
  if (saved !== null) return saved;
  return isTouchDevice();
}

export function saveWrapPreference(enabled: boolean): void {
  setWrapField(enabled);
}
