// Reads every open PR with one paged GraphQL query and turns each into
// PrFacts. toPrFacts is pure and unit-tested; fetchOpenPrs only pages.

import type { GraphQL } from '../../pr-readiness/contributor.ts';
import type { CheckRun } from '../../pr-readiness/types.ts';
import type { PrFacts } from './types.ts';

// Small pages: check runs make each PR heavy, and larger pages time out.
const PAGE_SIZE = 20;
const CONTEXTS_PAGE = 100;
// The author's pushes are read from the latest commits, not only the head:
// someone else may have pushed on top (a merge from main, a fixup).
const RECENT_COMMITS = 20;
// The workflow events a push starts. Others (a label's pull_request_target, a
// comment) can start a check suite on a commit long after it was pushed.
const PUSH_EVENTS = new Set(['push', 'pull_request']);

const CONTEXT_FIELDS = `
  __typename
  ... on CheckRun { name status conclusion url startedAt completedAt checkSuite { app { slug } } }`;

export const OPEN_PRS_QUERY = `
query($owner: String!, $repo: String!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: ${PAGE_SIZE}, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title isDraft createdAt updatedAt baseRefName mergeable reviewDecision authorAssociation
        author { login __typename }
        assignees(first: 1) { totalCount }
        labels(first: 50) { nodes { name } }
        closingIssuesReferences(first: 10) { nodes { number } }
        commits(last: 1) { nodes { commit {
          committedDate
          author { user { login } }
          checkSuites(first: 50) { nodes { createdAt conclusion app { slug } } }
          statusCheckRollup { contexts(first: ${CONTEXTS_PAGE}) { pageInfo { hasNextPage endCursor } nodes { ${CONTEXT_FIELDS} } } }
        } } }
        recentCommits: commits(last: ${RECENT_COMMITS}) { nodes { commit {
          committedDate authoredDate
          author { user { login } }
          checkSuites(first: 10) { nodes { createdAt workflowRun { event } } }
        } } }
        comments(last: 50) { nodes { createdAt author { login } } }
        reviews(last: 50) { nodes { submittedAt state author { login } } }
        latestOpinionatedReviews(first: 50) { nodes { submittedAt state author { login } } }
        timelineItems(itemTypes: [LABELED_EVENT, REOPENED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, CONVERT_TO_DRAFT_EVENT], last: 100) { nodes {
          __typename
          ... on LabeledEvent { createdAt label { name } actor { __typename } }
          ... on ReopenedEvent { createdAt }
          ... on ConvertToDraftEvent { createdAt }
          ... on HeadRefForcePushedEvent { createdAt actor { login } }
        } }
      }
    }
  }
}`;

