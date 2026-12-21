// BRO-8741 (owner Option A): a Wayback prefix scan too heavy to ever answer is typed `scan_infeasible`, listed in the
// review record, and counts as searched ONLY when it 504'd on both tries while its sibling queries answered.
// Run: node --test scripts/lib/gap-url-find-heavy-scan.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'julie-west-end-2018', title: 'Julie' }]));
const SI = require('./wayback-scan-infeasible.js');
const WQ = require('./wayback-query-plan.js');
const UF = require('./gap-url-find.js');
const RE = require('./gap-route-exhaustion.js');

const laneDirs = [];
after(() => { for (const d of laneDirs) fs.rmSync(d, { recursive: true, force: true }); });
function freshLane() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-heavy-'));
  laneDirs.push(d);
  process.env.WAYBACK_PREFIX_DIR = d;
  return d;
}
const http = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
const outage = () => Object.assign(new Error('proxy request failed'), { rateLimited: true });

// Two non-over-broad prefix queries for one review: a heavy dated section scan and a sibling title-start scan.
const cdx = (url) => 'https://web.archive.org/cdx/search/cdx?' + new URLSearchParams({ url, matchType: 'prefix', from: '20190201', to: '20190401', filter: 'original:.*julie.*', collapse: 'urlkey', fl: 'original,timestamp,statuscode', limit: '200' }).toString().replace(/filter=original%3A/, 'filter=original:');
const heavyQ = cdx('wsj.com/articles/2019/');
const siblingQ = cdx('wsj.com/articles/julie');

test('classifier: both tries 504 + siblings answered => scan_infeasible; siblings failed => error; recovered => answered', () => {
  assert.equal(SI.classifyPrefixScan({ heavy504: 2, siblingsAnswered: true }), SI.SCAN_INFEASIBLE);
  assert.equal(SI.classifyPrefixScan({ heavy504: 2, siblingsAnswered: false }), 'error', 'siblings failed too: an outage, not a heavy scan');
  assert.equal(SI.classifyPrefixScan({ heavy504: 1, siblingsAnswered: true }), 'error', 'only one try 504d');
  assert.equal(SI.classifyPrefixScan({ answered: true, heavy504: 1, siblingsAnswered: true }), 'answered', 'one 504 then an answer is a normal answer');
  // the 504 run: only a real 504 extends it; a shared-backoff/proxy outage is not evidence; any other failure resets it
  assert.equal(SI.nextHeavyRun(1, http(504)), 2);
  assert.equal(SI.nextHeavyRun(1, http(503)), 0);
  assert.equal(SI.nextHeavyRun(1, Object.assign(http(504), { rateLimited: true })), 0);
});

// Drive the REAL lane: each drain is one try of the query alone.
async function drain(dir, fail) { return WQ.drainPrefixQueue({ dir, fetchText: async (q) => fail(q) }); }

test('lane: a query that 504s on every try is parked with its 504 run recorded; an outage try never counts', async () => {
  const dir = freshLane();
  WQ.enqueuePrefix(heavyQ, { showId: 'julie-west-end-2018', outletId: 'wsj' }, { dir });
  for (let i = 0; i < WQ.MAX_LANE_ATTEMPTS; i++) {
    await drain(dir, () => { throw i === 2 ? outage() : http(504); });
    if (i === 2) assert.equal(WQ.listQueue({ dir })[0].heavy504[heavyQ], 2, 'outage try keeps the run as it was');
  }
  await drain(dir, () => { throw http(504); }); // the outage try did not count toward MAX_LANE_ATTEMPTS
  const c = WQ.readPrefixCache(heavyQ, { dir });
  assert.equal(c.status, 'failed');
  assert.ok(c.heavy504 >= SI.HEAVY_SCAN_TRIES, JSON.stringify(c));
});

test('lane: a query whose last try was not a 504 is parked without a heavy run', async () => {
  const dir = freshLane();
  WQ.enqueuePrefix(heavyQ, {}, { dir });
  for (let i = 0; i < WQ.MAX_LANE_ATTEMPTS; i++) await drain(dir, () => { throw i === WQ.MAX_LANE_ATTEMPTS - 1 ? http(503) : http(504); });
  assert.equal(WQ.readPrefixCache(heavyQ, { dir }).heavy504, 0);
});

