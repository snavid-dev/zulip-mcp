import { randomId } from '../auth/crypto.js';
import type { Store } from '../auth/store.js';

export const SOURCES = ['claude-code', 'claude-ai', 'chatgpt', 'other'] as const;
export type Source = (typeof SOURCES)[number];

export interface EntryInput {
  project: string;
  title: string;
  done: string[];
  in_progress: string[];
  blockers: string[];
  next: string[];
  source: Source;
  kind: 'chat' | 'note';
}

export interface Entry extends EntryInput {
  id: string;
  day: string;
  created_at: number;
  updated_at: number;
}

/** Common secret shapes; the work log must never hold credentials, even if a chat did. */
const SECRET_PATTERNS: RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\b(?:sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|zmcp_[a-z]+_[A-Za-z0-9_-]{20,})/g,
  /\b(?:password|passwd|passphrase|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/g,
];

export function redact(text: string): string {
  let t = text;
  for (const re of SECRET_PATTERNS) t = t.replace(re, '[redacted]');
  return t.replace(/\s+/g, ' ').trim();
}

function clean(input: EntryInput): EntryInput {
  const list = (xs: string[]) => xs.map(redact).filter(Boolean);
  return {
    ...input,
    project: redact(input.project),
    title: redact(input.title),
    done: list(input.done),
    in_progress: list(input.in_progress),
    blockers: list(input.blockers),
    next: list(input.next),
  };
}

/** Work-log entries, one row per saved chat or note, kept for a rolling number of days. */
export class WorklogStore {
  constructor(private readonly store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS worklog_entries (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS worklog_entries_day ON worklog_entries(day, created_at);
    `);
  }

  private row(r: { id: string; day: string; data: string; created_at: number; updated_at: number }): Entry {
    return {
      ...(JSON.parse(r.data) as EntryInput),
      id: r.id,
      day: r.day,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  create(day: string, input: EntryInput): Entry {
    const id = randomId(6);
    const now = Math.floor(Date.now() / 1000);
    this.store.db
      .prepare('INSERT INTO worklog_entries (id, day, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, day, JSON.stringify(clean(input)), now, now);
    return this.get(id) as Entry;
  }

  update(id: string, day: string, input: EntryInput): Entry | undefined {
    const r = this.store.db
      .prepare('UPDATE worklog_entries SET day = ?, data = ?, updated_at = ? WHERE id = ?')
      .run(day, JSON.stringify(clean(input)), Math.floor(Date.now() / 1000), id);
    return Number(r.changes) ? this.get(id) : undefined;
  }

  move(id: string, day: string): Entry | undefined {
    const r = this.store.db
      .prepare('UPDATE worklog_entries SET day = ?, updated_at = ? WHERE id = ?')
      .run(day, Math.floor(Date.now() / 1000), id);
    return Number(r.changes) ? this.get(id) : undefined;
  }

  get(id: string): Entry | undefined {
    const r = this.store.db.prepare('SELECT * FROM worklog_entries WHERE id = ?').get(id) as
      | Parameters<WorklogStore['row']>[0]
      | undefined;
    return r ? this.row(r) : undefined;
  }

  /** Entries with from <= day <= to, oldest first. */
  list(from: string, to: string): Entry[] {
    const rows = this.store.db
      .prepare('SELECT * FROM worklog_entries WHERE day >= ? AND day <= ? ORDER BY day, created_at, id')
      .all(from, to) as Array<Parameters<WorklogStore['row']>[0]>;
    return rows.map((r) => this.row(r));
  }

  count(day: string): number {
    const r = this.store.db.prepare('SELECT COUNT(*) AS n FROM worklog_entries WHERE day = ?').get(day) as {
      n: number;
    };
    return Number(r.n);
  }

  remove(id: string): Entry | undefined {
    const e = this.get(id);
    if (e) this.store.db.prepare('DELETE FROM worklog_entries WHERE id = ?').run(id);
    return e;
  }

  /** Deletes entries (and report bookkeeping) for days before `day`. Returns entries deleted. */
  purgeBefore(day: string): number {
    const r = this.store.db.prepare('DELETE FROM worklog_entries WHERE day < ?').run(day);
    this.store.db.prepare("DELETE FROM kv WHERE k >= 'worklog:report:' AND k < ?").run(`worklog:report:${day}`);
    return Number(r.changes);
  }
}
