import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../classify.ts';
import { MARKER, MAX_BODY, escapeCell, humanAge, parseState, renderReport, staleWarning } from '../report.ts';
import type { RenderOptions } from '../report.ts';
import type { Assessment, Blocker, PrFacts, Section, State } from '../types.ts';
import { NOW, daysAgo, prFacts } from './fixtures.ts';

const DRAFT: Blocker = { kind: 'draft', text: 'draft', since: daysAgo(30) };

function a(section: Section, over: Partial<PrFacts> = {}, extra: Partial<Assessment> = {}): Assessment {
  const pr = prFacts({ number: 10, updatedAt: new Date('2026-12-01T00:00:00Z'), ...over });
  const waiting = ['inactive', 'needs-maintainer', 'exempt', 'with-author'].includes(section);
  return {
    pr,
    section,
    blockers: waiting ? [DRAFT] : [],
    blockedSince: waiting ? daysAgo(30) : null,
    waitingDays: waiting ? 30 : 0,
    exemptBecause: null,
    testsFailing: false,
    checksPending: false,
    idleDays: 3,
    ...extra,
  };
}

const report = (assessments: Assessment[], opts: Partial<RenderOptions> = {}, repo = 'o/r') =>
  renderReport(assessments, repo, NOW, { plan: { add: [], remove: [], queued: [] }, dryRun: false, state: emptyState(), ...opts });

test('escapeCell breaks mentions, references, links, HTML and table syntax', () => {
  assert.equal(escapeCell('a|b <x> @bob #12\nnext'), 'a\\|b &lt;x&gt; @​bob #​12 next');
  assert.equal(escapeCell('&commat;bob &#35;1'), '&amp;commat;bob &amp;#​35;1');
  assert.equal(escapeCell('[x](https://evil) ![i](u) `c` *e*'), '\\[x\\](https:​//evil) \\!\\[i\\](u) \\`c\\` \\*e\\*');
  assert.equal(escapeCell('a\\|b'), 'a\\\\\\|b', 'a backslash must not undo the escape after it');
  assert.equal(escapeCell('see GH-123 and www.x.io'), 'see GH​-123 and www​.x.io');
});

