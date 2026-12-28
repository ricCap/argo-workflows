// Decides, for each open PR, which report section it belongs in, since when
// it has been waiting on its author, and what happens to its stale label.
// Pure functions, unit-tested in test/classify.test.ts; the API calls live in
// fetch.ts and main.ts.
//
// The closing itself is stale.yaml's job: it closes a PR 14 days after the
// stale label went on, unless the PR was updated since. This module only
// decides who gets the label.

import { classifySignals } from '../../pr-readiness/classify.ts';
import type { Config } from '../../pr-readiness/types.ts';
import type { Assessment, Blocker, LabelEvent, PrFacts, Section, State } from './types.ts';

// The one lifecycle label. This job adds it to PRs, with a warning comment;
// stale.yaml (days-before-pr-stale: -1) never does, and only closes PRs that
// carry it. A maintainer may add it by hand to close any PR.
export const STALE_LABEL = 'problem/stale';
export const KEEP_OPEN_LABEL = 'lifecycle/keep-open';

// The clock runs from when a PR started waiting on its author (see
// blockedSince). Listed as Inactive after 14 days, warned and labelled at 28,
// closed by stale.yaml 14 days later, at 42.
export const INACTIVE_AFTER_DAYS = 14;
export const STALE_AFTER_DAYS = 28;
export const STALE_DAYS = 14; // stale.yaml: days-before-close

// At most this many warnings a run, the longest-waiting first; the rest wait
// for the next day. Keeps the first run under GitHub's write limits.
export const MAX_WARNINGS_PER_RUN = 10;

// Check runs that are tests. Flaky, so never blocking: only a note.
const TEST_CHECKS = ['Unit Tests', 'Windows Unit Tests', 'E2E Tests*'];

const FAILED = new Set(['failure', 'timed_out', 'action_required']);
const DAY_MS = 24 * 60 * 60 * 1000;

function isTestCheck(name: string): boolean {
  return TEST_CHECKS.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p));
}

// A date in the future (a commit with a wrong clock) counts as now.
function clamp(d: Date, now: Date): Date {
  return d > now ? now : d;
}

function daysBetween(from: Date, now: Date): number {
  return Math.floor((now.getTime() - clamp(from, now).getTime()) / DAY_MS);
}

export function idleDays(pr: PrFacts, now: Date): number {
  return daysBetween(pr.lastAuthorActivity, now);
}

export function isBot(pr: PrFacts): boolean {
  return pr.author.type === 'Bot' || /\[bot\]$/i.test(pr.author.login) || pr.author.login === 'renovate';
}

export interface Context {
  now: Date;
  defaultBranch: string;
  // The readiness bot's check configuration: one definition of "covered".
  checks: Config;
  // Lower-case logins whose review takes a PR off "awaiting review"
  // (OWNERS owners and approvers).
  approvers: ReadonlySet<string>;
  // Lower-case logins whose "changes requested" puts a PR on its author
  // (everyone in OWNERS: owners, approvers and reviewers).
  maintainers: ReadonlySet<string>;
  // What the job remembered from earlier runs.
  state: State;
}