// More check runs for one PR whose head commit has over 100.
export const MORE_CONTEXTS_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      commits(last: 1) { nodes { commit {
        statusCheckRollup { contexts(first: ${CONTEXTS_PAGE}, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { ${CONTEXT_FIELDS} } } }
      } } }
    }
  }
}`;

// The GraphQL shapes this module reads; anything else is ignored.
interface Login { login: string; __typename?: string }
export interface RawContext {
  __typename: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  url?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  checkSuite?: { app: { slug: string } | null } | null;
}
interface Contexts { pageInfo?: { hasNextPage: boolean; endCursor: string | null }; nodes: RawContext[] }
export interface RawPr {
  number: number;
  title: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  baseRefName: string;
  mergeable: string;
  reviewDecision: string | null;
  authorAssociation: string;
  author: Login | null;
  assignees: { totalCount: number };
  labels: { nodes: Array<{ name: string }> };
  closingIssuesReferences: { nodes: Array<{ number: number }> };
  commits: { nodes: Array<{ commit: {
    committedDate: string;
    author?: { user: { login: string } | null } | null;
    checkSuites?: { nodes: Array<{ createdAt: string; conclusion: string | null; app: { slug: string } | null }> };
    statusCheckRollup: { contexts: Contexts } | null;
  } }> };
  // The latest commits, oldest first; the last is the head.
  recentCommits?: { nodes: Array<{ commit: {
    committedDate: string;
    authoredDate?: string;
    author?: { user: { login: string } | null } | null;
    checkSuites?: { nodes: Array<{ createdAt: string; workflowRun?: { event: string } | null }> };
  } }> };
  comments: { nodes: Array<{ createdAt: string; author: Login | null }> };
  reviews: { nodes: Array<{ submittedAt: string | null; state: string; author: Login | null }> };
  latestOpinionatedReviews?: { nodes: Array<{ submittedAt: string | null; state: string; author: Login | null }> };
  timelineItems: { nodes: Array<{
    __typename?: string;
    createdAt?: string;
    label?: { name: string };
    actor?: { __typename?: string; login?: string } | null;
  }> };
}

function latest(dates: Date[]): Date {
  return new Date(Math.max(...dates.map((d) => d.getTime())));
}

// Only the newest run of each check (by name and app) counts: GitHub keeps
// the older runs on the same commit, and a check fixed by a re-run (say
// after editing the title) must not count as failing.
export function newestRuns(contexts: RawContext[]): CheckRun[] {
  const newest = new Map<string, { at: number; run: CheckRun }>();
  for (const c of contexts) {
    if (c.__typename !== 'CheckRun' || c.name === undefined) continue;
    const app = c.checkSuite?.app?.slug ?? '';
    const key = `${c.name}\u0000${app}`;
    // A run still in progress has no completedAt: it is the newest.
    const at = c.completedAt ? Date.parse(c.completedAt) : c.startedAt ? Date.parse(c.startedAt) : Infinity;
    const prev = newest.get(key);
    if (prev !== undefined && prev.at >= at) continue;
    newest.set(key, {
      at,
      run: {
        name: c.name,
        status: (c.status ?? '').toLowerCase(),
        conclusion: c.conclusion ? c.conclusion.toLowerCase() : null,
        html_url: c.url ?? '',
        app: c.checkSuite?.app ? { slug: c.checkSuite.app.slug } : null,
      },
    });
  }
  return [...newest.values()].map((v) => v.run);
}

export function toPrFacts(raw: RawPr): PrFacts {
  // A deleted account shows as null; GitHub calls it "ghost".
  const author = raw.author ?? { login: 'ghost', __typename: 'User' };
  const login = author.login.toLowerCase();
  const isAuthor = (a: { login?: string } | null | undefined) => !!a?.login && a.login.toLowerCase() === login;
  const commit = raw.commits.nodes[0]?.commit;
  const suites = commit?.checkSuites?.nodes ?? [];

  const createdAt = new Date(raw.createdAt);
  const authorDates = [
    createdAt,
    ...raw.comments.nodes.filter((c) => isAuthor(c.author)).map((c) => new Date(c.createdAt)),
    ...raw.reviews.nodes.filter((r) => isAuthor(r.author) && r.submittedAt).map((r) => new Date(r.submittedAt!)),
    ...raw.timelineItems.nodes
      .filter((e) => e.__typename === 'HeadRefForcePushedEvent' && isAuthor(e.actor) && e.createdAt)
      .map((e) => new Date(e.createdAt!)),
  ];
  // The author's commits count, dated by when they reached GitHub: the
  // commit date can be old (a rebase, an amended commit), and GitHub starts
  // a commit's check suites when it is pushed as the head. Commits by others
  // do not count, but neither do they hide the author's own pushes before
  // them. The head also counts when GitHub can't tell who wrote it.
  const recent = raw.recentCommits?.nodes.map((n) => n.commit) ?? (commit ? [commit] : []);
  recent.forEach((c, i) => {
    const head = i === recent.length - 1;
    if (!(isAuthor(c.author?.user) || (head && c.author?.user == null))) return;
    // GitHub deletes old check suites, so the oldest one left may be from
    // something other than the push. Suites from other apps have no run.
    const pushed = (c.checkSuites?.nodes ?? [])
      .filter((cs) => !('workflowRun' in cs) || !cs.workflowRun || PUSH_EVENTS.has(cs.workflowRun.event))
      .map((cs) => Date.parse(cs.createdAt));
    // Without such a suite (pushed together with a later commit, or no CI),
    // the commit's own date, but never after the PR's last update: a wrong
    // clock must not date it in the future, where it would count as "now"
    // every day. Below the head, the authored date: a rebase by someone else
    // gives the author's commits a new commit date.
    const written = Date.parse(!head && 'authoredDate' in c && c.authoredDate ? c.authoredDate : c.committedDate);
    authorDates.push(new Date(pushed.length > 0 ? Math.min(...pushed) : Math.min(written, Date.parse(raw.updatedAt))));
  });

  const changesRequested = (raw.latestOpinionatedReviews?.nodes ?? [])
    .filter((r) => r.state === 'CHANGES_REQUESTED' && r.author !== null && !isAuthor(r.author) && r.submittedAt)
    .map((r) => ({ by: r.author!.login.toLowerCase(), at: new Date(r.submittedAt!) }));

  const at = (type: string) => raw.timelineItems.nodes.filter((e) => e.__typename === type && e.createdAt).map((e) => new Date(e.createdAt!));
  const reopened = at('ReopenedEvent');
  const toDraft = at('ConvertToDraftEvent');

  return {
    number: raw.number,
    title: raw.title,
    author: { login: author.login, type: author.__typename === 'Bot' ? 'Bot' : 'User' },
    authorAssociation: raw.authorAssociation,
    isDraft: raw.isDraft,
    baseRef: raw.baseRefName,
    mergeable: raw.mergeable,
    reviewDecision: raw.reviewDecision,
    assigneeCount: raw.assignees.totalCount,
    labels: raw.labels.nodes.map((l) => l.name),
    linkedIssues: raw.closingIssuesReferences.nodes.map((i) => i.number),
    checkRuns: newestRuns(commit?.statusCheckRollup?.contexts.nodes ?? []),
    ciAwaitingApproval: suites.some((s) => s.app?.slug === 'github-actions' && s.conclusion === 'ACTION_REQUIRED'),
    createdAt,
    updatedAt: new Date(raw.updatedAt),
    lastAuthorActivity: latest(authorDates),
    changesRequested,
    reviewers: [...new Set(raw.reviews.nodes.filter((r) => r.author !== null && !isAuthor(r.author)).map((r) => r.author!.login.toLowerCase()))],
    labelEvents: raw.timelineItems.nodes
      .filter((e) => e.__typename === 'LabeledEvent' && e.label !== undefined && e.createdAt !== undefined)
      .map((e) => ({ label: e.label!.name, at: new Date(e.createdAt!), byBot: e.actor?.__typename === 'Bot' })),
    lastReopened: reopened.length > 0 ? latest(reopened) : null,
    lastConvertedToDraft: toDraft.length > 0 ? latest(toDraft) : null,
  };
}

export async function fetchOpenPrs(graphql: GraphQL, owner: string, repo: string): Promise<PrFacts[]> {
  const prs: PrFacts[] = [];
  let cursor: string | null = null;
  for (;;) {
    const data = (await graphql(OPEN_PRS_QUERY, { owner, repo, cursor })) as {
      repository: { pullRequests: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: RawPr[] } };
    };
    const page = data.repository.pullRequests;
    for (const raw of page.nodes) {
      // Rare: a head commit with over 100 checks. Read the rest, so a
      // failing check past the first page still counts.
      const contexts = raw.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
      let more = contexts?.pageInfo;
      while (contexts && more?.hasNextPage) {
        const extra = (await graphql(MORE_CONTEXTS_QUERY, { owner, repo, number: raw.number, cursor: more.endCursor })) as {
          repository: { pullRequest: { commits: { nodes: Array<{ commit: { statusCheckRollup: { contexts: Contexts } | null } }> } } };
        };
        const next = extra.repository.pullRequest.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
        if (!next) break;
        contexts.nodes.push(...next.nodes);
        more = next.pageInfo;
      }
      prs.push(toPrFacts(raw));
    }
    if (!page.pageInfo.hasNextPage) return prs;
    cursor = page.pageInfo.endCursor;
  }
}
