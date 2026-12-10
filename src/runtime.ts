import type { Config } from './config.js';
import { ToolRegistry } from './mcp/server.js';
import { LookupCache } from './zulip/cache.js';
import { ZulipClient } from './zulip/client.js';

/** Shared objects used by both the HTTP and stdio entry points. */
export function createRuntime(cfg: Config) {
  const zulip = new ZulipClient({ ...cfg.zulip });
  const cache = new LookupCache(zulip);
  const registry = new ToolRegistry(cfg);
  return { zulip, cache, registry };
}
