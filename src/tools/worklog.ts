import * as z from 'zod/v4';
import type { WorklogConfig } from '../config.js';
import { fail, json } from '../mcp/format.js';
import { defineTool, type ToolContext, type ToolDef } from '../mcp/registry.js';
import { SOURCES } from '../worklog/store.js';
import { isDay } from '../worklog/time.js';
import type { Worklog } from '../worklog/worklog.js';

const WL = { scope: 'worklog' as const };

const zItems = (what: string) =>
  z
    .array(z.string().min(1).max(600))
    .max(12)
    .default([])
    .describe(`${what} (one line each, may include markdown links such as Jira tickets; max 12)`);
const zDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .describe('Day as YYYY-MM-DD in the user\'s timezone; omit for today. Resolve "yesterday", "the 8th" etc. yourself.');
const zEntryId = z.string().min(4).max(32).describe('Entry id returned by worklog_save');

function need(ctx: ToolContext): Worklog {
  if (!ctx.worklog) throw new Error('The work log is not available on this server.');
  return ctx.worklog;
}

/** Resolves an optional day and checks it is inside the retention window. */
function resolveDay(w: Worklog, day: string | undefined): string {
  const d = day ?? w.today();
  if (!isDay(d)) throw new Error(`Invalid day: ${d}`);
  const { from, to } = w.window();
  if (d < from || d > to)
    throw new Error(`The work log only covers ${from} to ${to} (the last ${w.cfg.retentionDays} days).`);
  return d;
}

