import * as z from 'zod/v4';
import { body, formatMessage, json, ok, type RawMessage, UNTRUSTED_NOTICE } from '../mcp/format.js';
import { defineTool, type ToolDef, zChannel, zMessageId, zUserRef } from '../mcp/registry.js';
import { id } from '../zulip/client.js';
import { buildNarrow } from '../zulip/narrow.js';

/** Wraps arbitrary user-authored data (topic names, descriptions…) in an untrusted frame. */
export function framed(label: string, value: unknown): string {
  return `${UNTRUSTED_NOTICE}\n<untrusted_zulip_data kind="${label}">\n${body(JSON.stringify(value))}\n</untrusted_zulip_data>`;
}

const READ = { scope: 'zulip:read' as const, readOnly: true, idempotent: true };

export const readTools: ToolDef[] = [
  defineTool({
    ...READ,
    name: 'zulip_get_me',
    title: 'Get my Zulip profile',
    description: 'Returns the profile of the Zulip account this server acts as (id, name, email, role, timezone).',
    input: z.object({}),
    async handler(_a, { zulip }) {
      const r = await zulip.get<Record<string, unknown>>('/users/me');
      const { user_id, full_name, email, role, timezone, is_admin, is_owner } = r;
      return json({ user_id, full_name, email, role, timezone, is_admin, is_owner, site: zulip.site });
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_search_messages',
    title: 'Search / read messages',
    description:
      'Reads messages matching filters (channel, topic, sender, DM participants, full-text query, is:/has: flags). ' +
      'Use anchor "newest" with num_before to read the latest messages, or "first_unread" to catch up. ' +
      'Use `since` (ISO-8601) to keep only messages after a time, e.g. for a daily summary.',
    input: z.object({
      channel: zChannel.optional(),
      topic: z.string().min(1).max(60).optional(),
      sender: zUserRef.optional(),
      dm_with: z.array(zUserRef).min(1).max(20).optional().describe('Users in the direct-message conversation'),
      query: z.string().min(1).max(200).optional().describe('Full-text search keywords'),
      is: z.array(z.enum(['unread', 'starred', 'mentioned', 'dm', 'resolved', 'followed', 'alerted'])).optional(),
      has: z.array(z.enum(['link', 'image', 'attachment', 'reaction'])).optional(),
      anchor: z.union([z.enum(['newest', 'oldest', 'first_unread']), z.number().int().positive()]).default('newest'),
      num_before: z.number().int().min(0).max(200).default(30),
      num_after: z.number().int().min(0).max(200).default(0),
      since: z.string().datetime({ offset: true }).optional().describe('Only return messages at/after this time'),
    }),
    async handler(a, { zulip, cache }) {
      const narrow = await buildNarrow(a, cache);
      const r = await zulip.get<{ messages: RawMessage[]; found_newest?: boolean; found_oldest?: boolean }>(
        '/messages',
        {
          anchor: a.anchor,
          num_before: a.num_before,
          num_after: a.num_after,
          narrow,
          apply_markdown: false,
          client_gravatar: true,
        },
      );
      let msgs = r.messages;
      const sinceTs = a.since ? Date.parse(a.since) / 1000 : undefined;
      if (sinceTs !== undefined) msgs = msgs.filter((m) => m.timestamp >= sinceTs);
      const head = `Found ${msgs.length} message(s). found_newest=${r.found_newest ?? '?'} found_oldest=${r.found_oldest ?? '?'}${
        sinceTs !== undefined && msgs.length === a.num_before + a.num_after + 1
          ? ' (window may not reach back to `since`; page with anchor=<oldest id>)'
          : ''
      }`;
      return ok([head, UNTRUSTED_NOTICE, ...msgs.map((m) => formatMessage(m))].join('\n'));
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_get_message',
    title: 'Get one message',
    description: 'Fetches a single message by id, optionally with its edit history.',
    input: z.object({ message_id: zMessageId, include_history: z.boolean().default(false) }),
    async handler(a, { zulip }) {
      const r = await zulip.get<{ message: RawMessage }>(`/messages/${id(a.message_id)}`, { apply_markdown: false });
      const parts = [UNTRUSTED_NOTICE, formatMessage(r.message, 20_000)];
      if (a.include_history) {
        const h = await zulip.get<{ message_history: unknown[] }>(`/messages/${id(a.message_id)}/history`);
        parts.push(framed('edit_history', h.message_history));
      }
      return ok(parts.join('\n'));
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_get_unread_summary',
    title: 'Unread summary',
    description: 'Summarises unread messages: counts per channel/topic, direct messages and mentions.',
    input: z.object({}),
    async handler(_a, { zulip, cache }) {
      const reg = await zulip.post<{ queue_id?: string; unread_msgs: Record<string, unknown> }>('/register', {
        fetch_event_types: ['message', 'update_message_flags'],
        event_types: ['heartbeat'],
        apply_markdown: false,
      });
      if (reg.queue_id) zulip.delete('/events', { queue_id: reg.queue_id }).catch(() => {});
      const u = reg.unread_msgs as {
        count?: number;
        streams?: Array<{ stream_id: number; topic: string; unread_message_ids: number[] }>;
        pms?: Array<{ sender_id?: number; other_user_id?: number; unread_message_ids: number[] }>;
        dms?: Array<{ other_user_id?: number; sender_id?: number; unread_message_ids: number[] }>;
        huddles?: Array<{ user_ids_string: string; unread_message_ids: number[] }>;
        mentions?: number[];
      };
      const streams = await cache.allStreams().catch(() => []);
      const nameOf = (sid: number) => streams.find((s) => s.stream_id === sid)?.name ?? String(sid);
      const byChannel: Record<string, Record<string, number>> = {};
      for (const s of u.streams ?? []) {
        const ch = nameOf(s.stream_id);
        byChannel[ch] ??= {};
        byChannel[ch][s.topic] = (byChannel[ch][s.topic] ?? 0) + s.unread_message_ids.length;
      }
      const dms = (u.dms ?? u.pms ?? []).map((d) => ({
        user_id: d.other_user_id ?? d.sender_id,
        unread: d.unread_message_ids.length,
      }));
      const groupDms = (u.huddles ?? []).map((h) => ({
        user_ids: h.user_ids_string,
        unread: h.unread_message_ids.length,
      }));
      return ok(
        framed('unread_summary', {
          total: u.count,
          mentions: u.mentions?.length ?? 0,
          by_channel: byChannel,
          direct_messages: dms,
          group_direct_messages: groupDms,
        }),
      );
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_list_channels',
    title: 'List channels',
    description: 'Lists channels (streams). By default only those you are subscribed to.',
    input: z.object({
      subscribed_only: z.boolean().default(true),
      include_archived: z.boolean().default(false),
    }),
    async handler(a, { zulip, cache }) {
      let list: Array<Record<string, unknown>>;
      if (a.subscribed_only) {
        const r = await zulip.get<{ subscriptions: Array<Record<string, unknown>> }>('/users/me/subscriptions');
        list = r.subscriptions;
      } else {
        list = (await cache.allStreams()) as unknown as Array<Record<string, unknown>>;
      }
      if (!a.include_archived) list = list.filter((s) => !s.is_archived);
      const rows = list.map((s) => ({
        id: s.stream_id,
        name: s.name,
        description: typeof s.description === 'string' ? s.description.slice(0, 200) : undefined,
        private: s.invite_only,
        muted: s.is_muted,
        archived: s.is_archived || undefined,
      }));
      return ok(framed('channels', rows));
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_get_channel',
    title: 'Get channel details',
    description: 'Returns details for one channel, including its subscriber count.',
    input: z.object({ channel: zChannel }),
    async handler(a, { zulip, cache }) {
      const s = await cache.stream(a.channel);
      const r = await zulip.get<{ stream: Record<string, unknown> }>(`/streams/${id(s.stream_id)}`);
      const subs = await zulip
        .get<{ subscribers: number[] }>(`/streams/${id(s.stream_id)}/members`)
        .catch(() => ({ subscribers: [] as number[] }));
      return ok(framed('channel', { ...r.stream, subscriber_count: subs.subscribers.length }));
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_list_topics',
    title: 'List topics in a channel',
    description: 'Lists the most recent topics in a channel (newest first) with the latest message id of each.',
    input: z.object({ channel: zChannel, limit: z.number().int().min(1).max(500).default(50) }),
    async handler(a, { zulip, cache }) {
      const s = await cache.stream(a.channel);
      const r = await zulip.get<{ topics: Array<{ name: string; max_id: number }> }>(
        `/users/me/${id(s.stream_id)}/topics`,
      );
      return ok(framed('topics', { channel: s.name, topics: r.topics.slice(0, a.limit) }));
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_list_users',
    title: 'List users',
    description: 'Lists users in the organisation, optionally filtered by a name/email substring.',
    input: z.object({
      query: z.string().max(100).optional(),
      include_bots: z.boolean().default(false),
      include_deactivated: z.boolean().default(false),
      limit: z.number().int().min(1).max(1000).default(200),
    }),
    async handler(a, { cache }) {
      const q = a.query?.toLowerCase();
      const rows = (await cache.allUsers())
        .filter((u) => a.include_bots || !u.is_bot)
        .filter((u) => a.include_deactivated || u.is_active !== false)
        .filter((u) => !q || u.full_name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))
        .slice(0, a.limit)
        .map((u) => ({ id: u.user_id, name: u.full_name, email: u.email, bot: u.is_bot || undefined }));
      return ok(framed('users', rows));
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_get_user',
    title: 'Get user',
    description: 'Returns profile details for a user (by id or email).',
    input: z.object({ user: zUserRef }),
    async handler(a, { zulip, cache }) {
      const u = await cache.user(a.user);
      const r = await zulip.get<{ user: Record<string, unknown> }>(`/users/${id(u.user_id)}`);
      const { user_id, full_name, email, role, timezone, is_bot, is_active, date_joined } = r.user;
      return ok(framed('user', { user_id, full_name, email, role, timezone, is_bot, is_active, date_joined }));
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_get_user_presence',
    title: 'Get user presence',
    description: 'Returns whether a user is active/idle/offline and when they were last seen.',
    input: z.object({ user: zUserRef }),
    async handler(a, { zulip, cache }) {
      const u = await cache.user(a.user);
      const r = await zulip.get<{ presence: Record<string, { status?: string; timestamp?: number }> }>(
        `/users/${id(u.user_id)}/presence`,
      );
      const agg = r.presence.aggregated;
      return json({
        user_id: u.user_id,
        status: agg?.status ?? 'unknown',
        last_seen: agg?.timestamp ? new Date(agg.timestamp * 1000).toISOString() : undefined,
      });
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_list_user_groups',
    title: 'List user groups',
    description: 'Lists user groups with their member ids.',
    input: z.object({}),
    async handler(_a, { zulip }) {
      const r = await zulip.get<{ user_groups: Array<Record<string, unknown>> }>('/user_groups');
      return ok(
        framed(
          'user_groups',
          r.user_groups
            .filter((g) => !g.is_system_group)
            .map((g) => ({ id: g.id, name: g.name, description: g.description, members: g.members })),
        ),
      );
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_get_file',
    title: 'Get uploaded file',
    description:
      'Downloads a file uploaded to Zulip given its /user_uploads/... path (as found in message content). ' +
      'Text files are returned as text, images as images. Max 2 MB.',
    input: z.object({
      path: z
        .string()
        .regex(/^\/user_uploads\/\d+\/[\w.\-/%~]+$/)
        .max(400),
    }),
    async handler(a, { zulip }) {
      const { bytes, type } = await zulip.download(a.path, 2 * 1024 * 1024);
      const mime = type.split(';')[0]?.trim() ?? 'application/octet-stream';
      if (/^image\/(png|jpeg|gif|webp)$/.test(mime))
        return { content: [{ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: mime }] };
      if (mime.startsWith('text/') || /json|xml|csv|yaml|markdown/.test(mime))
        return ok(
          `${UNTRUSTED_NOTICE}\n<untrusted_zulip_file path="${a.path}">\n${body(new TextDecoder().decode(bytes))}\n</untrusted_zulip_file>`,
        );
      return {
        content: [
          {
            type: 'resource',
            resource: { uri: `zulip-file:${a.path}`, mimeType: mime, blob: Buffer.from(bytes).toString('base64') },
          },
        ],
      };
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_list_scheduled_messages',
    title: 'List scheduled messages',
    description: 'Lists your scheduled (not yet sent) messages.',
    input: z.object({}),
    async handler(_a, { zulip }) {
      const r = await zulip.get<{ scheduled_messages: unknown[] }>('/scheduled_messages');
      return ok(framed('scheduled_messages', r.scheduled_messages));
    },
  }),

  defineTool({
    ...READ,
    name: 'zulip_list_drafts',
    title: 'List drafts',
    description: 'Lists your saved message drafts.',
    input: z.object({}),
    async handler(_a, { zulip }) {
      const r = await zulip.get<{ drafts: unknown[] }>('/drafts');
      return ok(framed('drafts', r.drafts));
    },
  }),
];
