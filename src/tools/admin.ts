import * as z from 'zod/v4';
import { fail, json } from '../mcp/format.js';
import { defineTool, type ToolDef, zChannel, zMessageId, zTopic, zUserRef } from '../mcp/registry.js';
import type { LookupCache } from '../zulip/cache.js';
import { id, type ZulipClient } from '../zulip/client.js';

const ADMIN = { scope: 'zulip:admin' as const, readOnly: false };
const RESOLVED_PREFIX = '✔ ';

const confirmMismatch = (expected: string | number) =>
  fail(
    `Refused: "confirm" must exactly repeat the target (${JSON.stringify(String(expected))}). Ask the user to confirm first.`,
  );

async function latestMessageInTopic(zulip: ZulipClient, streamId: number, topic: string): Promise<number | undefined> {
  const r = await zulip.get<{ messages: Array<{ id: number }> }>('/messages', {
    anchor: 'newest',
    num_before: 1,
    num_after: 0,
    narrow: [
      { operator: 'stream', operand: streamId },
      { operator: 'topic', operand: topic },
    ],
    apply_markdown: false,
  });
  return r.messages[0]?.id;
}

async function groupId(zulip: ZulipClient, ref: string | number): Promise<number> {
  if (typeof ref === 'number') return ref;
  const r = await zulip.get<{ user_groups: Array<{ id: number; name: string }> }>('/user_groups');
  const g = r.user_groups.find((x) => x.name.toLowerCase() === ref.toLowerCase());
  if (!g) throw new Error(`User group not found: ${ref}`);
  return g.id;
}

async function userIds(refs: Array<string | number>, cache: LookupCache): Promise<number[]> {
  return Promise.all(refs.map(async (r) => (await cache.user(r)).user_id));
}