test('the report never mentions authors and links PRs without cross-referencing them', () => {
  const body = report([a('awaiting-review', { title: 'fix: Fixes #99 for @carol, see GH-7 https://github.com/o/r/pull/1' })], {}, 'org/repo');
  assert.ok(body.startsWith(MARKER));
  assert.ok(!/(^|[^​\w])@\w/.test(body), 'no @-mention');
  assert.ok(!/(^|[\s(])#\d/.test(body), 'no bare #123 reference');
  assert.ok(!/GH-\d/.test(body), 'no GH-123 reference');
  assert.doesNotMatch(body, /(?<!redirect\.)github\.com\/org\/repo\/pull\//, 'no direct PR link');
  assert.doesNotMatch(body, /https:\/\/github\.com\/o\/r\/pull\/1/, 'no autolinked URL from the title');
  assert.ok(body.includes('[`#10`](https://redirect.github.com/org/repo/pull/10)'));
  assert.ok(body.includes('[`#5`](https://redirect.github.com/org/repo/issues/5)'));
});

test('each section lists only its own PRs, and bots, in-review and with-author PRs are left out', () => {
  const body = report(
    [
      a('ready', { number: 1 }),
      a('awaiting-review', { number: 2 }),
      a('needs-maintainer', { number: 4 }),
      a('inactive', { number: 5 }),
      a('exempt', { number: 6 }, { exemptBecause: 'lifecycle/keep-open' }),
      a('bot', { number: 7 }),
      a('in-review', { number: 8 }),
      a('with-author', { number: 9 }),
      a('pending', { number: 11 }),
    ]);
  const section = (heading: string) => body.split(heading)[1].split(/\n## |<details><summary><h2>/)[0];
  const prs = (text: string) => [...text.matchAll(/pull\/(\d+)\)/g)].map((m) => Number(m[1]));
  assert.deepEqual(prs(section('Ready to merge (')), [1]);
  assert.deepEqual(prs(section('Awaiting review (')), [2]);
  assert.deepEqual(prs(section('Needs a maintainer before closing (')), [4]);
  assert.deepEqual(prs(section('💤 Inactive (')), [5]);
  assert.deepEqual(prs(section('🛡️ Exempt (')), [6]);
  for (const n of [7, 8, 9, 11]) assert.ok(!prs(body).includes(n), `#${n}`);
});

test('the badges carry each section count; only Closing links, and it skips keep-open PRs', () => {
  const body = report(
    [
      a('ready', { number: 1 }),
      a('ready', { number: 2 }),
      ...[11, 12, 13].map((number) => a('awaiting-review', { number })),
      a('inactive', { number: 3 }),
      a('inactive', { number: 4, labels: ['problem/stale'] }),
      a('needs-maintainer', { number: 5, labels: ['problem/stale'] }),
      a('exempt', { number: 6, labels: ['problem/stale', 'lifecycle/keep-open'] }),
      a('in-review', { number: 7 }),
      a('with-author', { number: 8 }),
      a('pending', { number: 9 }),
      a('bot', { number: 10 }),
    ]);
  assert.ok(body.includes('![Active: 3](https://img.shields.io/badge/Active-3-green?style=flat-square)'), 'in review, with author and pending count as active; bots do not');
  for (const b of ['Awaiting review: 3', 'Needs a maintainer: 1', 'Exempt: 1']) assert.ok(body.includes(`![${b}]`), b);
  assert.ok(body.includes('![Ready to merge: 2](https://img.shields.io/badge/Ready_to_merge-2-brightgreen?style=flat-square)'));
  assert.ok(!body.includes('[![Ready to merge'), 'no dead link on a badge without a label');
  assert.ok(body.includes('![Inactive: 2](https://img.shields.io/badge/Inactive-2-lightgrey?style=flat-square)') && !body.includes('[![Inactive'));
  assert.ok(body.includes('[![Closing: 2](https://img.shields.io/badge/Closing-2-red?style=flat-square)](https://github.com/o/r/pulls?q=is%3Apr%20is%3Aopen%20label%3A%22problem%2Fstale%22)'));
});

test('awaiting review is grouped by age, oldest group first and open, with CI approval as a note', () => {
  const body = report([a('awaiting-review', { number: 1, ciAwaitingApproval: true }, { idleDays: 5 }), a('awaiting-review', { number: 2 }, { idleDays: 400 })]);
  assert.match(body, /<details open><summary>🔴 <b>Waiting over a year<\/b> \(1\)<\/summary>/);
  assert.match(body, /<details><summary>🟢 <b>Waiting under a month<\/b> \(1\)<\/summary>/);
  assert.ok(body.indexOf('pull/2)') < body.indexOf('pull/1)'));
  assert.match(body, /pull\/1\).*CI awaiting approval/);
  assert.doesNotMatch(body, /pull\/2\).*CI awaiting approval/);
});

test('a row shows its areas and notes failing tests', () => {
  const body = report([a('ready', { number: 1, labels: ['area/ui', 'type/bug', 'area/docs'] }, { testsFailing: true }), a('ready', { number: 2 })]);
  assert.match(body, /pull\/1\).*\| `ui` `docs` \|.*unit\/E2E failing/);
  assert.doesNotMatch(body, /`bug`|type\/bug/);
  assert.doesNotMatch(body, /pull\/2\).*unit\/E2E failing/);
});

test('humanAge switches from days to months to years', () => {
  assert.equal(humanAge(59), '59\u00a0d');
  assert.equal(humanAge(120), '4\u00a0mo');
  assert.equal(humanAge(1130), '3.1\u00a0y');
});

test('long titles are shortened and first-time contributors flagged', () => {
  const body = report([a('ready', { title: 'x'.repeat(200), authorAssociation: 'FIRST_TIME_CONTRIBUTOR' })]);
  assert.ok(body.includes(`${'x'.repeat(79)}…`) && !body.includes('x'.repeat(80)));
  assert.ok(body.includes('[alice](https://github.com/alice) 🆕'));
});

