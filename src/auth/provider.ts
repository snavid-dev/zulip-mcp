import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  AccessDeniedError,
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';
import { type Config, parseScopes, SCOPES, type Scope } from '../config.js';
import { log } from '../log.js';
import type { ApiTokens } from './apiTokens.js';
import { newToken, randomId, sha256 } from './crypto.js';
import { isAllowedRedirect } from './redirects.js';
import type { Store } from './store.js';

export interface PendingAuth {
  client_id: string;
  client_name?: string;
  redirect_uri: string;
  code_challenge: string;
  state?: string;
  scopes: Scope[];
}

const AUTH_REQUEST_TTL = 600;
const CODE_TTL = 60;

const now = () => Math.floor(Date.now() / 1000);
const sameResource = (a: string, b: string) => a.replace(/\/$/, '') === b.replace(/\/$/, '');

type AuthCfg = Pick<
  Config,
  | 'resourceUrl'
  | 'allowedRedirectUris'
  | 'allowLoopbackRedirects'
  | 'dcrMaxClients'
  | 'accessTokenTtl'
  | 'refreshTokenTtl'
  | 'enableAdmin'
> & { oauthEnabled: boolean };

/**
 * Single-owner OAuth 2.1 authorization server + token verifier.
 * The SDK's mcpAuthRouter handles HTTP parsing, PKCE (S256) verification and
 * client authentication; this class owns storage and policy.
 */
