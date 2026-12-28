// Renders the daily status issue's body from the assessed PRs. Pure, unit
// tested in test/report.test.ts.
//
// Two rules keep the issue quiet: no @-mentions (authors are profile links,
// and '@' in titles is broken up), and no links that GitHub turns into
// cross-references. A plain #123 or a github.com link to a PR adds a
// "mentioned this" event to that PR on every edit, which would also count as
// activity for stale.yaml. PR and issue links go through redirect.github.com,
// as Renovate's Dependency Dashboard does, and '#' in titles is broken up.
//
// The body also carries the job's memory (see State in types.ts) in a hidden
// HTML comment at the end.

import { INACTIVE_AFTER_DAYS, KEEP_OPEN_LABEL, MAX_WARNINGS_PER_RUN, STALE_AFTER_DAYS, STALE_DAYS, STALE_LABEL, emptyState, lastStaleLabel } from './classify.ts';
import type { Plan } from './classify.ts';
import type { Assessment, Section, State } from './types.ts';

export const MARKER = '<!-- pr-status-report -->';
// Marks the job's warning comments.
export const WARNING_MARKER = '<!-- pr-status-warning -->';
const STATE_PREFIX = '<!-- pr-status-state ';
const STATE_SUFFIX = ' -->';
export const TITLE = 'PR Status Report';
// GitHub refuses issue bodies over 65536 characters.
export const MAX_BODY = 65000;

const TITLE_MAX = 80;
const ZWSP = '​';