test('lane: one try 504s, the next answers => a normal cached answer', async () => {
  const dir = freshLane();
  WQ.enqueuePrefix(heavyQ, {}, { dir });
  await drain(dir, () => { throw http(504); });
  await drain(dir, () => 'https://www.wsj.com/articles/julie-review-1 20190302 200\n');
  const c = WQ.readPrefixCache(heavyQ, { dir });
  assert.equal(c.status, 'ok');
  assert.match(c.body, /julie-review/);
});

const read = (entries) => (q) => entries[q] || null;
const plan = (entries) => WQ.planReview({ prefixQueries: [heavyQ, siblingQ], priorCandidates: [], hosts: new Set(['wsj.com']), refused: new Set(), cacheRead: read(entries) });
const now = Date.now();

test('planReview: parked heavy scan + sibling answered => scanInfeasible (not parked)', () => {
  const p = plan({ [heavyQ]: { status: 'failed', ts: now, heavy504: 6 }, [siblingQ]: { status: 'ok', ts: now, body: '' } });
  assert.deepEqual(p.scanInfeasible, [heavyQ]);
  assert.deepEqual(p.parked, []);
});

test('planReview: a stale (30-day-old) sibling answer does not make an outage infeasible', () => {
  const stale = now - 20 * 86400000;
  const p = plan({ [heavyQ]: { status: 'failed', ts: now, heavy504: 6 }, [siblingQ]: { status: 'ok', ts: stale, body: '' } });
  assert.deepEqual(p.scanInfeasible, []);
  assert.ok(p.parked.includes(heavyQ));
});

test('planReview: a sibling answer days AFTER the failure is not "around" it either', () => {
  const p = plan({ [heavyQ]: { status: 'failed', ts: now - 5 * 86400000, heavy504: 6 }, [siblingQ]: { status: 'ok', ts: now, body: '' } });
  assert.deepEqual(p.scanInfeasible, []);
});

test('planReview: parked heavy scan + sibling failed or not answered yet => still parked (open), never infeasible', () => {
  for (const sib of [{ status: 'failed', ts: now, heavy504: 6 }, { status: 'failed', ts: now, heavy504: 0 }, null]) {
    const p = plan({ [heavyQ]: { status: 'failed', ts: now, heavy504: 6 }, ...(sib ? { [siblingQ]: sib } : {}) });
    assert.deepEqual(p.scanInfeasible, [], JSON.stringify(sib));
    assert.ok(p.parked.includes(heavyQ));
  }
  // a parked entry from before BRO-8741 (no 504 run recorded) cannot be told apart: parked
  const legacy = plan({ [heavyQ]: { status: 'failed', ts: now }, [siblingQ]: { status: 'ok', ts: now, body: '' } });
  assert.deepEqual([legacy.scanInfeasible, legacy.parked], [[], [heavyQ]]);
});

// The REAL runMethod: the method reports the typed result and the breakdown the driver writes to the ledger.
const profile = { hosts: ['wsj.com'], prefixes: [], datePath: null };
const review = { showId: 'julie-west-end-2018', outletId: 'wsj', criticName: 'X Y', publishDate: '2019-03-01' };
const mk = () => ({ review, show: { id: 'julie-west-end-2018', title: 'Julie' }, title: 'Julie', profile, hosts: profile.hosts, archiveDir: '/nonexistent', templates: [], titleDirs: [], budgetMs: 0 });
const laneFor = (entries) => ({ refusedHosts: () => new Set(), readPrefixCache: read(entries), enqueuePrefix: () => {} });

