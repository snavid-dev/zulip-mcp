import type { Entry } from './store.js';
import { dateParts } from './time.js';

const MAX_REPORT_CHARS = 9500; // Zulip's message limit is 10 000

/** "**Project – Title:**", without repeating the project when the title already starts with it. */
function heading(e: Entry): string {
  const title = e.title.toLowerCase().startsWith(e.project.toLowerCase()) ? e.title : `${e.project} – ${e.title}`;
  return `**${title}:**`;
}

/**
 * Zulip-markdown daily report built only from what the user saved, in the team's usual layout:
 *
 *   **13 Dec Tasks:**
 *
 *   - **maher-v2 – Print fixes:** Fixed the receipt background (PR #27)
 *   - **zulip-mcp – Work log:**
 *     - Added worklog tools
 *     - Added the evening report
 *
 *   **Pending:**
 *   - …
 */
export function renderReport(day: string, entries: Entry[]): string {
  const { day: d, month } = dateParts(day);
  const lines = [`**${d} ${month} Tasks:**`, ''];

  for (const e of entries) {
    const done = e.done.length ? e.done : e.kind === 'note' || !e.in_progress.length ? [] : ['Started (see Pending).'];
    if (done.length === 1) lines.push(`- ${heading(e)} ${done[0]}`);
    else if (done.length === 0) lines.push(`- **${heading(e).slice(2, -3)}**`);
    else lines.push(`- ${heading(e)}`, ...done.map((x) => `  - ${x}`));
  }

  const pending = [
    ...entries.flatMap((e) => e.in_progress.map((x) => `${x} (in progress)`)),
    ...entries.flatMap((e) => e.blockers.map((x) => `Blocked: ${x}`)),
    ...entries.flatMap((e) => e.next),
  ];
  if (pending.length) lines.push('', '**Pending:**', ...[...new Set(pending)].map((x) => `- ${x}`));

  const text = lines.join('\n');
  return text.length > MAX_REPORT_CHARS ? `${text.slice(0, MAX_REPORT_CHARS)}\n…` : text;
}
