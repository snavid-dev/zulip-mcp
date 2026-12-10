import { type ZulipClient, ZulipError } from './client.js';

export interface Stream {
  stream_id: number;
  name: string;
  description?: string;
  invite_only?: boolean;
  is_archived?: boolean;
}

export interface User {
  user_id: number;
  email: string;
  full_name: string;
  is_bot?: boolean;
  is_active?: boolean;
  role?: number;
  timezone?: string;
}

/** Small TTL caches for channel and user lookups (name/email → id). */
export class LookupCache {
  private streams?: { at: number; list: Stream[] };
  private users?: { at: number; list: User[] };

  constructor(
    private readonly zulip: ZulipClient,
    private readonly streamTtlMs = 60_000,
    private readonly userTtlMs = 300_000,
  ) {}

  invalidateStreams(): void {
    this.streams = undefined;
  }

  async allStreams(): Promise<Stream[]> {
    if (this.streams && Date.now() - this.streams.at < this.streamTtlMs) return this.streams.list;
    const r = await this.zulip.get<{ streams: Stream[] }>('/streams', { include_all: true });
    this.streams = { at: Date.now(), list: r.streams };
    return r.streams;
  }

  /** Resolves a channel given by numeric id or (case-insensitive) name. */
  async stream(ref: string | number): Promise<Stream> {
    const list = await this.allStreams();
    const asNum = typeof ref === 'number' ? ref : /^\d+$/.test(ref) ? Number(ref) : undefined;
    let found = asNum !== undefined ? list.find((s) => s.stream_id === asNum) : undefined;
    if (!found && typeof ref === 'string') {
      const name = ref.replace(/^#/, '').trim().toLowerCase();
      found = list.find((s) => s.name.toLowerCase() === name);
    }
    if (!found) {
      // Fall back to a direct lookup in case the cache is stale.
      if (typeof ref === 'string' && asNum === undefined) {
        try {
          const r = await this.zulip.get<{ stream_id: number }>('/get_stream_id', { stream: ref.replace(/^#/, '') });
          this.invalidateStreams();
          return { stream_id: r.stream_id, name: ref.replace(/^#/, '') };
        } catch {
          /* fall through */
        }
      }
      throw new ZulipError(`Channel not found: ${String(ref)}`, 404, 'BAD_REQUEST');
    }
    return found;
  }

  async allUsers(): Promise<User[]> {
    if (this.users && Date.now() - this.users.at < this.userTtlMs) return this.users.list;
    const r = await this.zulip.get<{ members: User[] }>('/users');
    this.users = { at: Date.now(), list: r.members };
    return r.members;
  }

  /** Resolves a user given by numeric id or email. */
  async user(ref: string | number): Promise<User> {
    const list = await this.allUsers();
    const asNum = typeof ref === 'number' ? ref : /^\d+$/.test(ref) ? Number(ref) : undefined;
    const found =
      asNum !== undefined
        ? list.find((u) => u.user_id === asNum)
        : list.find((u) => u.email.toLowerCase() === String(ref).toLowerCase());
    if (!found) throw new ZulipError(`User not found: ${String(ref)}`, 404, 'BAD_REQUEST');
    return found;
  }
}
