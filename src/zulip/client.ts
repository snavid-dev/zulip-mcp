import { TokenBucket } from '../http/ratelimit.js';
import { log } from '../log.js';

export interface ZulipClientOptions {
  site: string; // origin only, e.g. https://chat.example.com
  email: string;
  apiKey: string;
  timeoutMs: number;
  maxResponseBytes: number;
  ratePerMin: number;
}

export type Params = Record<string, string | number | boolean | unknown[] | Record<string, unknown> | undefined>;

/** Error returned by Zulip (`result: "error"`) or by transport problems. Safe to show to the model. */
export class ZulipError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'ZulipError';
  }
}

/** Encodes a value the way Zulip expects: arrays/objects as JSON, scalars as strings. */
function enc(v: unknown): string {
  return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
}

function toSearch(params?: Params): URLSearchParams {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) sp.set(k, enc(v));
  return sp;
}

/** Path segment helper: only positive integers are allowed in id positions. */
export function id(n: number): string {
  if (!Number.isSafeInteger(n) || n <= 0) throw new ZulipError('Invalid id', 400, 'BAD_REQUEST');
  return String(n);
}

/**
 * Thin, hardened Zulip REST client.
 * - Fixed origin; every path is built by our own code (no SSRF).
 * - `redirect: 'error'` so the Basic credentials can never follow a redirect.
 * - Timeouts, response size caps, client-side rate limiting, 429 handling.
 */
export class ZulipClient {
  private readonly auth: string;
  private readonly base: string;
  private readonly bucket: TokenBucket;

  constructor(private readonly opts: ZulipClientOptions) {
    this.auth = `Basic ${Buffer.from(`${opts.email}:${opts.apiKey}`).toString('base64')}`;
    this.base = `${new URL(opts.site).origin}/api/v1`;
    this.bucket = new TokenBucket(opts.ratePerMin, opts.ratePerMin / 60);
  }

  get site(): string {
    return new URL(this.opts.site).origin;
  }

  get<T = Record<string, unknown>>(path: string, params?: Params): Promise<T> {
    return this.request<T>('GET', path, { query: params });
  }
  post<T = Record<string, unknown>>(path: string, params?: Params): Promise<T> {
    return this.request<T>('POST', path, { form: params });
  }
  patch<T = Record<string, unknown>>(path: string, params?: Params): Promise<T> {
    return this.request<T>('PATCH', path, { form: params });
  }
  delete<T = Record<string, unknown>>(path: string, params?: Params): Promise<T> {
    return this.request<T>('DELETE', path, { query: params });
  }

  async upload(filename: string, data: Uint8Array, mime: string): Promise<{ uri: string; url: string }> {
    const fd = new FormData();
    fd.set('file', new Blob([data], { type: mime }), filename);
    return this.request('POST', '/user_uploads', { body: fd, timeoutMs: 30_000 });
  }

  /** Downloads a /user_uploads file (same origin only). */
  async download(path: string, maxBytes: number): Promise<{ bytes: Uint8Array; type: string }> {
    if (!/^\/user_uploads\/\d+\/[\w.\-/%~]+$/.test(path) || path.includes('..'))
      throw new ZulipError('Invalid upload path', 400, 'BAD_REQUEST');
    // Ask Zulip for a temporary URL, then fetch it from the same origin.
    const { url } = await this.get<{ url: string }>(`/user_uploads/${path.slice('/user_uploads/'.length)}`);
    const target = new URL(url, this.site);
    if (target.origin !== this.site) throw new ZulipError('Upload is hosted on another origin', 400, 'BAD_REQUEST');
    const res = await this.fetchRaw(target.href, { method: 'GET' }, this.opts.timeoutMs, false);
    if (!res.ok) throw new ZulipError(`File download failed (${res.status})`, res.status);
    const bytes = await readCapped(res, maxBytes);
    return { bytes, type: res.headers.get('content-type') ?? 'application/octet-stream' };
  }

  async request<T>(
    method: string,
    path: string,
    o: { query?: Params; form?: Params; body?: FormData; timeoutMs?: number } = {},
    attempt = 0,
  ): Promise<T> {
    if (!path.startsWith('/') || path.includes('..') || path.includes('//'))
      throw new ZulipError('Invalid path', 400, 'BAD_REQUEST');
    await this.bucket.take();
    const url = new URL(this.base + path);
    const q = toSearch(o.query);
    if ([...q.keys()].length) url.search = q.toString();
    const init: RequestInit = { method, headers: { Accept: 'application/json' } };
    if (o.body) init.body = o.body;
    else if (o.form) {
      init.body = toSearch(o.form);
      (init.headers as Record<string, string>)['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const res = await this.fetchRaw(url.href, init, o.timeoutMs ?? this.opts.timeoutMs, true);

    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after') ?? '1');
      await res.body?.cancel();
      if (method === 'GET' && attempt === 0 && ra <= 3) {
        await new Promise((r) => setTimeout(r, Math.max(ra, 0.2) * 1000));
        return this.request<T>(method, path, o, 1);
      }
      throw new ZulipError(`Zulip rate limit hit; retry after ${ra}s`, 429, 'RATE_LIMIT_HIT', ra);
    }

    const text = new TextDecoder().decode(await readCapped(res, this.opts.maxResponseBytes));
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ZulipError(`Unexpected response from Zulip (${res.status})`, res.status || 502);
    }
    if (!res.ok || json.result === 'error') {
      const msg = typeof json.msg === 'string' ? json.msg : `HTTP ${res.status}`;
      throw new ZulipError(msg, res.status, typeof json.code === 'string' ? json.code : undefined);
    }
    return json as T;
  }

  private async fetchRaw(url: string, init: RequestInit, timeoutMs: number, withAuth: boolean): Promise<Response> {
    const headers = new Headers(init.headers);
    if (withAuth) headers.set('Authorization', this.auth);
    headers.set('User-Agent', 'zulip-mcp/0.1');
    try {
      return await fetch(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const e = err as Error;
      if (e.name === 'TimeoutError' || e.name === 'AbortError')
        throw new ZulipError('Zulip request timed out', 504, 'TIMEOUT');
      log.warn('zulip fetch failed', { error: e.message });
      throw new ZulipError('Could not reach Zulip', 502, 'NETWORK');
    }
  }
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const len = Number(res.headers.get('content-length') ?? '0');
  if (len > max) {
    await res.body?.cancel();
    throw new ZulipError('Zulip response too large', 502, 'TOO_LARGE');
  }
  if (!res.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new ZulipError('Zulip response too large', 502, 'TOO_LARGE');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
