import { createHmac, randomBytes } from 'node:crypto';
import { safeEqual } from './crypto.js';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 4226 HOTP. */
export function hotp(key: Buffer, counter: number, digits = 6, algo: 'sha1' | 'sha256' | 'sha512' = 'sha1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algo, key).update(msg).digest();
  const off = (h[h.length - 1] as number) & 0x0f;
  const bin = (h.readUInt32BE(off) & 0x7fffffff) % 10 ** digits;
  return bin.toString().padStart(digits, '0');
}

/** RFC 6238 TOTP (30s step). */
export function totp(key: Buffer, atMs = Date.now(), digits = 6): string {
  return hotp(key, Math.floor(atMs / 30_000), digits);
}

/**
 * Verifies a code within ±1 step. Returns the matched step so callers can
 * reject replays (a step may be used only once), or -1 when invalid.
 */
export function verifyTotp(secretB32: string, code: string, lastUsedStep: number, atMs = Date.now()): number {
  if (!/^\d{6}$/.test(code)) return -1;
  const key = base32Decode(secretB32);
  const now = Math.floor(atMs / 30_000);
  let matched = -1;
  for (const step of [now - 1, now, now + 1]) {
    // Evaluate every candidate to keep timing uniform.
    if (safeEqual(hotp(key, step), code) && step > lastUsedStep) matched = step;
  }
  return matched;
}

export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function otpauthUri(secretB32: string, account: string, issuer = 'zulip-mcp'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
