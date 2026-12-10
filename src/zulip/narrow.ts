import type { LookupCache } from './cache.js';

export interface NarrowTerm {
  operator: string;
  operand: string | number | number[];
  negated?: boolean;
}

export interface NarrowInput {
  channel?: string | number;
  topic?: string;
  sender?: string | number;
  dm_with?: Array<string | number>;
  query?: string;
  is?: Array<'unread' | 'starred' | 'mentioned' | 'dm' | 'resolved' | 'followed' | 'alerted'>;
  has?: Array<'link' | 'image' | 'attachment' | 'reaction'>;
}

/** Builds a Zulip narrow from typed fields, resolving names/emails to ids. */
export async function buildNarrow(n: NarrowInput, cache: LookupCache): Promise<NarrowTerm[]> {
  const out: NarrowTerm[] = [];
  if (n.channel !== undefined) {
    const s = await cache.stream(n.channel);
    // `stream` is accepted by every Zulip version (newer ones also accept `channel`).
    out.push({ operator: 'stream', operand: s.stream_id });
  }
  if (n.topic !== undefined) out.push({ operator: 'topic', operand: n.topic });
  if (n.sender !== undefined) {
    const u = await cache.user(n.sender);
    out.push({ operator: 'sender', operand: u.user_id });
  }
  if (n.dm_with?.length) {
    const ids = await Promise.all(n.dm_with.map(async (r) => (await cache.user(r)).user_id));
    out.push({ operator: 'dm', operand: ids });
  }
  if (n.query) out.push({ operator: 'search', operand: n.query });
  for (const i of n.is ?? []) out.push({ operator: 'is', operand: i });
  for (const h of n.has ?? []) out.push({ operator: 'has', operand: h });
  return out;
}
