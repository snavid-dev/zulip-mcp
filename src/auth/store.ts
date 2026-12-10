import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * SQLite persistence for OAuth clients, pending authorisations, codes,
 * access/refresh tokens and static API tokens. Tokens are stored only as
 * SHA-256 hashes.
 */
export class Store {
  readonly db: DatabaseSync;
  private purgeTimer?: NodeJS.Timeout;

  constructor(dataDir: string | ':memory:') {
    if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dataDir === ':memory:' ? ':memory:' : join(dataDir, 'zulip-mcp.db'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;

      CREATE TABLE IF NOT EXISTS clients (
        client_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS auth_requests (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        data TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS auth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        data TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS access_tokens (
        token_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        family TEXT NOT NULL,
        scopes TEXT NOT NULL,
        resource TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS access_tokens_family ON access_tokens(family);

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        family TEXT NOT NULL,
        scopes TEXT NOT NULL,
        resource TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS refresh_tokens_family ON refresh_tokens(family);

      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        last_used_at INTEGER,
        revoked_at INTEGER
      ) STRICT;

      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      ) STRICT;
    `);
  }

  /** Deletes expired rows every few minutes. */
  startPurge(intervalMs = 5 * 60_000): void {
    this.purge();
    this.purgeTimer = setInterval(() => this.purge(), intervalMs);
    this.purgeTimer.unref();
  }

  purge(): void {
    const now = Math.floor(Date.now() / 1000);
    this.db.prepare('DELETE FROM auth_requests WHERE expires_at < ?').run(now);
    this.db.prepare('DELETE FROM auth_codes WHERE expires_at < ?').run(now);
    this.db.prepare('DELETE FROM access_tokens WHERE expires_at < ?').run(now);
    this.db.prepare('DELETE FROM refresh_tokens WHERE expires_at < ?').run(now);
    // Forget OAuth clients unused for 30 days that hold no live refresh tokens.
    this.db
      .prepare(`DELETE FROM clients WHERE last_used_at < ? AND client_id NOT IN (SELECT client_id FROM refresh_tokens)`)
      .run(now - 30 * 86_400);
  }

  getKv(k: string): string | undefined {
    const row = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined;
    return row?.v;
  }

  setKv(k: string, v: string): void {
    this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  /** Runs `fn` in a transaction (IMMEDIATE so concurrent writers serialise). */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    this.db.close();
  }
}
