// Reads every open PR with one paged GraphQL query and turns each into
// PrFacts. toPrFacts is pure and unit-tested; fetchOpenPrs only pages.

import type { GraphQL } from '../../pr-readiness/contributor.ts';
import type { CheckRun } from '../../pr-readiness/types.ts';
import type { PrFacts } from './types.ts';

// Small pages: check runs make each PR heavy, and larger pages time out.
const PAGE_SIZE = 20;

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
        commits(last: 1) { nodes { commit { committedDate statusCheckRollup { contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name status conclusion url checkSuite { app { slug } } }
        } } } } } }
        comments(last: 50) { nodes { createdAt author { login } } }
        reviews(last: 50) { nodes { submittedAt state author { login } } }
      }
    }
  }
}`;

// The GraphQL shapes this module reads; anything else is ignored.
interface Login { login: string; __typename?: string }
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
    statusCheckRollup: { contexts: { nodes: Array<{
      __typename: string;
      name?: string;
      status?: string;
      conclusion?: string | null;
      url?: string;
      checkSuite?: { app: { slug: string } | null } | null;
    }> } } | null;
  } }> };
  comments: { nodes: Array<{ createdAt: string; author: Login | null }> };
  reviews: { nodes: Array<{ submittedAt: string | null; state: string; author: Login | null }> };
}

function latest(dates: Date[]): Date {
  return new Date(Math.max(...dates.map((d) => d.getTime())));
}

export function toPrFacts(raw: RawPr): PrFacts {
  // A deleted account shows as null; GitHub calls it "ghost".
  const author = raw.author ?? { login: 'ghost', __typename: 'User' };
  const login = author.login.toLowerCase();
  const isAuthor = (a: Login | null) => a !== null && a.login.toLowerCase() === login;
  const commit = raw.commits.nodes[0]?.commit;
  const contexts = commit?.statusCheckRollup?.contexts.nodes ?? [];
  const checkRuns: CheckRun[] = contexts
    .filter((c) => c.__typename === 'CheckRun' && c.name !== undefined)
    .map((c) => ({
      name: c.name!,
      status: (c.status ?? '').toLowerCase(),
      conclusion: c.conclusion ? c.conclusion.toLowerCase() : null,
      html_url: c.url ?? '',
      app: c.checkSuite?.app ? { slug: c.checkSuite.app.slug } : null,
    }));

  const createdAt = new Date(raw.createdAt);
  const authorDates = [
    createdAt,
    ...(commit ? [new Date(commit.committedDate)] : []),
    ...raw.comments.nodes.filter((c) => isAuthor(c.author)).map((c) => new Date(c.createdAt)),
    ...raw.reviews.nodes.filter((r) => isAuthor(r.author) && r.submittedAt).map((r) => new Date(r.submittedAt!)),
  ];
  const changesRequested = raw.reviews.nodes
    .filter((r) => r.state === 'CHANGES_REQUESTED' && !isAuthor(r.author) && r.submittedAt)
    .map((r) => new Date(r.submittedAt!));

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
    checkRuns,
    createdAt,
    updatedAt: new Date(raw.updatedAt),
    lastAuthorActivity: latest(authorDates),
    lastChangesRequested: changesRequested.length > 0 ? latest(changesRequested) : null,
    reviewers: [...new Set(raw.reviews.nodes.filter((r) => r.author !== null && !isAuthor(r.author)).map((r) => r.author!.login.toLowerCase()))],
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
    prs.push(...page.nodes.map(toPrFacts));
    if (!page.pageInfo.hasNextPage) return prs;
    cursor = page.pageInfo.endCursor;
  }
}
