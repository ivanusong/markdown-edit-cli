import { afterEach, describe, expect, test } from 'bun:test';
import { copyText } from '../src/code-block-copy.ts';

const origWindow = globalThis.window;
const origNavigator = globalThis.navigator;
const origDocument = globalThis.document;

function mockEnv(opts: {
  secure: boolean;
  writeText?: (v: string) => Promise<void>;
  execResult?: boolean;
}) {
  const execCalls: string[] = [];
  const textareas: Array<{ value: string; style: { cssText: string }; removed: boolean }> = [];

  Object.defineProperty(globalThis, 'window', {
    value: { isSecureContext: opts.secure },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'navigator', {
    value: opts.writeText ? { clipboard: { writeText: opts.writeText } } : {},
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: {
      body: { appendChild: () => {} },
      createElement: () => {
        const el = {
          value: '',
          tabIndex: 0,
          style: { cssText: '' },
          removed: false,
          setAttribute: () => {},
          focus: () => {},
          select: () => {},
          setSelectionRange: () => {},
          remove() {
            this.removed = true;
          },
        };
        textareas.push(el);
        return el;
      },
      execCommand: (cmd: string) => {
        execCalls.push(cmd);
        return opts.execResult ?? true;
      },
    },
    configurable: true,
    writable: true,
  });

  return { execCalls, textareas };
}

afterEach(() => {
  Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true, writable: true });
});

describe('copyText', () => {
  test('uses navigator.clipboard.writeText in secure context', async () => {
    const written: string[] = [];
    const { execCalls } = mockEnv({ secure: true, writeText: async (v) => void written.push(v) });

    expect(await copyText('const x = 1;')).toBe(true);
    expect(written).toEqual(['const x = 1;']);
    expect(execCalls).toEqual([]);
  });

  test('falls back when writeText rejects asynchronously', async () => {
    const { execCalls, textareas } = mockEnv({
      secure: true,
      writeText: async () => Promise.reject(new Error('NotAllowedError')),
      execResult: true,
    });

    expect(await copyText('hello')).toBe(true);
    expect(execCalls).toEqual(['copy']);
    expect(textareas[0]?.value).toBe('hello');
    expect(textareas[0]?.removed).toBe(true);
  });

  test('runs fallback synchronously in HTTP context and preserves failure status', async () => {
    const { execCalls, textareas } = mockEnv({ secure: false, execResult: false });

    const pending = copyText('http-code');
    expect(execCalls).toEqual(['copy']);
    expect(textareas[0]?.style.cssText).toContain('font-size:16px');
    expect(textareas[0]?.removed).toBe(true);
    expect(await pending).toBe(false);
  });
});
