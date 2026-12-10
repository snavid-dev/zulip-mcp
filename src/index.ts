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

  const rt = createRuntime(cfg);

  if (cfg.transport === 'stdio') {
    const server = createMcpServer(
      rt.registry,
      { zulip: rt.zulip, cache: rt.cache, cfg },
      {
        scopes: cfg.stdioScopes,
        principal: 'stdio',
      },
    );
    await server.connect(new StdioServerTransport());
    log.info('zulip-mcp ready (stdio)', { tools: rt.registry.list(cfg.stdioScopes).length });
    return;
  }

  const store = new Store(cfg.dataDir);
  store.startPurge();
  const { app, oauthEnabled } = createApp({ cfg, store, ...rt });
  const server = app.listen(cfg.port, cfg.host, () => {
    log.info('zulip-mcp ready (http)', {
      url: cfg.resourceUrl.href,
      oauth: oauthEnabled,
      admin_tools: cfg.enableAdmin,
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
    server.close(() => {
      store.close();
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