export function worklogTools(cfg: WorklogConfig): ToolDef[] {
  const auto = cfg.channel
    ? ` Each day's report is posted automatically to Zulip #${cfg.channel} at ${cfg.reportTime} (${cfg.timeZone}); it appears in Zulip as a scheduled message ${cfg.leadMinutes} minutes earlier, so the user can edit or cancel it there.`
    : '';
  const keep = ` Entries are deleted after ${cfg.retentionDays} days.`;

  return [
    defineTool({
      ...WL,
      name: 'worklog_save',
      title: 'Save to work log',
      description:
        "Saves what was done in this conversation (or a note) to the user's daily work log, which becomes their daily report." +
        auto +
        keep +
        ' Use when the user says things like "remember this chat", "save this for today", "add this to yesterday\'s report", or "note that I had a client meeting". ' +
        'Write the summary yourself from the conversation: outcomes, not the chat ("Re-tested the report on dev; 4 of 9 points passed and the open items are posted on KAN-4", not "asked about the report"); 1-5 clear sentences; include PR numbers and Jira tickets as markdown links; never include secrets, tokens or server addresses. ' +
        'If you already saved this conversation earlier, pass that entry_id to update it instead of creating a duplicate. Tell the user in one plain sentence what was saved and for which day.',
      idempotent: false,
      input: z.object({
        entry_id: zEntryId.optional().describe('Pass to update an entry saved earlier in this conversation'),
        day: zDay,
        project: z
          .string()
          .min(1)
          .max(80)
          .describe(
            'Project or feature area, e.g. "Contact Statement", "Inventory Availability", "maher-v2", "Meetings"',
          ),
        title: z
          .string()
          .min(1)
          .max(120)
          .describe(
            'Short subject of this chat or note, e.g. "Prototype v8 (Multi-Currency Balances)"; shown as **Project – Subject:**',
          ),
        done: zItems('Finished outcomes'),
        in_progress: zItems('Started but not finished'),
        blockers: zItems('Problems blocking progress'),
        next: zItems('Planned next steps'),
        source: z.enum(SOURCES).default('other').describe('Where the work happened'),
        kind: z.enum(['chat', 'note']).default('chat').describe('"note" for work typed in by the user'),
      }),
      async handler(a, ctx) {
        const w = need(ctx);
        const day = resolveDay(w, a.day);
        const { entry_id, day: _d, ...input } = a;
        let previousDay: string | undefined;
        let entry: ReturnType<typeof w.entries.create>;
        if (entry_id) {
          const old = w.entries.get(entry_id);
          if (!old) return fail(`No work-log entry ${entry_id} (it may have been removed or expired).`);
          previousDay = old.day;
          entry = w.entries.update(entry_id, a.day ? day : old.day, input) ?? old;
        } else {
          if (w.entries.count(day) >= 50) return fail(`The work log already has 50 entries for ${day}.`);
          entry = w.entries.create(day, input);
        }
        if (previousDay && previousDay !== entry.day) await w.changed(previousDay);
        const report = await w.changed(entry.day);
        return json({ saved: true, updated: Boolean(entry_id), entry_id: entry.id, day: entry.day, report });
      },
    }),

    defineTool({
      ...WL,
      name: 'worklog_list',
      title: 'List work log',
      description:
        'Lists saved work-log entries (chats and notes) by day, with their entry ids. Use for "what have I saved this week?" or to find an entry to change or remove.' +
        keep,
      readOnly: true,
      idempotent: true,
      input: z.object({
        from: zDay.describe('First day (YYYY-MM-DD); default: start of the retention window'),
        to: zDay.describe('Last day (YYYY-MM-DD); default: today'),
      }),
      async handler(a, ctx) {
        const w = need(ctx);
        const win = w.window();
        const from = a.from && a.from > win.from ? a.from : win.from;
        const to = a.to && a.to < win.to ? a.to : win.to;
        const entries = w.entries.list(from, to).map(({ created_at, updated_at, ...e }) => e);
        return json({ from, to, timezone: w.cfg.timeZone, entries });
      },
    }),

    defineTool({
      ...WL,
      name: 'worklog_remove',
      title: 'Remove from work log',
      description:
        "Removes one work-log entry. Find its id with worklog_list first. If that day's report is already scheduled in Zulip and unedited, it is updated (or cancelled if nothing is left).",
      destructive: true,
      idempotent: true,
      input: z.object({ entry_id: zEntryId }),
      async handler(a, ctx) {
        const w = need(ctx);
        const e = w.entries.remove(a.entry_id);
        if (!e) return fail(`No work-log entry ${a.entry_id}.`);
        return json({ removed: true, entry_id: e.id, day: e.day, title: e.title, report: await w.changed(e.day) });
      },
    }),

    defineTool({
      ...WL,
      name: 'worklog_move',
      title: 'Move work-log entry to another day',
      description: 'Moves a work-log entry to another day, e.g. "this chat was actually Tuesday\'s work".',
      idempotent: true,
      input: z.object({ entry_id: zEntryId, day: zDay.unwrap() }),
      async handler(a, ctx) {
        const w = need(ctx);
        const day = resolveDay(w, a.day);
        const old = w.entries.get(a.entry_id);
        if (!old) return fail(`No work-log entry ${a.entry_id}.`);
        const e = w.entries.move(a.entry_id, day);
        if (!e) return fail(`No work-log entry ${a.entry_id}.`);
        if (old.day !== day) await w.changed(old.day);
        return json({ moved: true, entry_id: e.id, from: old.day, to: day, report: await w.changed(day) });
      },
    }),

    defineTool({
      ...WL,
      name: 'worklog_preview_report',
      title: 'Preview daily report',
      description:
        'Shows the daily report for a day exactly as it will be (or was) posted to Zulip, and when it posts. Use for "what does today\'s report look like?" or "write my report for yesterday".',
      readOnly: true,
      idempotent: true,
      input: z.object({ day: zDay }),
      async handler(a, ctx) {
        const w = need(ctx);
        const day = resolveDay(w, a.day);
        const n = w.entries.count(day);
        return json({ day, entries: n, report: n ? w.render(day) : '', status: w.describe(day) });
      },
    }),

    defineTool({
      ...WL,
      name: 'worklog_post_report',
      title: 'Post daily report now',
      description:
        "Posts a day's report to Zulip right away (also for past days, or to post again after changes). Replaces a pending scheduled report for that day if it was not edited in Zulip. Only when the user asks to post or send it now.",
      readOnly: false,
      input: z.object({ day: zDay }),
      async handler(a, ctx) {
        const w = need(ctx);
        return json({ posted: true, message: await w.postNow(resolveDay(w, a.day)) });
      },
    }),
  ];
}