// Makes a PR-controlled string (a title, a login, a label) inert inside a
// Markdown table cell: no table breaks, no HTML, no links or images, no
// mentions, and nothing GitHub turns into a reference to another PR or issue.
export function escapeCell(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/&/g, '&amp;') // so '&commat;' can't become an '@'
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\r\n]+/g, ' ')
    .replace(/([[\]!`*_~])/g, '\\$1') // no links, images, code spans or emphasis
    .replace(/@/g, `@${ZWSP}`)
    .replace(/#/g, `#${ZWSP}`)
    .replace(/\b(GH)-(?=\d)/gi, `$1${ZWSP}-`) // GH-123 is an issue reference
    .replace(/:\/\//g, `:${ZWSP}//`) // no autolinked URLs
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`);
}

function shortTitle(title: string): string {
  const t = title.trim();
  return escapeCell(t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1).trimEnd()}…` : t);
}

function prLink(repo: string, n: number): string {
  return `[\`#${n}\`](https://redirect.github.com/${repo}/pull/${n})`;
}

function issueLinks(repo: string, ns: number[]): string {
  return ns.length === 0 ? '—' : ns.map((n) => `[\`#${n}\`](https://redirect.github.com/${repo}/issues/${n})`).join(' ');
}

// A profile link does not notify the user, unlike an @-mention.
function author(a: Assessment): string {
  const login = a.pr.author.login;
  const link = /^[A-Za-z0-9-]+$/.test(login) ? `[${login}](https://github.com/${login})` : escapeCell(login);
  return a.pr.authorAssociation === 'FIRST_TIME_CONTRIBUTOR' ? `${link} 🆕` : link;
}

function areas(a: Assessment): string {
  const names = a.pr.labels.filter((l) => l.startsWith('area/')).map((l) => `\`${escapeCell(l.slice(5))}\``);
  return names.length === 0 ? '' : names.join(' ');
}

function tags(reasons: string[]): string {
  return reasons.map((r) => `\`${escapeCell(r)}\``).join(' ');
}

interface AgeBand {
  dot: string;
  label: string;
  min: number; // days, inclusive
}
const AGE_BANDS: AgeBand[] = [
  { dot: '🔴', label: 'over a year', min: 365 },
  { dot: '🟠', label: '3–12 months', min: 90 },
  { dot: '🟡', label: '1–3 months', min: 30 },
  { dot: '🟢', label: 'under a month', min: 0 },
];

function band(days: number): AgeBand {
  return AGE_BANDS.find((b) => days >= b.min) ?? AGE_BANDS[AGE_BANDS.length - 1];
}

export function humanAge(days: number): string {
  // Non-breaking spaces: the Idle column is narrow and must not wrap.
  if (days < 60) return `${days}\u00a0d`;
  if (days < 365) return `${Math.round(days / 30)}\u00a0mo`;
  return `${(days / 365).toFixed(1)}\u00a0y`;
}

function age(days: number): string {
  return `${band(days).dot}\u00a0${humanAge(Math.max(0, days))}`;
}

function date(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 24 * 60 * 60 * 1000);
}

// Static badge: only the label and the count leave GitHub, and GitHub's
// image proxy fetches it, so readers never contact shields.io.
// GitHub's issue page does not scroll to anchors in an issue body, so a badge
// links only where there is somewhere useful to go: a label search.
function badge(label: string, count: number, color: string, link?: string): string {
  const enc = (s: string) => encodeURIComponent(s.replace(/-/g, '--').replace(/_/g, '__').replace(/ /g, '_'));
  const img = `![${label}: ${count}](https://img.shields.io/badge/${enc(label)}-${count}-${color}?style=flat-square)`;
  return link ? `[${img}](${link})` : img;
}

// The open PRs carrying a label, as a search link (not a cross-reference).
function labelSearch(repo: string, label: string): string {
  return `https://github.com/${repo}/pulls?q=${encodeURIComponent(`is:pr is:open label:"${label}"`)}`;
}

interface Column {
  header: string;
  align?: 'right';
  cell: (a: Assessment) => string;
}

function table(rows: Assessment[], cols: Column[], limit: number): string {
  if (rows.length === 0) return '_None._';
  const shown = rows.slice(0, limit);
  const out = [
    `| ${cols.map((c) => c.header).join(' | ')} |`,
    `|${cols.map((c) => (c.align === 'right' ? '---:' : '---')).join('|')}|`,
    ...shown.map((a) => `| ${cols.map((c) => c.cell(a)).join(' | ')} |`),
  ];
  if (rows.length > shown.length) out.push('', `<sub>…and ${rows.length - shown.length} more, left out to keep this issue under GitHub's size limit.</sub>`);
  return out.join('\n');
}

// Rows shown per table (per age group for "awaiting review"). When the body
// is too big for GitHub, the collapsed, least actionable tables are cut first
// and the ones that ask a maintainer to act last.
type Limits = Record<'ready' | 'awaiting' | 'review' | 'inactive' | 'changes' | 'exempt', number>;
const ALL: Limits = { ready: Infinity, awaiting: Infinity, review: Infinity, inactive: Infinity, changes: Infinity, exempt: Infinity };
export const TRIM_STEPS: Limits[] = [
  ALL,
  { ...ALL, exempt: 10 },
  { ...ALL, exempt: 10, inactive: 25 },
  { ...ALL, exempt: 0, inactive: 10, changes: 50 },
  { ...ALL, exempt: 0, inactive: 0, changes: 25, awaiting: 50 },
  { ...ALL, exempt: 0, inactive: 0, changes: 25, awaiting: 25 },
  { ready: 25, awaiting: 10, review: 50, inactive: 0, changes: 10, exempt: 0 },
  { ready: 10, awaiting: 10, review: 10, inactive: 0, changes: 10, exempt: 0 },
  { ready: 0, awaiting: 0, review: 0, inactive: 0, changes: 0, exempt: 0 },
];

// The comment posted with the stale label. No mentions (the author is
// notified anyway, as the PR's author) and no cross-references; nothing in it
// comes from the PR except check names from checks.config.json.
export function staleWarning(a: Assessment): string {
  const since = a.blockedSince ?? new Date();
  return [
    WARNING_MARKER,
    `This PR has been waiting on its author since ${date(since)} (${a.waitingDays} days): ${a.blockers.map((b) => b.text).join('; ')}.`,
    '',
    `It will be closed in ${STALE_DAYS} days unless the author pushes a change or comments here. Once closed, the author can comment \`/reopen\` to reopen it.`,
  ].join('\n');
}

// The job's memory, hidden in the status issue's body. Anything that is not
// a well-formed state (no block, an edited one) reads as empty: the job then
// counts every blocker from today (or, on a PR a bot labelled, from the date
// the label implies), which only ever delays a warning.
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{3})?Z)?$/;

