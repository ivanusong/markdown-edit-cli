import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { difference, prepareSaveBody } from '../src/delta-save.ts';
import { contentHash as sha256Hex } from '../src/sha256.ts';
import { saveFile } from '../src/api.ts';

type BytePatch = ReturnType<typeof difference>;
const encode = (text: string) => new TextEncoder().encode(text);
const computeUtf8Patch = (base: string, target: string) =>
  base === target ? null : difference(encode(base), encode(target));

function applyPatch(base: string, patch: BytePatch): string {
  const baseBytes = encode(base)!;
  const insertBytes = encode(patch.insert)!;
  const result = new Uint8Array(baseBytes.length - patch.delete + insertBytes.length);
  result.set(baseBytes.subarray(0, patch.start), 0);
  result.set(insertBytes, patch.start);
  result.set(baseBytes.subarray(patch.start + patch.delete), patch.start + insertBytes.length);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(result);
}

function assertUtf8Boundary(bytes: Uint8Array, offset: number) {
  expect(offset).toBeGreaterThanOrEqual(0);
  expect(offset).toBeLessThanOrEqual(bytes.length);
  if (offset > 0 && offset < bytes.length) {
    expect(bytes[offset] & 0xc0).not.toBe(0x80);
  }
  if (offset > 0) {
    expect(bytes[offset - 1] & 0xc0).not.toBe(0xc0);
  }
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  'a', 'Z', '0', ' ', '\n', '\r\n', 'é', 'e\u0301', '中', '文', '😀', '🚀', '\uFEFF', '\0', '💀', '😂', '👨‍👩‍👧‍👦',
];

function randomText(rand: () => number, maxCodePoints: number): string {
  const count = Math.floor(rand() * (maxCodePoints + 1));
  let value = '';
  for (let i = 0; i < count; i++) {
    value += PIECES[Math.floor(rand() * PIECES.length)];
  }
  return value;
}

function mutateText(base: string, rand: () => number): string {
  const points = Array.from(base);
  const operations = 1 + Math.floor(rand() * 3);
  for (let i = 0; i < operations; i++) {
    const index = Math.floor(rand() * (points.length + 1));
    const kind = Math.floor(rand() * 3);
    const insertion = randomText(rand, 4);
    if (kind === 0) points.splice(index, 0, ...Array.from(insertion));
    else if (kind === 1) points.splice(index, 1 + Math.floor(rand() * 3));
    else points.splice(index, Math.floor(rand() * 2), ...Array.from(insertion));
  }
  return points.join('');
}

function restoreProperty(key: string, descriptor: PropertyDescriptor | undefined) {
  if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  else delete (globalThis as Record<string, unknown>)[key];
}

