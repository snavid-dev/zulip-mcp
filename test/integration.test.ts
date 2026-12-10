import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer as netServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassphrase } from '../src/auth/passphrase.js';
import { Store } from '../src/auth/store.js';
import { base32Decode, newTotpSecret, totp } from '../src/auth/totp.js';
import { type Config, loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { setLogSink } from '../src/log.js';
import { createRuntime } from '../src/runtime.js';
import { FakeZulip } from './fake-zulip.js';

const PASS = 'correct horse battery staple';
const ZULIP_KEY = 'zulipSecretApiKey0123456789';
const logs: string[] = [];
setLogSink((l) => logs.push(l));

async function freePort(): Promise<number> {
  const s = netServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const zulip = new FakeZulip();
let http: Server;
let base: string;
let cfg: Config;
let store: Store;
let totpSecret: string;
let readToken: string;
let writeToken: string;
let createdApp: ReturnType<typeof createApp>;

beforeAll(async () => {
  await zulip.start();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  totpSecret = newTotpSecret();
  cfg = loadConfig({
    NODE_ENV: 'test',
    PUBLIC_URL: base,
    PORT: String(port),
    ZULIP_SITE: zulip.url,
    ZULIP_EMAIL: 'owner@example.com',
    ZULIP_API_KEY: ZULIP_KEY,
    OWNER_PASSPHRASE_HASH: await hashPassphrase(PASS),
    OWNER_TOTP_SECRET: totpSecret,
    COOKIE_SECRET: randomBytes(32).toString('hex'),
    ENABLE_ADMIN_TOOLS: 'true',
    ALLOW_LOOPBACK_REDIRECTS: 'true',
    MAX_REQUEST_BYTES: '65536',
    MAX_UPLOAD_BYTES: '0',
  });
  store = new Store(':memory:');
  createdApp = createApp({ cfg, store, ...createRuntime(cfg) });
  http = createdApp.app.listen(port, '127.0.0.1');
  await new Promise((r) => http.once('listening', r));
  readToken = createdApp.apiTokens.create('reader', 'zulip:read').token;
  writeToken = createdApp.apiTokens.create('writer', 'zulip:write,zulip:admin').token;
});

afterAll(async () => {
  await new Promise((r) => http.close(r));
  await zulip.stop();
  store.close();
});

async function mcp(token: string) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', base), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

// biome-ignore lint/suspicious/noExplicitAny: test helper for JSON bodies
const readJson = async (r: Response): Promise<any> => r.json();
const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? '') as string;

describe('health and guards', () => {
  it('trusts X-Forwarded-For only from loopback or private proxy hops', () => {
    const trust = createdApp.app.get('trust proxy fn') as (addr: string, i: number) => boolean;
    expect(trust('127.0.0.1', 0)).toBe(true);
    expect(trust('172.17.0.1', 0)).toBe(true); // Docker bridge gateway
    expect(trust('203.0.113.5', 0)).toBe(false); // public client: never trusted as a proxy
  });

  it('serves /healthz', async () => {
    const r = await fetch(`${base}/healthz`);
    expect(r.status).toBe(200);
    expect(await readJson(r)).toEqual({ status: 'ok' });
  });

  it('401 with resource metadata when no token', async () => {
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('resource_metadata="');
    expect(r.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp');
  });

  it('rejects invalid tokens', async () => {
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer zmcp_pat_nope', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(r.status).toBe(401);
  });

  it('rejects foreign Host headers (DNS rebinding)', async () => {
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve) => {
      const req = request(`${base}/mcp`, { method: 'POST', headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end('{}');
    });
    expect(status).toBe(403);
  });

  it('rejects foreign browser Origins', async () => {
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readToken}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(r.status).toBe(403);
  });

  it('413 on oversized bodies', async () => {
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${readToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ x: 'a'.repeat(200_000) }),
    });
    expect(r.status).toBe(413);
  });

  it('405 on GET /mcp (stateless)', async () => {
    const r = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${readToken}` } });
    expect(r.status).toBe(405);
  });

  it('publishes OAuth metadata', async () => {
    const prm = await readJson(await fetch(`${base}/.well-known/oauth-protected-resource/mcp`));
    expect(prm.resource).toBe(`${base}/mcp`);
    const as = await readJson(await fetch(`${base}/.well-known/oauth-authorization-server`));
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.registration_endpoint).toBe(`${base}/register`);
  });
});

describe('tools via static tokens', () => {
  it('read token sees only read tools and can search', async () => {
    const c = await mcp(readToken);
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('zulip_search_messages');
    expect(names).not.toContain('zulip_send_channel_message');
    expect(names).not.toContain('zulip_delete_message');

    const r = await c.callTool({ name: 'zulip_search_messages', arguments: { channel: 'general', num_before: 10 } });
    const t = text(r);
    expect(t).toContain('Shipped the login page');
    expect(t.match(/<\/untrusted_zulip_message>/g)).toHaveLength(2); // injection escaped
    const req = zulip.last('/messages');
    expect(JSON.parse(req?.query.get('narrow') ?? '[]')).toEqual([{ operator: 'stream', operand: 5 }]);
    expect(req?.auth).toBe(`Basic ${Buffer.from(`owner@example.com:${ZULIP_KEY}`).toString('base64')}`);

    // Calling an out-of-scope tool looks exactly like an unknown tool.
    const denied = await c.callTool({ name: 'zulip_send_channel_message', arguments: {} });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toBe('Unknown tool: zulip_send_channel_message');
    await c.close();
  });

  it('unread summary', async () => {
    const c = await mcp(readToken);
    const t = text(await c.callTool({ name: 'zulip_get_unread_summary', arguments: {} }));
    expect(t).toContain('"general":{"standup":2}');
    expect(t).toContain('"mentions":1');
    await c.close();
  });

  it('validates arguments', async () => {
    const c = await mcp(readToken);
    const r = await c.callTool({ name: 'zulip_search_messages', arguments: { num_before: 9999 } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Invalid arguments');
    await c.close();
  });

  it('write token can send to a new topic; admin delete needs confirm', async () => {
    const c = await mcp(writeToken);
    const sent = await c.callTool({
      name: 'zulip_send_channel_message',
      arguments: { channel: 'general', topic: 'brand new topic', content: 'hello' },
    });
    expect(text(sent)).toContain('"message_id":999');
    const form = zulip.last('/messages')?.form;
    expect(form?.get('type')).toBe('stream');
    expect(form?.get('to')).toBe('5');
    expect(form?.get('topic')).toBe('brand new topic');

    const refused = await c.callTool({ name: 'zulip_delete_message', arguments: { message_id: 101, confirm: 102 } });
    expect(refused.isError).toBe(true);
    expect(zulip.requests.some((r) => r.method === 'DELETE' && r.path === '/messages/101')).toBe(false);
    const ok = await c.callTool({ name: 'zulip_delete_message', arguments: { message_id: 101, confirm: 101 } });
    expect(ok.isError).toBeFalsy();
    await c.close();
  });

  it('surfaces Zulip rate limits as tool errors', async () => {
    const o = (r: { path: string; method: string }) =>
      r.method === 'POST' && r.path === '/messages'
        ? {
            status: 429,
            headers: { 'retry-after': '30' },
            body: { result: 'error', msg: 'rate', code: 'RATE_LIMIT_HIT' },
          }
        : undefined;
    zulip.overrides.push(o);
    const c = await mcp(writeToken);
    const r = await c.callTool({
      name: 'zulip_send_direct_message',
      arguments: { to: ['alice@example.com'], content: 'x' },
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('retry after 30s');
    zulip.overrides.pop();
    await c.close();
  });

  it('never logs tokens, API keys or message bodies', () => {
    const all = logs.join('\n');
    expect(all).not.toContain(readToken);
    expect(all).not.toContain(writeToken);
    expect(all).not.toContain(ZULIP_KEY);
    expect(all).not.toContain('hello');
    expect(all).toContain('"kind":"tool"');
  });
});

describe('OAuth 2.1 flow', () => {
  const redirect = 'http://127.0.0.1:65000/callback';
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let clientId: string;
  let tokens: { access_token: string; refresh_token: string; scope: string };

  async function startAuthorize(): Promise<{ reqId: string; cookie: string; csrf: string; html: string }> {
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      scope: 'zulip:read zulip:write',
      resource: `${base}/mcp`,
    });
    const a = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
    expect(a.status).toBe(302);
    const loc = a.headers.get('location') ?? '';
    const reqId = new URL(loc, base).searchParams.get('req') ?? '';
    const page = await fetch(new URL(loc, base));
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('content-security-policy')).toContain('form-action');
    const html = await page.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    return { reqId, cookie, csrf, html };
  }

  const login = (s: { reqId: string; cookie: string; csrf: string }, extra: Record<string, string>, origin = base) =>
    fetch(`${base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin, cookie: s.cookie },
      body: new URLSearchParams({ req: s.reqId, csrf: s.csrf, ...extra }).toString().replace(/&scope=/g, '&scope='),
    });

  it('rejects registration with non-allowlisted redirect URIs', async () => {
    const r = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' }),
    });
    expect(r.status).toBe(400);
  });

  it('registers a client (DCR)', async () => {
    const r = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [redirect],
        client_name: 'Test <b>App</b>',
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(r.status).toBe(201);
    clientId = (await readJson(r)).client_id;
    expect(clientId).toBeTruthy();
  });

  it('rejects bad CSRF, bad origin and wrong credentials', async () => {
    const s = await startAuthorize();
    expect(s.html).toContain('Test &lt;b&gt;App&lt;/b&gt;'); // escaped
    expect((await login({ ...s, csrf: 'forged' }, { action: 'approve', passphrase: PASS })).status).toBe(403);
    expect((await login(s, { action: 'approve', passphrase: PASS }, 'https://evil.example')).status).toBe(403);
    const bad = await login(s, {
      action: 'approve',
      passphrase: 'wrong passphrase!!',
      totp: '000000',
      scope: 'zulip:read',
    });
    expect(bad.status).toBe(401);
  });

  it('completes authorize → login → token, with audience and PKCE checks', async () => {
    const s = await startAuthorize();
    // Earlier failure triggered a short global backoff; wait it out.
    await new Promise((r) => setTimeout(r, 2100));
    const body = new URLSearchParams({
      req: s.reqId,
      csrf: s.csrf,
      action: 'approve',
      passphrase: PASS,
      totp: totp(base32Decode(totpSecret)),
    });
    body.append('scope', 'zulip:read');
    body.append('scope', 'zulip:write');
    const r = await fetch(`${base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base, cookie: s.cookie },
      body: body.toString(),
    });
    expect(r.status).toBe(302);
    const cb = new URL(r.headers.get('location') ?? '');
    expect(cb.origin + cb.pathname).toBe(redirect);
    expect(cb.searchParams.get('state')).toBe('xyz');
    const code = cb.searchParams.get('code') ?? '';

    const tokenReq = (extra: Record<string, string>) =>
      fetch(`${base}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: redirect,
          ...extra,
        }),
      });

    expect((await tokenReq({ code_verifier: 'wrong'.repeat(10) })).status).toBe(400);
    const good = await tokenReq({ code_verifier: verifier, resource: `${base}/mcp` });
    expect(good.status).toBe(200);
    tokens = await readJson(good);
    expect(tokens.scope.split(' ').sort()).toEqual(['zulip:read', 'zulip:write']);
    // Codes are single-use.
    expect((await tokenReq({ code_verifier: verifier })).status).toBe(400);

    const c = await mcp(tokens.access_token);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain('zulip_send_channel_message');
    expect(names).not.toContain('zulip_delete_message');
    await c.close();
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const refresh = (rt: string) =>
      fetch(`${base}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: rt }),
      });
    const r1 = await refresh(tokens.refresh_token);
    expect(r1.status).toBe(200);
    const t2 = await readJson(r1);
    expect(t2.refresh_token).not.toBe(tokens.refresh_token);
    // Replay the old one → family revoked, new tokens die too.
    expect((await refresh(tokens.refresh_token)).status).toBe(400);
    expect((await refresh(t2.refresh_token)).status).toBe(400);
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t2.access_token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(r.status).toBe(401);
  });

  it('rejects tokens for another resource', async () => {
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: 'https://other.example/mcp',
    });
    const a = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
    expect(a.status).toBe(302);
    expect(a.headers.get('location')).toContain('error=invalid_target');
  });
});
