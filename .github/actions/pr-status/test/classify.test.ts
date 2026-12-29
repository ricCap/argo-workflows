import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  INACTIVE_AFTER_DAYS,
  KEEP_OPEN_LABEL,
  MAX_WARNINGS_PER_RUN,
  STALE_AFTER_DAYS,
  STALE_LABEL,
  assess,
  emptyState,
  labelChange,
  needsWarning,
  nextState,
  plan,
} from '../classify.ts';
import type { Context } from '../classify.ts';
import { NOT_READY_LABEL } from '../../../pr-readiness/comment.ts';
import type { Config, CheckRun } from '../../../pr-readiness/types.ts';
import type { PrFacts, State } from '../types.ts';
import { NOW, daysAgo, prFacts } from './fixtures.ts';

const checks = createRequire(import.meta.url)('../../../pr-readiness/checks.config.json') as Config;
const iso = (n: number) => daysAgo(n).toISOString();

function ctx(state: State = emptyState()): Context {
  return {
    now: NOW,
    defaultBranch: 'main',
    checks,
    approvers: new Set(['joibel', 'alexec']),
    maintainers: new Set(['joibel', 'alexec', 'blkperl']),
    state,
  };
}
const seen = (n: number, entry: { conflict?: string; checks?: string }): State => ({ v: 1, seen: { [n]: entry }, warned: {} });

function run(name: string, conclusion: string | null, status = 'completed', app = 'github-actions'): CheckRun {
  return { name, status, conclusion, html_url: '', app: { slug: app } };
}
const GREEN = [run('Lint', 'success'), run('Codegen', 'success'), run('DCO', 'success', 'completed', 'dco')];

const pr = (over: Partial<PrFacts> = {}) => prFacts({ checkRuns: GREEN, ...over });
// A PR its author left 40 days ago, as a draft: waiting 40 days.
const quietDraft = (over: Partial<PrFacts> = {}) => pr({ isDraft: true, ...over });

// --- not waiting on the author ---

test('green, unassigned, unreviewed PR is awaiting review', () => {
  const a = assess(pr(), ctx());
  assert.equal(a.section, 'awaiting-review');
  assert.deepEqual(a.blockers, []);
  assert.equal(a.blockedSince, null);
});

test('assignment or an approver review takes a PR off awaiting review', () => {
  assert.equal(assess(pr({ assigneeCount: 1 }), ctx()).section, 'in-review');
  assert.equal(assess(pr({ reviewers: ['alexec'] }), ctx()).section, 'in-review');
  assert.equal(assess(pr({ reviewers: ['blkperl'] }), ctx()).section, 'awaiting-review', 'an OWNERS reviewer is not an approver');
});

test('approved and green is ready to merge', () => {
  assert.equal(assess(pr({ reviewDecision: 'APPROVED' }), ctx()).section, 'ready');
});

test('a PR with no check runs at all (GitHub drops old ones) counts as green', () => {
  assert.equal(assess(pr({ checkRuns: [] }), ctx()).section, 'awaiting-review');
});

test('unit and E2E test failures never block: a note only', () => {
  for (const name of ['Unit Tests', 'Windows Unit Tests', 'E2E Tests (test-api, mysql, true)', 'E2E UI Tests']) {
    const a = assess(pr({ checkRuns: [...GREEN, run(name, 'failure')], lastAuthorActivity: daysAgo(400) }), ctx());
    assert.equal(a.section, 'awaiting-review', name);
    assert.equal(a.testsFailing, true, name);
  }
});

test('bots are not reported and never labelled', () => {
  const a = assess(pr({ author: { login: 'renovate', type: 'Bot' }, isDraft: true, labels: [STALE_LABEL] }), ctx());
  assert.equal(a.section, 'bot');
  assert.equal(labelChange(a), null);
});

test('unknown mergeability or running checks decide nothing, and keep the label as it is', () => {
  for (const over of [{ mergeable: 'UNKNOWN' }, { checkRuns: [run('Lint', null, 'in_progress')] }]) {
    for (const labels of [[], [STALE_LABEL]]) {
      const a = assess(pr({ ...over, labels }), ctx());
      assert.equal(a.section, 'pending');
      assert.equal(labelChange(a), null);
    }
  }
});

