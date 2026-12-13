import { sha256 } from '../auth/crypto.js';
import type { Store } from '../auth/store.js';
import type { WorklogConfig } from '../config.js';
import { log } from '../log.js';
import type { LookupCache } from '../zulip/cache.js';
import { type ZulipClient, id as zid } from '../zulip/client.js';
import { renderReport } from './report.js';
import type { Entry, WorklogStore } from './store.js';
import { addDays, dateParts, dayOf, shortDate, zonedTime } from './time.js';

/** What happened to a day's report, kept in the kv table as `worklog:report:<day>`. */
interface ReportState {
  state: 'scheduled' | 'sent';
  /** Zulip scheduled_message_id while scheduled, message id once sent directly. */
  id?: number;
  /** sha256 of the content we last gave Zulip, to detect edits made in Zulip. */
  hash?: string;
  /** Delivery time, unix seconds. */
  at: number;
}

interface ScheduledMessage {
  scheduled_message_id: number;
  content: string;
}

/**
 * The work log: rolling storage plus the daily Zulip report.
 *
 * Every minute (and after every change) it:
 *  - deletes entries older than the retention window;
 *  - from `leadMinutes` before the report time, schedules today's report as a Zulip scheduled
 *    message (editable or cancellable in Zulip until it is sent);
 *  - keeps that scheduled message in step with later saves, unless the user edited it in Zulip.
 * If the server was down at report time, the report is sent as soon as it is back the same day.
 */
export class Worklog {
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;

  constructor(
    readonly entries: WorklogStore,
    readonly cfg: WorklogConfig,
    private readonly kv: Store,
    private readonly zulip?: ZulipClient,
    private readonly cache?: LookupCache,
    private readonly now: () => number = Date.now,
  ) {}

  get autoReport(): boolean {
    return Boolean(this.zulip && this.cache && this.cfg.channel);
  }

  today(): string {
    return dayOf(this.now(), this.cfg.timeZone);
  }

  /** Oldest and newest day an entry may be saved under. */
  window(): { from: string; to: string } {
    const to = this.today();
    return { from: addDays(to, -(this.cfg.retentionDays - 1)), to };
  }

  sendAt(day: string): number {
    return zonedTime(day, this.cfg.reportTime, this.cfg.timeZone);
  }

  topic(day: string): string {
    const p = dateParts(day);
    return this.cfg.topic
      .replace('{date}', shortDate(day))
      .replace('{day}', p.day)
      .replace('{month}', p.month)
      .replace('{year}', p.year)
      .slice(0, 60);
  }

  start(intervalMs = 60_000): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Serialises report work so the timer and tool calls never race. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private getState(day: string): ReportState | undefined {
    const v = this.kv.getKv(`worklog:report:${day}`);
    return v ? (JSON.parse(v) as ReportState) : undefined;
  }

  private setState(day: string, s: ReportState | undefined): void {
    if (s) this.kv.setKv(`worklog:report:${day}`, JSON.stringify(s));
    else this.kv.db.prepare('DELETE FROM kv WHERE k = ?').run(`worklog:report:${day}`);
  }

  render(day: string, list?: Entry[]): string {
    return renderReport(day, list ?? this.entries.list(day, day));
  }

  /** Periodic work. Never throws. */
  tick(): Promise<void> {
    return this.serial(async () => {
      try {
        const purged = this.entries.purgeBefore(this.window().from);
        if (purged) log.info('worklog purge', { entries: purged });
        await this.ensureReport(this.today());
      } catch (e) {
        log.warn('worklog tick failed', { error: e as Error });
      }
    });
  }

  /** Call after entries for `day` changed. Returns a short note about the report, for the tool result. */
  changed(day: string): Promise<string> {
    return this.serial(async () => {
      try {
        return (await this.syncScheduled(day)) ?? (await this.ensureReport(day)) ?? this.describe(day);
      } catch (e) {
        log.warn('worklog report sync failed', { error: e as Error });
        return `The entry is saved, but updating the Zulip report failed: ${(e as Error).message}`;
      }
    });
  }

  /** Human-readable status of a day's report. */
  describe(day: string): string {
    if (!this.autoReport) return 'Automatic Zulip reports are turned off on this server.';
    const s = this.getState(day);
    const where = `#${this.cfg.channel} > ${this.topic(day)}`;
    if (s?.state === 'sent') return `The report for ${day} was already posted to ${where}.`;
    if (s?.state === 'scheduled')
      return `The report for ${day} is scheduled in Zulip for ${this.cfg.reportTime} (${this.cfg.timeZone}) in ${where}; it can be edited or cancelled in Zulip until then.`;
    if (day !== this.today())
      return `Reports post automatically only for the current day; use worklog_post_report to post ${day}'s now.`;
    if (this.now() >= this.sendAt(day))
      return `Today's report time has passed; use worklog_post_report to post it now.`;
    return `Today's report will be scheduled in Zulip ${this.cfg.leadMinutes} minutes before ${this.cfg.reportTime} and sent at ${this.cfg.reportTime} (${this.cfg.timeZone}) to ${where}.`;
  }

