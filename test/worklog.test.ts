import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer as netServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../src/auth/store.js';
import { type Config, loadConfig, type WorklogConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { setLogSink } from '../src/log.js';
import { createRuntime } from '../src/runtime.js';
import { renderReport } from '../src/worklog/report.js';
import { type Entry, type EntryInput, redact, WorklogStore } from '../src/worklog/store.js';
import { addDays, dateParts, dayOf, isDay, longDate, shortDate, zonedTime } from '../src/worklog/time.js';
import { Worklog } from '../src/worklog/worklog.js';
import { FakeZulip, type Recorded } from './fake-zulip.js';

setLogSink(() => {});

const KABUL = 'Asia/Kabul'; // UTC+04:30, no DST
const at = (iso: string) => Date.parse(iso);

describe('time helpers', () => {
  it('computes days and wall-clock instants in a timezone', () => {
    expect(dayOf(at('2026-12-07T21:00:00Z'), KABUL)).toBe('2026-12-08'); // 01:30 in Kabul
    expect(dayOf(at('2026-12-07T19:00:00Z'), KABUL)).toBe('2026-12-07');
    expect(zonedTime('2026-12-13', '18:00', KABUL)).toBe(at('2026-12-13T13:30:00Z'));
    // DST: New York is UTC-4 on 9 March 2026 (after the switch on the 8th)
    expect(zonedTime('2026-03-09', '18:00', 'America/New_York')).toBe(at('2026-03-09T22:00:00Z'));
    expect(zonedTime('2026-03-06', '18:00', 'America/New_York')).toBe(at('2026-03-06T23:00:00Z'));
  });

  it('handles day arithmetic and formatting', () => {
    expect(addDays('2026-12-01', -1)).toBe('2026-11-30');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(isDay('2026-02-30')).toBe(false);
    expect(isDay('2026-12-08')).toBe(true);
    expect(longDate('2026-12-13')).toBe('Sunday, 13 December 2026');
    expect(shortDate('2026-12-13')).toBe('13 Dec 2026');
    expect(dateParts('2026-09-03')).toEqual({ day: '3', month: 'Sep', year: '2026' });
  });
});

describe('redaction and report', () => {
  it('removes secrets and server addresses', () => {
    const t = redact('token: abc123 ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 on 45.8.1.2 and 127.0.0.1');
    expect(t).not.toContain('abc123');
    expect(t).not.toContain('ghp_');
    expect(t).not.toContain('45.8.1.2');
    expect(t).toContain('127.0.0.1');
  });

  const entry = (project: string, over: Partial<Entry> = {}): Entry => ({
    id: 'x',
    day: '2026-12-13',
    created_at: 0,
    updated_at: 0,
    project,
    title: `${project} work`,
    done: [],
    in_progress: [],
    blockers: [],
    next: [],
    source: 'claude-code',
    kind: 'chat',
    ...over,
  });

  it('renders in the team layout', () => {
    const r = renderReport('2026-12-13', [
      entry('maher-v2', { title: 'Print fixes', done: ['Fixed print (PR #27)'], next: ['Deploy'] }),
      entry('zulip-mcp', { title: 'zulip-mcp work log', done: ['Added tools', 'Added the evening report'] }),
      entry('Meetings', { kind: 'note', title: 'Client meeting about invoices' }),
      entry('KAN-30', { title: 'Prototype v11', in_progress: ['Compare view'], blockers: ['Waiting for accountant'] }),
    ]);
    expect(r).toBe(
      [
        '**13 Dec Tasks:**',
        '',
        '- **maher-v2 – Print fixes:** Fixed print (PR #27)',
        '- **zulip-mcp work log:**',
        '  - Added tools',
        '  - Added the evening report',
        '- **Meetings – Client meeting about invoices**',
        '- **KAN-30 – Prototype v11:** Started (see Pending).',
        '',
        '**Pending:**',
        '- Compare view (in progress)',
        '- Blocked: Waiting for accountant',
        '- Deploy',
      ].join('\n'),
    );
  });
});

/** Fake Zulip with scheduled messages and a report channel. */
function withScheduled(z: FakeZulip) {
  const scheduled = new Map<number, string>();
  let next = 1;
  z.overrides.push((r: Recorded) => {
    const okBody = (b: Record<string, unknown> = {}) => ({ body: { result: 'success', msg: '', ...b } });
    const m = r.path.match(/^\/scheduled_messages\/(\d+)$/);
    if (r.method === 'GET' && r.path === '/streams')
      return okBody({
        streams: [
          { stream_id: 5, name: 'general' },
          { stream_id: 6, name: 'Daily Reports' },
        ],
      });
    if (r.method === 'POST' && r.path === '/scheduled_messages') {
      scheduled.set(next, r.form.get('content') ?? '');
      return okBody({ scheduled_message_id: next++ });
    }
    if (r.method === 'GET' && r.path === '/scheduled_messages')
      return okBody({
        scheduled_messages: [...scheduled].map(([id, content]) => ({ scheduled_message_id: id, content })),
      });
    if (m && r.method === 'PATCH') {
      scheduled.set(Number(m[1]), r.form.get('content') ?? '');
      return okBody();
    }
    if (m && r.method === 'DELETE') {
      scheduled.delete(Number(m[1]));
      return okBody();
    }
    return undefined;
  });
  return scheduled;
}

const WCFG: WorklogConfig = {
  enabled: true,
  timeZone: KABUL,
  retentionDays: 7,
  channel: 'Daily Reports',
  reportTime: '18:00',
  leadMinutes: 30,
  topic: '{day} {month} - {year}',
};

const input = (over: Partial<EntryInput> = {}): EntryInput => ({
  project: 'maher-v2',
  title: 'Print fixes',
  done: ['Fixed print background (PR #27)'],
  in_progress: [],
  blockers: [],
  next: [],
  source: 'claude-code',
  kind: 'chat',
  ...over,
});

describe('daily report scheduling', () => {
  const zulip = new FakeZulip();
  let scheduled: Map<number, string>;
  let store: Store;
  let wl: Worklog;
  let clock = 0;
  const calls = (method: string, path: string) =>
    zulip.requests.filter((r) => r.method === method && r.path === path).length;

  beforeAll(async () => {
    await zulip.start();
    scheduled = withScheduled(zulip);
  });
  afterAll(() => zulip.stop());

  beforeEach(() => {
    scheduled.clear();
    zulip.requests.length = 0;
    store = new Store(':memory:');
    const cfg = loadConfig({
      NODE_ENV: 'test',
      MCP_TRANSPORT: 'stdio',
      ZULIP_SITE: zulip.url,
      ZULIP_EMAIL: 'owner@example.com',
      ZULIP_API_KEY: 'zulipSecretApiKey0123456789',
    });
    const rt = createRuntime(cfg);
    wl = new Worklog(new WorklogStore(store), WCFG, store, rt.zulip, rt.cache, () => clock);
  });

  it('does nothing before the lead time or without entries', async () => {
    clock = at('2026-12-13T12:00:00Z'); // 16:30 Kabul
    wl.entries.create('2026-12-13', input());
    await wl.tick();
    clock = at('2026-12-13T13:05:00Z'); // 17:35, inside the lead window, but a new store has no entries
    wl.entries.purgeBefore('2026-12-14');
    await wl.tick();
    expect(calls('POST', '/scheduled_messages')).toBe(0);
  });

  it('schedules at the lead time, follows later saves, and respects edits in Zulip', async () => {
    clock = at('2026-12-13T13:05:00Z'); // 17:35 Kabul
    const e = wl.entries.create('2026-12-13', input());
    await wl.tick();
    const post = zulip.last('/scheduled_messages');
    expect(post?.method).toBe('POST');
    expect(post?.form.get('to')).toBe('6');
    expect(post?.form.get('topic')).toBe('13 Dec - 2026');
    expect(post?.form.get('scheduled_delivery_timestamp')).toBe(String(at('2026-12-13T13:30:00Z') / 1000));
    expect(scheduled.get(1)).toContain('Fixed print background');

    // A second save updates the scheduled message in place.
    wl.entries.create('2026-12-13', input({ project: 'zulip-mcp', done: ['Added work log'] }));
    expect(await wl.changed('2026-12-13')).toContain('was updated');
    expect(scheduled.get(1)).toContain('Added work log');
    expect(calls('POST', '/scheduled_messages')).toBe(1);

    // The user edits it in Zulip: later saves leave it alone.
    scheduled.set(1, 'my own words');
    wl.entries.update(e.id, '2026-12-13', input({ done: ['Changed again'] }));
    expect(await wl.changed('2026-12-13')).toContain('edited in Zulip');
    expect(scheduled.get(1)).toBe('my own words');
  });

  it('cancels the scheduled report when every entry is removed', async () => {
    clock = at('2026-12-13T13:05:00Z');
    const e = wl.entries.create('2026-12-13', input());
    await wl.tick();
    expect(scheduled.size).toBe(1);
    wl.entries.remove(e.id);
    expect(await wl.changed('2026-12-13')).toContain('cancelled');
    expect(scheduled.size).toBe(0);
  });

  it('sends right away if it is already past the report time', async () => {
    clock = at('2026-12-13T15:00:00Z'); // 19:30 Kabul, e.g. after a restart
    wl.entries.create('2026-12-13', input());
    await wl.tick();
    expect(calls('POST', '/scheduled_messages')).toBe(0);
    expect(zulip.last('/messages')?.form.get('topic')).toBe('13 Dec - 2026');
    await wl.tick();
    expect(calls('POST', '/messages')).toBe(1); // only once per day
  });

  it('posts on request, replacing an unedited scheduled report', async () => {
    clock = at('2026-12-13T13:05:00Z');
    wl.entries.create('2026-12-13', input());
    await wl.tick();
    expect(await wl.postNow('2026-12-13')).toContain('Posted the report');
    expect(scheduled.size).toBe(0);
    expect(calls('POST', '/messages')).toBe(1);
  });

  it('keeps only the last 7 days', async () => {
    clock = at('2026-12-13T08:00:00Z');
    wl.entries.create('2026-12-06', input({ title: 'too old' }));
    wl.entries.create('2026-12-07', input({ title: 'oldest kept' }));
    await wl.tick();
    expect(wl.window()).toEqual({ from: '2026-12-07', to: '2026-12-13' });
    expect(wl.entries.list('2026-01-01', '2026-12-31').map((x) => x.title)).toEqual(['oldest kept']);
  });
});

describe('work-log tools over MCP', () => {
  const zulip = new FakeZulip();
  let http: Server;
  let base: string;
  let store: Store;
  let tokens: { write: string; read: string; worklog: string };

  beforeAll(async () => {
    await zulip.start();
    withScheduled(zulip);
    const s = netServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as { port: number }).port;
    await new Promise<void>((r) => s.close(() => r()));
    base = `http://127.0.0.1:${port}`;
    const cfg: Config = loadConfig({
      NODE_ENV: 'test',
      PUBLIC_URL: base,
      PORT: String(port),
      ZULIP_SITE: zulip.url,
      ZULIP_EMAIL: 'owner@example.com',
      ZULIP_API_KEY: 'zulipSecretApiKey0123456789',
      COOKIE_SECRET: randomBytes(32).toString('hex'),
      WORKLOG_REPORT_TIME: '23:59',
    });
    store = new Store(':memory:');
    const app = createApp({ cfg, store, ...createRuntime(cfg, store) });
    http = app.app.listen(port, '127.0.0.1');
    await new Promise((r) => http.once('listening', r));
    tokens = {
      write: app.apiTokens.create('writer', 'zulip:write').token,
      read: app.apiTokens.create('reader', 'zulip:read').token,
      worklog: app.apiTokens.create('log-only', 'worklog').token,
    };
  });

  afterAll(async () => {
    await new Promise((r) => http.close(r));
    await zulip.stop();
    store.close();
  });

  async function mcp(token: string) {
    const c = new Client({ name: 'test', version: '0' });
    await c.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', base), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    return c;
  }
  // biome-ignore lint/suspicious/noExplicitAny: test helper for JSON tool results
  const data = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]?.text ?? '');

  it('grants the work log to write and worklog tokens only', async () => {
    const names = async (t: string) => {
      const c = await mcp(t);
      const n = (await c.listTools()).tools.map((x) => x.name);
      await c.close();
      return n;
    };
    expect(await names(tokens.write)).toContain('worklog_save');
    expect(await names(tokens.read)).not.toContain('worklog_save');
    const only = await names(tokens.worklog);
    expect(only).toContain('worklog_save');
    expect(only.every((n) => n.startsWith('worklog_'))).toBe(true);
  });

  it('saves, updates, lists, moves and removes entries', async () => {
    const c = await mcp(tokens.worklog);
    const today = dayOf(Date.now(), KABUL);
    const yesterday = addDays(today, -1);

    const saved = data(
      await c.callTool({
        name: 'worklog_save',
        arguments: { project: 'maher-v2', title: 'Print fixes', done: ['Fixed print (PR #27), token=abc'] },
      }),
    );
    expect(saved).toMatchObject({ saved: true, updated: false, day: today });

    const again = data(
      await c.callTool({
        name: 'worklog_save',
        arguments: { entry_id: saved.entry_id, project: 'maher-v2', title: 'Print fixes', done: ['Fixed print'] },
      }),
    );
    expect(again).toMatchObject({ updated: true, entry_id: saved.entry_id });

    let list = data(await c.callTool({ name: 'worklog_list', arguments: {} }));
    expect(list.entries).toHaveLength(1);
    expect(list.entries[0].done).toEqual(['Fixed print']);

    const moved = data(
      await c.callTool({ name: 'worklog_move', arguments: { entry_id: saved.entry_id, day: yesterday } }),
    );
    expect(moved).toMatchObject({ moved: true, from: today, to: yesterday });

    const preview = data(await c.callTool({ name: 'worklog_preview_report', arguments: { day: yesterday } }));
    expect(preview.report).toContain('Fixed print');

    const tooOld = await c.callTool({
      name: 'worklog_move',
      arguments: { entry_id: saved.entry_id, day: '2020-01-01' },
    });
    expect(tooOld.isError).toBe(true);

    await c.callTool({ name: 'worklog_remove', arguments: { entry_id: saved.entry_id } });
    list = data(await c.callTool({ name: 'worklog_list', arguments: {} }));
    expect(list.entries).toHaveLength(0);
    await c.close();
  });

  it('redacts secrets on save', async () => {
    const c = await mcp(tokens.write);
    const r = data(
      await c.callTool({
        name: 'worklog_save',
        arguments: { project: 'ops', title: 'Server 45.8.148.189', done: ['Rotated password: hunter2'] },
      }),
    );
    const list = data(await c.callTool({ name: 'worklog_list', arguments: {} }));
    const e = list.entries.find((x: { id: string }) => x.id === r.entry_id);
    expect(JSON.stringify(e)).not.toMatch(/hunter2|45\.8\.148\.189/);
    await c.close();
  });
});
