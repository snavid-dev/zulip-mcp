import type { Store } from './auth/store.js';
import type { Config } from './config.js';
import { ToolRegistry } from './mcp/server.js';
import { WorklogStore } from './worklog/store.js';
import { Worklog } from './worklog/worklog.js';
import { LookupCache } from './zulip/cache.js';
import { ZulipClient } from './zulip/client.js';

/** Shared objects used by both the HTTP and stdio entry points. The work log needs `store`. */
export function createRuntime(cfg: Config, store?: Store) {
  const zulip = new ZulipClient({ ...cfg.zulip });
  const cache = new LookupCache(zulip);
  const registry = new ToolRegistry({ ...cfg, worklog: { ...cfg.worklog, enabled: cfg.worklog.enabled && !!store } });
  const worklog =
    store && cfg.worklog.enabled ? new Worklog(new WorklogStore(store), cfg.worklog, store, zulip, cache) : undefined;
  return { zulip, cache, registry, worklog };
}
