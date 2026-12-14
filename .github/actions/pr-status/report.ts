// Renders the daily status issue's body from the assessed PRs. Pure, unit
// tested in test/report.test.ts.
//
// Two rules keep the issue quiet: no @-mentions (authors are profile links,
// and '@' in titles is broken up), and no links that GitHub turns into
// cross-references. A plain #123 or a github.com link to a PR adds a
// "mentioned this" event to that PR on every edit, which would also count as
// activity for stale.yaml. PR and issue links go through redirect.github.com,
// as Renovate's Dependency Dashboard does, and '#' in titles is broken up.

import { INACTIVE_AFTER_DAYS, INACTIVE_LABEL, KEEP_OPEN_LABEL, TEST_FAILURE_IDLE_DAYS } from './classify.ts';
import type { Assessment, Section } from './types.ts';

export const MARKER = '<!-- pr-status-report -->';
export const TITLE = 'PR Status Report';
// GitHub refuses issue bodies over 65536 characters.
export const MAX_BODY = 65000;

const STALE_DAYS = 14; // stale.yaml: days-before-stale, then days-before-close
const TITLE_MAX = 80;
const ZWSP = '​';

export function escapeCell(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\r\n]+/g, ' ')
    .replace(/@/g, `@${ZWSP}`)
    .replace(/#/g, `#${ZWSP}`);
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
  return AGE_BANDS.find((b) => days >= b.min)!;
}

export function humanAge(days: number): string {
  // Non-breaking spaces: the Idle column is narrow and must not wrap.
  if (days < 60) return `${days}\u00a0d`;
  if (days < 365) return `${Math.round(days / 30)}\u00a0mo`;
  return `${(days / 365).toFixed(1)}\u00a0y`;
}