export class ZulipMcpOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;

  constructor(
    private readonly store: Store,
    private readonly apiTokens: ApiTokens,
    private readonly cfg: AuthCfg,
  ) {
    const db = store.db;
    this.clientsStore = {
      getClient: (clientId: string) => {
        const row = db.prepare('SELECT data FROM clients WHERE client_id = ?').get(clientId) as
          | { data: string }
          | undefined;
        return row ? (JSON.parse(row.data) as OAuthClientInformationFull) : undefined;
      },
      registerClient: (client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>) => {
        if (!cfg.oauthEnabled) throw new InvalidClientMetadataError('OAuth login is not configured on this server');
        const full = client as OAuthClientInformationFull;
        for (const uri of full.redirect_uris) {
          if (!isAllowedRedirect(uri, cfg.allowedRedirectUris, cfg.allowLoopbackRedirects)) {
            log.warn('dcr rejected redirect_uri', { redirect_uri: uri });
            throw new InvalidClientMetadataError(`redirect_uri not allowed by this server: ${uri}`);
          }
        }
        const grants = full.grant_types ?? ['authorization_code', 'refresh_token'];
        if (grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))
          throw new InvalidClientMetadataError('Only authorization_code and refresh_token grants are supported');
        const count = (db.prepare('SELECT COUNT(*) AS n FROM clients').get() as { n: number }).n;
        if (count >= cfg.dcrMaxClients)
          throw new InvalidClientMetadataError('Client registration limit reached; revoke unused clients via the CLI');
        if (!full.client_id) full.client_id = randomId(16);
        const t = now();
        full.client_id_issued_at ??= t;
        const clean: OAuthClientInformationFull = {
          ...full,
          client_name: full.client_name?.slice(0, 100),
          scope: full.scope ? parseKnownScopes(full.scope).join(' ') : undefined,
          logo_uri: undefined,
          client_uri: undefined,
          tos_uri: undefined,
          policy_uri: undefined,
        };
        db.prepare('INSERT INTO clients (client_id, data, created_at, last_used_at) VALUES (?, ?, ?, ?)').run(
          clean.client_id,
          JSON.stringify(clean),
          t,
          t,
        );
        log.audit('oauth_client_registered', { client_id: clean.client_id, client_name: clean.client_name });
        return clean;
      },
    };
  }

  private checkResource(resource?: URL): void {
    if (resource && !sameResource(resource.href, this.cfg.resourceUrl.href))
      throw new InvalidTargetError(`Unknown resource; expected ${this.cfg.resourceUrl.href}`);
  }

  /** Step 1: store the request and send the browser to our login/consent page. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!this.cfg.oauthEnabled) throw new AccessDeniedError('OAuth login is not configured on this server');
    this.checkResource(params.resource);
    // Requested scopes only pre-select checkboxes on the consent page; the owner decides.
    let scopes = parseKnownScopes((params.scopes ?? []).join(' '));
    if (!this.cfg.enableAdmin) scopes = scopes.filter((s) => s !== 'zulip:admin');
    if (!scopes.length) scopes = ['zulip:read'];
    const pending: PendingAuth = {
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      state: params.state,
      scopes,
    };
    const id = randomId(24);
    this.store.db
      .prepare('INSERT INTO auth_requests (id, client_id, data, expires_at) VALUES (?, ?, ?, ?)')
      .run(id, client.client_id, JSON.stringify(pending), now() + AUTH_REQUEST_TTL);
    res.redirect(302, `/login?req=${encodeURIComponent(id)}`);
  }

  /** Scopes the owner may grant on the consent page. */
  grantable(): Scope[] {
    return this.cfg.enableAdmin ? [...SCOPES] : ['zulip:read', 'zulip:write', 'worklog'];
  }

  getPending(id: string): PendingAuth | undefined {
    const row = this.store.db.prepare('SELECT data, expires_at FROM auth_requests WHERE id = ?').get(id) as
      | { data: string; expires_at: number }
      | undefined;
    if (!row || row.expires_at < now()) return undefined;
    return JSON.parse(row.data) as PendingAuth;
  }

  /** Called by the login page after passphrase+TOTP succeed. Returns the redirect URL with the code. */
  approve(id: string, granted: Scope[]): string {
    const p = this.getPending(id);
    if (!p) throw new InvalidGrantError('Authorization request expired');
    const scopes = granted.filter((s) => this.grantable().includes(s));
    const finalScopes = parseKnownScopes(scopes.join(' '));
    if (!finalScopes.length) throw new InvalidScopeError('No scopes granted');
    const code = newToken('code');
    this.store.tx(() => {
      this.store.db.prepare('DELETE FROM auth_requests WHERE id = ?').run(id);
      this.store.db
        .prepare('INSERT INTO auth_codes (code_hash, client_id, data, expires_at) VALUES (?, ?, ?, ?)')
        .run(sha256(code), p.client_id, JSON.stringify({ ...p, scopes: finalScopes }), now() + CODE_TTL);
    });
    log.audit('oauth_consent_granted', { client_id: p.client_id, scopes: finalScopes.join(' ') });
    const url = new URL(p.redirect_uri);
    url.searchParams.set('code', code);
    if (p.state) url.searchParams.set('state', p.state);
    return url.href;
  }

  deny(id: string): string | undefined {
    const p = this.getPending(id);
    this.store.db.prepare('DELETE FROM auth_requests WHERE id = ?').run(id);
    if (!p) return undefined;
    const url = new URL(p.redirect_uri);
    url.searchParams.set('error', 'access_denied');
    if (p.state) url.searchParams.set('state', p.state);
    return url.href;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = this.store.db
      .prepare('SELECT client_id, data, expires_at FROM auth_codes WHERE code_hash = ?')
      .get(sha256(code)) as { client_id: string; data: string; expires_at: number } | undefined;
    if (!row || row.client_id !== client.client_id || row.expires_at < now())
      throw new InvalidGrantError('Invalid or expired authorization code');
    return (JSON.parse(row.data) as PendingAuth).code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    this.checkResource(resource);
    const p = this.store.tx(() => {
      const row = this.store.db
        .prepare('SELECT client_id, data, expires_at FROM auth_codes WHERE code_hash = ?')
        .get(sha256(code)) as { client_id: string; data: string; expires_at: number } | undefined;
      // One-time use: delete before validating.
      this.store.db.prepare('DELETE FROM auth_codes WHERE code_hash = ?').run(sha256(code));
      return row;
    });
    if (!p || p.client_id !== client.client_id || p.expires_at < now())
      throw new InvalidGrantError('Invalid or expired authorization code');
    const pending = JSON.parse(p.data) as PendingAuth;
    if (redirectUri !== undefined && redirectUri !== pending.redirect_uri)
      throw new InvalidGrantError('redirect_uri mismatch');
    this.touchClient(client.client_id);
    log.audit('oauth_token_issued', { client_id: client.client_id, grant: 'authorization_code' });
    return this.issue(client.client_id, pending.scopes, randomId(16));
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    this.checkResource(resource);
    const hash = sha256(refreshToken);
    const result = this.store.tx(() => {
      const row = this.store.db
        .prepare('SELECT client_id, family, scopes, expires_at, used_at FROM refresh_tokens WHERE token_hash = ?')
        .get(hash) as
        | { client_id: string; family: string; scopes: string; expires_at: number; used_at: number | null }
        | undefined;
      if (!row || row.client_id !== client.client_id || row.expires_at < now()) return { error: 'invalid' as const };
      if (row.used_at) {
        // Replay of a rotated refresh token → assume theft, kill the whole family.
        this.revokeFamily(row.family);
        return { error: 'reuse' as const, family: row.family };
      }
      this.store.db.prepare('UPDATE refresh_tokens SET used_at = ? WHERE token_hash = ?').run(now(), hash);
      return { row };
    });
    if ('error' in result) {
      if (result.error === 'reuse')
        log.audit('oauth_refresh_reuse_detected', { client_id: client.client_id, family: result.family });
      throw new InvalidGrantError('Invalid refresh token');
    }
    const granted = result.row.scopes.split(' ') as Scope[];
    let next = granted;
    if (scopes?.length) {
      const req = parseKnownScopes(scopes.join(' '));
      if (req.some((s) => !granted.includes(s))) throw new InvalidScopeError('Cannot widen scopes on refresh');
      next = req;
    }
    this.touchClient(client.client_id);
    return this.issue(client.client_id, next, result.row.family);
  }

  private issue(clientId: string, scopes: Scope[], family: string): OAuthTokens {
    const at = newToken('at');
    const rt = newToken('rt');
    const t = now();
    const res = this.cfg.resourceUrl.href;
    this.store.db
      .prepare(
        'INSERT INTO access_tokens (token_hash, client_id, family, scopes, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(sha256(at), clientId, family, scopes.join(' '), res, t + this.cfg.accessTokenTtl);
    this.store.db
      .prepare(
        'INSERT INTO refresh_tokens (token_hash, client_id, family, scopes, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(sha256(rt), clientId, family, scopes.join(' '), res, t + this.cfg.refreshTokenTtl);
    return {
      access_token: at,
      token_type: 'Bearer',
      expires_in: this.cfg.accessTokenTtl,
      refresh_token: rt,
      scope: scopes.join(' '),
    };
  }

  private revokeFamily(family: string): void {
    this.store.db.prepare('DELETE FROM access_tokens WHERE family = ?').run(family);
    this.store.db.prepare('DELETE FROM refresh_tokens WHERE family = ?').run(family);
  }

  private touchClient(clientId: string): void {
    this.store.db.prepare('UPDATE clients SET last_used_at = ? WHERE client_id = ?').run(now(), clientId);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (token.length > 200) throw new InvalidTokenError('Invalid token');
    const resource = this.cfg.resourceUrl;
    if (token.startsWith('zmcp_pat_')) {
      const row = this.apiTokens.verify(token);
      if (!row) throw new InvalidTokenError('Invalid or revoked token');
      return {
        token,
        clientId: `pat:${row.id}`,
        scopes: row.scopes,
        // Static tokens may not expire; report a rolling expiry so the middleware accepts them.
        expiresAt: row.expires_at ?? now() + 3600,
        resource,
        extra: { principal: `pat:${row.id}:${row.name}` },
      };
    }
    if (!token.startsWith('zmcp_at_')) throw new InvalidTokenError('Invalid token');
    const row = this.store.db
      .prepare('SELECT client_id, scopes, resource, expires_at FROM access_tokens WHERE token_hash = ?')
      .get(sha256(token)) as { client_id: string; scopes: string; resource: string; expires_at: number } | undefined;
    if (!row || row.expires_at < now()) throw new InvalidTokenError('Invalid or expired token');
    if (!sameResource(row.resource, resource.href)) throw new InvalidTokenError('Token audience mismatch');
    return {
      token,
      clientId: row.client_id,
      scopes: row.scopes.split(' '),
      expiresAt: row.expires_at,
      resource,
      extra: { principal: `oauth:${row.client_id}` },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const hash = sha256(request.token);
    const fam =
      (this.store.db
        .prepare('SELECT family FROM refresh_tokens WHERE token_hash = ? AND client_id = ?')
        .get(hash, client.client_id) as { family: string } | undefined) ??
      (this.store.db
        .prepare('SELECT family FROM access_tokens WHERE token_hash = ? AND client_id = ?')
        .get(hash, client.client_id) as { family: string } | undefined);
    if (fam) {
      this.revokeFamily(fam.family);
      log.audit('oauth_token_revoked', { client_id: client.client_id });
    }
  }

  /** CLI helpers. */
  listClients(): Array<{ client_id: string; client_name?: string; redirect_uris: string[]; last_used_at: number }> {
    return (
      this.store.db.prepare('SELECT data, last_used_at FROM clients ORDER BY created_at').all() as Array<{
        data: string;
        last_used_at: number;
      }>
    ).map((r) => {
      const c = JSON.parse(r.data) as OAuthClientInformationFull;
      return {
        client_id: c.client_id,
        client_name: c.client_name,
        redirect_uris: c.redirect_uris,
        last_used_at: r.last_used_at,
      };
    });
  }

  revokeClient(clientId: string): boolean {
    return this.store.tx(() => {
      this.store.db.prepare('DELETE FROM access_tokens WHERE client_id = ?').run(clientId);
      this.store.db.prepare('DELETE FROM refresh_tokens WHERE client_id = ?').run(clientId);
      this.store.db.prepare('DELETE FROM auth_codes WHERE client_id = ?').run(clientId);
      return Number(this.store.db.prepare('DELETE FROM clients WHERE client_id = ?').run(clientId).changes) > 0;
    });
  }
}

/** Keeps only scopes this server knows, ignoring unknown ones (clients often send extras). */
function parseKnownScopes(s: string): Scope[] {
  const known = s.split(/\s+/).filter((x) => (SCOPES as readonly string[]).includes(x));
  return parseScopes(known);
}