// --- what counts as waiting on the author ---

test('each blocker puts a quiet, issue-linked PR in inactive', () => {
  const cases: Array<[Partial<PrFacts>, State, string]> = [
    [{ isDraft: true }, emptyState(), 'draft'],
    [{ mergeable: 'CONFLICTING' }, seen(1, { conflict: iso(30) }), 'merge conflict'],
    [{ changesRequested: [{ by: 'blkperl', at: daysAgo(30) }] }, emptyState(), 'changes requested'],
    [{ checkRuns: [run('Lint', 'failure'), run('Codegen', 'success'), run('DCO', 'success', 'completed', 'dco')] }, seen(1, { checks: iso(30) }), 'failing: Lint'],
  ];
  for (const [over, state, text] of cases) {
    const a = assess(pr(over), ctx(state));
    assert.equal(a.section, 'inactive', text);
    assert.deepEqual(a.blockers.map((b) => b.text), [text]);
  }
});

test('changes requested count only from OWNERS members, and only until the author answers', () => {
  assert.equal(assess(pr({ changesRequested: [{ by: 'passer-by', at: daysAgo(30) }] }), ctx()).section, 'awaiting-review');
  const answered = assess(pr({ changesRequested: [{ by: 'joibel', at: daysAgo(30) }], lastAuthorActivity: daysAgo(20) }), ctx());
  assert.deepEqual(answered.blockers, []);
});

// --- the clock ---

test('the clock starts when the PR started waiting, not when the author went quiet', () => {
  // The author left 60 days ago; a maintainer asked for changes 3 days ago.
  const a = assess(pr({ lastAuthorActivity: daysAgo(60), changesRequested: [{ by: 'joibel', at: daysAgo(3) }] }), ctx());
  assert.equal(a.waitingDays, 3);
  assert.equal(a.section, 'with-author');
  assert.equal(labelChange(a), null);
});

test('a conflict or failing check counts from the first day the job saw it, and a first sighting is today', () => {
  const c = (state: State) => assess(pr({ lastAuthorActivity: daysAgo(200), mergeable: 'CONFLICTING' }), ctx(state));
  assert.equal(c(emptyState()).waitingDays, 0);
  assert.equal(c(seen(1, { conflict: iso(20) })).waitingDays, 20);
  // but never before the author's last activity
  assert.equal(assess(pr({ lastAuthorActivity: daysAgo(5), mergeable: 'CONFLICTING' }), ctx(seen(1, { conflict: iso(20) }))).waitingDays, 5);
});

test('with its memory lost, a PR a bot labelled counts its conflict from 28 days before the label, and keeps the label', () => {
  const labelled = (over: Partial<PrFacts> = {}) =>
    pr({ lastAuthorActivity: daysAgo(200), mergeable: 'CONFLICTING', labels: [STALE_LABEL], labelEvents: [{ label: STALE_LABEL, at: daysAgo(5), byBot: true }], ...over });
  const a = assess(labelled(), ctx());
  assert.equal(a.waitingDays, 5 + STALE_AFTER_DAYS);
  assert.equal(a.section, 'inactive');
  assert.equal(labelChange(a), null);
  // and remembers that date, so the next run agrees
  assert.deepEqual(nextState(emptyState(), [a], NOW).seen, { 1: { conflict: iso(5 + STALE_AFTER_DAYS).slice(0, 10) } });
  // not from a label the PR no longer carries, nor one from before the author last acted
  assert.equal(assess(labelled({ labels: [] }), ctx()).waitingDays, 0);
  assert.equal(assess(labelled({ lastAuthorActivity: daysAgo(3) }), ctx()).waitingDays, 0);
});

test('with several blockers the clock runs from the earliest', () => {
  const a = assess(pr({ isDraft: true, lastAuthorActivity: daysAgo(50), mergeable: 'CONFLICTING' }), ctx(seen(1, { conflict: iso(3) })));
  assert.equal(a.waitingDays, 50);
});

test('reopening the PR restarts the clock', () => {
  assert.equal(assess(quietDraft({ lastReopened: daysAgo(2) }), ctx()).waitingDays, 2);
});

