import { readFileSync } from 'node:fs';
import * as z from 'zod/v4';
import { assertTimeZone } from './worklog/time.js';

/**
 * Scopes understood by this server. `zulip:write` implies `zulip:read`.
 * `worklog` covers only the personal work log; `zulip:write` also grants it (see effectiveScopes).
 */
export const SCOPES = ['zulip:read', 'zulip:write', 'zulip:admin', 'worklog'] as const;
export type Scope = (typeof SCOPES)[number];

const DEFAULT_REDIRECTS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://chatgpt.com/aip/g/oauth/callback',
].join(',');

const csv = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);

/** Reads `NAME` or, if unset, the contents of the file at `NAME_FILE` (Docker secrets). */
function secret(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct) return direct.trim();
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  return undefined;
}

const EnvSchema = z.object({
  NODE_ENV: z.string().default('production'),
  MCP_TRANSPORT: z.enum(['http', 'stdio']).default('http'),
  PUBLIC_URL: z.string().optional(),
  HOST: z.string().default('0.0.0.0'),
  PORT: int(8080, 1, 65535),
  DATA_DIR: z.string().default('/data'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  ZULIP_SITE: z.string().url(),
  ZULIP_EMAIL: z.string().email(),
  ZULIP_API_KEY: z.string().min(16),

  OWNER_PASSPHRASE_HASH: z.string().optional(),
  OWNER_TOTP_SECRET: z.string().optional(),
  COOKIE_SECRET: z.string().optional(),

  ENABLE_ADMIN_TOOLS: bool,
  ADMIN_TOOLS_ALLOWLIST: z.string().optional(),
  CHATGPT_COMPAT_TOOLS: bool,
  STDIO_SCOPES: z.string().default('zulip:read,zulip:write'),

  ALLOWED_REDIRECT_URIS: z.string().default(DEFAULT_REDIRECTS),
  ALLOW_LOOPBACK_REDIRECTS: z
    .enum(['true', 'false', '1', '0'])
    .default('true')
    .transform((v) => v === 'true' || v === '1'),
  DCR_MAX_CLIENTS: int(50, 1, 10_000),
  ACCESS_TOKEN_TTL: int(3600, 60, 86_400),
  REFRESH_TOKEN_TTL: int(2_592_000, 3600, 31_536_000),

  ALLOWED_ORIGINS: z.string().optional(),
  ALLOWED_HOSTS: z.string().optional(),
  // Peers whose X-Forwarded-For is trusted. Default covers a host reverse proxy reaching the
  // container through Docker's bridge gateway (private range) as well as loopback.
  TRUST_PROXY: z.string().default('loopback, uniquelocal'),

  MAX_REQUEST_BYTES: int(1_048_576, 1024, 64 * 1024 * 1024),
  MAX_UPLOAD_BYTES: int(5_242_880, 0, 25 * 1024 * 1024),
  ZULIP_TIMEOUT_MS: int(10_000, 1000, 120_000),
  MAX_ZULIP_RESPONSE_BYTES: int(4_194_304, 65_536, 64 * 1024 * 1024),
  MCP_RATE_LIMIT_PER_MIN: int(120, 1, 100_000),
  ZULIP_RATE_LIMIT_PER_MIN: int(180, 1, 100_000),

  WORKLOG_ENABLED: z
    .enum(['true', 'false', '1', '0'])
    .default('true')
    .transform((v) => v === 'true' || v === '1'),
  WORKLOG_TIMEZONE: z.string().default('Asia/Kabul'),
  WORKLOG_RETENTION_DAYS: int(7, 1, 90),
  // Channel for the automatic daily report; empty disables posting (the log still works).
  WORKLOG_REPORT_CHANNEL: z.string().max(120).default('Daily Reports'),
  WORKLOG_REPORT_TIME: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24h)')
    .default('18:00'),
  WORKLOG_REPORT_LEAD_MINUTES: int(30, 1, 720),
  WORKLOG_REPORT_TOPIC: z.string().min(1).max(60).default('{day} {month} - {year}'),
});

export interface WorklogConfig {
  enabled: boolean;
  timeZone: string;
  retentionDays: number;
  channel: string;
  reportTime: string;
  leadMinutes: number;
  /** Topic template: {day} {month} {year} → "13" "Dec" "2026"; {date} → "13 Dec 2026". */
  topic: string;
}

export interface Config {
  env: string;
  dev: boolean;
  transport: 'http' | 'stdio';
  publicUrl: URL;
  /** Canonical MCP resource URI (RFC 8707), e.g. https://host/mcp */
  resourceUrl: URL;
  host: string;
  port: number;
  dataDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  zulip: {
    site: string;
    email: string;
    apiKey: string;
    timeoutMs: number;
    maxResponseBytes: number;
    ratePerMin: number;
  };
  owner: { passphraseHash?: string; totpSecret?: string; cookieSecret?: Buffer };
  enableAdmin: boolean;
  adminAllowlist?: Set<string>;
  chatgptCompat: boolean;
  stdioScopes: Scope[];
  allowedRedirectUris: Set<string>;
  allowLoopbackRedirects: boolean;
  dcrMaxClients: number;
  accessTokenTtl: number;
  refreshTokenTtl: number;
  allowedOrigins: Set<string>;
  allowedHosts: Set<string>;
  trustProxy: string;
  maxRequestBytes: number;
  maxUploadBytes: number;
  mcpRatePerMin: number;
  worklog: WorklogConfig;
}

