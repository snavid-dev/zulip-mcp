import { randomBytes } from 'node:crypto';
import { ApiTokens } from './auth/apiTokens.js';
import { hashPassphrase } from './auth/passphrase.js';
import { ZulipMcpOAuthProvider } from './auth/provider.js';
import { Store } from './auth/store.js';
import { newTotpSecret, otpauthUri } from './auth/totp.js';

const HELP = `zulip-mcp admin CLI

Usage: node dist/cli.mjs <command> [options]

  token create --name <name> --scopes <zulip:read,zulip:write,zulip:admin,worklog> [--expires <days>]
                                 Create a static API token (printed once). "worklog" alone
                                 allows only the work-log tools; zulip:write includes it.
  token list                     List API tokens (never shows secrets).
  token revoke <id>              Revoke an API token.
  clients list                   List OAuth clients registered via DCR.
  clients revoke <client_id>     Revoke an OAuth client and all its tokens.
  hash-passphrase                Read a passphrase from stdin, print OWNER_PASSPHRASE_HASH.
  totp-setup [--account <label>] Print a new OWNER_TOTP_SECRET and otpauth:// URI.
  cookie-secret                  Print a random COOKIE_SECRET.
  backup <file>                  Write a consistent copy of the database to <file>.

Environment: DATA_DIR (default /data).`;

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks)
      .toString('utf8')
      .replace(/\r?\n$/, '');
  }
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  let out = '';
  return new Promise((resolve, reject) => {
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stderr.write('\n');
          return resolve(out);
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          return reject(new Error('Cancelled'));
        }
        if (ch === '\u007f') out = out.slice(0, -1);
        else out += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const fmtTime = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString() : '-');

async function main(argv: string[]): Promise<number> {
  const [cmd, sub, ...rest] = argv;
  const dataDir = process.env.DATA_DIR ?? '/data';
  const withStore = <T>(fn: (s: Store) => T): T => {
    const s = new Store(dataDir);
    try {
      return fn(s);
    } finally {
      s.close();
    }
  };

  switch (cmd) {
    case 'token': {
      if (sub === 'create') {
        const name = opt(rest, 'name');
        const scopes = opt(rest, 'scopes') ?? 'zulip:read';
        const days = opt(rest, 'expires');
        if (!name) throw new Error('--name is required');
        const r = withStore((s) =>
          new ApiTokens(s).create(name, scopes, days ? Math.round(Number(days) * 86_400) : undefined),
        );
        console.log(`Token id: ${r.id}\nScopes:   ${scopes}\n\n${r.token}\n\nStore it now; it cannot be shown again.`);
        return 0;
      }
      if (sub === 'list') {
        const rows = withStore((s) => new ApiTokens(s).list());
        if (!rows.length) console.log('No API tokens.');
        for (const r of rows)
          console.log(
            `${r.id}\t${r.name}\t${r.scopes.join(',')}\tcreated ${fmtTime(r.created_at)}\texpires ${fmtTime(r.expires_at)}\tlast used ${fmtTime(r.last_used_at)}${r.revoked_at ? '\tREVOKED' : ''}`,
          );
        return 0;
      }
      if (sub === 'revoke') {
        const id = rest[0];
        if (!id) throw new Error('token revoke <id>');
        const ok = withStore((s) => new ApiTokens(s).revoke(id));
        console.log(ok ? `Revoked ${id}` : `No active token ${id}`);
        return ok ? 0 : 1;
      }
      break;
    }
    case 'clients': {
      const provider = (s: Store) =>
        new ZulipMcpOAuthProvider(s, new ApiTokens(s), {
          resourceUrl: new URL('http://localhost/mcp'),
          allowedRedirectUris: new Set(),
          allowLoopbackRedirects: false,
          dcrMaxClients: 0,
          accessTokenTtl: 0,
          refreshTokenTtl: 0,
          enableAdmin: false,
          oauthEnabled: false,
        });
      if (sub === 'list') {
        const rows = withStore((s) => provider(s).listClients());
        if (!rows.length) console.log('No OAuth clients.');
        for (const c of rows)
          console.log(
            `${c.client_id}\t${c.client_name ?? '-'}\t${c.redirect_uris.join(' ')}\tlast used ${fmtTime(c.last_used_at)}`,
          );
        return 0;
      }
      if (sub === 'revoke') {
        const id = rest[0];
        if (!id) throw new Error('clients revoke <client_id>');
        const ok = withStore((s) => provider(s).revokeClient(id));
        console.log(ok ? `Revoked ${id}` : `No client ${id}`);
        return ok ? 0 : 1;
      }
      break;
    }
    case 'hash-passphrase': {
      const p1 = await readSecret('Passphrase (min 12 chars): ');
      if (process.stdin.isTTY) {
        const p2 = await readSecret('Repeat: ');
        if (p1 !== p2) throw new Error('Passphrases do not match');
      }
      console.log(await hashPassphrase(p1));
      return 0;
    }
    case 'totp-setup': {
      const secret = newTotpSecret();
      const account = opt([sub ?? '', ...rest], 'account') ?? 'owner';
      console.log(`OWNER_TOTP_SECRET=${secret}\n\nAdd to your authenticator app:\n${otpauthUri(secret, account)}`);
      return 0;
    }
    case 'cookie-secret':
      console.log(randomBytes(32).toString('base64url'));
      return 0;
    case 'backup': {
      const file = sub;
      if (!file) throw new Error('backup <file>');
      withStore((s) => s.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`));
      console.log(`Backup written to ${file}`);
      return 0;
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return 0;
  }
  console.error(HELP);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  },
);
