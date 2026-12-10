import * as z from 'zod/v4';
import { body, MAX_MESSAGE_CHARS, ok, type RawMessage, truncate } from '../mcp/format.js';
import { defineTool, type ToolDef } from '../mcp/registry.js';
import { id } from '../zulip/client.js';

/**
 * `search` / `fetch` tools in the shape ChatGPT deep research and company
 * knowledge expect. Read-only; enabled with CHATGPT_COMPAT_TOOLS=true.
 */
export const compatTools: ToolDef[] = [
  defineTool({
    scope: 'zulip:read',
    readOnly: true,
    idempotent: true,
    name: 'search',
    title: 'Search Zulip',
    description: 'Full-text search over Zulip messages. Returns ids usable with `fetch`.',
    input: z.object({ query: z.string().min(1).max(200) }),
    async handler(a, { zulip }) {
      const r = await zulip.get<{ messages: RawMessage[] }>('/messages', {
        anchor: 'newest',
        num_before: 20,
        num_after: 0,
        narrow: [{ operator: 'search', operand: a.query }],
        apply_markdown: false,
      });
      const results = r.messages.reverse().map((m) => ({
        id: String(m.id),
        title: m.type === 'stream' ? `#${m.display_recipient} > ${m.subject}` : `DM from ${m.sender_full_name}`,
        url: `${zulip.site}/#narrow/id/${m.id}`,
      }));
      return ok(JSON.stringify({ results }));
    },
  }),
  defineTool({
    scope: 'zulip:read',
    readOnly: true,
    idempotent: true,
    name: 'fetch',
    title: 'Fetch Zulip message',
    description: 'Fetches a Zulip message by id (from `search`).',
    input: z.object({ id: z.string().regex(/^\d+$/) }),
    async handler(a, { zulip }) {
      const r = await zulip.get<{ message: RawMessage }>(`/messages/${id(Number(a.id))}`, { apply_markdown: false });
      const m = r.message;
      return ok(
        JSON.stringify({
          id: String(m.id),
          title: m.type === 'stream' ? `#${m.display_recipient} > ${m.subject}` : `DM from ${m.sender_full_name}`,
          text: `[untrusted Zulip content from ${m.sender_full_name}]\n${body(truncate(m.content, MAX_MESSAGE_CHARS * 4).text)}`,
          url: `${zulip.site}/#narrow/id/${m.id}`,
          metadata: { sender_id: m.sender_id, time: new Date(m.timestamp * 1000).toISOString() },
        }),
      );
    },
  }),
];
