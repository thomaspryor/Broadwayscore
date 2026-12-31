// BRO-8811: nightly recheck batches fold into one open card. Requires the real module and the
// real batch builder, and runs the real routeRealFailures wiring with injected Linear deps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const fold = require('./recheck-route-fold.js');
const { buildRouteBatch } = require('./recheck-route.js');
const { alertKeyDupes } = require('./board-targets.js');

const NOW = Date.parse('2026-12-06T08:00:00Z');
// Synthetic real-fail rows (no env cause): the shared fixture is mostly credential-withheld rows.
const rows = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ cardId: `BRO-90${n}`, name: `card ${n}`, ts: '2026-12-04T00:00:00Z', status: 'fail', verifyCmd: `node --test scripts/lib/x${n}.test.mjs`, detail: `AssertionError: boom ${n}` }));

const footer = '\n\nFiled by: acceptance-recheck (kind: recheck-batch)';
const batchA = buildRouteBatch({ rows: rows.slice(0, 2), ledgerEntries: [], now: NOW - 86400000, tsxTests: new Set(), sha: 'a'.repeat(40) });
const batchB = buildRouteBatch({ rows: rows.slice(2, 4), ledgerEntries: [], now: NOW, tsxTests: new Set(), sha: 'b'.repeat(40) });
const issue = (id, batch, o = {}) => ({ identifier: id, title: batch.title, description: batch.body + footer, createdAt: o.createdAt || '2026-12-04T10:00:00Z', updatedAt: o.updatedAt || '2026-12-04T10:00:00Z', state: { name: o.state || 'Backlog', type: 'backlog' } });

test('fixture batches have items to fold', () => {
  assert.ok(batchA.cards.length >= 1 && batchB.cards.length >= 1);
  assert.equal(fold.itemsOfBatch(batchA).length, batchA.cards.length);
  assert.ok(fold.itemsOfBatch(batchA).every((i) => i.criteria), 'every item keeps its acceptance line');
});

test('pickFoldTarget: skips In Progress and cards touched in the last 6h, takes the newest free one', () => {
  const free = issue('BRO-1', batchA, { createdAt: '2026-12-03T00:00:00Z' });
  const newer = issue('BRO-2', batchA, { createdAt: '2026-12-04T00:00:00Z' });
  const working = issue('BRO-3', batchA, { createdAt: '2026-12-05T00:00:00Z', state: 'In Progress' });
  const claimed = issue('BRO-4', batchA, { createdAt: '2026-12-05T01:00:00Z', updatedAt: new Date(NOW - 3600000).toISOString() });
  const other = { identifier: 'BRO-5', title: 'Something else', description: '', createdAt: '2026-12-05T02:00:00Z', updatedAt: '2026-12-01T00:00:00Z', state: { name: 'Backlog' } };
  assert.equal(fold.pickFoldTarget([free, newer, working, claimed, other], NOW).identifier, 'BRO-2');
  assert.equal(fold.pickFoldTarget([working, claimed, other], NOW), null);
  assert.equal(fold.pickFoldTarget(null, NOW), null);
});

test('BRO-8774: the recheck\'s own last write is not a claim, so a second run the same night files no second card', async () => {
  const { routeRealFailures } = require('../autonomous-acceptance-recheck.js');
  const ledgerPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fold-own-')), 'ledger.jsonl');
  const env = { RECHECK_ROUTE_FROM: '2020-01-01' };
  const results = (n) => [{ ...rows[n], ts: new Date(NOW).toISOString(), skip: null, exitCode: 1 }];
  // As on 2026-12-31: appended at 03:15:35, the next run at 04:41 found updatedAt 1h24m old and filed BRO-10376.
  const run = async ({ updatedAt, state = 'Paused', event = {} }) => {
    fs.writeFileSync(ledgerPath, `${JSON.stringify({ ts: '2026-12-06T06:35:35Z', event: 'recheck-route', mode: 'live', filed: true, identifier: 'BRO-9830', cardIds: ['BRO-1'], ...event })}\n`);
    const open = issue('BRO-9830', batchA, { updatedAt, state });
    const writes = [];
    const deps = { createComment: async () => {}, updateIssue: async (id) => writes.push(id), getIssue: async () => ({ description: open.description, state: open.state, updatedAt }) };
    const r = await routeRealFailures({ runId: 'own', results: results(6), handedOff: [], env, now: NOW, file: async () => ({ filed: true, identifier: 'BRO-NEW', error: null }), ledgerPath, openIssues: [open], fold: deps });
    return r.identifier;
  };
  assert.equal(await run({ updatedAt: '2026-12-06T06:35:35Z' }), 'BRO-9830', 'its own append');
  assert.equal(await run({ updatedAt: '2026-12-06T06:35:35Z', event: { event: 'recheck-fold', filed: undefined } }), 'BRO-9830', 'its own fold');
  assert.equal(await run({ updatedAt: '2026-12-06T07:10:00Z' }), 'BRO-NEW', 'somebody wrote after it');
  assert.equal(await run({ updatedAt: '2026-12-06T06:36:05Z' }), 'BRO-NEW', 'a claim half a minute after it');
  assert.equal(await run({ updatedAt: '2026-12-06T06:35:35Z', state: 'In Progress' }), 'BRO-NEW', 'being worked');
  assert.equal(await run({ updatedAt: '2026-12-06T06:35:35Z', event: { filed: false } }), 'BRO-NEW', 'a row that wrote nothing');
});

