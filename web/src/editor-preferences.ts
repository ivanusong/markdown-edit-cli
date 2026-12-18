import type { FileConfig } from './api.ts';
import { isMarkdown } from './languages.ts';

export function shouldAutoSave(mode: FileConfig['auto_save'], filename: string): boolean {
  return mode === 'all' || ((mode ?? 'md') === 'md' && isMarkdown(filename));
}

const WRAP_STORAGE_KEY = 'wedit-source-wrap';

export function isTouchDevice(): boolean {
  return window.matchMedia('(pointer: coarse), (hover: none)').matches;
}

export function loadWrapPreference(): boolean {
  try {
    const saved = localStorage.getItem(WRAP_STORAGE_KEY);
    if (saved === 'true' || saved === 'false') return saved === 'true';
  } catch {
    // Use the device default when storage is unavailable.
  }
  return isTouchDevice();
}

export function saveWrapPreference(enabled: boolean): void {
  try {
    localStorage.setItem(WRAP_STORAGE_KEY, String(enabled));
  } catch {
    // Ignore storage errors in restricted environments
  }
}
