import * as z from 'zod/v4';
import { fail, json } from '../mcp/format.js';
import { defineTool, type ToolDef, zChannel, zMessageId, zTopic, zUserRef } from '../mcp/registry.js';
import type { LookupCache } from '../zulip/cache.js';
import { id } from '../zulip/client.js';

const WRITE = { scope: 'zulip:write' as const, readOnly: false };
const zContent = z.string().min(1).max(10_000).describe('Message text (Zulip markdown)');

async function userIds(refs: Array<string | number>, cache: LookupCache): Promise<number[]> {
  return Promise.all(refs.map(async (r) => (await cache.user(r)).user_id));
}

/** Resolves the recipient of a channel or DM message into Zulip's {type,to,topic}. */
const zTarget = z.object({
  channel: zChannel.optional(),
  topic: zTopic.optional(),
  dm_to: z.array(zUserRef).min(1).max(20).optional().describe('Recipients for a direct message'),
});
async function target(
  a: z.infer<typeof zTarget>,
  cache: LookupCache,
): Promise<{ type: 'stream' | 'private'; to: number | number[]; topic?: string }> {
  if (a.channel !== undefined && a.dm_to) throw new Error('Give either channel+topic or dm_to, not both');
  if (a.channel !== undefined) {
    if (!a.topic) throw new Error('topic is required for channel messages');
    return { type: 'stream', to: (await cache.stream(a.channel)).stream_id, topic: a.topic };
  }
  if (a.dm_to) return { type: 'private', to: await userIds(a.dm_to, cache) };
  throw new Error('Give channel+topic or dm_to');
}

const VISIBILITY = { inherit: 0, muted: 1, unmuted: 2, followed: 3 } as const;