test('appendRouteBatch: description gains items + VERIFY lines, same ledger shape as a filed card', async () => {
  const target = issue('BRO-2', batchA);
  const calls = [];
  const out = await fold.appendRouteBatch({ batch: batchB, target, now: NOW, deps: { updateIssue: async (id, i) => calls.push(['u', id, i]), createComment: async (id, b) => calls.push(['c', id, b]) } });
  assert.deepEqual({ filed: out.filed, identifier: out.identifier, appended: out.appended }, { filed: true, identifier: 'BRO-2', appended: true });
  const desc = calls.find((c) => c[0] === 'u')[2].description;
  const items = fold.parseBatchItems(desc);
  for (const c of [...batchA.cards, ...batchB.cards]) assert.ok(items.some((i) => i.cardId === c.cardId && i.criteria), `${c.cardId} listed with its VERIFY line`);
  assert.match(calls.find((c) => c[0] === 'c')[2], /Appended here instead of a new card/);
  // appending the same batch again adds nothing
  const again = fold.appendItemsToDescription(desc, fold.itemsOfBatch(batchB), '2026-12-06');
  assert.deepEqual(again.added, []);
});

test('appendRouteBatch: a failed write reports not-filed so the caller files a new card; comment failure after the write still counts', async () => {
  const target = issue('BRO-2', batchA);
  const bad = await fold.appendRouteBatch({ batch: batchB, target, now: NOW, deps: { updateIssue: async () => { throw new Error('boom'); }, createComment: async () => {} } });
  assert.equal(bad.filed, false);
  const half = await fold.appendRouteBatch({ batch: batchB, target, now: NOW, deps: { updateIssue: async () => {}, createComment: async () => { throw new Error('boom'); } } });
  assert.equal(half.filed, true);
});

