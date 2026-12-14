import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { INACTIVE_AFTER_DAYS, INACTIVE_LABEL, KEEP_OPEN_LABEL, TEST_FAILURE_IDLE_DAYS, assess, idleDays, labelChange } from '../classify.ts';
import type { Context } from '../classify.ts';
import type { Config, CheckRun } from '../../../pr-readiness/types.ts';
import type { PrFacts } from '../types.ts';

const checks = createRequire(import.meta.url)('../../../pr-readiness/checks.config.json') as Config;
const NOW = new Date('2026-12-13T00:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);
const ownersYaml = ['owners:', '- joibel', 'approvers:', '- alexec', 'reviewers:', '- blkperl', ''].join('\n');
const ctx: Context = { now: NOW, defaultBranch: 'main', checks, ownersYaml, approvers: new Set(['joibel', 'alexec']) };

function run(name: string, conclusion: string | null, status = 'completed', app = 'github-actions'): CheckRun {
  return { name, status, conclusion, html_url: '', app: { slug: app } };
}
const GREEN = [run('Lint', 'success'), run('Codegen', 'success'), run('DCO', 'success', 'completed', 'dco')];

function pr(over: Partial<PrFacts> = {}): PrFacts {
  return {
    number: 1,
    title: 'fix: something',
    author: { login: 'contributor', type: 'User' },
    authorAssociation: 'CONTRIBUTOR',
    isDraft: false,
    baseRef: 'main',
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    assigneeCount: 0,
    labels: [],
    linkedIssues: [42],
    checkRuns: GREEN,
    createdAt: daysAgo(100),
    updatedAt: daysAgo(20),
    lastAuthorActivity: daysAgo(20),
    lastChangesRequested: null,
    reviewers: [],
    ...over,
  };
}

// --- not waiting on the author ---

test('green, unassigned, unreviewed PR is awaiting review', () => {
  assert.equal(assess(pr(), ctx).section, 'awaiting-review');
});

test('a review by an approver or an assignee takes a PR off awaiting review', () => {
  assert.equal(assess(pr({ reviewers: ['alexec'] }), ctx).section, 'in-review');
  assert.equal(assess(pr({ assigneeCount: 1 }), ctx).section, 'in-review');
});

test('a review by a non-approver leaves a PR awaiting review', () => {
  assert.equal(assess(pr({ reviewers: ['blkperl', 'someone'] }), ctx).section, 'awaiting-review');
});

test('approved green PR is ready to merge', () => {
  assert.equal(assess(pr({ reviewDecision: 'APPROVED' }), ctx).section, 'ready');
});

test('a PR with no check runs at all (GitHub drops old ones) counts as green', () => {
  assert.equal(assess(pr({ checkRuns: [] }), ctx).section, 'awaiting-review');
  assert.equal(assess(pr({ checkRuns: [], isDraft: true }), ctx).section, 'inactive');
});

test('covered checks still running keep a PR out of the review lists', () => {
  assert.equal(assess(pr({ checkRuns: [run('Lint', null, 'in_progress')] }), ctx).section, 'pending');
});

test('failing tests alone are a note, not a blocker, while the author is active', () => {
  const a = assess(pr({ checkRuns: [...GREEN, run('E2E Tests (test-api, mysql, true)', 'failure')], lastAuthorActivity: daysAgo(TEST_FAILURE_IDLE_DAYS - 1) }), ctx);
  assert.equal(a.section, 'awaiting-review');
  assert.equal(a.testsFailing, true);
  assert.deepEqual(a.waitingOnAuthor, []);
});

test('bots are not reported and never labelled', () => {
  const a = assess(pr({ author: { login: 'renovate', type: 'Bot' }, isDraft: true, labels: [INACTIVE_LABEL] }), ctx);
  assert.equal(a.section, 'bot');
  assert.equal(labelChange(a), null);
});

// --- waiting on the author ---

test('each author-side blocker puts a linked PR in inactive', () => {
  const cases: Array<[Partial<PrFacts>, string]> = [
    [{ isDraft: true }, 'draft'],
    [{ mergeable: 'CONFLICTING' }, 'merge conflict'],
    [{ reviewDecision: 'CHANGES_REQUESTED', lastChangesRequested: daysAgo(15), lastAuthorActivity: daysAgo(20) }, 'changes requested'],
    [{ checkRuns: [run('Lint', 'failure')] }, 'failing: Lint'],
    [{ checkRuns: [run('DCO', 'failure', 'completed', 'dco')] }, 'failing: DCO (sign-off)'],
    [{ checkRuns: [...GREEN, run('Unit Tests', 'failure')], lastAuthorActivity: daysAgo(TEST_FAILURE_IDLE_DAYS) }, `tests failing, idle ${TEST_FAILURE_IDLE_DAYS}d+`],
  ];
  for (const [over, reason] of cases) {
    const a = assess(pr(over), ctx);
    assert.equal(a.section, 'inactive', reason);
    assert.deepEqual(a.waitingOnAuthor, [reason]);
  }
});

test('a PR waiting on an author active in the last 14 days is left with them, and loses the label', () => {
  const fresh = assess(pr({ isDraft: true, lastAuthorActivity: daysAgo(INACTIVE_AFTER_DAYS - 1), labels: [INACTIVE_LABEL] }), ctx);
  assert.equal(fresh.section, 'with-author');
  assert.equal(labelChange(fresh), 'remove');
  assert.equal(assess(pr({ isDraft: true, lastAuthorActivity: daysAgo(INACTIVE_AFTER_DAYS) }), ctx).section, 'inactive');
  // the 14 days apply before the exemptions and the missing-issue rule too
  assert.equal(assess(pr({ isDraft: true, linkedIssues: [], lastAuthorActivity: daysAgo(1) }), ctx).section, 'with-author');
});

test('changes requested no longer count once the author has replied or pushed', () => {
  const a = assess(pr({ reviewDecision: 'CHANGES_REQUESTED', lastChangesRequested: daysAgo(10), lastAuthorActivity: daysAgo(2) }), ctx);
  assert.deepEqual(a.waitingOnAuthor, []);
  assert.notEqual(a.section, 'inactive');
});

test('unknown mergeability decides nothing: pending, and the label is left as it is', () => {
  for (const labels of [[], [INACTIVE_LABEL]]) {
    const a = assess(pr({ mergeable: 'UNKNOWN', labels }), ctx);
    assert.equal(a.section, 'pending');
    assert.equal(labelChange(a), null);
  }
  // another reason to wait on the author still counts
  assert.equal(assess(pr({ mergeable: 'UNKNOWN', isDraft: true }), ctx).section, 'inactive');
});

test('a PR with checks still running keeps its label', () => {
  assert.equal(labelChange(assess(pr({ checkRuns: [run('Lint', null, 'in_progress')], labels: [INACTIVE_LABEL] }), ctx)), null);
});

test('a PR waiting on its author with no linked issue needs a maintainer', () => {
  assert.equal(assess(pr({ isDraft: true, linkedIssues: [] }), ctx).section, 'needs-maintainer');
});

test('exemptions win over the missing-issue rule, in a fixed order', () => {
  const blocked = { mergeable: 'CONFLICTING', linkedIssues: [] as number[] };
  const cases: Array<[Partial<PrFacts>, string]> = [
    [{ labels: [KEEP_OPEN_LABEL], assigneeCount: 1 }, KEEP_OPEN_LABEL],
    [{ baseRef: 'release-4.1', assigneeCount: 1 }, 'targets release-4.1'],
    [{ author: { login: 'BlkPerl', type: 'User' }, assigneeCount: 1 }, 'OWNERS member'],
    [{ assigneeCount: 1 }, 'assigned'],
  ];
  for (const [over, why] of cases) {
    const a = assess(pr({ ...blocked, ...over }), ctx);
    assert.equal(a.section, 'exempt', why);
    assert.equal(a.exemptBecause, why);
  }
});

// --- labels ---

test('labelChange adds only when missing and removes only when present', () => {
  const inactive = assess(pr({ isDraft: true }), ctx);
  assert.equal(labelChange(inactive), 'add');
  assert.equal(labelChange({ ...inactive, pr: { ...inactive.pr, labels: [INACTIVE_LABEL] } }), null);

  const healthy = assess(pr({ labels: [INACTIVE_LABEL] }), ctx);
  assert.equal(labelChange(healthy), 'remove');
  assert.equal(labelChange(assess(pr(), ctx)), null);
});

test('exempt and unlinked PRs lose the label', () => {
  assert.equal(labelChange(assess(pr({ isDraft: true, assigneeCount: 1, labels: [INACTIVE_LABEL] }), ctx)), 'remove');
  assert.equal(labelChange(assess(pr({ isDraft: true, linkedIssues: [], labels: [INACTIVE_LABEL] }), ctx)), 'remove');
});

test('idleDays counts whole days since the author last acted', () => {
  assert.equal(idleDays(pr({ lastAuthorActivity: new Date(daysAgo(3).getTime() - 1000) }), NOW), 3);
});