  private async streamId(): Promise<number> {
    return (await (this.cache as LookupCache).stream(this.cfg.channel)).stream_id;
  }

  /** Schedules (or, if late, sends) the report for `day` when it is due. */
  private async ensureReport(day: string): Promise<string | undefined> {
    if (!this.autoReport || day !== this.today() || this.getState(day)) return undefined;
    const sendAt = this.sendAt(day);
    if (this.now() < sendAt - this.cfg.leadMinutes * 60_000) return undefined;
    const list = this.entries.list(day, day);
    if (!list.length) return undefined;
    const content = this.render(day, list);
    const zulip = this.zulip as ZulipClient;
    const to = await this.streamId();
    if (this.now() < sendAt - 60_000) {
      const r = await zulip.post<{ scheduled_message_id: number }>('/scheduled_messages', {
        type: 'stream',
        to,
        topic: this.topic(day),
        content,
        scheduled_delivery_timestamp: Math.floor(sendAt / 1000),
      });
      this.setState(day, { state: 'scheduled', id: r.scheduled_message_id, hash: sha256(content), at: sendAt / 1000 });
      log.info('worklog report scheduled', { day, scheduled_message_id: r.scheduled_message_id });
      return this.describe(day);
    }
    const r = await zulip.post<{ id: number }>('/messages', { type: 'stream', to, topic: this.topic(day), content });
    this.setState(day, { state: 'sent', id: r.id, at: Math.floor(this.now() / 1000) });
    log.info('worklog report sent', { day, message_id: r.id });
    return `The report for ${day} was posted to #${this.cfg.channel} > ${this.topic(day)}.`;
  }

  private async findScheduled(id: number): Promise<ScheduledMessage | undefined> {
    const r = await (this.zulip as ZulipClient).get<{ scheduled_messages: ScheduledMessage[] }>('/scheduled_messages');
    return r.scheduled_messages.find((m) => m.scheduled_message_id === id);
  }

  /** Brings an already-scheduled report in line with the entries, unless the user edited it in Zulip. */
  private async syncScheduled(day: string): Promise<string | undefined> {
    const s = this.getState(day);
    if (!this.autoReport || s?.state !== 'scheduled' || !s.id) return undefined;
    if (this.now() >= s.at * 1000 - 30_000) return this.describe(day);
    const msg = await this.findScheduled(s.id);
    if (!msg) {
      // Sent already, or cancelled by the user in Zulip: never re-create it on our own.
      this.setState(day, { ...s, state: 'sent' });
      return `The scheduled report for ${day} is no longer in Zulip (sent or cancelled), so it was not changed.`;
    }
    if (sha256(msg.content) !== s.hash)
      return `The scheduled report for ${day} was edited in Zulip, so it was left as you edited it.`;
    const list = this.entries.list(day, day);
    if (!list.length) {
      await (this.zulip as ZulipClient).delete(`/scheduled_messages/${zid(s.id)}`);
      this.setState(day, undefined);
      return `No entries are left for ${day}, so its scheduled report was cancelled.`;
    }
    const content = this.render(day, list);
    if (sha256(content) !== s.hash) {
      await (this.zulip as ZulipClient).patch(`/scheduled_messages/${zid(s.id)}`, { content });
      this.setState(day, { ...s, hash: sha256(content) });
    }
    return `The scheduled report for ${day} in Zulip was updated.`;
  }

  /** Posts `day`'s report right away, replacing a pending scheduled one that wasn't edited. */
  postNow(day: string): Promise<string> {
    return this.serial(async () => {
      if (!this.zulip || !this.cache || !this.cfg.channel)
        throw new Error('No report channel is configured on this server (WORKLOG_REPORT_CHANNEL).');
      const list = this.entries.list(day, day);
      if (!list.length) throw new Error(`Nothing is saved for ${day}.`);
      const s = this.getState(day);
      if (s?.state === 'scheduled' && s.id) {
        const msg = await this.findScheduled(s.id);
        if (msg && sha256(msg.content) !== s.hash)
          throw new Error(
            `A scheduled report for ${day} was edited in Zulip. Send or cancel it there first, then try again.`,
          );
        if (msg) await this.zulip.delete(`/scheduled_messages/${zid(s.id)}`);
      }
      const content = this.render(day, list);
      const r = await this.zulip.post<{ id: number }>('/messages', {
        type: 'stream',
        to: await this.streamId(),
        topic: this.topic(day),
        content,
      });
      this.setState(day, { state: 'sent', id: r.id, at: Math.floor(this.now() / 1000) });
      return `Posted the report for ${day} to #${this.cfg.channel} > ${this.topic(day)}.`;
    });
  }
}
