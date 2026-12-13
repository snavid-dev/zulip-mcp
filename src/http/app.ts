import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { ApiTokens } from '../auth/apiTokens.js';
import { loginRouter } from '../auth/login.js';
import { ZulipMcpOAuthProvider } from '../auth/provider.js';
import type { Store } from '../auth/store.js';
import { type Config, SCOPES } from '../config.js';
import { log } from '../log.js';
import { createMcpServer, type ToolRegistry } from '../mcp/server.js';
import type { Worklog } from '../worklog/worklog.js';
import type { LookupCache } from '../zulip/cache.js';
import type { ZulipClient } from '../zulip/client.js';
import { KeyedLimiter } from './ratelimit.js';

export interface AppDeps {
  cfg: Config;
  store: Store;
  zulip: ZulipClient;
  cache: LookupCache;
  registry: ToolRegistry;
  worklog?: Worklog;
}

const jsonRpcError = (res: Response, status: number, code: number, message: string) =>
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });

export function createApp({ cfg, store, zulip, cache, registry, worklog }: AppDeps) {
  const oauthEnabled = Boolean(cfg.owner.passphraseHash && cfg.owner.totpSecret && cfg.owner.cookieSecret);
  const apiTokens = new ApiTokens(store);
  const provider = new ZulipMcpOAuthProvider(store, apiTokens, { ...cfg, oauthEnabled });
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  // Only trust X-Forwarded-* from the local reverse proxy (loopback or the Docker bridge gateway),
  // so per-IP limits see the real client instead of one shared gateway address.
  app.set('trust proxy', cfg.trustProxy);

  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Strict-Transport-Security': cfg.publicUrl.protocol === 'https:' ? 'max-age=31536000' : undefined,
    } as Record<string, string>);
    next();
  });

  // Health check (used by Docker; exempt from Host validation so it works on 127.0.0.1).
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // DNS-rebinding protection: only accept our public host name.
  app.use((req, res, next) => {
    const host = (req.headers.host ?? '').toLowerCase();
    if (!cfg.allowedHosts.has(host)) {
      log.warn('rejected host', { host: host.slice(0, 100) });
      return res.status(403).json({ error: 'forbidden_host' });
    }
    next();
  });

  // Browser Origin check for the MCP endpoint (server-to-server clients send none).
  const allowedOrigins = new Set([...cfg.allowedOrigins, cfg.publicUrl.origin]);
  app.use('/mcp', (req, res, next) => {
    const origin = req.get('origin');
    if (origin && !allowedOrigins.has(origin)) {
      log.warn('rejected origin', { origin: origin.slice(0, 100) });
      return jsonRpcError(res, 403, -32000, 'Forbidden origin');
    }
    if (origin) {
      res.set({ 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
      if (req.method === 'OPTIONS') {
        res.set({
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id',
          'Access-Control-Max-Age': '600',
        });
        return res.status(204).end();
      }
    }
    next();
  });

  // Small JSON bodies on OAuth endpoints (SDK parses urlencoded itself).
  app.use(['/register', '/token', '/revoke', '/authorize'], express.json({ limit: '16kb' }));

  if (oauthEnabled) {
    app.use(
      mcpAuthRouter({
        provider,
        issuerUrl: cfg.publicUrl,
        resourceServerUrl: cfg.resourceUrl,
        resourceName: 'Zulip',
        scopesSupported: [...SCOPES].filter((s) => cfg.enableAdmin || s !== 'zulip:admin'),
        clientRegistrationOptions: { clientSecretExpirySeconds: 0, rateLimit: { windowMs: 3_600_000, max: 10 } },
        tokenOptions: { rateLimit: { windowMs: 60_000, max: 30 } },
        authorizationOptions: { rateLimit: { windowMs: 60_000, max: 30 } },
        revocationOptions: { rateLimit: { windowMs: 60_000, max: 30 } },
      }),
    );
    app.use(loginRouter({ cfg, provider, store }));
  }

  const limiter = new KeyedLimiter(cfg.mcpRatePerMin, 60_000);
  const bearer = requireBearerAuth({
    verifier: provider,
    expectedResource: cfg.resourceUrl,
    resourceMetadataUrl: oauthEnabled ? getOAuthProtectedResourceMetadataUrl(cfg.resourceUrl) : undefined,
  });
  const ctx = { zulip, cache, cfg, worklog };

  app.post('/mcp', bearer, express.json({ limit: cfg.maxRequestBytes }), async (req: Request, res: Response) => {
    const auth = req.auth;
    if (!auth) return jsonRpcError(res, 401, -32001, 'Unauthorized');
    const wait = limiter.hit(auth.clientId);
    if (wait > 0) {
      res.set('Retry-After', String(wait));
      return jsonRpcError(res, 429, -32000, 'Rate limit exceeded');
    }
    const principal = String(auth.extra?.principal ?? auth.clientId);
    const server = createMcpServer(registry, ctx, { scopes: auth.scopes, principal });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log.error('mcp request failed', { error: err as Error });
      if (!res.headersSent) jsonRpcError(res, 500, -32603, 'Internal server error');
    }
  });

  app.all('/mcp', (_req, res) => {
    res.set('Allow', 'POST');
    jsonRpcError(res, 405, -32000, 'Method not allowed (stateless server: use POST)');
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((err: Error & { type?: string; status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
    if (err.type === 'entity.parse.failed') return jsonRpcError(res, 400, -32700, 'Parse error');
    log.error('unhandled error', { error: err });
    res.status(err.status && err.status < 500 ? err.status : 500).json({ error: 'server_error' });
  });

  return { app, provider, apiTokens, oauthEnabled };
}