test('dates in the future count as now', () => {
  const a = assess(pr({ isDraft: true, lastAuthorActivity: new Date('2099-01-01T00:00:00Z') }), ctx());
  assert.equal(a.idleDays, 0);
  assert.equal(a.waitingDays, 0);
});

test('under 14 days waiting the PR is left with its author and loses a bot label', () => {
  const fresh = assess(quietDraft({ lastAuthorActivity: daysAgo(INACTIVE_AFTER_DAYS - 1), labels: [STALE_LABEL] }), ctx());
  assert.equal(fresh.section, 'with-author');
  assert.equal(labelChange(fresh), 'remove');
  assert.equal(assess(quietDraft({ lastAuthorActivity: daysAgo(INACTIVE_AFTER_DAYS) }), ctx()).section, 'inactive');
  // the 14 days apply before the exemptions and the missing-issue rule too
  assert.equal(assess(quietDraft({ linkedIssues: [], lastAuthorActivity: daysAgo(1) }), ctx()).section, 'with-author');
});

test('a remembered blocker GitHub cannot confirm right now keeps the label, whatever else the PR waits on', () => {
  // A review 5 days ago is the only certain reason, but the conflict or the
  // failing check seen 30 days ago may still be there.
  const recent = { changesRequested: [{ by: 'joibel', at: daysAgo(5) }], labels: [STALE_LABEL] };
  const conflict = { ...recent, mergeable: 'UNKNOWN' };
  const running = { ...recent, checkRuns: [run('Lint', null, 'in_progress')] };
  const cases: Array<[Partial<PrFacts>, State]> = [
    [conflict, seen(1, { conflict: iso(30) })],
    [running, seen(1, { checks: iso(30) })],
    [{ ...running, labels: [STALE_LABEL, NOT_READY_LABEL], labelEvents: [{ label: NOT_READY_LABEL, at: daysAgo(30), byBot: true }] }, emptyState()],
  ];
  for (const [over, state] of cases) {
    const a = assess(pr(over), ctx(state));
    assert.equal(a.section, 'pending');
    assert.equal(labelChange(a), null);
    // the same PR once GitHub knows the older reason has gone
    const settled = assess(pr({ ...over, mergeable: 'MERGEABLE', checkRuns: GREEN, labels: [STALE_LABEL] }), ctx(state));
    assert.equal(settled.section, 'with-author');
    assert.equal(labelChange(settled), 'remove');
  }
  // nothing remembered, or the author acted since: nothing to wait for
  assert.equal(assess(pr(conflict), ctx()).section, 'with-author');
  assert.equal(assess(pr({ ...conflict, lastAuthorActivity: daysAgo(6) }), ctx(seen(1, { conflict: iso(30) }))).section, 'with-author');
});

test("the readiness bot's label counts as waiting, from when it was added", () => {
  const notReady = (over: Partial<PrFacts> = {}, at = 30) =>
    assess(pr({ labels: [NOT_READY_LABEL], labelEvents: [{ label: NOT_READY_LABEL, at: daysAgo(90), byBot: true }, { label: NOT_READY_LABEL, at: daysAgo(at), byBot: true }], ...over }), ctx());
  const a = notReady();
  assert.equal(a.section, 'inactive');
  assert.deepEqual(a.blockers.map((b) => b.kind), ['readiness']);
  assert.equal(a.waitingDays, 30, 'the latest time it was added');
  assert.equal(notReady({ labels: [] }).section, 'awaiting-review', 'the label has gone');
  assert.equal(notReady({ labelEvents: [] }).waitingDays, 0, 'nothing says when it was added');
  // a failing covered check is the reason to show; running ones may clear it
  assert.deepEqual(notReady({ checkRuns: [run('Lint', 'failure')] }).blockers.map((b) => b.kind), ['checks']);
  assert.equal(notReady({ checkRuns: [run('Lint', null, 'in_progress')] }).section, 'pending');
});

test('losing the memory never mistakes a label a person added for the job\'s own', () => {
  const a = assess(pr({ lastAuthorActivity: daysAgo(200), mergeable: 'CONFLICTING', labels: [STALE_LABEL], labelEvents: [{ label: STALE_LABEL, at: daysAgo(5), byBot: false }] }), ctx());
  assert.equal(a.waitingDays, 0);
});

