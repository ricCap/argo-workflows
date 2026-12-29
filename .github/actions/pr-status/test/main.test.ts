import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { STALE_LABEL } from '../classify.ts';
import { run } from '../main.ts';
import type { RawPr } from '../fetch.ts';
import { MARKER, parseState } from '../report.ts';
import { NOW, daysAgo } from './fixtures.ts';

const iso = (n: number) => daysAgo(n).toISOString();

// main.ts reads OWNERS from the working directory.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-status-'));
fs.writeFileSync(path.join(dir, 'OWNERS'), 'owners:\n- joibel\napprovers:\n- alexec\nreviewers:\n- blkperl\n');
process.chdir(dir);

// A draft its author left 100 days ago: due a warning.
function raw(number: number, over: Partial<RawPr> = {}): RawPr {
  return {
    number,
    title: `PR ${number}`,
    isDraft: true,
    createdAt: iso(100),
    updatedAt: iso(40),
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    authorAssociation: 'CONTRIBUTOR',
    author: { login: 'alice', __typename: 'User' },
    assignees: { totalCount: 0 },
    labels: { nodes: [] },
    closingIssuesReferences: { nodes: [{ number: 1 }] },
    commits: { nodes: [] },
    recentCommits: { nodes: [] },
    comments: { nodes: [] },
    reviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    timelineItems: { nodes: [] },
    ...over,
  };
}
const stale = { nodes: [{ name: STALE_LABEL }] };
const labelledBy = (who: 'Bot' | 'User') => ({ nodes: [{ __typename: 'LabeledEvent', createdAt: iso(5), label: { name: STALE_LABEL }, actor: { __typename: who } }] });

interface Call { op: string; issue: number; body?: string; label?: string }
interface Issue { number: number; body: string; pull_request?: object }

// `prs` is what each read of the open PRs returns; the last one repeats.
function fake(prs: RawPr[] | RawPr[][], opts: { issueBody?: string; issues?: Issue[]; fail?: (c: Call) => boolean } = {}) {
  const calls: Call[] = [];
  const reads = (prs.length > 0 && Array.isArray(prs[0]) ? prs : [prs]) as RawPr[][];
  const issues = opts.issues ?? (opts.issueBody === undefined ? [] : [{ number: 500, body: opts.issueBody }]);
  const listed: Array<Record<string, unknown>> = [];
  const rec = (op: string) => async (p: Record<string, unknown>) => {
    const label = (p.labels as string[] | undefined)?.join() ?? (p.name as string | undefined);
    const c: Call = { op, issue: p.issue_number as number, body: p.body as string | undefined, label };
    calls.push(c);
    if (opts.fail?.(c)) throw new Error('boom');
    return { data: { number: 501 } };
  };
  let read = 0;
  const github = {
    graphql: async () => ({
      repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: 'x' }, nodes: structuredClone(reads[Math.min(read++, reads.length - 1)]) } },
    }),
    paginate: async (_route: unknown, params: Record<string, unknown>) => {
      listed.push(params);
      return issues;
    },
    rest: { issues: { listForRepo: {}, create: rec('create'), update: rec('update'), addLabels: rec('label'), removeLabel: rec('unlabel'), createComment: rec('comment') } },
  };
  const core = { info: () => {}, warning: () => {} };
  const sleeps: number[] = [];
  const deps = { now: () => NOW, sleep: async (ms: number) => void sleeps.push(ms) };
  return { calls, sleeps, listed, ops: () => calls.map((c) => `${c.op} ${c.issue}`), go: () => run({ github, context: { repo: { owner: 'o', repo: 'r' }, payload: {} }, core }, deps) };
}

beforeEach(() => {
  delete process.env.DRY_RUN;
  delete process.env.CLEANUP;
});

test('warns before labelling, spaces the writes, and remembers the warning in the issue', async () => {
  const f = fake([raw(1), raw(2)], { issueBody: MARKER });
  await f.go();
  assert.deepEqual(f.ops(), ['comment 1', 'label 1', 'comment 2', 'label 2', 'update 500']);
  assert.deepEqual(f.sleeps, [1000, 1000, 1000]);
  assert.match(f.calls[0].body!, /waiting on its author since .* \(100 days\): draft\./);
  assert.equal(f.calls[1].label, STALE_LABEL);
  const body = f.calls.at(-1)!.body!;
  assert.deepEqual(Object.keys(parseState(body).warned).sort(), ['1', '2']);
  // the report already shows the labels this run added
  assert.match(body, /Closing: 2/);
  assert.match(body, /`#1`.*🔒 closes ≈ 2026-12-27/);
});

test('takes the label off a PR no longer waiting on its author, and the report shows it gone', async () => {
  const healthy = raw(1, { isDraft: false, labels: stale, timelineItems: labelledBy('Bot') });
  const f = fake([healthy], { issueBody: MARKER });
  await f.go();
  assert.deepEqual(f.ops(), ['unlabel 1', 'update 500']);
  assert.equal(f.calls[0].label, STALE_LABEL);
  assert.match(f.calls[1].body!, /Closing: 0/);

  process.env.DRY_RUN = 'true';
  const dry = fake([healthy], { issueBody: MARKER });
  await dry.go();
  assert.deepEqual(dry.ops(), ['update 500']);
});

