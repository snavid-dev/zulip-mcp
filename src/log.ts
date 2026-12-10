/**
 * Minimal JSON-lines logger. Writes to stderr so stdout stays clean for the
 * stdio MCP transport. Any field whose key looks sensitive is redacted.
 */
type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE = /key|secret|token|pass|authorization|cookie|totp|code_verifier|^code$|content|body/i;

let threshold = ORDER.info;
let sink: (line: string) => void = (line) => process.stderr.write(`${line}\n`);

export function setLogLevel(level: Level): void {
  threshold = ORDER[level];
}

/** Test hook: capture log lines. */
export function setLogSink(fn: (line: string) => void): void {
  sink = fn;
}

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE.test(k) && k !== 'content_len' ? '[redacted]' : redact(v, depth + 1);
  }
  return out;
}

function write(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < threshold) return;
  sink(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(redact(fields ?? {}) as object) }));
}

export const log = {
  debug: (msg: string, f?: Record<string, unknown>) => write('debug', msg, f),
  info: (msg: string, f?: Record<string, unknown>) => write('info', msg, f),
  warn: (msg: string, f?: Record<string, unknown>) => write('warn', msg, f),
  error: (msg: string, f?: Record<string, unknown>) => write('error', msg, f),
  /** Security audit event. Never pass message bodies or tokens here. */
  audit: (kind: string, f: Record<string, unknown>) => write('info', 'audit', { kind, ...f }),
};
