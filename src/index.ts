import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Store } from './auth/store.js';
import { loadConfig } from './config.js';
import { createApp } from './http/app.js';
import { log, setLogLevel } from './log.js';
import { createMcpServer } from './mcp/server.js';
import { createRuntime } from './runtime.js';

async function main(): Promise<void> {
  const cfg = loadConfig();
  setLogLevel(cfg.logLevel);
  if (cfg.owner.passphraseHash && !/^\$(argon2id|scrypt)\$/.test(cfg.owner.passphraseHash))
    throw new Error('OWNER_PASSPHRASE_HASH must be generated with `node dist/cli.mjs hash-passphrase`');

  let store: Store | undefined;
  try {
    store = new Store(cfg.dataDir);
  } catch (e) {
    // stdio can run without storage (no work log); HTTP mode needs it for OAuth and tokens.
    if (cfg.transport === 'http') throw e;
    log.warn('no writable DATA_DIR; work-log tools disabled', { error: e as Error });
  }
  const rt = createRuntime(cfg, store);

  if (cfg.transport === 'stdio') {
    // The stdio process is short-lived: it serves the work-log tools but leaves scheduling to the HTTP server.
    const server = createMcpServer(
      rt.registry,
      { zulip: rt.zulip, cache: rt.cache, cfg, worklog: rt.worklog },
      {
        scopes: cfg.stdioScopes,
        principal: 'stdio',
      },
    );
    await server.connect(new StdioServerTransport());
    log.info('zulip-mcp ready (stdio)', { tools: rt.registry.list(cfg.stdioScopes).length });
    return;
  }

  const db = store as Store;
  db.startPurge();
  rt.worklog?.start();
  const { app, oauthEnabled } = createApp({ cfg, store: db, ...rt });
  const server = app.listen(cfg.port, cfg.host, () => {
    log.info('zulip-mcp ready (http)', {
      url: cfg.resourceUrl.href,
      oauth: oauthEnabled,
      admin_tools: cfg.enableAdmin,
      worklog: rt.worklog ? { report_channel: cfg.worklog.channel || null, timezone: cfg.worklog.timeZone } : false,
      tools: rt.registry.size,
    });
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 65_000;

  // Warm the TLS connection to Zulip (unauthenticated endpoint).
  rt.zulip.get('/server_settings').catch((e) => log.warn('could not reach Zulip at startup', { error: e as Error }));

  const shutdown = (sig: string) => {
    log.info('shutting down', { signal: sig });
    rt.worklog?.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  log.error('fatal', { error: err as Error });
  process.exit(1);
});
