import { createHash } from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import type { Config, Scope } from '../config.js';
import { KeyedLimiter } from '../http/ratelimit.js';
import { log } from '../log.js';
import { hmac, randomId, safeEqual } from './crypto.js';
import { verifyPassphrase } from './passphrase.js';
import type { PendingAuth, ZulipMcpOAuthProvider } from './provider.js';
import type { Store } from './store.js';
import { verifyTotp } from './totp.js';

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#111827;--card:#fff;--muted:#6b7280;--accent:#2563eb;--danger:#b91c1c;--border:#e5e7eb}
@media (prefers-color-scheme:dark){:root{--bg:#0b0f17;--fg:#e5e7eb;--card:#131a26;--muted:#9ca3af;--accent:#60a5fa;--danger:#f87171;--border:#263042}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:16px}
main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:28px}
h1{font-size:20px;margin:0 0 4px}p{margin:0 0 16px;color:var(--muted)}b{color:var(--fg)}
label{display:block;margin:14px 0 6px;font-weight:600}
input[type=password],input[type=text]{width:100%;padding:10px 12px;border-radius:8px;border:1px solid var(--border);background:transparent;color:inherit;font-size:15px}
fieldset{border:1px solid var(--border);border-radius:8px;margin:16px 0 0;padding:8px 12px}legend{padding:0 4px;font-weight:600}
.scope{display:flex;gap:8px;align-items:flex-start;margin:6px 0;font-weight:400}.scope small{display:block;color:var(--muted)}
.row{display:flex;gap:10px;margin-top:20px}button{flex:1;padding:10px;border-radius:8px;border:1px solid var(--border);font-size:15px;cursor:pointer;background:transparent;color:inherit}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}.err{color:var(--danger);font-weight:600}
`;
const STYLE_HASH = `'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`;

const SCOPE_TEXT: Record<Scope, string> = {
  'zulip:read': 'Read messages, channels, topics and users',
  'zulip:write': 'Send/edit messages, react, create topics & channels, upload files',
  'zulip:admin': 'Delete messages & topics, move topics, archive channels, manage groups',
  worklog: 'Save chats to your daily work log, which is posted to Zulip as your daily report',
};

const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );

interface LoginDeps {
  cfg: Pick<Config, 'publicUrl' | 'owner' | 'dev'>;
  provider: ZulipMcpOAuthProvider;
  store: Store;
}

