import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MARKER, MAX_BODY, escapeCell, humanAge, renderReport } from '../report.ts';
import type { Assessment, PrFacts, Section } from '../types.ts';

const NOW = new Date('2026-12-13T00:00:00Z');

function a(section: Section, over: Partial<PrFacts> = {}, extra: Partial<Assessment> = {}): Assessment {
  const pr: PrFacts = {
    number: 10,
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
    createdAt: NOW,
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    lastAuthorActivity: NOW,
    lastChangesRequested: null,
    reviewers: [],
    ...over,
  };
  return { pr, section, waitingOnAuthor: [], exemptBecause: null, testsFailing: false, idleDays: 3, ...extra };
}

test('escapeCell breaks mentions, references and table syntax', () => {
  assert.equal(escapeCell('a|b <x> @bob #12\nnext'), 'a\\|b &lt;x&gt; @​bob #​12 next');
});

test('the report never mentions authors and links PRs without cross-referencing them', () => {
  const body = renderReport([a('awaiting-review', { title: 'fix: Fixes #99 for @carol' })], 'org/repo', NOW);
  assert.ok(body.startsWith(MARKER));
  assert.ok(!/(^|[^​\w])@\w/.test(body), 'no @-mention');
  assert.ok(!/(^|[\s(])#\d/.test(body), 'no bare #123 reference');
  assert.doesNotMatch(body, /(?<!redirect\.)github\.com\/org\/repo\/pull\//, 'no direct PR link');
  assert.ok(body.includes('[`#10`](https://redirect.github.com/org/repo/pull/10)'));
  assert.ok(body.includes('[`#5`](https://redirect.github.com/org/repo/issues/5)'));
});

test('each section lists only its own PRs, and bots and in-review PRs are left out', () => {
  const body = renderReport(
    [a('ready', { number: 1 }), a('awaiting-review', { number: 2 }), a('needs-maintainer', { number: 4 }), a('inactive', { number: 5 }), a('exempt', { number: 6 }, { exemptBecause: 'assigned' }), a('bot', { number: 7 }), a('in-review', { number: 8 })],
    'o/r',
    NOW
  );
  const section = (heading: string) => body.split(heading)[1].split(/\n## |<details><summary><h2>/)[0];
  const prs = (text: string) => [...text.matchAll(/pull\/(\d+)\)/g)].map((m) => Number(m[1]));
  assert.deepEqual(prs(section('Ready to merge (')), [1]);
  assert.deepEqual(prs(section('Awaiting review (')), [2]);
  assert.deepEqual(prs(section('Needs a maintainer before closing (')), [4]);
  assert.deepEqual(prs(section('💤 Inactive (')), [5]);
  assert.deepEqual(prs(section('🛡️ Exempt (')), [6]);
  assert.ok(!prs(body).includes(7) && !prs(body).includes(8));
});

test('the badges carry each section count; only Inactive links, to its label search', () => {
  const body = renderReport([a('ready', { number: 1 }), a('ready', { number: 2 }), a('inactive', { number: 3 })], 'o/r', NOW);
  assert.ok(body.includes('![Ready to merge: 2](https://img.shields.io/badge/Ready_to_merge-2-brightgreen?style=flat-square)'));
  assert.ok(!body.includes('[![Ready to merge'), 'no dead link on a badge without a label');
  assert.ok(body.includes('[![Inactive: 1](https://img.shields.io/badge/Inactive-1-lightgrey?style=flat-square)](https://github.com/o/r/pulls?q=is%3Apr%20is%3Aopen%20label%3A%22problem%2Finactive%22)'));
});

test('awaiting review is grouped by age, oldest group first and open', () => {
  const body = renderReport([a('awaiting-review', { number: 1 }, { idleDays: 5 }), a('awaiting-review', { number: 2 }, { idleDays: 400 })], 'o/r', NOW);
  assert.match(body, /<details open><summary>🔴 <b>Waiting over a year<\/b> \(1\)<\/summary>/);
  assert.match(body, /<details><summary>🟢 <b>Waiting under a month<\/b> \(1\)<\/summary>/);
  assert.ok(body.indexOf('pull/2)') < body.indexOf('pull/1)'));
});

test('humanAge switches from days to months to years', () => {
  assert.equal(humanAge(59), '59\u00a0d');
  assert.equal(humanAge(120), '4\u00a0mo');
  assert.equal(humanAge(1130), '3.1\u00a0y');
});

test('long titles are shortened and first-time contributors flagged', () => {
  const body = renderReport([a('ready', { title: 'x'.repeat(200), authorAssociation: 'FIRST_TIME_CONTRIBUTOR' })], 'o/r', NOW);
  assert.ok(body.includes(`${'x'.repeat(79)}…`) && !body.includes('x'.repeat(80)));
  assert.ok(body.includes('[alice](https://github.com/alice) 🆕'));
});

test('the inactive table says when stale.yaml acts next', () => {
  const body = renderReport([a('inactive', { number: 1 }), a('inactive', { number: 2, labels: ['problem/stale'] })], 'o/r', NOW);
  assert.match(body, /`#1`.*💤 stale ≈ 2026-12-15/);
  assert.match(body, /`#2`.*🔒 closes ≈ 2026-12-15/);
});

test('sections sort the longest idle first', () => {
  const body = renderReport([a('needs-maintainer', { number: 1 }, { idleDays: 2 }), a('needs-maintainer', { number: 2 }, { idleDays: 90 })], 'o/r', NOW);
  assert.ok(body.indexOf('`#2`') < body.indexOf('`#1`'));
});

test('a huge report is cut to fit GitHub, collapsed tables first, and says how many rows were left out', () => {
  const t = 'x'.repeat(80);
  const many = [
    ...Array.from({ length: 300 }, (_, i) => a('exempt', { number: 1000 + i, title: t }, { exemptBecause: 'assigned' })),
    ...Array.from({ length: 300 }, (_, i) => a('inactive', { number: 2000 + i, title: t })),
    ...Array.from({ length: 60 }, (_, i) => a('needs-maintainer', { number: 3000 + i, title: t })),
  ];
  const body = renderReport(many, 'o/r', NOW);
  assert.ok(body.length <= MAX_BODY);
  assert.match(body, /…and \d+ more/);
  // the maintainer's list survives whole while the collapsed ones are cut
  assert.equal([...body.matchAll(/pull\/3\d{3}\)/g)].length, 60);
  assert.ok([...body.matchAll(/pull\/1\d{3}\)/g)].length < 300);
});