// --- exemptions ---

test('only keep-open and a non-main base exempt a PR; assigned and OWNERS-authored PRs do not', () => {
  const exempt = (over: Partial<PrFacts>) => assess(quietDraft(over), ctx());
  assert.equal(exempt({ labels: [KEEP_OPEN_LABEL] }).exemptBecause, KEEP_OPEN_LABEL);
  assert.equal(exempt({ baseRef: 'release-4.0' }).exemptBecause, 'targets release-4.0');
  assert.equal(exempt({ assigneeCount: 1 }).section, 'inactive');
  assert.equal(exempt({ author: { login: 'Joibel', type: 'User' }, authorAssociation: 'MEMBER' }).section, 'inactive');
  assert.equal(exempt({ reviewDecision: 'APPROVED' }).section, 'inactive', 'approval does not protect a PR');
});

test('a PR that does not fix a linked issue needs a maintainer instead', () => {
  assert.equal(assess(quietDraft({ linkedIssues: [] }), ctx()).section, 'needs-maintainer');
});

// --- the label ---

test('an inactive PR gets the label at 28 days waiting, not before', () => {
  assert.equal(labelChange(assess(quietDraft({ lastAuthorActivity: daysAgo(STALE_AFTER_DAYS - 1) }), ctx())), null);
  assert.equal(labelChange(assess(quietDraft({ lastAuthorActivity: daysAgo(STALE_AFTER_DAYS) }), ctx())), 'add');
});

test('an inactive PR keeps a label it already has, even under 28 days', () => {
  const a = assess(quietDraft({ lastAuthorActivity: daysAgo(20), labels: [STALE_LABEL], labelEvents: [{ label: STALE_LABEL, at: daysAgo(5), byBot: true }] }), ctx());
  assert.equal(a.section, 'inactive');
  assert.equal(labelChange(a), null);
});

test('a stale label a person added is kept; one a bot added, or of unknown origin, follows the rules', () => {
  const healthy = (byBot: boolean | null) =>
    labelChange(assess(pr({ labels: [STALE_LABEL], labelEvents: byBot === null ? [] : [{ label: STALE_LABEL, at: daysAgo(3), byBot }] }), ctx()));
  assert.equal(healthy(false), null);
  assert.equal(healthy(true), 'remove');
  assert.equal(healthy(null), 'remove');
  const events = [{ label: STALE_LABEL, at: daysAgo(9), byBot: true }, { label: STALE_LABEL, at: daysAgo(3), byBot: false }];
  assert.equal(labelChange(assess(pr({ labels: [STALE_LABEL], labelEvents: events }), ctx())), null, 'the latest event decides');
  assert.equal(labelChange(assess(pr({ labels: [STALE_LABEL], labelEvents: [{ label: 'area/ui', at: daysAgo(3), byBot: false }] }), ctx())), 'remove');
});

test('exempt and unlinked PRs lose a bot label', () => {
  assert.equal(labelChange(assess(quietDraft({ labels: [STALE_LABEL, KEEP_OPEN_LABEL] }), ctx())), 'remove');
  assert.equal(labelChange(assess(quietDraft({ linkedIssues: [], labels: [STALE_LABEL] }), ctx())), 'remove');
});

// --- warnings ---

test('the warning is posted once per spell of waiting', () => {
  const warn = (over: Partial<PrFacts>, state: State = emptyState()) => {
    const a = assess(quietDraft(over), ctx(state));
    return needsWarning(a, state);
  };
  assert.equal(warn({}), true);
  // the bot labelled it since the PR started waiting: already warned
  assert.equal(warn({ labelEvents: [{ label: STALE_LABEL, at: daysAgo(10), byBot: true }] }), false);
  // labelled before the PR started waiting this time: a new spell
  assert.equal(warn({ labelEvents: [{ label: STALE_LABEL, at: daysAgo(50), byBot: true }] }), true);
  // a person's label is not a warning
  assert.equal(warn({ labelEvents: [{ label: STALE_LABEL, at: daysAgo(10), byBot: false }] }), true);
  // a warning remembered in the state counts, even if the label never went on
  assert.equal(warn({}, { v: 1, seen: {}, warned: { 1: iso(10) } }), false);
  assert.equal(warn({}, { v: 1, seen: {}, warned: { 1: iso(50) } }), true);
  // reopening starts a new spell
  assert.equal(warn({ lastReopened: daysAgo(30), labelEvents: [{ label: STALE_LABEL, at: daysAgo(35), byBot: true }] }), true);
});