export function loginRouter({ cfg, provider, store }: LoginDeps): Router {
  const router = express.Router();
  const secure = cfg.publicUrl.protocol === 'https:';
  const cookieName = secure ? '__Host-zmcp_csrf' : 'zmcp_csrf';
  const cookieKey = cfg.owner.cookieSecret as Buffer;
  const ipLimiter = new KeyedLimiter(5, 15 * 60_000);
  // Global exponential backoff across all IPs (single-owner server).
  let failures = 0;
  let lockedUntil = 0;

  const page = (res: Response, status: number, html: string, formOrigin?: string) => {
    res
      .status(status)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; style-src ${STYLE_HASH}; form-action 'self'${
          formOrigin ? ` ${formOrigin}` : ''
        }; frame-ancestors 'none'; base-uri 'none'`,
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      })
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize · zulip-mcp</title><style>${STYLE}</style></head><body><main>${html}</main></body></html>`,
      );
  };

  const errorPage = (res: Response, status: number, msg: string) =>
    page(res, status, `<h1>zulip-mcp</h1><p class="err">${esc(msg)}</p>`);

  const form = (res: Response, reqId: string, p: PendingAuth, error?: string) => {
    const csrfToken = randomId(24);
    const csrf = hmac(cookieKey, `${csrfToken}|${reqId}`);
    res.cookie(cookieName, csrfToken, {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/',
      maxAge: 10 * 60_000,
    });
    const redirect = new URL(p.redirect_uri);
    const scopes = provider
      .grantable()
      .map((s) => {
        const checked = s !== 'zulip:admin' && (p.scopes.includes(s) || s === 'zulip:read' || s === 'worklog');
        return `<label class="scope"><input type="checkbox" name="scope" value="${s}"${checked ? ' checked' : ''}${
          s === 'zulip:read' ? '' : ''
        }><span><b>${s}</b><small>${esc(SCOPE_TEXT[s])}</small></span></label>`;
      })
      .join('');
    page(
      res,
      error ? 401 : 200,
      `<h1>Authorize access to Zulip</h1>
<p><b>${esc(p.client_name || 'An application')}</b> wants to connect. You will be sent back to <b>${esc(redirect.host)}</b>.</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/login" autocomplete="off">
<input type="hidden" name="req" value="${esc(reqId)}"><input type="hidden" name="csrf" value="${esc(csrf)}">
<label for="pw">Owner passphrase</label><input id="pw" name="passphrase" type="password" required maxlength="512" autofocus>
<label for="otp">Authenticator code</label><input id="otp" name="totp" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required>
<fieldset><legend>Permissions</legend>${scopes}</fieldset>
<div class="row"><button type="submit" name="action" value="deny" formnovalidate>Deny</button><button class="primary" type="submit" name="action" value="approve">Approve</button></div>
</form>`,
      redirect.origin,
    );
  };

  router.get('/login', (req: Request, res: Response) => {
    const reqId = typeof req.query.req === 'string' ? req.query.req : '';
    const p = reqId ? provider.getPending(reqId) : undefined;
    if (!p)
      return errorPage(res, 400, 'This authorization request is invalid or has expired. Start again from your AI app.');
    form(res, reqId, p);
  });

  router.post('/login', express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 20 }), async (req, res) => {
    const origin = req.get('origin');
    if (origin !== cfg.publicUrl.origin) {
      log.audit('login_rejected', { reason: 'bad_origin', ip: req.ip });
      return errorPage(res, 403, 'Request origin not allowed.');
    }
    const b = req.body as Record<string, string | string[] | undefined>;
    const reqId = typeof b.req === 'string' ? b.req : '';
    const csrf = typeof b.csrf === 'string' ? b.csrf : '';
    const cookie = parseCookie(req.get('cookie'), cookieName);
    if (!reqId || !csrf || !cookie || !safeEqual(csrf, hmac(cookieKey, `${cookie}|${reqId}`))) {
      log.audit('login_rejected', { reason: 'csrf', ip: req.ip });
      return errorPage(res, 403, 'Session check failed. Reload the page and try again.');
    }
    const p = provider.getPending(reqId);
    if (!p) return errorPage(res, 400, 'This authorization request has expired. Start again from your AI app.');

    if (b.action === 'deny') {
      const url = provider.deny(reqId);
      log.audit('oauth_consent_denied', { client_id: p.client_id });
      return url ? res.redirect(302, url) : errorPage(res, 400, 'Request expired.');
    }

    const ip = req.ip ?? 'unknown';
    const nowMs = Date.now();
    const ipWait = ipLimiter.hit(ip);
    if (ipWait > 0 || nowMs < lockedUntil) {
      log.audit('login_rejected', { reason: 'rate_limited', ip });
      return form(res, reqId, p, 'Too many attempts. Wait a few minutes and try again.');
    }

    const pass = typeof b.passphrase === 'string' ? b.passphrase : '';
    const code = typeof b.totp === 'string' ? b.totp.trim() : '';
    // Always run the expensive passphrase check so timing does not reveal which factor failed.
    const passOk = await verifyPassphrase(pass, cfg.owner.passphraseHash as string).catch(() => false);
    const lastStep = Number(store.getKv('totp_last_step') ?? '0');
    const step = verifyTotp(cfg.owner.totpSecret as string, code, lastStep);

    if (!passOk || step < 0) {
      failures += 1;
      lockedUntil = nowMs + Math.min(2 ** failures * 1000, 15 * 60_000);
      log.audit('login_failed', { ip, client_id: p.client_id, failures });
      return form(res, reqId, p, 'Incorrect passphrase or code.');
    }
    store.setKv('totp_last_step', String(step));
    failures = 0;
    lockedUntil = 0;
    ipLimiter.reset(ip);

    const raw = b.scope;
    const granted = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((s): s is Scope =>
      provider.grantable().includes(s as Scope),
    );
    if (!granted.length) return form(res, reqId, p, 'Select at least one permission.');
    try {
      const url = provider.approve(reqId, granted);
      res.clearCookie(cookieName, { path: '/', secure, httpOnly: true, sameSite: 'strict' });
      log.audit('login_success', { ip, client_id: p.client_id });
      return res.redirect(302, url);
    } catch (e) {
      return errorPage(res, 400, (e as Error).message);
    }
  });

  return router;
}

function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}