export const writeTools: ToolDef[] = [
  defineTool({
    ...WRITE,
    name: 'zulip_send_channel_message',
    title: 'Send channel message',
    description:
      'Posts a message to a channel topic. Sending to a topic name that does not exist yet creates that topic.',
    input: z.object({ channel: zChannel, topic: zTopic, content: zContent }),
    async handler(a, { zulip, cache }) {
      const s = await cache.stream(a.channel);
      const r = await zulip.post<{ id: number }>('/messages', {
        type: 'stream',
        to: s.stream_id,
        topic: a.topic,
        content: a.content,
      });
      return json({ sent: true, message_id: r.id, channel: s.name, topic: a.topic });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_send_direct_message',
    title: 'Send direct message',
    description: 'Sends a direct (private) message to one or more users.',
    input: z.object({ to: z.array(zUserRef).min(1).max(20), content: zContent }),
    async handler(a, { zulip, cache }) {
      const to = await userIds(a.to, cache);
      const r = await zulip.post<{ id: number }>('/messages', { type: 'private', to, content: a.content });
      return json({ sent: true, message_id: r.id, to });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_edit_message',
    title: 'Edit my message',
    description: 'Edits the content and/or topic of one of your own messages (only that single message).',
    idempotent: true,
    input: z.object({ message_id: zMessageId, content: zContent.optional(), topic: zTopic.optional() }),
    async handler(a, { zulip }) {
      if (!a.content && !a.topic) return fail('Provide content and/or topic');
      await zulip.patch(`/messages/${id(a.message_id)}`, {
        content: a.content,
        topic: a.topic,
        propagate_mode: a.topic ? 'change_one' : undefined,
      });
      return json({ edited: true, message_id: a.message_id });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_add_reaction',
    title: 'Add emoji reaction',
    description: 'Adds an emoji reaction (e.g. "thumbs_up", "check", "eyes") to a message.',
    idempotent: true,
    input: z.object({ message_id: zMessageId, emoji_name: z.string().min(1).max(60) }),
    async handler(a, { zulip }) {
      await zulip.post(`/messages/${id(a.message_id)}/reactions`, { emoji_name: a.emoji_name });
      return json({ reacted: true });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_remove_reaction',
    title: 'Remove emoji reaction',
    description: 'Removes your emoji reaction from a message.',
    idempotent: true,
    input: z.object({ message_id: zMessageId, emoji_name: z.string().min(1).max(60) }),
    async handler(a, { zulip }) {
      await zulip.delete(`/messages/${id(a.message_id)}/reactions`, { emoji_name: a.emoji_name });
      return json({ removed: true });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_update_message_flags',
    title: 'Star / mark messages',
    description: 'Adds or removes the "read" or "starred" flag on specific messages.',
    idempotent: true,
    input: z.object({
      message_ids: z.array(zMessageId).min(1).max(500),
      flag: z.enum(['read', 'starred']),
      op: z.enum(['add', 'remove']),
    }),
    async handler(a, { zulip }) {
      const r = await zulip.post<{ messages: number[] }>('/messages/flags', {
        messages: a.message_ids,
        op: a.op,
        flag: a.flag,
      });
      return json({ updated: r.messages?.length ?? a.message_ids.length });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_mark_as_read',
    title: 'Mark as read',
    description: 'Marks a topic, a whole channel, or (with no arguments) everything as read.',
    idempotent: true,
    input: z.object({ channel: zChannel.optional(), topic: zTopic.optional() }),
    async handler(a, { zulip, cache }) {
      if (a.topic && a.channel === undefined) return fail('topic requires channel');
      if (a.channel !== undefined) {
        const s = await cache.stream(a.channel);
        if (a.topic) await zulip.post('/mark_topic_as_read', { stream_id: s.stream_id, topic_name: a.topic });
        else await zulip.post('/mark_stream_as_read', { stream_id: s.stream_id });
      } else {
        await zulip.post('/mark_all_as_read');
      }
      return json({ marked_read: true });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_create_channel',
    title: 'Create channel',
    description: 'Creates a new channel (and subscribes you, plus optional other users).',
    input: z.object({
      name: z.string().min(1).max(60),
      description: z.string().max(1024).optional(),
      private: z.boolean().default(false),
      members: z.array(zUserRef).max(500).optional(),
    }),
    async handler(a, { zulip, cache }) {
      const principals = a.members ? await userIds(a.members, cache) : undefined;
      const r = await zulip.post('/users/me/subscriptions', {
        subscriptions: [{ name: a.name, description: a.description ?? '' }],
        invite_only: a.private,
        principals,
      });
      cache.invalidateStreams();
      return json({ created: true, name: a.name, result: { already_subscribed: r.already_subscribed } });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_subscribe',
    title: 'Subscribe to channels',
    description: 'Subscribes you (or given users) to existing channels.',
    idempotent: true,
    input: z.object({
      channels: z.array(z.string().min(1).max(60)).min(1).max(50),
      users: z.array(zUserRef).max(500).optional(),
    }),
    async handler(a, { zulip, cache }) {
      const principals = a.users ? await userIds(a.users, cache) : undefined;
      await zulip.post('/users/me/subscriptions', {
        subscriptions: a.channels.map((name) => ({ name: name.replace(/^#/, '') })),
        principals,
      });
      cache.invalidateStreams();
      return json({ subscribed: a.channels });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_set_topic_visibility',
    title: 'Mute / follow topic',
    description: 'Sets your visibility policy for a topic: muted, unmuted, followed or inherit.',
    idempotent: true,
    input: z.object({ channel: zChannel, topic: zTopic, policy: z.enum(['muted', 'unmuted', 'followed', 'inherit']) }),
    async handler(a, { zulip, cache }) {
      const s = await cache.stream(a.channel);
      await zulip.post('/user_topics', {
        stream_id: s.stream_id,
        topic: a.topic,
        visibility_policy: VISIBILITY[a.policy],
      });
      return json({ updated: true, policy: a.policy });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_set_my_status',
    title: 'Set my status',
    description: 'Sets your Zulip status text/emoji, or clears it when both are empty.',
    idempotent: true,
    input: z.object({ status_text: z.string().max(60).default(''), emoji_name: z.string().max(60).default('') }),
    async handler(a, { zulip }) {
      await zulip.post('/users/me/status', { status_text: a.status_text, emoji_name: a.emoji_name });
      return json({ updated: true });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_upload_file',
    title: 'Upload file',
    description:
      'Uploads a file and returns a markdown link you can put in a message. Provide `text` for text files or `content_base64` for binary.',
    input: z.object({
      filename: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[^/\\]+$/),
      text: z.string().optional(),
      content_base64: z.string().optional(),
      mime_type: z.string().max(100).default('application/octet-stream'),
    }),
    async handler(a, { zulip, cfg }) {
      if (cfg.maxUploadBytes === 0) return fail('Uploads are disabled on this server');
      if ((a.text === undefined) === (a.content_base64 === undefined))
        return fail('Provide exactly one of text or content_base64');
      const data =
        a.text !== undefined ? new TextEncoder().encode(a.text) : Buffer.from(a.content_base64 ?? '', 'base64');
      if (data.byteLength > cfg.maxUploadBytes) return fail(`File too large (max ${cfg.maxUploadBytes} bytes)`);
      const mime = a.text !== undefined && a.mime_type === 'application/octet-stream' ? 'text/plain' : a.mime_type;
      const r = await zulip.upload(a.filename, data, mime);
      const uri = r.url ?? r.uri;
      return json({ uploaded: true, uri, markdown: `[${a.filename}](${uri})` });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_schedule_message',
    title: 'Schedule a message',
    description: 'Schedules a channel or direct message to be sent at a future time.',
    input: zTarget.extend({ content: zContent, send_at: z.string().datetime({ offset: true }) }),
    async handler(a, { zulip, cache }) {
      const t = await target(a, cache);
      const ts = Math.floor(Date.parse(a.send_at) / 1000);
      if (ts <= Date.now() / 1000) return fail('send_at must be in the future');
      const r = await zulip.post<{ scheduled_message_id: number }>('/scheduled_messages', {
        ...t,
        to: Array.isArray(t.to) ? t.to : t.to,
        content: a.content,
        scheduled_delivery_timestamp: ts,
      });
      return json({ scheduled: true, scheduled_message_id: r.scheduled_message_id, send_at: a.send_at });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_update_scheduled_message',
    title: 'Update scheduled message',
    description: 'Changes the content, topic or time of a scheduled message.',
    idempotent: true,
    input: z.object({
      scheduled_message_id: z.number().int().positive(),
      content: zContent.optional(),
      topic: zTopic.optional(),
      send_at: z.string().datetime({ offset: true }).optional(),
    }),
    async handler(a, { zulip }) {
      await zulip.patch(`/scheduled_messages/${id(a.scheduled_message_id)}`, {
        content: a.content,
        topic: a.topic,
        scheduled_delivery_timestamp: a.send_at ? Math.floor(Date.parse(a.send_at) / 1000) : undefined,
      });
      return json({ updated: true });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_delete_scheduled_message',
    title: 'Cancel scheduled message',
    description: 'Deletes (cancels) one of your scheduled messages.',
    destructive: true,
    idempotent: true,
    input: z.object({ scheduled_message_id: z.number().int().positive() }),
    async handler(a, { zulip }) {
      await zulip.delete(`/scheduled_messages/${id(a.scheduled_message_id)}`);
      return json({ deleted: true });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_create_draft',
    title: 'Create draft',
    description: 'Saves a message draft (channel+topic or DM) without sending it.',
    input: zTarget.extend({ content: z.string().max(10_000) }),
    async handler(a, { zulip, cache }) {
      const t = await target(a, cache);
      const r = await zulip.post<{ ids: number[] }>('/drafts', {
        drafts: [
          {
            type: t.type === 'stream' ? 'stream' : 'private',
            to: Array.isArray(t.to) ? t.to : [t.to],
            topic: t.topic ?? '',
            content: a.content,
            timestamp: Math.floor(Date.now() / 1000),
          },
        ],
      });
      return json({ created: true, draft_id: r.ids?.[0] });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_update_draft',
    title: 'Update draft',
    description: 'Replaces the content (and optionally recipient) of a saved draft.',
    idempotent: true,
    input: zTarget.extend({ draft_id: z.number().int().positive(), content: z.string().max(10_000) }),
    async handler(a, { zulip, cache }) {
      const t = await target(a, cache);
      await zulip.patch(`/drafts/${id(a.draft_id)}`, {
        draft: {
          type: t.type,
          to: Array.isArray(t.to) ? t.to : [t.to],
          topic: t.topic ?? '',
          content: a.content,
          timestamp: Math.floor(Date.now() / 1000),
        },
      });
      return json({ updated: true });
    },
  }),

  defineTool({
    ...WRITE,
    name: 'zulip_delete_draft',
    title: 'Delete draft',
    description: 'Deletes one of your saved drafts.',
    destructive: true,
    idempotent: true,
    input: z.object({ draft_id: z.number().int().positive() }),
    async handler(a, { zulip }) {
      await zulip.delete(`/drafts/${id(a.draft_id)}`);
      return json({ deleted: true });
    },
  }),
];