export function parseState(body: string | null | undefined, now = new Date()): State {
  if (!body) return emptyState();
  const start = body.lastIndexOf(STATE_PREFIX);
  if (start < 0) return emptyState();
  const end = body.indexOf(STATE_SUFFIX, start + STATE_PREFIX.length);
  if (end < 0) return emptyState();
  try {
    const s = JSON.parse(body.slice(start + STATE_PREFIX.length, end)) as State;
    // PR numbers to dates in our own format, none in the future: a date
    // edited in could otherwise fire or suppress a warning.
    const isDate = (v: unknown) => typeof v === 'string' && DATE.test(v) && !(Date.parse(v) > now.getTime());
    const isMap = (o: unknown, ok: (k: string, v: unknown) => boolean) =>
      typeof o === 'object' && o !== null && !Array.isArray(o) && Object.entries(o).every(([k, v]) => ok(k, v));
    const isPr = (k: string) => /^\d+$/.test(k);
    if (
      s?.v !== 1 ||
      typeof s.seen !== 'object' || s.seen === null ||
      !isMap(s.seen, (k, v) => isPr(k) && isMap(v, (kind, d) => (kind === 'conflict' || kind === 'checks') && isDate(d))) ||
      !isMap(s.warned, (k, v) => isPr(k) && isDate(v))
    ) {
      return emptyState();
    }
    return s;
  } catch {
    return emptyState();
  }
}

function stateBlock(state: State): string {
  // Only digits, dates and fixed keys: the JSON can't contain '-->'.
  return `${STATE_PREFIX}${JSON.stringify(state)}${STATE_SUFFIX}`;
}

const longestIdleFirst = (a: Assessment, b: Assessment) => b.idleDays - a.idleDays || a.pr.number - b.pr.number;
const longestWaitingFirst = (a: Assessment, b: Assessment) => b.waitingDays - a.waitingDays || a.pr.number - b.pr.number;

export interface RenderOptions {
  // This run's label changes, listed so maintainers can check them.
  plan?: Plan;
  // Nothing was written to PRs: the label changes are what would happen.
  dryRun?: boolean;
  // Saved at the end of the body.
  state?: State;
}

