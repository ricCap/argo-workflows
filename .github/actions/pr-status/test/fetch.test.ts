import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchOpenPrs, newestRuns, toPrFacts } from '../fetch.ts';
import type { RawPr } from '../fetch.ts';

const ctxRun = (name: string, conclusion: string | null, completedAt: string | null, status = 'COMPLETED', app = 'github-actions') => ({
  __typename: 'CheckRun',
  name,
  status,
  conclusion,
  url: 'u',
  startedAt: completedAt ?? '2026-03-02T00:00:00Z',
  completedAt,
  checkSuite: { app: { slug: app } },
});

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
    commits: { nodes: [{ commit: {
      committedDate: '2026-03-01T00:00:00Z',
      author: { user: { login: 'alice' } },
      checkSuites: { nodes: [] },
      statusCheckRollup: { contexts: { nodes: [ctxRun('DCO', 'FAILURE', '2026-03-01T01:00:00Z', 'COMPLETED', 'dco'), { __typename: 'StatusContext' }] } },
    } }] },
    comments: { nodes: [
      { createdAt: '2026-05-01T00:00:00Z', author: { login: 'alice' } },
      { createdAt: '2026-11-01T00:00:00Z', author: { login: 'maintainer' } },
    ] },
    timelineItems: { nodes: [
      { __typename: 'LabeledEvent', createdAt: '2026-06-01T00:00:00Z', label: { name: 'problem/stale' }, actor: { __typename: 'Bot' } },
      { __typename: 'LabeledEvent', createdAt: '2026-07-01T00:00:00Z', label: { name: 'problem/stale' }, actor: { __typename: 'User' } },
      { __typename: 'LabeledEvent', createdAt: '2026-08-01T00:00:00Z', label: { name: 'area/ui' }, actor: null },
      { __typename: 'ReopenedEvent', createdAt: '2026-08-10T00:00:00Z' },
      { __typename: 'ReopenedEvent', createdAt: '2026-08-20T00:00:00Z' },
    ] },
    reviews: { nodes: [
      { submittedAt: '2026-04-01T00:00:00Z', state: 'CHANGES_REQUESTED', author: { login: 'Maintainer' } },
      { submittedAt: '2026-04-15T00:00:00Z', state: 'COMMENTED', author: { login: 'ALICE' } },
      { submittedAt: '2026-02-01T00:00:00Z', state: 'CHANGES_REQUESTED', author: { login: 'other' } },
    ] },
    latestOpinionatedReviews: { nodes: [
      { submittedAt: '2026-04-01T00:00:00Z', state: 'CHANGES_REQUESTED', author: { login: 'Maintainer' } },
      { submittedAt: '2026-02-10T00:00:00Z', state: 'APPROVED', author: { login: 'other' } },
    ] },
    ...over,
  };
}

const withCommit = (commit: Partial<RawPr['commits']['nodes'][0]['commit']>) => {
  const base = raw().commits.nodes[0].commit;
  return { comments: { nodes: [] }, reviews: { nodes: [] }, commits: { nodes: [{ commit: { ...base, ...commit } }] } };
};

test('toPrFacts keeps check runs only, lower-cased, with their app', () => {
  assert.deepEqual(toPrFacts(raw()).checkRuns, [{ name: 'DCO', status: 'completed', conclusion: 'failure', html_url: 'u', app: { slug: 'dco' } }]);
});

test('newestRuns keeps only the latest run of each check, and a running one beats a finished one', () => {
  const runs = newestRuns([
    ctxRun('Lint', 'SUCCESS', '2026-03-03T00:00:00Z'),
    ctxRun('Lint', 'FAILURE', '2026-03-01T00:00:00Z'),
    ctxRun('Codegen', 'FAILURE', '2026-03-01T00:00:00Z'),
    ctxRun('Codegen', null, null, 'IN_PROGRESS'),
    ctxRun('Lint', 'FAILURE', '2026-03-02T00:00:00Z', 'COMPLETED', 'other-app'),
  ]);
  assert.deepEqual(
    runs.map((r) => [r.name, r.app?.slug, r.status, r.conclusion]),
    [
      ['Lint', 'github-actions', 'completed', 'success'],
      ['Codegen', 'github-actions', 'in_progress', null],
      ['Lint', 'other-app', 'completed', 'failure'],
    ]
  );
});

