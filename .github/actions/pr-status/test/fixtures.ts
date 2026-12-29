// Shared by the tests: a fixed clock and one ordinary open PR to vary.

import type { PrFacts } from '../types.ts';

export const NOW = new Date('2026-12-13T00:00:00Z');
export const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);

// Quiet for 40 days, but not waiting on its author.
export function prFacts(over: Partial<PrFacts> = {}): PrFacts {
  return {
    number: 1,
    title: 'fix: thing',
    author: { login: 'alice', type: 'User' },
    authorAssociation: 'CONTRIBUTOR',
    isDraft: false,
    baseRef: 'main',
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    assigneeCount: 0,
    labels: [],
    linkedIssues: [5],
    checkRuns: [],
    ciAwaitingApproval: false,
    updatedAt: daysAgo(40),
    lastAuthorActivity: daysAgo(40),
    changesRequested: [],
    reviewers: [],
    labelEvents: [],
    lastReopened: null,
    lastConvertedToDraft: null,
    ...over,
  };
}