test('routeRealFailures (real function): appends when a free card exists, files new when none', async () => {
  const { routeRealFailures } = require('../autonomous-acceptance-recheck.js');
  const ledgerPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fold-test-')), 'ledger.jsonl');
  const mkRows = (a, b) => rows.slice(a, b).map((r) => ({ ...r }));
  try {
    const writes = [];
    const fileCalls = [];
    const fileNew = async (a) => { fileCalls.push(a.title); return { filed: true, identifier: 'BRO-NEW', error: null }; };
    const deps = { createComment: async (id) => writes.push(`c:${id}`), updateIssue: async (id) => writes.push(`u:${id}`) };
    const env = { RECHECK_ROUTE_FROM: '2026-01-01' };
    // a free open batch card exists: append, no new card
    const free = issue('BRO-2', batchA);
    const r1 = await routeRealFailures({ runId: 'fold-test-1', results: mkRows(4, 6), handedOff: [], env, now: NOW, file: fileNew, ledgerPath, openIssues: [free], fold: deps });
    assert.equal(r1.identifier, 'BRO-2');
    assert.deepEqual(fileCalls, []);
    assert.deepEqual(writes, ['u:BRO-2', 'c:BRO-2']);
    // two free batch cards: the older folds into the newest before routing
    const marks = [];
    writes.length = 0;
    const older = issue('BRO-7', batchA, { createdAt: '2026-12-01T00:00:00Z' });
    const newer = issue('BRO-8', batchB, { createdAt: '2026-12-04T00:00:00Z' });
    const r0 = await routeRealFailures({ runId: 'fold-test-0', results: mkRows(6, 7), handedOff: [], env, now: NOW, file: fileNew, ledgerPath, openIssues: [older, newer], fold: { ...deps, getIssue: async (id) => ({ description: ({ 'BRO-7': older, 'BRO-8': newer })[id].description, state: { name: 'Todo' }, updatedAt: writes.some((w) => w.endsWith(`:${id}`)) ? new Date(NOW).toISOString() : ({ 'BRO-7': older, 'BRO-8': newer })[id].updatedAt }), markDuplicate: async (d, k) => marks.push(`${d}->${k}`) } });
    // getIssue reports updatedAt = now (the fold's own writes bumped it): the survivor must still take tonight's append, not a new card
    assert.deepEqual(marks, ['BRO-7->BRO-8']);
    assert.equal(r0.identifier, 'BRO-8');
    writes.length = 0; writes.push('u:BRO-2', 'c:BRO-2');
    // the only open batch card is being worked: file new
    const working = issue('BRO-3', batchA, { state: 'In Progress' });
    // partial fold failure (markDuplicate throws): routing still appends to the survivor, no new card
    fileCalls.length = 0; writes.length = 0;
    const o2 = issue('BRO-17', batchA, { createdAt: '2026-12-01T00:00:00Z' });
    const n2 = issue('BRO-18', batchB, { createdAt: '2026-12-04T00:00:00Z' });
    const rp = await routeRealFailures({ runId: 'fold-test-p', results: mkRows(7, 8), handedOff: [], env, now: NOW, file: fileNew, ledgerPath, openIssues: [o2, n2], fold: { ...deps, getIssue: async (id) => ({ description: ({ 'BRO-17': o2, 'BRO-18': n2 })[id].description, state: { name: 'Todo' }, updatedAt: writes.some((w) => w.endsWith(`:${id}`)) ? new Date(NOW).toISOString() : '2026-12-01T00:00:00Z' }), markDuplicate: async () => { throw new Error('linear down'); } } });
    assert.equal(rp.identifier, 'BRO-18');
    assert.deepEqual(fileCalls, []);
    const r2 = await routeRealFailures({ runId: 'fold-test-2', results: mkRows(0, 2), handedOff: [], env, now: NOW, file: fileNew, ledgerPath, openIssues: [working], fold: deps });
    assert.equal(r2.identifier, 'BRO-NEW');
    assert.equal(fileCalls.length, 1);
    // no open card list at all (Linear fetch failed): file new, never throw
    const r3 = await routeRealFailures({ runId: 'fold-test-3', results: mkRows(2, 4), handedOff: [], env, now: NOW, file: fileNew, ledgerPath, openIssues: null, fold: deps });
    assert.equal(r3.identifier, 'BRO-NEW');
    // per-card dedupe intact: a card routed by r1 is not routed again
    const r4 = await routeRealFailures({ runId: 'fold-test-4', results: mkRows(4, 6), handedOff: [], env, now: NOW, file: fileNew, ledgerPath, openIssues: [free], fold: deps });
    assert.equal(r4, null);
    const entries = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => String(e.runId).startsWith('fold-test-'));
    assert.deepEqual(entries.filter((e) => e.event === 'recheck-route').map((e) => [e.runId, e.filed, e.identifier]), [['fold-test-1', true, 'BRO-2'], ['fold-test-0', true, 'BRO-8'], ['fold-test-p', true, 'BRO-18'], ['fold-test-2', true, 'BRO-NEW'], ['fold-test-3', true, 'BRO-NEW'], ['fold-test-4', false, null]]);
    // BRO-8816: the empty night still leaves a row, and it says why each card was not filed
    assert.deepEqual(entries.find((e) => e.runId === 'fold-test-4').reasons, { 'BRO-905': 'routed', 'BRO-906': 'routed' });
  } finally {
    fs.rmSync(path.dirname(ledgerPath), { recursive: true, force: true });
  }
});

test('planFold: newest free card survives, others move in, fixed items dropped, working cards untouched', () => {
  const survivor = issue('BRO-10', batchB, { createdAt: '2026-12-05T00:00:00Z' });
  const old = issue('BRO-11', batchA, { createdAt: '2026-12-02T00:00:00Z' });
  const working = issue('BRO-12', batchA, { createdAt: '2026-12-03T00:00:00Z', state: 'In Progress' });
  const fixedId = batchA.cards[0].cardId;
  const plan = fold.planFold({ openIssues: [survivor, old, working], now: NOW, stillFailing: (id) => id !== fixedId });
  assert.equal(plan.survivor.identifier, 'BRO-10');
  assert.deepEqual(plan.dupes.map((d) => d.identifier), ['BRO-11']);
  assert.ok(!plan.dupes.some((d) => d.identifier === 'BRO-12'));
  assert.ok(plan.fixed.some((f) => f.cardId === fixedId));
  assert.ok(!plan.moved.some((m) => m.cardId === fixedId));
});

test('foldExistingBatches writes survivor first, then marks each dupe', async () => {
  const survivor = issue('BRO-10', batchB, { createdAt: '2026-12-05T00:00:00Z' });
  const old = issue('BRO-11', batchA, { createdAt: '2026-12-02T00:00:00Z' });
  const log = [];
  const r = await fold.foldExistingBatches({ openIssues: [survivor, old], now: NOW, deps: { updateIssue: async (id) => log.push(`u:${id}`), createComment: async (id) => log.push(`c:${id}`) }, markDuplicate: async (d, k) => log.push(`d:${d}->${k}`) });
  assert.equal(r.applied, true);
  assert.deepEqual(log, ['u:BRO-10', 'c:BRO-10', 'd:BRO-11->BRO-10']);
});

