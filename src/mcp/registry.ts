import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod/v4';
import type { Config, Scope } from '../config.js';
import type { Worklog } from '../worklog/worklog.js';
import type { LookupCache } from '../zulip/cache.js';
import type { ZulipClient } from '../zulip/client.js';

export interface ToolContext {
  zulip: ZulipClient;
  cache: LookupCache;
  cfg: Pick<Config, 'maxUploadBytes' | 'zulip'>;
  /** Who is calling, for audit only (e.g. "pat:abc123", "oauth:<client>"). */
  principal: string;
  /** Personal work log; absent when disabled or without persistent storage. */
  worklog?: Worklog;
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  scope: Scope;
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  input: S;
  handler: (args: z.infer<S>, ctx: ToolContext) => Promise<CallToolResult>;
}

export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef {
  return def as unknown as ToolDef;
}

/** Converts a tool definition to the MCP wire format once, at startup. */
export function toWire(def: ToolDef): Tool {
  const schema = z.toJSONSchema(def.input, { target: 'draft-7', io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema: schema as Tool['inputSchema'],
    annotations: {
      title: def.title,
      readOnlyHint: def.readOnly ?? def.scope === 'zulip:read',
      destructiveHint: def.destructive ?? false,
      idempotentHint: def.idempotent ?? def.scope === 'zulip:read',
      openWorldHint: true,
    },
  };
}

/** Shared schema pieces. */
export const zChannel = z
  .union([z.string().min(1).max(120), z.number().int().positive()])
  .describe('Channel (stream) name like "general" or numeric channel id');
export const zTopic = z.string().min(1).max(60).describe('Topic name (max 60 chars)');
export const zMessageId = z.number().int().positive().describe('Zulip message id');
export const zUserRef = z
  .union([z.string().min(1).max(254), z.number().int().positive()])
  .describe('User id or email address');