test('a dry run changes no PR but updates the issue with what it would do', async () => {
  process.env.DRY_RUN = 'true';
  const f = fake([raw(1)], { issueBody: MARKER });
  await f.go();
  assert.deepEqual(f.ops(), ['update 500']);
  assert.match(f.calls[0].body!, /would warn and label/);
  assert.deepEqual(parseState(f.calls[0].body).warned, {});
});

test('a failed label is retried next run without a second warning; a failed warning adds no label', async () => {
  const f = fake([raw(1), raw(2)], { issueBody: MARKER, fail: (c) => (c.op === 'label' && c.issue === 1) || (c.op === 'comment' && c.issue === 2) });
  await f.go();
  assert.deepEqual(f.ops(), ['comment 1', 'label 1', 'comment 2', 'update 500']);
  const body = f.calls.at(-1)!.body!;
  assert.deepEqual(Object.keys(parseState(body).warned), ['1']);

  const next = fake([raw(1), raw(2)], { issueBody: body });
  await next.go();
  assert.deepEqual(next.ops(), ['label 1', 'comment 2', 'label 2', 'update 500']);
});

test('PRs with unknown mergeability are read once more, and the second answer counts', async () => {
  const read = (mergeable: string) => [raw(1, { isDraft: false, mergeable })];
  const state = `${MARKER}<!-- pr-status-state {"v":1,"seen":{"1":{"conflict":"2026-11-01"}},"warned":{}} -->`;
  const f = fake([read('UNKNOWN'), read('CONFLICTING')], { issueBody: state });
  await f.go();
  assert.equal(f.sleeps[0], 60_000);
  assert.deepEqual(f.ops(), ['comment 1', 'label 1', 'update 500']);
  const known = fake([read('MERGEABLE')], { issueBody: state });
  await known.go();
  assert.deepEqual(known.sleeps, []);
});

test('the memory in the issue feeds the clock, and OWNERS roles feed the sections', async () => {
  const state = `${MARKER}<!-- pr-status-state {"v":1,"seen":{"1":{"conflict":"2026-11-13"}},"warned":{}} -->`;
  const review = (login: string) => ({ submittedAt: iso(20), author: { login } });
  const f = fake(
    [
      raw(1, { isDraft: false, mergeable: 'CONFLICTING' }),
      raw(2, { isDraft: false, reviews: { nodes: [review('blkperl')] } }), // an OWNERS reviewer is not an approver
      raw(3, { isDraft: false, reviews: { nodes: [review('alexec')] } }),
      raw(4, { isDraft: false, latestOpinionatedReviews: { nodes: [{ ...review('blkperl'), state: 'CHANGES_REQUESTED' }] } }),
    ],
    { issueBody: state }
  );
  await f.go();
  assert.deepEqual(f.ops(), ['comment 1', 'label 1', 'update 500']);
  const body = f.calls.at(-1)!.body!;
  const awaiting = body.split('Awaiting review (')[1].split('\n## ')[0];
  assert.deepEqual([...awaiting.matchAll(/pull\/(\d+)\)/g)].map((m) => m[1]), ['2']);
  assert.match(body.split('💤 Inactive (')[1], /`#4`.*changes requested/);
});

test('the status issue is created when there is none, and left alone when nothing changed', async () => {
  const f = fake([]);
  await f.go();
  assert.deepEqual(f.calls.map((c) => c.op), ['create']);
  const again = fake([], { issueBody: f.calls[0].body });
  await again.go();
  assert.deepEqual(again.calls, []);
});

test("only the bot's own open issue with the marker is the status issue", async () => {
  const f = fake([], { issues: [{ number: 1, body: 'another issue the bot made' }, { number: 2, body: MARKER, pull_request: {} }, { number: 3, body: MARKER }] });
  await f.go();
  assert.deepEqual(f.ops(), ['update 3']);
  // GitHub does the filtering by author: anyone can paste the marker
  assert.equal(f.listed[0].creator, 'github-actions[bot]');
  assert.equal(f.listed[0].state, 'open');
});

test("cleanup removes only labels no person added, bots' PRs included, and touches nothing else", async () => {
  process.env.CLEANUP = 'true';
  const prs = [
    raw(1, { labels: stale, timelineItems: labelledBy('Bot') }),
    raw(2, { labels: stale, timelineItems: labelledBy('User') }),
    raw(3, { labels: stale }),
    raw(4),
    raw(5, { labels: stale, author: { login: 'renovate', __typename: 'Bot' } }),
  ];
  const f = fake(prs, { issueBody: MARKER });
  await f.go();
  assert.deepEqual(f.ops(), ['unlabel 1', 'unlabel 3', 'unlabel 5']);

  process.env.DRY_RUN = 'true';
  const dry = fake(prs, { issueBody: MARKER });
  await dry.go();
  assert.deepEqual(dry.calls, []);
});
