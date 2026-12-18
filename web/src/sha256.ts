import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export async function contentHash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  // Plain HTTP over LAN or Tailscale may not expose SubtleCrypto.
  if (!globalThis.crypto?.subtle) return bytesToHex(sha256(bytes));
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
