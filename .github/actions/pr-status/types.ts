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
  // Check runs on the head commit, in the readiness bot's shape: only the
  // newest run of each check, so a check that passed on a re-run counts as
  // passing.
  checkRuns: CheckRun[];
  // GitHub Actions workflows on the head commit are waiting for a
  // maintainer to approve them (first-time contributors).
  ciAwaitingApproval: boolean;
  updatedAt: Date;
  // Latest of: PR creation, the author's pushes, comments and reviews.
  lastAuthorActivity: Date;
  // Standing "changes requested" reviews (each reviewer's latest opinion),
  // by people other than the author. Login lower case.
  changesRequested: Array<{ by: string; at: Date }>;
  // Logins (lower case) of everyone who left a review of any kind.
  reviewers: string[];
  // The PR's recent "labeled" events, oldest first: who added which label
  // and when. Tells the job's own stale label apart from a maintainer's.
  labelEvents: LabelEvent[];
  // Last time anyone turned the PR into a draft.
  lastConvertedToDraft: Date | null;
  // When the PR was last reopened, if ever: the clock starts again.
  lastReopened: Date | null;
}

export interface LabelEvent {
  label: string;
  at: Date;
  // Added by a bot (this job or stale.yaml, both as github-actions) rather
  // than by a person.
  byBot: boolean;
}

// Why a PR is waiting on its author, and since when.
export interface Blocker {
  kind: 'draft' | 'conflict' | 'changes' | 'checks' | 'readiness';
  text: string;
  since: Date;
}

// Where a PR lands in the report. Only 'inactive' PRs are marked stale.
export type Section =
  | 'bot' // authored by a bot; not reported
  | 'ready' // approved, green, mergeable
  | 'awaiting-review' // green, unassigned, no approver review yet
  | 'in-review' // green but assigned or reviewed by an approver; not reported
  | 'pending' // covered checks running or mergeability unknown, and that could change the answer; not reported, label left as is
  | 'with-author' // waiting on the author for less than 14 days; not reported
  | 'exempt' // waiting on the author, but labelled keep-open or not targeting main
  | 'needs-maintainer' // waiting on the author, but no linked issue
  | 'inactive'; // waiting on the author: marked stale at 28 days, then stale.yaml closes it

export interface Assessment {
  pr: PrFacts;
  section: Section;
  // Why the PR is waiting on its author; empty when it is not.
  blockers: Blocker[];
  // When the PR started waiting on its author (null when it is not), and
  // whole days since: the clock for listing, warning and closing.
  blockedSince: Date | null;
  waitingDays: number;
  // Why a PR waiting on its author is exempt from closing.
  exemptBecause: string | null;
  // Failing unit/E2E tests, shown as a note: they never block.
  testsFailing: boolean;
  // Covered checks still running: whether they fail is not known yet.
  checksPending: boolean;
  // Whole days since the author's last activity.
  idleDays: number;
}

// What the job remembers between runs, kept in a hidden block of the status
// issue. GitHub does not record when a conflict or a failing check appeared,
// so the job notes the first day it saw each; and it notes when it warned,
// so a failed label write never leads to a second warning.
export interface State {
  v: 1;
  // PR number → blocker kind → ISO date first seen.
  seen: Record<string, { conflict?: string; checks?: string }>;
  // PR number → ISO date of the last warning comment.
  warned: Record<string, string>;
}
