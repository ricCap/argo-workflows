import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchOpenPrs, toPrFacts } from '../fetch.ts';
import type { RawPr } from '../fetch.ts';

function raw(over: Partial<RawPr> = {}): RawPr {
  return {
    number: 7,
    title: 'feat: x',
    isDraft: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    authorAssociation: 'CONTRIBUTOR',
    author: { login: 'Alice', __typename: 'User' },
    assignees: { totalCount: 0 },
    labels: { nodes: [{ name: 'area/ui' }] },
    closingIssuesReferences: { nodes: [{ number: 3 }] },
    commits: { nodes: [{ commit: { committedDate: '2026-03-01T00:00:00Z', statusCheckRollup: { contexts: { nodes: [
      { __typename: 'CheckRun', name: 'DCO', status: 'COMPLETED', conclusion: 'FAILURE', url: 'u', checkSuite: { app: { slug: 'dco' } } },
      { __typename: 'StatusContext' },
    ] } } } }] },
    comments: { nodes: [
      { createdAt: '2026-05-01T00:00:00Z', author: { login: 'alice' } },
      { createdAt: '2026-11-01T00:00:00Z', author: { login: 'maintainer' } },
    ] },
    reviews: { nodes: [
      { submittedAt: '2026-04-01T00:00:00Z', state: 'CHANGES_REQUESTED', author: { login: 'Maintainer' } },
      { submittedAt: '2026-04-15T00:00:00Z', state: 'COMMENTED', author: { login: 'ALICE' } },
      { submittedAt: '2026-02-01T00:00:00Z', state: 'CHANGES_REQUESTED', author: { login: 'other' } },
    ] },
    ...over,
  };
}

test('toPrFacts keeps check runs only, lower-cased, with their app', () => {
  const f = toPrFacts(raw());
  assert.deepEqual(f.checkRuns, [{ name: 'DCO', status: 'completed', conclusion: 'failure', html_url: 'u', app: { slug: 'dco' } }]);
});

test("toPrFacts takes the author's latest commit, comment or review as activity, case-insensitively", () => {
  // the author's comment (May) beats their review (April) and the commit (March);
  // the maintainer's November comment does not count
  assert.equal(toPrFacts(raw()).lastAuthorActivity.toISOString(), '2026-05-01T00:00:00.000Z');
});

test('toPrFacts falls back to creation when the author never acted', () => {
  const f = toPrFacts(raw({ comments: { nodes: [] }, reviews: { nodes: [] }, commits: { nodes: [] } }));
  assert.equal(f.lastAuthorActivity.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.deepEqual(f.checkRuns, []);
});

test("toPrFacts records the latest changes-requested review by others, and reviewers without the author", () => {
  const f = toPrFacts(raw());
  assert.equal(f.lastChangesRequested!.toISOString(), '2026-04-01T00:00:00.000Z');
  assert.deepEqual(f.reviewers.sort(), ['maintainer', 'other']);
});

test('toPrFacts maps a deleted author to ghost and a bot author to type Bot', () => {
  assert.equal(toPrFacts(raw({ author: null })).author.login, 'ghost');
  assert.equal(toPrFacts(raw({ author: { login: 'renovate', __typename: 'Bot' } })).author.type, 'Bot');
});

test('fetchOpenPrs follows the cursor until the last page', async () => {
  const cursors: unknown[] = [];
  const pages = [
    { hasNextPage: true, endCursor: 'c1', nodes: [raw({ number: 1 })] },
    { hasNextPage: false, endCursor: 'c2', nodes: [raw({ number: 2 })] },
  ];
  const graphql = async (_q: string, vars: Record<string, unknown>) => {
    cursors.push(vars.cursor);
    const p = pages[cursors.length - 1];
    return { repository: { pullRequests: { pageInfo: { hasNextPage: p.hasNextPage, endCursor: p.endCursor }, nodes: p.nodes } } };
  };
  const prs = await fetchOpenPrs(graphql, 'o', 'r');
  assert.deepEqual(prs.map((p) => p.number), [1, 2]);
  assert.deepEqual(cursors, [null, 'c1']);
});