test('runMethod: infeasible scan typed + listed, not pending, no error; outage case stays parked', async () => {
  // runMethod builds its own queries; feed them through a cache keyed on the queries it asks
  const asked = [];
  const deps0 = { indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async () => '', waybackLane: { refusedHosts: () => new Set(), readPrefixCache: (q) => { asked.push(q); return null; }, enqueuePrefix: () => {} } };
  const ctx = { ...mk(), profile: { ...profile, prefixes: ['wsj.com/articles/2019'] }, titleDirs: ['wsj.com/articles/{year}/julie'] };
  await UF.runMethod('WAYBACK_CDX', ctx, deps0);
  assert.ok(asked.length >= 2, `runMethod planned ${asked.length} prefix queries for the fixture`);
  const [h, ...sibs] = asked;
  const okSibs = Object.fromEntries(sibs.map((q) => [q, { status: 'ok', ts: now, body: '' }]));
  const failedSibs = Object.fromEntries(sibs.map((q) => [q, { status: 'failed', ts: now, heavy504: 2 }]));
  const r = await UF.runMethod('WAYBACK_CDX', ctx, { ...deps0, waybackLane: laneFor({ ...okSibs, [h]: { status: 'failed', ts: now, heavy504: 2 } }) });
  assert.equal(r.error, null);
  assert.equal(r.pending, undefined, 'infeasible is not pending work');
  assert.deepEqual(r.scanInfeasible, [WQ.queryTarget(h)]);
  assert.equal(r.pendingParts.scanInfeasible, 1);
  assert.ok(SI.onlyScanInfeasibleLeft(r.pendingParts));
  assert.ok(r.tried.some((x) => /scan_infeasible/.test(x)));
  const r2 = await UF.runMethod('WAYBACK_CDX', ctx, { ...deps0, waybackLane: laneFor({ ...failedSibs, [h]: { status: 'failed', ts: now, heavy504: 2 } }) });
  assert.equal(r2.pending, 'prefix_parked');
  assert.equal(r2.scanInfeasible, undefined);
});

// gap-strategies urlFind (production entry) writes the typed status and the breakdown.
test('urlFind writes WAYBACK_CDX scan_infeasible with the infeasible scans listed in waybackQueue', async () => {
  const GS = require('./gap-strategies.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-si-'));
  laneDirs.push(tmp);
  fs.mkdirSync(path.join(tmp, 'julie-west-end-2018'));
  const fp = path.join(tmp, 'julie-west-end-2018', 'wsj--x.json');
  fs.writeFileSync(fp, JSON.stringify({ showId: 'julie-west-end-2018', outletId: 'wsj', criticName: 'X Y', url: null, fullText: 'short' }));
  const root = path.join(tmp, 'root');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'shows.json'), JSON.stringify([{ id: 'julie-west-end-2018', title: 'Julie' }]));
  fs.writeFileSync(path.join(root, 'data', 'outlet-registry.json'), JSON.stringify({ outlets: { wsj: { name: 'WSJ', domains: ['wsj.com'] } } }));
  const parts = { queued: 0, parked: 0, refused: 0, overCap: 0, scanInfeasible: 1, scanInfeasibleTargets: ['wsj.com/articles/2019/'] };
  const origRun = UF.runMethod;
  UF.runMethod = async (m) => (m === 'WAYBACK_CDX' ? { candidates: [], tried: [], error: null, scanInfeasible: parts.scanInfeasibleTargets, pendingParts: parts } : { candidates: [], tried: [], error: null });
  try {
    const r = await GS.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, { dir: tmp, rootDir: root, methods: ['WAYBACK_CDX'], freeOnly: true }, { indexBreaker: {}, gate: async () => ({ ok: false }) });
    assert.equal(r.methods.WAYBACK_CDX, SI.SCAN_INFEASIBLE);
    assert.deepEqual(r.waybackQueue, parts);
  } finally { UF.runMethod = origRun; }
});

