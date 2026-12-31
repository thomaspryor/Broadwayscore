// BRO-5168: advisory tripwire for visitor-facing rows red for days with no open card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { findUntrackedPersistentRows, untrackedPersistentRowsResult, issueTracksRow } = require('./untracked-persistent-rows.js');

const NOW = Date.parse('2026-10-12T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600000).toISOString();
const cond = (over) => ({ status: 'open', firstSeen: ago(2000), incidentOpenedAt: ago(200), lastSeen: ago(3), ...over });

const ledger = {
  conditions: {
    'health-check:Quality: corpus drift': cond({ linearIdentifier: 'BRO-3081' }), // tracker closed
    'health-check:Sync: cast coverage': cond({ linearIdentifier: 'BRO-4171' }), // tracker open
    'health-check:Data: stale rows': cond({}), // folded card covers it
    'health-check:Data: young row': cond({ incidentOpenedAt: ago(50) }),
    'health-check:Data: gone quiet': cond({ lastSeen: ago(60) }),
    'health-check:Data: resolved': cond({ status: 'resolved' }),
    'health-check:Stuck work: paused P0/P1 cards': cond({}), // internal
    'health-check:Credits: ScrapingBee': cond({}), // owner money
    'test-yml:red:x': cond({}), // not a health row
    'health-check:Data: by body': cond({}),
  },
};
const open = [
  { identifier: 'BRO-4171', title: 'something else' },
  { identifier: 'BRO-7', title: 'BSC Daily: Data: stale (batch 2)' },
  { identifier: 'BRO-8', title: 'Fix: BSC Daily: Data: stale rows' },
  { identifier: 'BRO-9', title: 'Unrelated', description: 'condition: health-check:Data: by body' },
];

test('findUntrackedPersistentRows: only open, still-red, 96h+ visitor rows with no open tracker', () => {
  const got = findUntrackedPersistentRows(ledger, open, NOW);
  assert.deepEqual(got.map((r) => r.name), ['Quality: corpus drift']);
  assert.equal(got[0].staleIdentifier, 'BRO-3081');
});

test('issueTracksRow: folded "<condition>" card covers "<condition> on <show>"', () => {
  const issue = { identifier: 'BRO-1', title: 'BSC Daily: Data: missing poster' };
  assert.equal(issueTracksRow(issue, { name: 'Data: missing poster on Hamilton', conditionKey: 'k' }), true);
  assert.equal(issueTracksRow(issue, { name: 'Data: missing posterior', conditionKey: 'k' }), false);
});

test('untrackedPersistentRowsResult: warn with the list, pass when clean, warn unmeasurable when Linear fails', async () => {
  const warn = await untrackedPersistentRowsResult({ ledger, listOpenIssues: async () => open, nowMs: NOW });
  assert.equal(warn.status, 'warn');
  assert.match(warn.message, /Quality: corpus drift \(\d+d, BRO-3081 closed\)/);
  const pass = await untrackedPersistentRowsResult({ ledger: { conditions: {} }, listOpenIssues: async () => [], nowMs: NOW });
  assert.equal(pass.status, 'pass');
  const down = await untrackedPersistentRowsResult({ ledger, listOpenIssues: async () => { throw new Error('down'); }, nowMs: NOW });
  assert.equal(down.status, 'warn');
  assert.match(down.message, /^Unmeasurable/);
});

test('untrackedPersistentRowsResult: a tracker closed as a duplicate of an open card still counts as tracked', async () => {
  const issues = {
    'BRO-3081': { state: { type: 'duplicate' }, relations: { nodes: [{ type: 'duplicate', relatedIssue: { identifier: 'BRO-3065' } }] } },
    'BRO-3065': { state: { type: 'unstarted' } },
  };
  const r = await untrackedPersistentRowsResult({ ledger, listOpenIssues: async () => open, getIssue: async (id) => issues[id], nowMs: NOW });
  assert.equal(r.status, 'pass');
  issues['BRO-3065'] = { state: { type: 'completed' } };
  const r2 = await untrackedPersistentRowsResult({ ledger, listOpenIssues: async () => open, getIssue: async (id) => issues[id], nowMs: NOW });
  assert.equal(r2.status, 'warn');
});

test('BRO-8985: a current pass clears stale ledger evidence without hiding failing or unmeasured rows', async () => {
  const name = 'Quality: corpus drift';
  const result = (currentResults) => untrackedPersistentRowsResult({
    ledger, listOpenIssues: async () => open, nowMs: NOW, currentResults,
  });
  assert.equal((await result([{ name, status: 'pass', message: 'No new contradictions' }])).status, 'pass');
  for (const currentResults of [
    null, [], [{ name, status: 'warn' }], [{ name, status: 'error' }],
    [{ name, status: 'pass', message: 'Skipped (review-texts not checked out)' }],
    [{ name, status: 'pass' }, { name, status: 'warn' }],
    [{ name: 'Quality: unrelated', status: 'pass' }],
  ]) assert.equal((await result(currentResults)).status, 'warn', JSON.stringify(currentResults));
});

test('BRO-8985: replay the December 8 cleared star row alongside still-red revival and freshness rows', () => {
  const nowMs = Date.parse('2026-12-08T13:18:55.621Z');
  const rows = [
    ['Quality: star-vs-score mismatch', '2026-11-21T09:56:56.190Z', '2026-12-07T11:37:01.238Z', 'BRO-8246', 'pass'],
    ['Data quality: revival-unverified lifetime sweep', '2026-12-01T19:20:18.353Z', '2026-12-08T13:18:59.600Z', 'BRO-8622', 'warn'],
    ['Data freshness: shows missing poster/synopsis/tickets', '2026-10-13T09:28:34.841Z', '2026-12-08T13:18:59.796Z', 'BRO-7976', 'warn'],
  ];
  const input = { conditions: Object.fromEntries(rows.map(([name, incidentOpenedAt, lastSeen, linearIdentifier]) =>
    [`health-check:${name}`, { status: 'open', incidentOpenedAt, lastSeen, linearIdentifier }])) };
  const currentResults = rows.map(([name, , , , status]) => ({ name, status }));
  const got = findUntrackedPersistentRows(input, [], nowMs, { currentResults });
  assert.deepEqual(got.map(r => r.name).sort(), [rows[1][0], rows[2][0]].sort());
});

test('BRO-8985: the health-check caller supplies completed core results to the tripwire', () => {
  const source = readFileSync(new URL('../health-check.js', import.meta.url), 'utf8');
  const wrapper = source.slice(source.indexOf('async function checkUntrackedPersistentRows('), source.indexOf('async function checkUncardedDigestRows('));
  assert.match(wrapper, /untrackedPersistentRowsResult\(\{[\s\S]*\bcurrentResults,/);
  const core = source.slice(source.indexOf('async function computeCoreHealthResults('), source.indexOf('async function main('));
  assert.match(core, /\];\s*\/\/[\s\S]*results\.push\(\.\.\.\(await checkUntrackedPersistentRows\(results\)\)\)/);
});

test('BRO-9322 class guard: a row whose tracker closed inside the 7-day refile wait is not reported; overdue, canceled and undated are', async () => {
  const run = (tracker) => untrackedPersistentRowsResult({
    ledger, listOpenIssues: async () => open, getIssue: async () => tracker, nowMs: NOW,
  });
  const done = (hAgo) => ({ state: { type: 'completed' }, completedAt: ago(hAgo) });
  assert.equal((await run(done(24))).status, 'pass');
  assert.equal((await run(done(167))).status, 'pass');
  assert.equal((await run(done(172))).status, 'warn'); // router ran 3h ago with the refile due and did not file: real gap
  assert.equal((await run({ state: { type: 'canceled' }, completedAt: ago(24) })).status, 'warn');
  assert.equal((await run({ state: { type: 'completed' } })).status, 'warn');
});

test('BRO-9322 class guard: the run that ends the refile wait is not reported (replay 2026-12-31, BRO-9511 -> BRO-10375)', async () => {
  const name = 'Data quality: cv-wrongproduction lifetime sweep';
  const run = (lastSeen, tracker) => untrackedPersistentRowsResult({
    ledger: { conditions: { [`health-check:${name}`]: { status: 'open', incidentOpenedAt: '2026-12-17T08:30:33.433Z', lastSeen, linearIdentifier: 'BRO-9511' } } },
    listOpenIssues: async () => [], getIssue: async () => tracker, nowMs: Date.parse('2026-12-31T04:31:12.222Z'),
  });
  const completed = { state: { type: 'completed' }, completedAt: '2026-12-23T12:40:08.552Z' }; // due 2026-12-30T12:40Z
  assert.equal((await run('2026-12-30T09:53:00.000Z', completed)).status, 'pass'); // router has not run since it came due
  assert.equal((await run('2026-12-30T16:50:00.000Z', completed)).status, 'warn'); // it ran after that and filed nothing
  // A duplicate with no original is due at once: same rule from its close time.
  const orphan = { state: { type: 'duplicate' }, canceledAt: '2026-12-30T12:00:00.000Z' };
  assert.equal((await run('2026-12-30T09:53:00.000Z', orphan)).status, 'pass');
  assert.equal((await run('2026-12-30T16:50:00.000Z', orphan)).status, 'warn');
});

test('BRO-9322: the tracker query asks Linear for the close times the refile rule reads', () => {
  const q = require('./linear-dispatch.js').buildIssueQuery();
  assert.match(q, /\bcompletedAt\b/);
  assert.match(q, /\bcanceledAt\b/);
});