test('the inactive table says when the PR is warned or closed, from when it started waiting', () => {
  const p1 = a('inactive', { number: 1 }, { blockedSince: new Date('2026-11-20T00:00:00Z'), waitingDays: 23 });
  const p2 = a('inactive', { number: 2 }, { blockedSince: new Date('2026-10-01T00:00:00Z'), waitingDays: 73 });
  const p3 = a('inactive', { number: 3, labels: ['problem/stale'], labelEvents: [{ label: 'problem/stale', at: new Date('2026-12-05T00:00:00Z'), byBot: true }] });
  const p4 = a('inactive', { number: 4 }, { blockedSince: new Date('2026-09-01T00:00:00Z'), waitingDays: 103 });
  const p5 = a('inactive', { number: 5, labels: ['problem/stale'] });
  const body = report([p1, p2, p3, p4, p5], { plan: { add: [], remove: [], queued: [p4] } });
  assert.match(body, /`#1`.*⚠️ warned ≈ 2026-12-18/);
  assert.match(body, /`#2`.*⚠️ warned ≈ next run/);
  assert.match(body, /`#3`.*🔒 closes ≈ 2026-12-19/);
  assert.match(body, /`#4`.*daily cap/);
  assert.match(body, /`#5`.*🔒 closes ≈ 2026-12-15/, 'no label event left: from the last update');
});

test('the label changes are listed, worded for a dry run, with a banner', () => {
  const add = a('inactive', { number: 1 });
  const readd = a('inactive', { number: 2 });
  const remove = a('ready', { number: 3, labels: ['problem/stale'] });
  const unlinked = a('needs-maintainer', { number: 5, labels: ['problem/stale'] });
  const queued = a('inactive', { number: 4 });
  const plan = { add: [{ a: add, warn: true }, { a: readd, warn: false }], remove: [remove, unlinked], queued: [queued] };
  const dry = report([add, readd, remove, queued], { plan, dryRun: true });
  assert.match(dry, /\[!WARNING\]\n> \*\*Dry run\.\*\*/);
  assert.match(dry, /Label changes this run would make \(5\)/);
  assert.match(dry, /`#1`\]\([^)]*\) would warn and label: `draft`, waiting 30 days/);
  assert.match(dry, /`#2`\]\([^)]*\) would label again/);
  assert.match(dry, /`#3`\]\([^)]*\) would remove the label: no longer waiting on its author/);
  assert.match(dry, /`#5`\]\([^)]*\) would remove the label: now needs-maintainer/);
  assert.match(dry, /`#4`\]\([^)]*\) would warn in a later run/);
  const real = report([add], { plan: { add: [{ a: add, warn: true }], remove: [], queued: [] } });
  assert.doesNotMatch(real, /Dry run/);
  assert.match(real, /`#1`\]\([^)]*\) warned and labelled/);
});