describe('UTF-8 patch encoding', () => {
  test('round-trips random Unicode edits without splitting byte boundaries', () => {
    const rand = mulberry32(0x5eed1234);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (let i = 0; i < 5000; i++) {
      const base = randomText(rand, 40);
      const target = i % 7 === 0 ? base : mutateText(base, rand);
      const patch = computeUtf8Patch(base, target);
      if (base === target) {
        expect(patch).toBeNull();
        continue;
      }
      expect(patch).not.toBeNull();
      const baseBytes = encode(base)!;
      const targetBytes = encode(target)!;
      expect(applyPatch(base, patch!)).toBe(target);
      expect(encode(applyPatch(base, patch!))).toEqual(targetBytes);
      expect(patch!.start).toBeGreaterThanOrEqual(0);
      expect(patch!.delete).toBeGreaterThanOrEqual(0);
      expect(patch!.start + patch!.delete).toBeLessThanOrEqual(baseBytes.length);
      assertUtf8Boundary(baseBytes, patch!.start);
      assertUtf8Boundary(baseBytes, patch!.start + patch!.delete);
      expect(() => decoder.decode(baseBytes.subarray(patch!.start, patch!.start + patch!.delete))).not.toThrow();
      expect(() => decoder.decode(baseBytes.subarray(0, patch!.start))).not.toThrow();
      expect(() => decoder.decode(baseBytes.subarray(patch!.start + patch!.delete))).not.toThrow();
    }
  });

  test('preserves BOM bytes and keeps offsets after the BOM', () => {
    const base = '\uFEFF# 标题\r\n\r\n第一行\r\n';
    const target = '\uFEFF# 标题\r\n\r\n第二行\r\n';
    const patch = computeUtf8Patch(base, target)!;
    expect(patch.start).toBeGreaterThanOrEqual(3);
    expect(encode(base)!.slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]));
    expect(encode(applyPatch(base, patch))!.slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]));
    expect(applyPatch(base, patch)).toBe(target);

    const emojiBase = '\uFEFF😀old';
    const emojiTarget = '\uFEFF😎old';
    const emojiPatch = computeUtf8Patch(emojiBase, emojiTarget)!;
    expect(emojiPatch.start).toBe(3);
    expect(emojiPatch.delete).toBe(4);
    expect(applyPatch(emojiBase, emojiPatch)).toBe(emojiTarget);

    const addBom = computeUtf8Patch('hello', '\uFEFFhello')!;
    expect(addBom).toEqual({ start: 0, delete: 0, insert: '\uFEFF' });
    const removeBom = computeUtf8Patch('\uFEFFhello', 'hello')!;
    expect(removeBom).toEqual({ start: 0, delete: 3, insert: '' });
  });

  test('handles start/end/all-replacement and multi-byte boundaries', () => {
    expect(computeUtf8Patch('same', 'same')).toBeNull();
    expect(computeUtf8Patch('', 'x')).toEqual({ start: 0, delete: 0, insert: 'x' });
    expect(computeUtf8Patch('x', '')).toEqual({ start: 0, delete: 1, insert: '' });
    expect(computeUtf8Patch('abc', 'abXYc')).toEqual({ start: 2, delete: 0, insert: 'XY' });
    expect(computeUtf8Patch('abc', 'ac')).toEqual({ start: 1, delete: 1, insert: '' });
    expect(computeUtf8Patch('a中b', 'a文b')).toEqual({ start: 1, delete: 3, insert: '文' });
    const emoji = '\u{1F600}'.repeat(3);
    const edited = `\u{1F600}\u{1F680}${'\u{1F600}'.repeat(2)}`;
    const patch = computeUtf8Patch(emoji, edited)!;
    expect(patch).toEqual({ start: 4, delete: 0, insert: '\u{1F680}' });
    expect(applyPatch(emoji, patch)).toBe(edited);
  });

  test('hashes UTF-8 bytes as lowercase hex with known SHA-256 vector', async () => {
    const hash = await sha256Hex(new TextEncoder().encode('abc'));
    expect(hash).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const bomHash = await sha256Hex(encode('\uFEFFabc')!);
    expect(bomHash).toBe(createHash('sha256').update('\uFEFFabc', 'utf8').digest('hex'));
  });
});