export const adminTools: ToolDef[] = [
  defineTool({
    ...ADMIN,
    name: 'zulip_delete_message',
    title: 'Delete message',
    description: 'Permanently deletes a message. Requires confirm = the message id. Ask the user before calling.',
    destructive: true,
    input: z.object({ message_id: zMessageId, confirm: z.union([z.number(), z.string()]) }),
    async handler(a, { zulip }) {
      if (String(a.confirm) !== String(a.message_id)) return confirmMismatch(a.message_id);
      await zulip.delete(`/messages/${id(a.message_id)}`);
      return json({ deleted: true, message_id: a.message_id });
    },
  }),

  defineTool({
    ...ADMIN,
    name: 'zulip_move_messages',
    title: 'Move / rename topic',
    description:
      'Moves a message (and optionally the rest of its topic) to another channel and/or topic. ' +
      'Use propagate_mode "change_all" with a new topic to rename a whole topic.',
    idempotent: true,
    input: z.object({
      message_id: zMessageId,
      target_channel: zChannel.optional(),
      target_topic: zTopic.optional(),
      propagate_mode: z.enum(['change_one', 'change_later', 'change_all']).default('change_all'),
      notify_old_thread: z.boolean().default(true),
      notify_new_thread: z.boolean().default(true),
    }),
    async handler(a, { zulip, cache }) {
      if (a.target_channel === undefined && !a.target_topic) return fail('Give target_channel and/or target_topic');
      const streamId = a.target_channel !== undefined ? (await cache.stream(a.target_channel)).stream_id : undefined;
      await zulip.patch(`/messages/${id(a.message_id)}`, {
        stream_id: streamId,
        topic: a.target_topic,
        propagate_mode: a.propagate_mode,
        send_notification_to_old_thread: a.notify_old_thread,
        send_notification_to_new_thread: a.notify_new_thread,
      });
      return json({ moved: true });
    },
  }),

  defineTool({
    ...ADMIN,
    name: 'zulip_resolve_topic',
    title: 'Resolve / unresolve topic',
    description: 'Marks a topic as resolved (✔ prefix) or unresolved.',
    idempotent: true,
    input: z.object({ channel: zChannel, topic: zTopic, resolved: z.boolean().default(true) }),
    async handler(a, { zulip, cache }) {
      const s = await cache.stream(a.channel);
      const bare = a.topic.startsWith(RESOLVED_PREFIX) ? a.topic.slice(RESOLVED_PREFIX.length) : a.topic;
      const current = a.resolved ? bare : RESOLVED_PREFIX + bare;
      const next = a.resolved ? RESOLVED_PREFIX + bare : bare;
      const mid =
        (await latestMessageInTopic(zulip, s.stream_id, current)) ??
        (current !== a.topic ? await latestMessageInTopic(zulip, s.stream_id, a.topic) : undefined);
      if (!mid) return fail('Topic not found or already in the requested state');
      await zulip.patch(`/messages/${id(mid)}`, { topic: next, propagate_mode: 'change_all' });
      return json({ topic: next, resolved: a.resolved });
    },
  }),

  defineTool({
    ...ADMIN,
    name: 'zulip_delete_topic',
    title: 'Delete topic',
    description:
      'Permanently deletes a topic and all its messages. Requires confirm = the topic name. Ask the user first.',
    destructive: true,
    input: z.object({ channel: zChannel, topic: zTopic, confirm: z.string() }),
    async handler(a, { zulip, cache }) {
      if (a.confirm !== a.topic) return confirmMismatch(a.topic);
      const s = await cache.stream(a.channel);
      for (let i = 0; i < 50; i++) {
        const r = await zulip.post<{ complete?: boolean }>(`/streams/${id(s.stream_id)}/delete_topic`, {
          topic_name: a.topic,
        });
        if (r.complete !== false) return json({ deleted: true, topic: a.topic });
      }
      return fail('Topic deletion is still in progress; call again to continue.');
    },
  }),

  defineTool({
    ...ADMIN,
    name: 'zulip_unsubscribe',
    title: 'Unsubscribe from channels',
    description: 'Unsubscribes you (or given users) from channels.',
    destructive: true,
    idempotent: true,
    input: z.object({
      channels: z.array(z.string().min(1).max(60)).min(1).max(50),
      users: z.array(zUserRef).max(500).optional(),
    }),
    async handler(a, { zulip, cache }) {
      const principals = a.users ? await userIds(a.users, cache) : undefined;
      await zulip.delete('/users/me/subscriptions', {
        subscriptions: a.channels.map((c) => c.replace(/^#/, '')),
        principals,
      });
      cache.invalidateStreams();
      return json({ unsubscribed: a.channels });
    },
  }),

  defineTool({
    ...ADMIN,
    name: 'zulip_update_channel',
    title: 'Update channel settings',
    description: 'Renames a channel or changes its description / privacy.',
    idempotent: true,
    input: z.object({
      channel: zChannel,
      new_name: z.string().min(1).max(60).optional(),
      description: z.string().max(1024).optional(),
      private: z.boolean().optional(),
    }),
    async handler(a, { zulip, cache }) {
      const s = await cache.stream(a.channel);
      await zulip.patch(`/streams/${id(s.stream_id)}`, {
        new_name: a.new_name,
        description: a.description,
        is_private: a.private,
      });
      cache.invalidateStreams();
      return json({ updated: true });
    },
  }),

  defineTool({
    ...ADMIN,
    name: 'zulip_archive_channel',
    title: 'Archive channel',
    description: 'Archives (deactivates) a channel. Requires confirm = the channel name. Ask the user first.',
    destructive: true,
    input: z.object({ channel: zChannel, confirm: z.string() }),
    async handler(a, { zulip, cache }) {
      const s = await cache.stream(a.channel);
      if (a.confirm.replace(/^#/, '') !== s.name) return confirmMismatch(s.name);
      await zulip.delete(`/streams/${id(s.stream_id)}`);
      cache.invalidateStreams();
      return json({ archived: true, channel: s.name });
    },
  }),

  defineTool({
    ...ADMIN,
    name: 'zulip_create_user_group',
    title: 'Create user group',
    description: 'Creates a user group with initial members.',
    input: z.object({
      name: z.string().min(1).max(100),
      description: z.string().max(1024).default(''),
      members: z.array(zUserRef).min(1).max(1000),
    }),
    async handler(a, { zulip, cache }) {
      const members = await userIds(a.members, cache);
      const r = await zulip.post<{ group_id?: number }>('/user_groups/create', {
        name: a.name,
        description: a.description,
        members,
      });
      return json({ created: true, group_id: r.group_id });
    },
  }),

  defineTool({
    ...ADMIN,
    name: 'zulip_update_user_group_members',
    title: 'Update user group members',
    description: 'Adds and/or removes members of a user group.',
    idempotent: true,
    input: z.object({
      group: z.union([z.string().min(1), z.number().int().positive()]),
      add: z.array(zUserRef).max(1000).optional(),
      remove: z.array(zUserRef).max(1000).optional(),
    }),
    async handler(a, { zulip, cache }) {
      const gid = await groupId(zulip, a.group);
      await zulip.post(`/user_groups/${id(gid)}/members`, {
        add: a.add ? await userIds(a.add, cache) : undefined,
        delete: a.remove ? await userIds(a.remove, cache) : undefined,
      });
      return json({ updated: true, group_id: gid });
    },
  }),

  defineTool({
    ...ADMIN,
    name: 'zulip_deactivate_user_group',
    title: 'Deactivate user group',
    description: 'Deactivates a user group. Requires confirm = the group name or id.',
    destructive: true,
    input: z.object({ group: z.union([z.string().min(1), z.number().int().positive()]), confirm: z.string() }),
    async handler(a, { zulip }) {
      if (a.confirm !== String(a.group)) return confirmMismatch(a.group);
      const gid = await groupId(zulip, a.group);
      await zulip.post(`/user_groups/${id(gid)}/deactivate`);
      return json({ deactivated: true, group_id: gid });
    },
  }),
];
