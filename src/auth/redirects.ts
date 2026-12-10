const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Decides whether a client may register `uri` as a redirect target.
 * - Exact string match against the configured allowlist (no prefix/host matching).
 * - Optionally loopback http(s) URIs on any port (RFC 8252) for local tools.
 */
export function isAllowedRedirect(uri: string, allowlist: Set<string>, allowLoopback: boolean): boolean {
  if (allowlist.has(uri)) return true;
  if (!allowLoopback) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.has(u.hostname);
}
