import { parseScopes, type Scope } from '../config.js';
import { newToken, randomId, sha256 } from './crypto.js';
import type { Store } from './store.js';

export interface ApiTokenRow {
  id: string;
  name: string;
  scopes: Scope[];
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** Static, long-lived scoped tokens for API clients (Claude Code, Claude/OpenAI/xAI APIs, scripts). */
export class ApiTokens {
  constructor(private readonly store: Store) {}

  create(name: string, scopes: Scope[] | string, expiresInSec?: number): { id: string; token: string } {
    if (!/^[\w .:-]{1,64}$/.test(name)) throw new Error('Token name must be 1-64 chars of [A-Za-z0-9 _.:-]');
    const sc = parseScopes(scopes);
    if (!sc.length) throw new Error('At least one scope is required');
    const token = newToken('pat');
    const id = randomId(6);
    const now = Math.floor(Date.now() / 1000);
    this.store.db
      .prepare(
        'INSERT INTO api_tokens (id, name, token_hash, scopes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, name, sha256(token), sc.join(' '), now, expiresInSec ? now + expiresInSec : null);
    return { id, token };
  }

  list(): ApiTokenRow[] {
    const rows = this.store.db
      .prepare(
        'SELECT id, name, scopes, created_at, expires_at, last_used_at, revoked_at FROM api_tokens ORDER BY created_at',
      )
      .all() as Array<Omit<ApiTokenRow, 'scopes'> & { scopes: string }>;
    return rows.map((r) => ({ ...r, scopes: r.scopes.split(' ') as Scope[] }));
  }

  revoke(id: string): boolean {
    const r = this.store.db
      .prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(Math.floor(Date.now() / 1000), id);
    return Number(r.changes) > 0;
  }

  /** Returns the token row if valid (not expired / revoked), updating last_used_at at most once a minute. */
  verify(token: string): ApiTokenRow | undefined {
    const now = Math.floor(Date.now() / 1000);
    const row = this.store.db
      .prepare(
        'SELECT id, name, scopes, created_at, expires_at, last_used_at, revoked_at FROM api_tokens WHERE token_hash = ?',
      )
      .get(sha256(token)) as (Omit<ApiTokenRow, 'scopes'> & { scopes: string }) | undefined;
    if (!row || row.revoked_at || (row.expires_at && row.expires_at < now)) return undefined;
    if (!row.last_used_at || now - row.last_used_at > 60)
      this.store.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now, row.id);
    return { ...row, scopes: row.scopes.split(' ') as Scope[] };
  }
}
