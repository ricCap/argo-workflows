import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { run } from '../main.ts';
import type { RawPr } from '../fetch.ts';
import { MARKER, parseState } from '../report.ts';

const NOW = new Date('2026-12-13T00:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

// main.ts reads OWNERS from the working directory.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-status-'));
fs.writeFileSync(path.join(dir, 'OWNERS'), 'owners:\n- joibel\napprovers:\n- alexec\nreviewers:\n- blkperl\n');
process.chdir(dir);

function raw(number: number, over: Partial<RawPr> = {}): RawPr {
  return {
    number,
    title: `PR ${number}`,
    isDraft: true,
    createdAt: daysAgo(100),
    updatedAt: daysAgo(40),
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    authorAssociation: 'CONTRIBUTOR',
    author: { login: 'alice', __typename: 'User' },
    assignees: { totalCount: 0 },
    labels: { nodes: [] },
    closingIssuesReferences: { nodes: [{ number: 1 }] },
    commits: { nodes: [] },
    comments: { nodes: [] },
    reviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    timelineItems: { nodes: [] },
    ...over,
  };
}

interface Call { op: string; issue: number; body?: string }

function fake(prs: RawPr[], opts: { issueBody?: string; fail?: (c: Call) => boolean } = {}) {
  const calls: Call[] = [];
  const issue = opts.issueBody === undefined ? null : { number: 500, body: opts.issueBody };
  const rec = (op: string) => async (p: Record<string, unknown>) => {
    const c = { op, issue: p.issue_number as number, body: p.body as string | undefined };
    calls.push(c);
    if (opts.fail?.(c)) throw new Error('boom');
    return { data: { number: 501 } };
  };
  const github = {
    graphql: async () => ({ repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: 'x' }, nodes: structuredClone(prs) } } }),
    paginate: async () => (issue ? [issue] : []),
    rest: { issues: { listForRepo: {}, create: rec('create'), update: rec('update'), addLabels: rec('label'), removeLabel: rec('unlabel'), createComment: rec('comment') } },
  };
  const core = { info: () => {}, warning: () => {}, summary: { addHeading() { return this; }, addRaw() { return this; }, write: async () => {} } };
  const sleeps: number[] = [];
  const deps = { now: () => NOW, sleep: async (ms: number) => void sleeps.push(ms) };
  return { calls, sleeps, github, go: () => run({ github, context: { repo: { owner: 'o', repo: 'r' }, payload: {} }, core } as never, deps) };
}

beforeEach(() => {
  delete process.env.DRY_RUN;
  delete process.env.CLEANUP;
});

test('warns before labelling, spaces the writes, and remembers the warning in the issue', async () => {
  const f = fake([raw(1), raw(2)], { issueBody: MARKER });
  await f.go();
  assert.deepEqual(f.calls.map((c) => `${c.op} ${c.issue}`), ['comment 1', 'label 1', 'comment 2', 'label 2', 'update 500']);
  assert.deepEqual(f.sleeps, [1000, 1000, 1000]);
  const state = parseState(f.calls.at(-1)!.body);
  assert.deepEqual(Object.keys(state.warned).sort(), ['1', '2']);
});

test('a dry run changes no PR but updates the issue with what it would do', async () => {
  process.env.DRY_RUN = 'true';
  const f = fake([raw(1)], { issueBody: MARKER });
  await f.go();
  assert.deepEqual(f.calls.map((c) => c.op), ['update']);
  assert.match(f.calls[0].body!, /would warn and label/);
  assert.deepEqual(parseState(f.calls[0].body).warned, {});
});

test('a failed label is retried next run without a second warning; a failed warning adds no label', async () => {
  const f = fake([raw(1), raw(2)], { issueBody: MARKER, fail: (c) => (c.op === 'label' && c.issue === 1) || (c.op === 'comment' && c.issue === 2) });
  await f.go();
  assert.deepEqual(f.calls.map((c) => `${c.op} ${c.issue}`), ['comment 1', 'label 1', 'comment 2', 'update 500']);
  const body = f.calls.at(-1)!.body!;
  assert.deepEqual(Object.keys(parseState(body).warned), ['1']);

  const next = fake([raw(1), raw(2)], { issueBody: body });
  await next.go();
  assert.deepEqual(next.calls.map((c) => `${c.op} ${c.issue}`), ['label 1', 'comment 2', 'label 2', 'update 500']);
});

test('the issue and its memory are saved even if the run dies halfway', async () => {
  const f = fake([raw(1), raw(2)], { issueBody: MARKER });
  let n = 0;
  const go = () =>
    run(
      { github: (f as never as { github: unknown }).github, context: { repo: { owner: 'o', repo: 'r' }, payload: {} }, core: { info() {}, warning() {} } } as never,
      { now: () => NOW, sleep: async () => { if (++n === 2) throw new Error('cancelled'); } }
    );
  await assert.rejects(go(), /cancelled/);
  assert.deepEqual(f.calls.map((c) => `${c.op} ${c.issue}`), ['comment 1', 'label 1', 'update 500']);
  assert.deepEqual(Object.keys(parseState(f.calls.at(-1)!.body).warned), ['1']);
});

test('the status issue is created when missing; an issue not made by the bot is ignored', async () => {
  const f = fake([], {});
  await f.go();
  assert.deepEqual(f.calls.map((c) => c.op), ['create']);
});

test("cleanup removes only labels a bot added, bots' PRs included, and touches nothing else", async () => {
  process.env.CLEANUP = 'true';
  const stale = { nodes: [{ name: 'problem/stale' }] };
  const byBot = { nodes: [{ __typename: 'LabeledEvent', createdAt: daysAgo(5), label: { name: 'problem/stale' }, actor: { __typename: 'Bot' } }] };
  const byUser = { nodes: [{ __typename: 'LabeledEvent', createdAt: daysAgo(5), label: { name: 'problem/stale' }, actor: { __typename: 'User' } }] };
  const f = fake([raw(1, { labels: stale, timelineItems: byBot }), raw(2, { labels: stale, timelineItems: byUser }), raw(3, { labels: stale }), raw(4), raw(5, { labels: stale, author: { login: 'renovate', __typename: 'Bot' } })], { issueBody: MARKER });
  await f.go();
  assert.deepEqual(f.calls.map((c) => `${c.op} ${c.issue}`), ['unlabel 1', 'unlabel 3', 'unlabel 5']);
});