describe('save body selection', () => {
  test('uses delta only when beneficial and keeps content/patch mutually exclusive', async () => {
    const base = `# 标题\n\n${'内容段落。'.repeat(300)}`;
    const target = `${base.slice(0, 100)}改${base.slice(101)}`;
    const prepared = await prepareSaveBody(target, base, 'v1', false);
    expect('patch' in prepared).toBe(true);
    expect('content' in prepared).toBe(false);
    expect(Object.keys(prepared).sort()).toEqual([
      'base_version', 'manual', 'patch', 'target_hash',
    ]);
    const delta = prepared as Extract<typeof prepared, { patch: BytePatch }>;
    expect(delta.base_version).toBe('v1');
    expect(delta.manual).toBe(false);
    expect(delta.target_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(delta.target_hash).toBe(
      createHash('sha256').update(target, 'utf8').digest('hex'),
    );
    expect(applyPatch(base, delta.patch)).toBe(target);
  });

  test('falls back to full save for new files, missing baseline, no change, and no benefit', async () => {
    const base = 'x'.repeat(5000);
    for (const [target, version, baseline] of [
      [base.replace('xxx', 'yyy'), 'missing', base],
      [base.replace('xxx', 'yyy'), 'v1', null],
      [base, 'v1', base],
      ['y'.repeat(5000), 'v1', base],
      ['abc', 'v1', 'abd'],
    ] as const) {
      const prepared = await prepareSaveBody(target, baseline, version, true);
      expect('patch' in prepared).toBe(false);
      expect(prepared).toEqual({ content: target, base_version: version, manual: true });
    }
  });

  test('unpaired surrogates fall back to full content without silent replacement', async () => {
    const base = `${'\uFEFF内容😀'.repeat(100)}`;
    const target = `${'\uFEFF内容😀'.repeat(99)}尾\ud800`;
    const prepared = await prepareSaveBody(target, base, 'v1', true);
    expect('patch' in prepared).toBe(false);
    const body = prepared as { content: string };
    expect(body.content).toBe(target);
    expect(JSON.parse(JSON.stringify(body)).content).toBe(target);
    expect(JSON.stringify(body)).not.toContain('\ufffd');
  });
});

describe('saveFile request fallback', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  interface Call {
    url: string;
    method?: string;
    headers: Headers;
    body: Record<string, unknown>;
  }
  let calls: Call[];

  function installFetch(responder: (call: Call, index: number) => Response | Promise<Response>) {
    calls = [];
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (url: string, init?: RequestInit) => {
        const call: Call = {
          url,
          method: init?.method,
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        };
        calls.push(call);
        return responder(call, calls.length - 1);
      },
    });
  }

  function ok(version = 'v2') {
    return new Response(JSON.stringify({ version, ok: true, mtime_ms: 1, bytes: 1 }), { status: 200 });
  }

  beforeEach(() => {
    calls = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { weditAccessKey: 'abcdefgh' },
    });
  });

  afterEach(() => {
    restoreProperty('window', originalWindow);
    if (originalFetch) Object.defineProperty(globalThis, 'fetch', originalFetch);
    else delete (globalThis as Record<string, unknown>).fetch;
  });

  test('sends a delta PUT body and SHA-256 of the target bytes', async () => {
    const base = `${'前缀内容\r\n'.repeat(300)}`;
    const target = `${base.trimEnd()}插入😀\r\n`;
    installFetch(() => ok());
    const result = await saveFile(target, 'v1', false, base);
    expect(result?.version).toBe('v2');
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('PUT');
    expect(calls[0].headers.get('X-Wedit-Key')).toBe('abcdefgh');
    const body = calls[0].body;
    expect(Object.keys(body).sort()).toEqual(['base_version', 'manual', 'patch', 'target_hash']);
    expect(body.content).toBeUndefined();
    expect(body.base_version).toBe('v1');
    expect(body.manual).toBe(false);
    expect(body.target_hash).toBe(
      createHash('sha256').update(target, 'utf8').digest('hex'),
    );
    expect(applyPatch(base, body.patch as BytePatch)).toBe(target);
  });

  test('retries once with full content on 422 using the same baseline', async () => {
    const base = `${'基线数据 '.repeat(400)}`;
    const target = `${'基线数据 '.repeat(400)}新增`;
    installFetch((_call, index) => index === 0 ? new Response('{}', { status: 422 }) : ok('v3'));
    const result = await saveFile(target, 'base-v', true, base);
    expect(result?.version).toBe('v3');
    expect(calls).toHaveLength(2);
    expect(calls[0].headers.get('X-Wedit-Key')).toBe('abcdefgh');
    expect(calls[1].headers.get('X-Wedit-Key')).toBe('abcdefgh');
    expect('patch' in calls[0].body).toBe(true);
    expect('content' in calls[0].body).toBe(false);
    expect(calls[1].body).toEqual({ content: target, base_version: 'base-v', manual: true });
    expect('patch' in calls[1].body).toBe(false);
    expect('target_hash' in calls[1].body).toBe(false);
  });

  test('stops after one 422 fallback and never loops', async () => {
    const base = `${'基线数据 '.repeat(400)}`;
    const target = `${'基线数据 '.repeat(400)}新增`;
    installFetch(() => new Response('{}', { status: 422 }));
    await expect(saveFile(target, 'base-v', true, base)).rejects.toThrow('HTTP 422');
    expect(calls).toHaveLength(2);
    expect('content' in calls[1].body).toBe(true);
    expect('patch' in calls[0].body).toBe(true);
  });

  test('does not fall back on 409 and does not overwrite disk', async () => {
    const base = `${'基线数据 '.repeat(400)}`;
    const target = `${'基线数据 '.repeat(400)}新增`;
    installFetch(() => new Response('{}', { status: 409 }));
    expect(await saveFile(target, 'base-v', true, base)).toBeNull();
    expect(calls).toHaveLength(1);
    expect('patch' in calls[0].body).toBe(true);

    calls = [];
    installFetch((_call, index) => index === 0
      ? new Response('{}', { status: 422 })
      : new Response('{}', { status: 409 }));
    expect(await saveFile(target, 'base-v', true, base)).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual({ content: target, base_version: 'base-v', manual: true });
  });

  test('network failure propagates without a fallback request so dirty state is kept', async () => {
    const base = `${'基线内容 '.repeat(400)}`;
    const target = `${'基线内容 '.repeat(400)}修改`;
    installFetch(() => { throw new TypeError('offline'); });
    await expect(saveFile(target, 'base-v', true, base)).rejects.toThrow('offline');
    expect(calls).toHaveLength(1);
    expect('patch' in calls[0].body).toBe(true);
  });

  test('sends full content for a new file and does not retry 422', async () => {
    const target = `${'内容'.repeat(100)}`;
    installFetch(() => new Response('{}', { status: 422 }));
    await expect(saveFile(target, 'missing', true, target)).rejects.toThrow('HTTP 422');
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ content: target, base_version: 'missing', manual: true });
  });
});