function idle(a: Assessment): string {
  return `${band(a.idleDays).dot}\u00a0${humanAge(a.idleDays)}`;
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
type Limits = Record<'ready' | 'awaiting' | 'review' | 'inactive' | 'exempt', number>;
const ALL: Limits = { ready: Infinity, awaiting: Infinity, review: Infinity, inactive: Infinity, exempt: Infinity };
export const TRIM_STEPS: Limits[] = [
  ALL,
  { ...ALL, exempt: 10 },
  { ...ALL, exempt: 10, inactive: 25 },
  { ...ALL, exempt: 0, inactive: 10 },
  { ...ALL, exempt: 0, inactive: 0, awaiting: 50 },
  { ...ALL, exempt: 0, inactive: 0, awaiting: 25 },
  { ready: 25, awaiting: 10, review: 50, inactive: 0, exempt: 0 },
  { ready: 10, awaiting: 10, review: 10, inactive: 0, exempt: 0 },
];

const oldestFirst = (a: Assessment, b: Assessment) => b.idleDays - a.idleDays || a.pr.number - b.pr.number;

export function renderReport(assessments: Assessment[], repo: string, now: Date): string {
  const by = (s: Section) => assessments.filter((a) => a.section === s).sort(oldestFirst);
  const ready = by('ready');
  const awaiting = by('awaiting-review');
  const review = by('needs-maintainer');
  const inactive = by('inactive');
  const exempt = by('exempt');

  const pr: Column = { header: 'PR', cell: (a) => prLink(repo, a.pr.number) };
  const title: Column = { header: 'Title', cell: (a) => shortTitle(a.pr.title) };
  const by_: Column = { header: 'Author', cell: author };
  const area: Column = { header: 'Area', cell: areas };
  const idleCol: Column = { header: 'Idle', align: 'right', cell: idle };
  const note: Column = { header: 'Note', cell: (a) => (a.testsFailing && !a.waitingOnAuthor.some((w) => w.startsWith('tests')) ? '<sub>unit/E2E failing</sub>' : '') };
  const fixes: Column = { header: 'Fixes', cell: (a) => issueLinks(repo, a.pr.linkedIssues) };
  const why: Column = { header: 'Waiting on author', cell: (a) => tags(a.waitingOnAuthor) };
  const next: Column = {
    header: 'Next',
    cell: (a) => {
      const when = date(addDays(a.pr.updatedAt, STALE_DAYS));
      return a.pr.labels.includes('problem/stale') ? `🔒 closes ≈ ${when}` : `💤 stale ≈ ${when}`;
    },
  };
  const exemptCol: Column = { header: 'Exempt because', cell: (a) => `\`${escapeCell(a.exemptBecause ?? '')}\`` };

  const render = (limit: Limits) => {
    const out: string[] = [];
    const A = (...l: string[]) => out.push(...l);

    A(
      MARKER,
      [
        badge('Ready to merge', ready.length, 'brightgreen'),
        badge('Awaiting review', awaiting.length, 'blue'),
        badge('Needs a maintainer', review.length, 'orange'),
        badge('Inactive', inactive.length, 'lightgrey', labelSearch(repo, INACTIVE_LABEL)),
        badge('Exempt', exempt.length, 'inactive'),
      ].join(' '),
      '',
      '> [!NOTE]',
      `> Daily status of open pull requests, rewritten by the [PR status workflow](https://github.com/${repo}/blob/main/.github/workflows/pr-status.yaml). Read-only: no bot reads comments here. Bots' PRs are left out. Updated **${date(now)}**.`,
      '',
      '<details><summary><b>How PRs are closed</b></summary>',
      '',
      `1. PRs that have been **waiting on their author for ${INACTIVE_AFTER_DAYS} days** get the \`${INACTIVE_LABEL}\` label. Waiting on the author means: a draft, a merge conflict, changes requested with no reply since, a failing lint/codegen/UI/build/docs/title/feature/DCO check, or failing unit/E2E tests with the author idle for ${TEST_FAILURE_IDLE_DAYS}+ days.`,
      `2. The [stale workflow](https://github.com/${repo}/blob/main/.github/workflows/stale.yaml) marks a labelled PR \`problem/stale\` after ${STALE_DAYS} more days without updates and closes it ${STALE_DAYS} days after that: about ${INACTIVE_AFTER_DAYS + STALE_DAYS} and ${INACTIVE_AFTER_DAYS + 2 * STALE_DAYS} days after the author went quiet. Any push or comment pushes those dates back.`,
      '3. The author of a closed PR can comment `/reopen` to reopen it.',
      `4. **Never labelled:** PRs that don't fix a linked issue (they wait for a maintainer below), PRs by OWNERS members, PRs that don't target \`main\`, assigned PRs, and PRs labelled \`${KEEP_OPEN_LABEL}\`.`,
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
      `Covered checks green, no merge conflict, **no assignee and no review yet from an [OWNERS](https://github.com/${repo}/blob/main/OWNERS) owner or approver**. Assign yourself to take one off this list.`,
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
      `> Waiting on their author, but they don't fix a linked issue, so they are **never closed automatically**. Close it, ask the author to link an issue, or add \`${KEEP_OPEN_LABEL}\`.`,
      '',
      table(review, [pr, title, by_, area, idleCol, why], limit.review),
      '',
      `<details><summary><h2>💤 Inactive (${inactive.length})</h2></summary>`,
      '',
      `Labelled \`${INACTIVE_LABEL}\`: they fix a linked issue and are waiting on their author. "Next" is when the stale workflow acts if nothing changes.`,
      '',
      table(inactive, [pr, title, idleCol, why, fixes, next], limit.inactive),
      '',
      '</details>',
      '',
      `<details><summary><h2>🛡️ Exempt (${exempt.length})</h2></summary>`,
      '',
      'Waiting on their author, but never labelled or closed.',
      '',
      table(exempt, [pr, title, by_, idleCol, exemptCol, why], limit.exempt),
      '',
      '</details>',
      '',
      '---',
      '',
      `<sub>Idle: time since the author's last commit, comment or review. ${AGE_BANDS.map((b) => `${b.dot} ${b.label}`).join(' · ')} · 🆕 first-time contributor</sub>`
    );
    return out.join('\n');
  };

  for (const limits of TRIM_STEPS) {
    const body = render(limits);
    if (body.length <= MAX_BODY) return body;
  }
  return render(TRIM_STEPS[TRIM_STEPS.length - 1]);
}