test("toPrFacts takes the author's latest push, comment or review as activity, case-insensitively", () => {
  // the author's comment (May) beats their review (April) and the commit (March);
  // the maintainer's November comment does not count
  assert.equal(toPrFacts(raw()).lastAuthorActivity.toISOString(), '2026-05-01T00:00:00.000Z');
});

test('toPrFacts falls back to creation when the author never acted', () => {
  const f = toPrFacts(raw({ comments: { nodes: [] }, reviews: { nodes: [] }, commits: { nodes: [] } }));
  assert.equal(f.lastAuthorActivity.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.deepEqual(f.checkRuns, []);
});

test('a head commit counts from when it was pushed, not its commit date', () => {
  const f = toPrFacts(raw(withCommit({ checkSuites: { nodes: [
    { createdAt: '2026-09-02T00:00:00Z', conclusion: 'SUCCESS', app: { slug: 'github-actions' } },
    { createdAt: '2026-09-01T00:00:00Z', conclusion: 'SUCCESS', app: { slug: 'dco' } },
  ] } })));
  assert.equal(f.lastAuthorActivity.toISOString(), '2026-09-01T00:00:00.000Z');
});

test('a commit dated in the future, with no check suites, counts no later than the PR update', () => {
  const f = toPrFacts(raw({ ...withCommit({ committedDate: '2030-01-01T00:00:00Z' }), updatedAt: '2026-12-01T00:00:00Z' }));
  assert.equal(f.lastAuthorActivity.toISOString(), '2026-12-01T00:00:00.000Z');
  const g = toPrFacts(raw(withCommit({ committedDate: '2030-01-01T00:00:00Z', checkSuites: { nodes: [{ createdAt: '2026-09-01T00:00:00Z', conclusion: null, app: null }] } })));
  assert.equal(g.lastAuthorActivity.toISOString(), '2026-09-01T00:00:00.000Z');
});

test('the last conversion to draft is recorded', () => {
  const f = toPrFacts(raw({ timelineItems: { nodes: [{ __typename: 'ConvertToDraftEvent', createdAt: '2026-10-01T00:00:00Z' }, { __typename: 'ConvertToDraftEvent', createdAt: '2026-11-01T00:00:00Z' }] } }));
  assert.equal(f.lastConvertedToDraft?.toISOString(), '2026-11-01T00:00:00.000Z');
  assert.equal(toPrFacts(raw()).lastConvertedToDraft, null);
});

test("a head commit someone else wrote is not the author's activity; an unknown committer is", () => {
  assert.equal(toPrFacts(raw(withCommit({ author: { user: { login: 'maintainer' } } }))).lastAuthorActivity.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(toPrFacts(raw(withCommit({ author: { user: null } }))).lastAuthorActivity.toISOString(), '2026-03-01T00:00:00.000Z');
});

test("the author's push still counts after someone else commits on top", () => {
  const commit = (login: string, committedDate: string, suites: string[], authoredDate?: string) =>
    ({ commit: { committedDate, authoredDate, author: { user: { login } }, checkSuites: { nodes: suites.map((createdAt) => ({ createdAt })) } } });
  const activity = (nodes: NonNullable<RawPr['recentCommits']>['nodes']) =>
    toPrFacts(raw({ ...withCommit({ author: { user: { login: 'maintainer' } } }), recentCommits: { nodes } })).lastAuthorActivity.toISOString();
  // the author pushed on 1 October; a maintainer merged main on 1 November
  assert.equal(activity([commit('alice', '2026-09-30T00:00:00Z', ['2026-10-01T00:00:00Z']), commit('maintainer', '2026-11-01T00:00:00Z', ['2026-11-01T00:00:00Z'])]), '2026-10-01T00:00:00.000Z');
  // rebased by a maintainer: the author's commits keep their authored date
  assert.equal(activity([commit('alice', '2026-11-01T00:00:00Z', [], '2026-04-01T00:00:00Z'), commit('maintainer', '2026-11-01T00:00:00Z', ['2026-11-01T00:00:00Z'])]), '2026-04-01T00:00:00.000Z');
  // an unknown committer counts only at the head
  assert.equal(toPrFacts(raw({ ...withCommit({}), recentCommits: { nodes: [{ commit: { committedDate: '2026-10-01T00:00:00Z', author: { user: null } } }, commit('maintainer', '2026-11-01T00:00:00Z', [])] } })).lastAuthorActivity.toISOString(), '2026-01-01T00:00:00.000Z');
});

test('a check suite something other than a push started does not date the push', () => {
  const f = (...suites: Array<[string, string | null]>) =>
    toPrFacts(raw({
      comments: { nodes: [] },
      reviews: { nodes: [] },
      recentCommits: { nodes: [{ commit: {
        committedDate: '2026-03-13T00:00:00Z',
        author: { user: { login: 'alice' } },
        checkSuites: { nodes: suites.map(([createdAt, event]) => ({ createdAt, workflowRun: event ? { event } : null })) },
      } }] },
    })).lastAuthorActivity.toISOString().slice(0, 10);
  // The push's own suites are gone; a label started this one months later.
  assert.equal(f(['2026-08-14T00:00:00Z', 'pull_request_target']), '2026-03-13');
  assert.equal(f(['2026-08-14T00:00:00Z', 'pull_request_target'], ['2026-04-02T00:00:00Z', 'pull_request']), '2026-04-02');
  assert.equal(f(['2026-04-03T00:00:00Z', null]), '2026-04-03', 'another app');
});

test("an author's force-push is activity, someone else's is not", () => {
  const push = (login: string) =>
    toPrFacts(raw({ ...withCommit({ author: { user: { login: 'bot' } } }), timelineItems: { nodes: [{ __typename: 'HeadRefForcePushedEvent', createdAt: '2026-10-01T00:00:00Z', actor: { login } }] } }));
  assert.equal(push('ALICE').lastAuthorActivity.toISOString(), '2026-10-01T00:00:00.000Z');
  assert.equal(push('maintainer').lastAuthorActivity.toISOString(), '2026-01-01T00:00:00.000Z');
});

test("changes requested come from each reviewer's latest opinion, not their history", () => {
  const f = toPrFacts(raw());
  // 'other' requested changes in February but approved later
  assert.deepEqual(f.changesRequested, [{ by: 'maintainer', at: new Date('2026-04-01T00:00:00Z') }]);
  assert.deepEqual(f.reviewers.sort(), ['maintainer', 'other']);
});

test('CI that needs a maintainer to approve it is flagged', () => {
  const suite = (conclusion: string, slug: string) => withCommit({ checkSuites: { nodes: [{ createdAt: '2026-03-01T00:00:00Z', conclusion, app: { slug } }] } });
  assert.equal(toPrFacts(raw(suite('ACTION_REQUIRED', 'github-actions'))).ciAwaitingApproval, true);
  assert.equal(toPrFacts(raw(suite('ACTION_REQUIRED', 'other'))).ciAwaitingApproval, false);
  assert.equal(toPrFacts(raw()).ciAwaitingApproval, false);
});

test('toPrFacts keeps label events with who added them, and the last reopening', () => {
  const f = toPrFacts(raw());
  assert.deepEqual(f.labelEvents, [
    { label: 'problem/stale', at: new Date('2026-06-01T00:00:00Z'), byBot: true },
    { label: 'problem/stale', at: new Date('2026-07-01T00:00:00Z'), byBot: false },
    { label: 'area/ui', at: new Date('2026-08-01T00:00:00Z'), byBot: false },
  ]);
  assert.equal(f.lastReopened?.toISOString(), '2026-08-20T00:00:00.000Z');
  assert.equal(toPrFacts(raw({ timelineItems: { nodes: [] } })).lastReopened, null);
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

test('fetchOpenPrs reads checks past the first 100, so a later failure still counts', async () => {
  const first = raw(withCommit({ statusCheckRollup: { contexts: { pageInfo: { hasNextPage: true, endCursor: 'k1' }, nodes: [ctxRun('Lint', 'SUCCESS', '2026-03-01T00:00:00Z')] } } }));
  const calls: Array<Record<string, unknown>> = [];
  const graphql = async (_q: string, vars: Record<string, unknown>) => {
    calls.push(vars);
    if (vars.number === undefined) {
      return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: 'x' }, nodes: [first] } } };
    }
    const page = vars.cursor === 'k1'
      ? { pageInfo: { hasNextPage: true, endCursor: 'k2' }, nodes: [ctxRun('Codegen', 'FAILURE', '2026-03-01T00:00:00Z')] }
      : { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [ctxRun('Docs', 'SUCCESS', '2026-03-01T00:00:00Z')] };
    return { repository: { pullRequest: { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: page } } }] } } } };
  };
  const [pr] = await fetchOpenPrs(graphql, 'o', 'r');
  assert.deepEqual(pr.checkRuns.map((r) => r.name), ['Lint', 'Codegen', 'Docs']);
  assert.deepEqual(calls.slice(1).map((c) => c.cursor), ['k1', 'k2']);
});
