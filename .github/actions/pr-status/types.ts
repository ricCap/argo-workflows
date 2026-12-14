// Shared domain types for the PR status job. Type-only module: it strips to
// nothing at runtime, so always import from it with `import type`.

import type { CheckRun } from '../../pr-readiness/types.ts';

// Everything the job needs to know about one open pull request, gathered by
// fetch.ts and judged by classify.ts.
export interface PrFacts {
  number: number;
  title: string;
  author: { login: string; type: string };
  authorAssociation: string;
  isDraft: boolean;
  baseRef: string;
  // GitHub's answer: MERGEABLE, CONFLICTING or UNKNOWN (not computed yet;
  // GitHub computes it lazily, so a first read after main moves is often UNKNOWN).
  mergeable: string;
  // APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or null.
  reviewDecision: string | null;
  assigneeCount: number;
  labels: string[];
  linkedIssues: number[];
  // Check runs on the head commit, in the readiness bot's shape.
  checkRuns: CheckRun[];
  createdAt: Date;
  updatedAt: Date;
  // Latest of: PR creation, head commit, the author's comments and reviews.
  lastAuthorActivity: Date;
  // Latest "changes requested" review by someone other than the author.
  lastChangesRequested: Date | null;
  // Logins (lower case) of everyone who left a review of any kind.
  reviewers: string[];
}

// Where a PR lands in the report. Only 'inactive' gets the inactive label.
export type Section =
  | 'bot' // authored by a bot; not reported
  | 'ready' // approved, green, mergeable
  | 'awaiting-review' // green, unassigned, no approver review yet
  | 'in-review' // green but assigned or reviewed by an approver; not reported
  | 'pending' // covered checks running or mergeability unknown; not reported, label left as is
  | 'with-author' // waiting on the author, who was active in the last 14 days; not reported
  | 'needs-maintainer' // waiting on the author, but no linked issue
  | 'exempt' // waiting on the author, but exempt from closing
  | 'inactive'; // waiting on the author: gets the label, stale.yaml closes it

export interface Assessment {
  pr: PrFacts;
  section: Section;
  // Why the PR is waiting on its author; empty when it is not.
  waitingOnAuthor: string[];
  // Why a PR waiting on its author is exempt from closing.
  exemptBecause: string | null;
  // Failing unit/E2E tests, shown as a note: they never block on their own.
  testsFailing: boolean;
  idleDays: number;
}