export function parseScopes(input: string | string[]): Scope[] {
  const list = Array.isArray(input) ? input : input.split(/[\s,]+/);
  const out = new Set<Scope>();
  for (const s of list.map((x) => x.trim()).filter(Boolean)) {
    if (!(SCOPES as readonly string[]).includes(s)) throw new Error(`Unknown scope: ${s}`);
    out.add(s as Scope);
  }
  if (out.has('zulip:write') || out.has('zulip:admin')) out.add('zulip:read');
  return [...out];
}

/** Scopes a caller effectively holds: `zulip:write` also allows the personal work log. */
export function effectiveScopes(scopes: readonly string[]): string[] {
  return scopes.includes('zulip:write') && !scopes.includes('worklog') ? [...scopes, 'worklog'] : [...scopes];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const merged = {
    ...env,
    ZULIP_API_KEY: secret(env, 'ZULIP_API_KEY'),
    OWNER_PASSPHRASE_HASH: secret(env, 'OWNER_PASSPHRASE_HASH'),
    OWNER_TOTP_SECRET: secret(env, 'OWNER_TOTP_SECRET'),
    COOKIE_SECRET: secret(env, 'COOKIE_SECRET'),
  };
  const parsed = EnvSchema.safeParse(merged);
  if (!parsed.success) {
    // Never echo values: only report which keys are wrong.
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const e = parsed.data;
  const dev = e.NODE_ENV === 'development' || e.NODE_ENV === 'test';

  const site = new URL(e.ZULIP_SITE);
  if (site.protocol !== 'https:' && !dev) throw new Error('ZULIP_SITE must be https');

  if (e.MCP_TRANSPORT === 'http') {
    if (!e.PUBLIC_URL) throw new Error('PUBLIC_URL is required in http mode');
    if (!e.COOKIE_SECRET || Buffer.byteLength(e.COOKIE_SECRET) < 32)
      throw new Error('COOKIE_SECRET must be at least 32 characters in http mode');
  }
  const publicUrl = new URL(e.PUBLIC_URL ?? `http://localhost:${e.PORT}`);
  if (publicUrl.protocol !== 'https:' && !dev) throw new Error('PUBLIC_URL must be https');
  if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash)
    throw new Error('PUBLIC_URL must be an origin without path, query or fragment');

  assertTimeZone(e.WORKLOG_TIMEZONE);

  const hasOwnerLogin = Boolean(e.OWNER_PASSPHRASE_HASH && e.OWNER_TOTP_SECRET);
  if ((e.OWNER_PASSPHRASE_HASH || e.OWNER_TOTP_SECRET) && !hasOwnerLogin)
    throw new Error('Set both OWNER_PASSPHRASE_HASH and OWNER_TOTP_SECRET (or neither to disable OAuth)');

  return {
    env: e.NODE_ENV,
    dev,
    transport: e.MCP_TRANSPORT,
    publicUrl,
    resourceUrl: new URL('/mcp', publicUrl),
    host: e.HOST,
    port: e.PORT,
    dataDir: e.DATA_DIR,
    logLevel: e.LOG_LEVEL,
    zulip: {
      site: site.origin,
      email: e.ZULIP_EMAIL,
      apiKey: e.ZULIP_API_KEY,
      timeoutMs: e.ZULIP_TIMEOUT_MS,
      maxResponseBytes: e.MAX_ZULIP_RESPONSE_BYTES,
      ratePerMin: e.ZULIP_RATE_LIMIT_PER_MIN,
    },
    owner: {
      passphraseHash: e.OWNER_PASSPHRASE_HASH,
      totpSecret: e.OWNER_TOTP_SECRET,
      cookieSecret: e.COOKIE_SECRET ? Buffer.from(e.COOKIE_SECRET) : undefined,
    },
    enableAdmin: e.ENABLE_ADMIN_TOOLS,
    adminAllowlist: e.ADMIN_TOOLS_ALLOWLIST ? new Set(csv(e.ADMIN_TOOLS_ALLOWLIST)) : undefined,
    chatgptCompat: e.CHATGPT_COMPAT_TOOLS,
    stdioScopes: parseScopes(e.STDIO_SCOPES),
    allowedRedirectUris: new Set(csv(e.ALLOWED_REDIRECT_URIS)),
    allowLoopbackRedirects: e.ALLOW_LOOPBACK_REDIRECTS,
    dcrMaxClients: e.DCR_MAX_CLIENTS,
    accessTokenTtl: e.ACCESS_TOKEN_TTL,
    refreshTokenTtl: e.REFRESH_TOKEN_TTL,
    allowedOrigins: new Set(csv(e.ALLOWED_ORIGINS).map((o) => new URL(o).origin)),
    allowedHosts: new Set(e.ALLOWED_HOSTS ? csv(e.ALLOWED_HOSTS) : [publicUrl.host]),
    trustProxy: e.TRUST_PROXY,
    maxRequestBytes: Math.max(e.MAX_REQUEST_BYTES, Math.ceil(e.MAX_UPLOAD_BYTES * 1.4) + 4096),
    maxUploadBytes: e.MAX_UPLOAD_BYTES,
    mcpRatePerMin: e.MCP_RATE_LIMIT_PER_MIN,
    worklog: {
      enabled: e.WORKLOG_ENABLED,
      timeZone: e.WORKLOG_TIMEZONE,
      retentionDays: e.WORKLOG_RETENTION_DAYS,
      channel: e.WORKLOG_REPORT_CHANNEL.trim().replace(/^#/, ''),
      reportTime: e.WORKLOG_REPORT_TIME,
      leadMinutes: e.WORKLOG_REPORT_LEAD_MINUTES,
      topic: e.WORKLOG_REPORT_TOPIC,
    },
  };
}
