import * as crypto from 'node:crypto';
import { promisify } from 'node:util';
import { safeEqual } from './crypto.js';

/**
 * Passphrase hashing using only node:crypto (no native add-ons).
 * Format (PHC-like):
 *   $argon2id$v=19$m=65536,t=3,p=1$<salt b64>$<hash b64>
 *   $scrypt$ln=17,r=8,p=1$<salt b64>$<hash b64>
 */

type Argon2Fn = (
  algo: string,
  params: { message: Buffer; nonce: Buffer; parallelism: number; tagLength: number; memory: number; passes: number },
  cb: (err: Error | null, key: Buffer) => void,
) => void;

const argon2 = (crypto as unknown as { argon2?: Argon2Fn }).argon2;
const argon2Async = argon2
  ? (promisify(argon2) as unknown as (a: string, p: Parameters<Argon2Fn>[1]) => Promise<Buffer>)
  : undefined;
const scryptAsync = promisify(crypto.scrypt) as (
  pw: Buffer,
  salt: Buffer,
  len: number,
  opts: crypto.ScryptOptions,
) => Promise<Buffer>;

const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
const unb64 = (s: string) => Buffer.from(s, 'base64');

export async function hashPassphrase(pass: string): Promise<string> {
  if (pass.length < 12) throw new Error('Passphrase must be at least 12 characters');
  const salt = crypto.randomBytes(16);
  if (argon2Async) {
    const m = 65_536;
    const t = 3;
    const p = 1;
    const h = await argon2Async('argon2id', {
      message: Buffer.from(pass, 'utf8'),
      nonce: salt,
      parallelism: p,
      tagLength: 32,
      memory: m,
      passes: t,
    });
    return `$argon2id$v=19$m=${m},t=${t},p=${p}$${b64(salt)}$${b64(h)}`;
  }
  const ln = 17;
  const h = await scryptAsync(Buffer.from(pass, 'utf8'), salt, 32, {
    N: 2 ** ln,
    r: 8,
    p: 1,
    maxmem: 256 * 1024 * 1024,
  });
  return `$scrypt$ln=${ln},r=8,p=1$${b64(salt)}$${b64(h)}`;
}

function params(s: string): Record<string, number> {
  return Object.fromEntries(
    s.split(',').map((kv) => {
      const [k, v] = kv.split('=');
      return [k, Number(v)];
    }),
  );
}

export async function verifyPassphrase(pass: string, phc: string): Promise<boolean> {
  const parts = phc.split('$');
  try {
    if (parts[1] === 'argon2id' && parts.length === 6) {
      if (!argon2Async) throw new Error('argon2 not available in this Node version');
      const p = params(parts[3] as string);
      const salt = unb64(parts[4] as string);
      const expected = unb64(parts[5] as string);
      const h = await argon2Async('argon2id', {
        message: Buffer.from(pass, 'utf8'),
        nonce: salt,
        parallelism: p.p ?? 1,
        tagLength: expected.length,
        memory: p.m ?? 65_536,
        passes: p.t ?? 3,
      });
      return safeEqual(h.toString('base64'), expected.toString('base64'));
    }
    if (parts[1] === 'scrypt' && parts.length === 5) {
      const p = params(parts[2] as string);
      const salt = unb64(parts[3] as string);
      const expected = unb64(parts[4] as string);
      const h = await scryptAsync(Buffer.from(pass, 'utf8'), salt, expected.length, {
        N: 2 ** (p.ln ?? 17),
        r: p.r ?? 8,
        p: p.p ?? 1,
        maxmem: 256 * 1024 * 1024,
      });
      return safeEqual(h.toString('base64'), expected.toString('base64'));
    }
  } catch {
    return false;
  }
  throw new Error('Unsupported passphrase hash format');
}
