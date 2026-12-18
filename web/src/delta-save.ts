import { contentHash } from './sha256.ts';

const encoder = new TextEncoder();
// Preserve a BOM even when it is the first character of an inserted range.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const continuation = (byte: number) => (byte & 0xc0) === 0x80;

export function difference(base: Uint8Array, target: Uint8Array) {
  const limit = Math.min(base.length, target.length);
  let start = 0;
  while (start < limit && base[start] === target[start]) start++;
  while (start < limit && continuation(base[start])) start--;

  let end = base.length;
  let nextEnd = target.length;
  while (end > start && nextEnd > start && base[end - 1] === target[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  while (end < base.length && continuation(base[end])) {
    end++;
    nextEnd++;
  }
  return { start, delete: end - start, insert: decoder.decode(target.subarray(start, nextEnd)) };
}

export async function prepareSaveBody(
  content: string, baseContent: string | null | undefined, baseVersion: string, manual: boolean,
) {
  const full = { content, base_version: baseVersion, manual };
  if (baseContent == null || !baseVersion || baseVersion === 'missing' || baseContent === content) return full;
  // TextEncoder silently replaces unpaired surrogates. Never hash a lossy conversion.
  if (/[\uD800-\uDFFF]/u.test(content) || /[\uD800-\uDFFF]/u.test(baseContent)) return full;

  const target = encoder.encode(content);
  const patch = difference(encoder.encode(baseContent), target);
  const delta = { patch, base_version: baseVersion, manual };
  const size = (body: object) => encoder.encode(JSON.stringify(body)).length;
  // The UTF-8 target alone is a lower bound on the full request size.
  const bytes = size({ ...delta, target_hash: '0'.repeat(64) });
  if (bytes >= target.length && bytes >= size(full)) return full;
  return { ...delta, target_hash: await contentHash(target) };
}