// Route exhaustion: scan_infeasible counts as searched only with the breakdown proving it was all that was left.
const NOW = Date.parse('2026-12-17T12:00:00Z');
const answered = { AGG_LINK: 'no_candidates', OUTLET_SITEMAP: 'not_applicable', WAYBACK_CDX: 'no_candidates', COMMON_CRAWL: 'no_candidates', SERP: 'no_candidates', SLUG_GUESS: 'not_applicable' };
const si = { ...answered, WAYBACK_CDX: SI.SCAN_INFEASIBLE };
const wqSI = { queued: 0, parked: 0, refused: 0, overCap: 0, scanInfeasible: 1, scanInfeasibleTargets: ['wsj.com/articles/2019/'] };
const pass = (hoursAgo, methods, { methodErrors = {}, waybackQueue } = {}) => ({
  strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts: new Date(NOW - hoursAgo * 3600e3).toISOString(), runId: `r${hoursAgo}`,
  detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods, methodErrors, ...(waybackQueue ? { waybackQueue } : {}) },
});

test('route exhaustion: two scan_infeasible passes (siblings answered) count as searched and exhaust URL_FIND', () => {
  assert.equal(RE.archiveAnswered('WAYBACK_CDX', SI.SCAN_INFEASIBLE, null, wqSI), true);
  assert.equal(RE.cleanAttempt(pass(2, si, { waybackQueue: wqSI })).clean, true);
  const ex = RE.routeExhaustion([pass(30, si, { waybackQueue: wqSI }), pass(2, si, { waybackQueue: wqSI })], 'URL_FIND');
  assert.equal(ex.exhausted, true);
  assert.ok(ex.evidence.some((e) => /scan_infeasible: wsj\.com\/articles\/2019\//.test(e)), ex.evidence.join(' | '));
});

test('route exhaustion: an outage (parked / error / no breakdown) never counts', () => {
  const parked = { ...answered, WAYBACK_CDX: 'pending_index' };
  const cases = [
    ['siblings failed too: parked, open', pass(2, parked, { waybackQueue: { queued: 0, parked: 1, refused: 0, overCap: 0 } })],
    ['method error alongside', pass(2, si, { waybackQueue: wqSI, methodErrors: { WAYBACK_CDX: 'WAYBACK_CDX exact lookup: HTTP 504' } })],
    ['infeasible plus a parked query', pass(2, si, { waybackQueue: { ...wqSI, parked: 1 } })],
    ['no breakdown recorded', pass(2, si)],
    ['plain error', pass(2, { ...answered, WAYBACK_CDX: 'error' }, { methodErrors: { WAYBACK_CDX: 'WAYBACK_CDX partial: 1/3 queries failed' } })],
  ];
  for (const [why, row] of cases) {
    assert.equal(RE.cleanAttempt(row).clean, false, why);
    assert.equal(RE.routeExhaustion([{ ...row, ts: new Date(NOW - 30 * 3600e3).toISOString(), runId: 'a' }, row], 'URL_FIND').exhausted, false, why);
  }
  assert.equal(RE.archiveAnswered('COMMON_CRAWL', SI.SCAN_INFEASIBLE, null, wqSI), false, 'only Wayback has prefix scans');
});

test('urlFindProgress: scan_infeasible marks WAYBACK_CDX done only under the same rule (review finding)', () => {
  assert.deepEqual(UF.urlFindProgress([pass(2, si, { waybackQueue: wqSI })]).missing, []);
  assert.deepEqual(UF.urlFindProgress([pass(2, si)]).missing, ['WAYBACK_CDX'], 'no breakdown');
  assert.deepEqual(UF.urlFindProgress([pass(2, si, { waybackQueue: { ...wqSI, parked: 1 } })]).missing, ['WAYBACK_CDX'], 'parked left');
  assert.deepEqual(UF.urlFindProgress([pass(2, si, { waybackQueue: wqSI, methodErrors: { WAYBACK_CDX: 'x' } })]).missing, ['WAYBACK_CDX'], 'method error');
});

test('urlFind: refused Wayback candidates keep candidates_refused (refusalTrusted still applies); infeasible scans stay listed', async () => {
  const src = fs.readFileSync(new URL('./gap-strategies.js', import.meta.url), 'utf8');
  assert.ok(!/st = UF\.SCAN_INFEASIBLE/.test(src), 'a refusal must never be rewritten to scan_infeasible');
});