test('class guard: three open free batch cards are one alert key before folding, and the fold leaves one', () => {
  const mk = (id, b, d) => issue(id, b, { createdAt: d });
  const cards = [mk('BRO-20', batchA, '2026-12-01T00:00:00Z'), mk('BRO-21', batchA, '2026-12-02T00:00:00Z'), mk('BRO-22', batchB, '2026-12-03T00:00:00Z')]
    .map((c, i) => ({ ...c, title: `Recheck 2026-12-0${i + 1}: 0 done claims no longer hold on main`.replace(/: \d+ /, `: ${fold.parseBatchItems(c.description).length} `) }));
  assert.ok(alertKeyDupes(cards).length >= 1, 'board-targets counts these as a repeat alert');
  const plan = fold.planFold({ openIssues: cards, now: NOW });
  const remaining = cards.filter((c) => !plan.dupes.some((d) => d.identifier === c.identifier));
  assert.deepEqual(alertKeyDupes(remaining), []);
});

test("parses Linear's rewritten bullets: '*' items, nested '*' lines, escaped brackets", () => {
  const desc = 'intro\n\n* BRO-7669 BSC Daily: Unverified revival\n  * check: `node a.js --x`\n  * failed on main at abc, output tail: \\[a\\] FAIL\n* BRO-7437 Root cause: "x" keeps coming back\n  * check: `node b.js`\n\n## Acceptance criteria\n\n* `node a.js --x` passes on main (BRO-7669), or its replacement check does and the original card says why.\n* `node b.js` passes on main (BRO-7437), or its replacement check does and the original card says why.\n';
  const items = fold.parseBatchItems(desc);
  assert.deepEqual(items.map((i) => i.cardId), ['BRO-7669', 'BRO-7437']);
  assert.ok(items.every((i) => i.criteria && /check: `/.test(i.line)));
  const out = fold.appendItemsToDescription(desc, [{ cardId: 'BRO-1', line: '- BRO-1 x\n  - check: `node c.js`', criteria: null }], '2026-12-06');
  assert.ok(out.description.includes('`node c.js` passes on main (BRO-1)'));
  assert.deepEqual(fold.parseBatchItems(out.description).map((i) => i.cardId), ['BRO-7669', 'BRO-7437', 'BRO-1']);
});

test('review fixes: criteria land before a later heading; loose lists keep sub-bullets; stale pass keeps an item; unparsed batch is not appended', async () => {
  const desc = 'x\n\n* BRO-1 a\n\n  * check: `node a.js`\n\n## Acceptance criteria\n\n* `node a.js` passes on main (BRO-1), or its replacement check does and the original card says why.\n\n## Agent notes\n\nkeep me\n';
  assert.match(fold.parseBatchItems(desc)[0].line, /check: `node a.js`/);
  const out = fold.appendItemsToDescription(desc, [{ cardId: 'BRO-2', line: '- BRO-2 b\n  - check: `node b.js`', criteria: null }], '2026-12-06').description;
  assert.ok(out.indexOf('(BRO-2)') < out.indexOf('## Agent notes'), 'new criteria sit above Agent notes');
  assert.match(out, /keep me/);
  const noFooter = { identifier: 'X', title: batchA.title, description: batchA.body, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', state: { name: 'Todo' } };
  assert.equal(fold.isRecheckBatchCard(noFooter), false, 'a card without the acceptance-recheck footer is not ours');
  const bad = await fold.appendRouteBatch({ batch: { cards: [{}, {}], body: 'nothing parseable' }, target: issue('BRO-2', batchA), deps: {}, now: NOW });
  assert.equal(bad.filed, false);
  const dupe = issue('BRO-11', batchA, { createdAt: '2026-12-02T00:00:00Z' });
  const surv = issue('BRO-10', batchB, { createdAt: '2026-12-05T00:00:00Z' });
  const fixedId = batchA.cards[0].cardId;
  const p = fold.planFold({ openIssues: [surv, dupe], now: NOW, stillFailing: (id, since) => !(id === fixedId && since < '2026-12-03') });
  assert.ok(p.fixed.some((f) => f.cardId === fixedId));
  const p2 = fold.planFold({ openIssues: [surv, dupe], now: NOW, stillFailing: (id, since) => !(id === fixedId && since < '2026-12-01') });
  assert.ok(p2.moved.some((f) => f.cardId === fixedId), 'a pass older than the batch card does not hide the item');
});