export function assess(pr: PrFacts, ctx: Context): Assessment {
  const { now } = ctx;
  const base = {
    pr,
    idleDays: idleDays(pr, now),
    blockers: [] as Blocker[],
    blockedSince: null,
    waitingDays: 0,
    exemptBecause: null,
    testsFailing: false,
    checksPending: false,
  };
  if (isBot(pr)) {
    return { ...base, section: 'bot' };
  }

  const signals = classifySignals(pr.checkRuns, ctx.checks);
  const coveredFailing = signals.filter((s) => s.state === 'failure').map((s) => s.title);
  const coveredPending = signals.some((s) => s.state === 'pending');
  const testsFailing = pr.checkRuns.some(
    (r) => isTestCheck(r.name) && r.status === 'completed' && r.conclusion !== null && FAILED.has(r.conclusion)
  );
  const lastAuthor = clamp(pr.lastAuthorActivity, now);
  // Changes requested only count when a maintainer asked and the author has
  // not answered since: a push or reply hands the PR back to the reviewer.
  const standing = pr.changesRequested.filter((r) => ctx.maintainers.has(r.by) && r.at > lastAuthor);
  const seen = ctx.state.seen[String(pr.number)] ?? {};
  // A stale label a bot added since the author last acted or the PR was
  // reopened means the PR had already waited 28 days by then.
  const bound = Math.max(lastAuthor.getTime(), pr.lastReopened ? clamp(pr.lastReopened, now).getTime() : 0);
  const label = pr.labels.includes(STALE_LABEL) ? lastStaleLabel(pr) : null;
  const labelledWaiting = label !== null && label.byBot && clamp(label.at, now).getTime() >= bound
    ? new Date(clamp(label.at, now).getTime() - STALE_AFTER_DAYS * DAY_MS)
    : null;
  // GitHub does not record when a conflict or a failure appeared: the first
  // day this job saw it stands in. A first sighting is today, unless the job
  // has lost its memory of a PR it labelled: then it is the date the label
  // implies, so a lost state never takes a label off.
  const firstSeen = (iso: string | undefined) => (iso ? clamp(new Date(iso), now) : labelledWaiting ?? now);

  const blockers: Blocker[] = [];
  // A draft waits from the author's last activity, or from when it was made
  // a draft if later (a maintainer may convert a PR the author left).
  if (pr.isDraft) {
    const converted = pr.lastConvertedToDraft ? clamp(pr.lastConvertedToDraft, now) : lastAuthor;
    blockers.push({ kind: 'draft', text: 'draft', since: converted > lastAuthor ? converted : lastAuthor });
  }
  if (pr.mergeable === 'CONFLICTING') blockers.push({ kind: 'conflict', text: 'merge conflict', since: firstSeen(seen.conflict) });
  if (standing.length > 0) {
    const at = new Date(Math.min(...standing.map((r) => r.at.getTime())));
    blockers.push({ kind: 'changes', text: 'changes requested', since: clamp(at, now) });
  }
  if (coveredFailing.length > 0) blockers.push({ kind: 'checks', text: `failing: ${coveredFailing.join(', ')}`, since: firstSeen(seen.checks) });

  const common = { ...base, blockers, testsFailing, checksPending: coveredPending };

  if (blockers.length === 0) {
    let section: Section;
    if (pr.mergeable === 'UNKNOWN' || coveredPending) {
      // GitHub has not worked out mergeability yet (it does so lazily, e.g.
      // after main moves), or covered checks are still running: there may be
      // a problem, so decide nothing today.
      section = 'pending';
    } else if (pr.reviewDecision === 'APPROVED') {
      section = 'ready';
    } else if (pr.assigneeCount === 0 && !pr.reviewers.some((r) => ctx.approvers.has(r))) {
      section = 'awaiting-review';
    } else {
      section = 'in-review';
    }
    return { ...common, section };
  }

  // Waiting on the author since the earliest current blocker, but never
  // before the author's last activity or the last reopen: whatever they did
  // since then restarts the clock.
  const earliest = Math.min(...blockers.map((b) => b.since.getTime()));
  const blockedSince = new Date(Math.max(earliest, bound));
  const waiting = { ...common, blockedSince, waitingDays: daysBetween(blockedSince, now) };

  if (waiting.waitingDays < INACTIVE_AFTER_DAYS) {
    return { ...waiting, section: 'with-author' };
  }
  if (pr.labels.includes(KEEP_OPEN_LABEL)) {
    return { ...waiting, section: 'exempt', exemptBecause: KEEP_OPEN_LABEL };
  }
  if (pr.baseRef !== ctx.defaultBranch) {
    return { ...waiting, section: 'exempt', exemptBecause: `targets ${pr.baseRef}` };
  }
  // Only PRs that fix a linked issue are closed automatically: anything else
  // needs a maintainer's judgement first.
  if (pr.linkedIssues.length === 0) {
    return { ...waiting, section: 'needs-maintainer' };
  }
  return { ...waiting, section: 'inactive' };
}

// The latest time the stale label was added, and by whom.
export function lastStaleLabel(pr: PrFacts): LabelEvent | null {
  const events = pr.labelEvents.filter((e) => e.label === STALE_LABEL);
  return events.length > 0 ? events[events.length - 1] : null;
}