export function renderReport(assessments: Assessment[], repo: string, now: Date, opts: RenderOptions = {}): string {
  const plan = opts.plan ?? { add: [], remove: [], queued: [] };
  const queued = new Set(plan.queued.map((a) => a.pr.number));
  const by = (s: Section, order: (a: Assessment, b: Assessment) => number) => assessments.filter((a) => a.section === s).sort(order);
  const ready = by('ready', longestIdleFirst);
  const awaiting = by('awaiting-review', longestIdleFirst);
  const review = by('needs-maintainer', longestWaitingFirst);
  const inactive = by('inactive', longestWaitingFirst);
  const exempt = by('exempt', longestWaitingFirst);
  // Every open PR stale.yaml will close, however it got the label. It never
  // closes a PR labelled keep-open.
  // Active: open PRs in no other badge's section, being worked on by their
  // author or a reviewer (in review, waiting on the author under 14 days, or
  // pending GitHub's checks). With it, the section badges add up to every
  // open PR except bots'; Closing is a subset of the others.
  const active = assessments.filter((a) => a.section === 'in-review' || a.section === 'with-author' || a.section === 'pending').length;
  const closing = assessments.filter((a) => a.pr.labels.includes(STALE_LABEL) && !a.pr.labels.includes(KEEP_OPEN_LABEL)).length;

  const pr: Column = { header: 'PR', cell: (a) => prLink(repo, a.pr.number) };
  const title: Column = { header: 'Title', cell: (a) => shortTitle(a.pr.title) };
  const by_: Column = { header: 'Author', cell: author };
  const area: Column = { header: 'Area', cell: areas };
  const idleCol: Column = { header: 'Idle', align: 'right', cell: (a) => age(a.idleDays) };
  const waitingCol: Column = { header: 'Waiting', align: 'right', cell: (a) => age(a.waitingDays) };
  const note: Column = {
    header: 'Note',
    cell: (a) =>
      [a.pr.ciAwaitingApproval ? '<sub>CI awaiting approval</sub>' : '', a.testsFailing ? '<sub>unit/E2E failing</sub>' : ''].filter(Boolean).join(' '),
  };
  const fixes: Column = { header: 'Fixes', cell: (a) => issueLinks(repo, a.pr.linkedIssues) };
  const why: Column = { header: 'Waiting on author', cell: (a) => tags(a.blockers.map((b) => b.text)) };
  const next: Column = {
    header: 'Next',
    cell: (a) => {
      if (a.pr.labels.includes(STALE_LABEL)) {
        return `🔒 closes ≈ ${date(addDays(lastStaleLabel(a.pr)?.at ?? a.pr.updatedAt, STALE_DAYS))}`;
      }
      if (queued.has(a.pr.number)) return '⚠️ warned in a later run (daily cap)';
      const warn = addDays(a.blockedSince ?? now, STALE_AFTER_DAYS);
      return `⚠️ warned ≈ ${warn > now ? date(warn) : 'next run'}`;
    },
  };
  const verb = opts.dryRun ? { add: 'would warn and label', readd: 'would label again', remove: 'would remove the label', queued: 'would warn in a later run' } : { add: 'warned and labelled', readd: 'labelled again', remove: 'removed the label', queued: 'warn in a later run' };
  const changes = [
    ...plan.add.map(({ a, warn }) => `- ${prLink(repo, a.pr.number)} ${warn ? verb.add : verb.readd}: ${tags(a.blockers.map((b) => b.text))}, waiting ${a.waitingDays} days`),
    ...plan.remove.map((a) => `- ${prLink(repo, a.pr.number)} ${verb.remove}: ${a.blockers.length > 0 ? `now ${a.section}` : 'no longer waiting on its author'}`),
    ...plan.queued.map((a) => `- ${prLink(repo, a.pr.number)} ${verb.queued} (at most ${MAX_WARNINGS_PER_RUN} a day)`),
  ];
  const exemptCol: Column = { header: 'Exempt because', cell: (a) => `\`${escapeCell(a.exemptBecause ?? '')}\`` };

  const render = (limit: Limits) => {
    const out: string[] = [];
    const A = (...l: string[]) => out.push(...l);

    A(
      MARKER,
      [
        badge('Ready to merge', ready.length, 'brightgreen'),
        badge('Awaiting review', awaiting.length, 'blue'),
        badge('Active', active, 'green'),
        badge('Needs a maintainer', review.length, 'orange'),
        badge('Inactive', inactive.length, 'lightgrey'),
        badge('Closing', closing, 'red', labelSearch(repo, STALE_LABEL)),
        badge('Exempt', exempt.length, 'inactive'),
      ].join(' '),
      '',
      '> [!NOTE]',
      `> Daily status of open pull requests, rewritten by the [PR status workflow](https://github.com/${repo}/blob/main/.github/workflows/pr-status.yaml). Read-only: no bot reads comments here. Bots' PRs are left out. Updated **${date(now)}**.`,
      ...(opts.dryRun
        ? ['', '> [!WARNING]', '> **Dry run.** No labels or comments are added to PRs yet: the label changes below are what the job would do. Please report any PR it would warn wrongly.']
        : []),
      '',
      '<details><summary><b>How PRs are closed</b></summary>',
      '',
      '1. A PR is **waiting on its author** while it is a draft, has a merge conflict, has changes requested by an OWNERS member with no reply or push since, or fails a covered check (lint, codegen, UI, build, docs, title, feature file, DCO). Failing unit or E2E tests never count.',
      "2. The clock starts when the PR started waiting on its author: the review's time for changes requested, the first day this job saw a conflict or a failing check, or the author's last activity for a draft. Any push, comment or review by the author, and reopening the PR, starts it again.",
      `3. After **${INACTIVE_AFTER_DAYS} days** it is listed below. After **${STALE_AFTER_DAYS} days** it gets \`${STALE_LABEL}\` and a warning comment (at most ${MAX_WARNINGS_PER_RUN} a day, longest waiting first).`,
      `4. The [stale workflow](https://github.com/${repo}/blob/main/.github/workflows/stale.yaml) closes it **${STALE_DAYS} days later**, unless the PR is updated. The author can comment \`/reopen\` to reopen it.`,
      `5. **Never closed automatically:** PRs that don't fix a linked issue (they wait for a maintainer below), PRs that don't target \`main\`, and PRs labelled \`${KEEP_OPEN_LABEL}\`.`,
      `6. To close any other PR in ${STALE_DAYS} days, a maintainer comments why and **then** adds \`${STALE_LABEL}\`: a comment after the label cancels it. The job never removes a label a person added.`,
      '',
      '</details>',
      '',
      `## ✅ Ready to merge (${ready.length})`,
      '',
      'Approved, covered checks green, no merge conflict.',
      '',
      table(ready, [pr, title, by_, area, idleCol, note], limit.ready),
      '',
      `## 👀 Awaiting review (${awaiting.length})`,
      '',
      `Covered checks green, no merge conflict, **no assignee and no review yet from an [OWNERS](https://github.com/${repo}/blob/main/OWNERS) owner or approver**. Assigning someone takes a PR off this list.`,
      ''
    );
    let first = true;
    for (const b of AGE_BANDS) {
      const rows = awaiting.filter((a) => band(a.idleDays) === b);
      if (rows.length === 0) continue;
      A(
        `<details${first ? ' open' : ''}><summary>${b.dot} <b>Waiting ${b.label}</b> (${rows.length})</summary>`,
        '',
        table(rows, [pr, title, by_, area, idleCol, fixes, note], limit.awaiting),
        '',
        '</details>',
        ''
      );
      first = false;
    }
    if (awaiting.length === 0) A('_None._', '');

    A(
      `## 🧑‍⚖️ Needs a maintainer before closing (${review.length})`,
      '',
      '> [!IMPORTANT]',
      `> Waiting on their author for ${INACTIVE_AFTER_DAYS}+ days, but they don't fix a linked issue, so they are **never closed automatically**. Close it, ask the author to link an issue, comment and add \`${STALE_LABEL}\` to close it in ${STALE_DAYS} days, or add \`${KEEP_OPEN_LABEL}\`.`,
      '',
      table(review, [pr, title, by_, area, waitingCol, why], limit.review),
      '',
      `<details><summary><h2>💤 Inactive (${inactive.length})</h2></summary>`,
      '',
      `They fix a linked issue and have waited on their author for ${INACTIVE_AFTER_DAYS}+ days. "Next" is when they are warned and labelled \`${STALE_LABEL}\`, or closed, if nothing changes.`,
      '',
      table(inactive, [pr, title, waitingCol, why, fixes, next], limit.inactive),
      '',
      '</details>',
      '',
      `<details><summary><h2>🏷️ Label changes ${opts.dryRun ? 'this run would make' : 'this run'} (${changes.length})</h2></summary>`,
      '',
      changes.length === 0 ? '_None._' : changes.slice(0, limit.changes).join('\n'),
      ...(changes.length > limit.changes ? ['', `<sub>…and ${changes.length - limit.changes} more, left out to keep this issue under GitHub's size limit.</sub>`] : []),
      '',
      '</details>',
      '',
      `<details><summary><h2>🛡️ Exempt (${exempt.length})</h2></summary>`,
      '',
      'Waiting on their author, but never labelled or closed.',
      '',
      table(exempt, [pr, title, by_, waitingCol, exemptCol, why], limit.exempt),
      '',
      '</details>',
      '',
      '---',
      '',
      `<sub>Idle: time since the author's last push, comment or review. Waiting: time since the PR started waiting on its author. ${AGE_BANDS.map((b) => `${b.dot} ${b.label}`).join(' · ')} · 🆕 first-time contributor</sub>`,
      ...(opts.state ? ['', stateBlock(opts.state)] : [])
    );
    return out.join('\n');
  };

  for (const limits of TRIM_STEPS) {
    const body = render(limits);
    if (body.length <= MAX_BODY) return body;
  }
  // Still too big: the state alone is. Keep the warnings, which stop a PR
  // being warned twice, and forget the first sightings, which only delays
  // warnings (they count from today again, or from the date a bot's stale
  // label implies). Once there are none left to forget, render as is.
  if (opts.state && Object.keys(opts.state.seen).length > 0) {
    return renderReport(assessments, repo, now, { ...opts, state: { ...opts.state, seen: {} } });
  }
  return render(TRIM_STEPS[TRIM_STEPS.length - 1]);
}
