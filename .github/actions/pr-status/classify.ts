// Decides, for each open PR, which report section it belongs in and whether
// it carries the inactive label. Pure functions, unit-tested in
// test/classify.test.ts; the API calls live in fetch.ts and main.ts.
//
// The closing itself is stale.yaml's job: it marks a labelled PR stale after
// 14 days without updates and closes it 14 days later. This module only
// decides who gets the label.

import { classifySignals, isExemptAuthor } from '../../pr-readiness/classify.ts';
import type { Config } from '../../pr-readiness/types.ts';
import type { Assessment, PrFacts, Section } from './types.ts';

export const INACTIVE_LABEL = 'problem/inactive';
export const KEEP_OPEN_LABEL = 'lifecycle/keep-open';

// A PR waiting on its author is left with them this long before it is
// listed or labelled: until then the author is presumably still on it.
// stale.yaml's 14 + 14 days then put stale at about 28 days and the close at
// about 42.
export const INACTIVE_AFTER_DAYS = 14;

// Failing unit/E2E tests are often flakes, so they only count as waiting on
// the author once the author has also been idle this long.
export const TEST_FAILURE_IDLE_DAYS = 30;

// Check runs that are tests. Never blocking on their own; see above.
const TEST_CHECKS = ['Unit Tests', 'Windows Unit Tests', 'E2E Tests*'];

const FAILED = new Set(['failure', 'timed_out', 'action_required']);
const DAY_MS = 24 * 60 * 60 * 1000;

function isTestCheck(name: string): boolean {
  return TEST_CHECKS.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p));
}

export function idleDays(pr: PrFacts, now: Date): number {
  return Math.floor((now.getTime() - pr.lastAuthorActivity.getTime()) / DAY_MS);
}

export interface Context {
  now: Date;
  defaultBranch: string;
  // The readiness bot's check configuration: one definition of "covered".
  checks: Config;
  // OWNERS file text, for exempting maintainers' own PRs.
  ownersYaml: string;
  // Lower-case logins whose review takes a PR off "awaiting review"
  // (OWNERS owners and approvers).
  approvers: ReadonlySet<string>;
}

export function assess(pr: PrFacts, ctx: Context): Assessment {
  const idle = idleDays(pr, ctx.now);
  const base = { pr, idleDays: idle, waitingOnAuthor: [] as string[], exemptBecause: null, testsFailing: false };
  if (pr.author.type === 'Bot' || /\[bot\]$/i.test(pr.author.login) || pr.author.login === 'renovate') {
    return { ...base, section: 'bot' };
  }

  const signals = classifySignals(pr.checkRuns, ctx.checks);
  const coveredFailing = signals.filter((s) => s.state === 'failure').map((s) => s.title);
  const coveredPending = signals.some((s) => s.state === 'pending');
  const testsFailing = pr.checkRuns.some(
    (r) => isTestCheck(r.name) && r.status === 'completed' && r.conclusion !== null && FAILED.has(r.conclusion)
  );
  const conflict = pr.mergeable === 'CONFLICTING';
  // Changes requested only count while the author has not answered: a push
  // or reply since the review hands the PR back to the reviewer.
  const changesRequested =
    pr.reviewDecision === 'CHANGES_REQUESTED' &&
    (pr.lastChangesRequested === null || pr.lastChangesRequested > pr.lastAuthorActivity);

  const waiting: string[] = [];
  if (pr.isDraft) waiting.push('draft');
  if (conflict) waiting.push('merge conflict');
  if (changesRequested) waiting.push('changes requested');
  if (coveredFailing.length > 0) waiting.push(`failing: ${coveredFailing.join(', ')}`);
  if (testsFailing && idle >= TEST_FAILURE_IDLE_DAYS) waiting.push(`tests failing, idle ${TEST_FAILURE_IDLE_DAYS}d+`);

  const common = { ...base, waitingOnAuthor: waiting, testsFailing };

  if (waiting.length === 0) {
    let section: Section;
    if (pr.mergeable === 'UNKNOWN') {
      // GitHub has not worked out mergeability yet (it does so lazily, e.g.
      // after main moves): there may be a conflict, so decide nothing today.
      section = 'pending';
    } else if (coveredPending) {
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

  if (idle < INACTIVE_AFTER_DAYS) {
    return { ...common, section: 'with-author' };
  }

  const exemptBecause = exemption(pr, ctx);
  if (exemptBecause !== null) {
    return { ...common, section: 'exempt', exemptBecause };
  }
  // Only PRs that fix a linked issue are closed automatically: anything else
  // needs a maintainer's judgement first.
  if (pr.linkedIssues.length === 0) {
    return { ...common, section: 'needs-maintainer' };
  }
  return { ...common, section: 'inactive' };
}

function exemption(pr: PrFacts, ctx: Context): string | null {
  if (pr.labels.includes(KEEP_OPEN_LABEL)) return KEEP_OPEN_LABEL;
  if (pr.baseRef !== ctx.defaultBranch) return `targets ${pr.baseRef}`;
  if (isExemptAuthor(pr.author, ctx.ownersYaml)) return 'OWNERS member';
  if (pr.assigneeCount > 0) return 'assigned';
  return null;
}

// The label change one PR needs, if any. The job touches a PR only when its
// state changes: re-adding the label every day would count as an update and
// stale.yaml would never see the PR go quiet.
export function labelChange(a: Assessment): 'add' | 'remove' | null {
  // A pending PR may turn out to be waiting on its author once its checks or
  // mergeability settle: keep whatever it has rather than flap.
  if (a.section === 'bot' || a.section === 'pending') return null;
  const want = a.section === 'inactive';
  const has = a.pr.labels.includes(INACTIVE_LABEL);
  if (want && !has) return 'add';
  if (!want && has) return 'remove';
  return null;
}