// The label change one PR needs, if any. The job touches a PR only when its
// state changes: re-adding the label every day would count as an update and
// stale.yaml would never see the PR go quiet.
export function labelChange(a: Assessment): 'add' | 'remove' | null {
  // A pending PR may turn out to be waiting on its author once its checks or
  // mergeability settle: keep whatever it has rather than flap.
  if (a.section === 'bot' || a.section === 'pending') return null;
  const has = a.pr.labels.includes(STALE_LABEL);
  if (a.section === 'inactive') {
    // Once on, the label stays while the PR is still inactive, even if its
    // clock says under 28 days: it was warned (by this job, or by stale.yaml
    // under its old rules before this job ran).
    if (has) return null;
    return a.waitingDays >= STALE_AFTER_DAYS ? 'add' : null;
  }
  if (!has) return null;
  // A maintainer added it by hand to close the PR: their call, keep it.
  // A label whose origin is unknown (older than the events read) is treated
  // as a bot's, so the rules above decide.
  const last = lastStaleLabel(a.pr);
  return last !== null && !last.byBot ? null : 'remove';
}

// Whether adding the stale label comes with the warning comment: once per
// spell of waiting. A warning (remembered in the state, or the job's own
// label) since the PR started waiting covers it; if someone else's comment
// made stale.yaml take the label off meanwhile, it goes back on silently.
export function needsWarning(a: Assessment, state: State): boolean {
  if (a.blockedSince === null) return false;
  const since = a.blockedSince;
  const warned = state.warned[String(a.pr.number)];
  if (warned !== undefined && new Date(warned) >= since) return false;
  return !a.pr.labelEvents.some((e) => e.label === STALE_LABEL && e.byBot && e.at >= since);
}

export interface Plan {
  // Labels to add, each with or without the warning comment.
  add: Array<{ a: Assessment; warn: boolean }>;
  remove: Assessment[];
  // Due a warning, but over today's cap: next run.
  queued: Assessment[];
}

// Every label change for this run. Warnings are capped, the longest-waiting
// PRs first; adding the label back without a warning is not.
export function plan(assessments: Assessment[], state: State, cap = MAX_WARNINGS_PER_RUN): Plan {
  const out: Plan = { add: [], remove: [], queued: [] };
  const adds = assessments
    .filter((a) => labelChange(a) === 'add')
    .sort((x, y) => (x.blockedSince?.getTime() ?? 0) - (y.blockedSince?.getTime() ?? 0) || x.pr.number - y.pr.number);
  let warnings = 0;
  for (const a of adds) {
    const warn = needsWarning(a, state);
    if (warn && warnings >= cap) {
      out.queued.push(a);
      continue;
    }
    if (warn) warnings++;
    out.add.push({ a, warn });
  }
  out.remove = assessments.filter((a) => labelChange(a) === 'remove');
  return out;
}

export function emptyState(): State {
  return { v: 1, seen: {}, warned: {} };
}

// Dates of first sightings are kept to the day: the state lives in the
// status issue, whose body GitHub caps.
function day(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// The state to remember after this run. A first sighting is recorded as
// assess dated it; a blocker that has gone is forgotten, so it starts again if it comes
// back; while GitHub can't tell (mergeability unknown, checks running) the
// old date is kept. Closed PRs drop out.
export function nextState(prev: State, assessments: Assessment[], now: Date, warnedNow: number[] = []): State {
  const next = emptyState();
  for (const a of assessments) {
    if (a.section === 'bot') continue;
    const key = String(a.pr.number);
    const old = prev.seen[key] ?? {};
    const entry: { conflict?: string; checks?: string } = {};
    const has = (k: string) => a.blockers.some((b) => b.kind === k);
    // A new sighting is recorded as the date assess gave it: today, or the
    // date a bot's stale label implies.
    const since = (k: string) => day(a.blockers.find((b) => b.kind === k)!.since);
    if (has('conflict')) entry.conflict = old.conflict ?? since('conflict');
    else if (a.pr.mergeable === 'UNKNOWN' && old.conflict) entry.conflict = old.conflict;
    if (has('checks')) entry.checks = old.checks ?? since('checks');
    else if (a.checksPending && old.checks) entry.checks = old.checks;
    if (entry.conflict || entry.checks) next.seen[key] = entry;
    const warned = warnedNow.includes(a.pr.number) ? now.toISOString() : prev.warned[key];
    // A warning matters until the author acts after it: a PR that is only
    // pending today may still be in the same spell of waiting tomorrow.
    if (warned !== undefined && (a.blockedSince !== null || a.pr.lastAuthorActivity < new Date(warned))) next.warned[key] = warned;
  }
  return next;
}