test('plan caps warnings per run, longest waiting first; silent re-labels are not capped', () => {
  const many = Array.from({ length: MAX_WARNINGS_PER_RUN + 3 }, (_, i) => assess(quietDraft({ number: 100 + i, lastAuthorActivity: daysAgo(30 + i) }), ctx()));
  const relabel = assess(quietDraft({ number: 7, lastAuthorActivity: daysAgo(29), labelEvents: [{ label: STALE_LABEL, at: daysAgo(2), byBot: true }] }), ctx());
  const healthy = assess(pr({ number: 8, labels: [STALE_LABEL] }), ctx());
  const p = plan([...many, relabel, healthy], emptyState());
  assert.equal(p.add.filter((x) => x.warn).length, MAX_WARNINGS_PER_RUN);
  assert.deepEqual(p.add.filter((x) => x.warn).map((x) => x.a.pr.number).slice(0, 2), [112, 111], 'longest waiting first');
  assert.deepEqual(p.queued.map((a) => a.pr.number), [102, 101, 100]);
  assert.ok(p.add.some((x) => x.a.pr.number === 7 && !x.warn));
  assert.deepEqual(p.remove.map((a) => a.pr.number), [8]);
});

// --- memory ---

test('nextState records first sightings, keeps them, forgets cleared blockers and closed PRs', () => {
  const prev: State = { v: 1, seen: { 1: { conflict: iso(9) }, 2: { checks: iso(9) }, 3: { conflict: iso(9) }, 99: { conflict: iso(9) } }, warned: { 1: iso(1), 99: iso(1) } };
  const failingLint = [run('Lint', 'failure'), run('Codegen', 'success'), run('DCO', 'success', 'completed', 'dco')];
  const as = [
    assess(pr({ number: 1, mergeable: 'CONFLICTING', checkRuns: failingLint }), ctx(prev)), // conflict kept, checks new
    assess(pr({ number: 2 }), ctx(prev)), // checks cleared
    assess(pr({ number: 3, mergeable: 'UNKNOWN' }), ctx(prev)), // can't tell: kept
    assess(pr({ number: 4, isDraft: true }), ctx(prev)), // warned now
  ];
  const next = nextState(prev, as, NOW, [4]);
  assert.deepEqual(next.seen, { 1: { conflict: iso(9), checks: '2026-12-13' }, 3: { conflict: iso(9) } });
  assert.deepEqual(next.warned, { 1: iso(1), 4: NOW.toISOString() });
});

test('a draft a maintainer made of a long-idle PR waits from the conversion', () => {
  const a = assess(quietDraft({ lastAuthorActivity: daysAgo(60), lastConvertedToDraft: daysAgo(2) }), ctx());
  assert.equal(a.waitingDays, 2);
  assert.equal(assess(quietDraft({ lastAuthorActivity: daysAgo(10), lastConvertedToDraft: daysAgo(30) }), ctx()).waitingDays, 10);
});

test('a warning is remembered through a pending day, and forgotten once the author acts', () => {
  const prev: State = { v: 1, seen: {}, warned: { 1: iso(1), 2: iso(1) } };
  const pending = assess(pr({ number: 1, mergeable: 'UNKNOWN' }), ctx(prev));
  const acted = assess(pr({ number: 2, lastAuthorActivity: daysAgo(0) }), ctx(prev));
  assert.deepEqual(Object.keys(nextState(prev, [pending, acted], NOW).warned), ['1']);
});

test('nextState keeps a failing-check date while the checks re-run', () => {
  const prev = seen(5, { checks: iso(9) });
  const a = assess(pr({ number: 5, mergeable: 'CONFLICTING', checkRuns: [run('Lint', null, 'in_progress')] }), ctx(prev));
  assert.equal(nextState(prev, [a], NOW).seen['5'].checks, iso(9));
});