test('the stale warning gives the reasons, the date and the way back, without mentions or cross-references', () => {
  const text = staleWarning(a('inactive', {}, { blockers: [DRAFT, { kind: 'conflict', text: 'merge conflict', since: daysAgo(30) }], blockedSince: new Date('2026-11-13T00:00:00Z'), waitingDays: 30 }));
  assert.match(text, /waiting on its author since 2026-11-13 \(30 days\): draft; merge conflict\./);
  assert.match(text, /closed in 14 days/);
  assert.match(text, /`\/reopen`/);
  assert.ok(!/[@#]/.test(text));
});

test('waiting sections sort the longest waiting first', () => {
  const body = report([a('needs-maintainer', { number: 1 }, { waitingDays: 20, idleDays: 200 }), a('needs-maintainer', { number: 2 }, { waitingDays: 90, idleDays: 2 })]);
  assert.ok(body.indexOf('`#2`') < body.indexOf('`#1`'));
});

test('the state round-trips through the body, and anything malformed reads as empty', () => {
  const state: State = { v: 1, seen: { 12: { conflict: '2026-12-01T00:00:00.000Z' } }, warned: { 13: '2026-12-02T00:00:00.000Z' } };
  const body = report([a('ready')], { state });
  assert.deepEqual(parseState(body), state);
  assert.deepEqual(parseState(undefined), emptyState());
  assert.deepEqual(parseState('no block'), emptyState());
  assert.deepEqual(parseState('<!-- pr-status-state {nope -->'), emptyState());
  assert.deepEqual(parseState('<!-- pr-status-state {"v":2,"seen":{},"warned":{}} -->'), emptyState());
  assert.deepEqual(parseState('<!-- pr-status-state {"v":1,"seen":{"1":{"conflict":"soon"}},"warned":{}} -->'), emptyState());
  assert.deepEqual(parseState('<!-- pr-status-state {"v":1,"seen":{},"warned":{"1":5}} -->'), emptyState());
  // dates must be in the job's own format, and not in the future
  assert.deepEqual(parseState('<!-- pr-status-state {"v":1,"seen":{"7":{"conflict":"1"}},"warned":{}} -->', NOW), emptyState());
  assert.deepEqual(parseState('<!-- pr-status-state {"v":1,"seen":{},"warned":{"7":"2099-01-01"}} -->', NOW), emptyState());
  assert.deepEqual(parseState('<!-- pr-status-state {"v":1,"seen":{"x":{"conflict":"2026-12-01"}},"warned":{}} -->', NOW), emptyState());
  assert.deepEqual(parseState('<!-- pr-status-state {"v":1,"seen":{"7":{"other":"2026-12-01"}},"warned":{}} -->', NOW), emptyState());
  const ok = '<!-- pr-status-state {"v":1,"seen":{"7":{"conflict":"2026-12-01"}},"warned":{"8":"2026-12-02T03:00:00.000Z"}} -->';
  assert.deepEqual(parseState(ok, NOW), { v: 1, seen: { 7: { conflict: '2026-12-01' } }, warned: { 8: '2026-12-02T03:00:00.000Z' } });
});

test('a state too big for the issue drops the first sightings but keeps the warnings', () => {
  const seen = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [10000 + i, { conflict: '2026-12-01', checks: '2026-12-02' }]));
  const state: State = { v: 1, seen, warned: { 5: '2026-12-02T00:00:00.000Z' } };
  const body = report([a('ready')], { state });
  assert.ok(body.length <= MAX_BODY);
  assert.deepEqual(parseState(body, NOW), { v: 1, seen: {}, warned: { 5: '2026-12-02T00:00:00.000Z' } });
});

test('a report still too big with no first sightings left is rendered once, not retried forever', () => {
  const warned = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [10000 + i, '2026-12-02T00:00:00.000Z']));
  const body = report([a('ready')], { state: { v: 1, seen: { 5: { conflict: '2026-12-01' } }, warned } });
  assert.ok(body.length > MAX_BODY);
  assert.deepEqual(parseState(body, NOW).seen, {});
});

test('a huge report is cut to fit GitHub, collapsed tables first, keeps its state, and says how many rows were left out', () => {
  const t = 'x'.repeat(80);
  const many = [
    ...Array.from({ length: 300 }, (_, i) => a('exempt', { number: 1000 + i, title: t }, { exemptBecause: 'lifecycle/keep-open' })),
    ...Array.from({ length: 300 }, (_, i) => a('inactive', { number: 2000 + i, title: t })),
    ...Array.from({ length: 60 }, (_, i) => a('needs-maintainer', { number: 3000 + i, title: t })),
  ];
  const state: State = { v: 1, seen: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [2000 + i, { conflict: '2026-12-01T00:00:00.000Z' }])), warned: {} };
  const plan = { add: many.slice(300, 600).map((x) => ({ a: x, warn: true })), remove: [], queued: [] };
  const body = report(many, { plan, state });
  assert.ok(body.length <= MAX_BODY);
  assert.match(body, /…and \d+ more/);
  assert.deepEqual(parseState(body), state);
  // the maintainer's list survives whole while the collapsed ones are cut
  assert.equal([...body.matchAll(/pull\/3\d{3}\)/g)].length, 60);
  assert.ok([...body.matchAll(/pull\/1\d{3}\)/g)].length < 300);
});
