import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { ChatAttachment } from '../../../app/api';

// LAN HTTP can lack crypto.subtle. Never put draft text or image bytes in the receipt.
export function fingerprint(message: string, files: ChatAttachment[]) {
  const hash = sha256.create();
  const encoder = new TextEncoder();
  hash.update(encoder.encode(JSON.stringify(message)));
  for (const { name, type, size, encoding, content } of files) {
    hash.update(encoder.encode(JSON.stringify([name, type, size, encoding, content])));
  }
  return bytesToHex(hash.digest());
}
export type SendReceipt = {
  generation: number;
  digest: string;
  idempotencyKey: string;
  withFiles: boolean;
};
export function readReceipt(key: string): SendReceipt | null {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (
      Number.isSafeInteger(item?.generation) &&
      typeof item.digest === 'string' &&
      typeof item.withFiles === 'boolean' &&
      typeof item.idempotencyKey === 'string' &&
      /^[a-f0-9-]{36}$/i.test(item.idempotencyKey)
    )
      return item;
  } catch {
    /* Unavailable or malformed session data isn't a usable receipt. */
  }
  return null;
}
export function forgetReceipt(key: string, receipt: SendReceipt | null) {
  if (!receipt || readReceipt(key)?.idempotencyKey !== receipt.idempotencyKey) return;
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* Storage may have been disabled. */
  }
}
