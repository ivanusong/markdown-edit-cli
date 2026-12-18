import { expect, test } from 'bun:test';
import { contentHash } from '../src/sha256.ts';

test('LAN HTTP and Web Crypto hash the same raw UTF-8 bytes', async () => {
  const bytes = new TextEncoder().encode('\uFEFF中文\r\n😀');
  const expected = await contentHash(bytes);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
    expect(await contentHash(bytes)).toBe(expected);
  } finally {
    Object.defineProperty(globalThis, 'crypto', original);
  }
});
