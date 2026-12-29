// BRO-8449 (a)(b): included reviews whose url names another place. require()s the real
// selector, alert builder and the reverify flag's selector; fixtures are synthetic (no review text).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const { classifyUrlPlaceFile, collectUrlPlaceHits, unjudged, contradicted, selectUrlPlaceUnjudged, urlPlaceMayStoreExclusion, loadAcks, ACK_FILE, buildUrlPlaceHeld, urlPlaceHeldIsCurrent, shouldStampUrlPlaceHeld, needsUrlPlaceVote, VOTE_HOURS } = require('./url-place-included.js');
const { decideUrlPlaceAlerts, UNJUDGED_KEY, CONTRADICTED_KEY } = require('./url-place-included-alert.js');

const SHOW = { id: 'peter-pan-off-west-end-2026', title: 'Peter Pan', category: 'off-west-end', venue: 'Polka Theatre', previewsStartDate: '2026-11-14', openingDate: '2026-11-14' };
const URL_BRUM = 'https://www.thereviewshub.com/peter-pan-birmingham-rep/';
const base = { url: URL_BRUM, outletId: 'thereviewshub', publishDate: '2026-11-25', fullText: 'x'.repeat(300) };

test('classify: no verdict and a stale verdict are unjudged; fresh right-production is contradicted; fresh wrong is flagged', () => {
  assert.deepEqual(classifyUrlPlaceFile(base, SHOW), { place: 'birmingham-rep', state: 'unjudged' });
  const stale = { ...base, textFetchedAt: '2026-11-27T10:00:00Z', contentVerification: { wrongProduction: false, verifiedAt: '2026-11-26T10:00:00Z' } };
  assert.equal(classifyUrlPlaceFile(stale, SHOW).state, 'unjudged');
  const right = { ...base, contentVerification: { wrongProduction: false, verifiedAt: '2026-11-26T10:00:00Z' } };
  assert.equal(classifyUrlPlaceFile(right, SHOW).state, 'contradicted');
  const wrong = { ...base, contentVerification: { wrongProduction: true, verifiedAt: '2026-11-26T10:00:00Z' } };
  assert.equal(classifyUrlPlaceFile(wrong, SHOW).state, 'flagged');
  assert.equal(classifyUrlPlaceFile({ ...base, wrongProduction: true }, SHOW).state, 'flagged');
});

test('classify: a url naming the venue or home market, a show with no home market, or no url is not a hit', () => {
  assert.equal(classifyUrlPlaceFile({ ...base, url: 'https://x.com/peter-pan-polka-theatre-review/' }, SHOW), null);
  assert.equal(classifyUrlPlaceFile({ ...base, url: undefined }, SHOW), null);
  assert.equal(classifyUrlPlaceFile(base, { ...SHOW, category: 'tour' }), null);
});

const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'urlplace-'));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, SHOW.id));
  const w = (f, o) => fs.writeFileSync(path.join(dir, SHOW.id, f), JSON.stringify(o));
  w('a--one.json', base);
  w('b--two.json', { ...base, url: URL_BRUM + '2/', contentVerification: { wrongProduction: false, verifiedAt: '2026-11-26T10:00:00Z' } });
  w('c--three.json', { ...base, url: 'https://x.com/peter-pan-polka-theatre-review/' });
  w('d--four.json', { ...base, url: URL_BRUM + '4/' }); // not in reviews.json: excluded, never a hit
  const reviews = [URL_BRUM, URL_BRUM + '2/', 'https://x.com/peter-pan-polka-theatre-review/'].map((url) => ({ showId: SHOW.id, url }));
  return { dir, reviews };
}

test('collect: joins included reviews to files; acks remove a hit from both lists; unjudged feeds the reverify queue', () => {
  const { dir, reviews } = fixture();
  const hits = collectUrlPlaceHits({ reviews, shows: [SHOW], reviewTextsDir: dir });
  assert.deepEqual(hits.map((h) => `${h.file}:${h.state}`).sort(), ['a--one.json:unjudged', 'b--two.json:contradicted']);
  assert.deepEqual(selectUrlPlaceUnjudged({ reviews, shows: [SHOW], reviewTextsDir: dir }), [{ showId: SHOW.id, file: 'a--one.json' }]);
  const acked = collectUrlPlaceHits({ reviews, shows: [SHOW], reviewTextsDir: dir, acks: { [`${SHOW.id}/a--one.json`]: 'transfer', [`${SHOW.id}/b--two.json`]: 'roundup' } });
  assert.equal(unjudged(acked).length, 0);
  assert.equal(contradicted(acked).length, 0);
});

test('alert: rows route under their own keys; empty lists resolve; rows carry no text', () => {
  const { dir, reviews } = fixture();
  const hits = collectUrlPlaceHits({ reviews, shows: [SHOW], reviewTextsDir: dir });
  const d = decideUrlPlaceAlerts({ unjudged: unjudged(hits), contradicted: contradicted(hits) });
  assert.deepEqual(d.map((x) => [x.action, x.alert ? x.alert.conditionKey : x.conditionKey]), [['route', UNJUDGED_KEY], ['route', CONTRADICTED_KEY]]);
  assert.match(d[0].alert.description, /peter-pan-off-west-end-2026\/a--one\.json: url names birmingham rep/);
  assert.deepEqual(decideUrlPlaceAlerts({ unjudged: [], contradicted: [] }).map((x) => x.action), ['resolve', 'resolve']);
});

test('loadAcks reads the judged map and fails soft on a missing or broken file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acks-'));
  tmpDirs.push(dir);
  const good = path.join(dir, 'ok.json');
  fs.writeFileSync(good, JSON.stringify({ judged: { 'show-a/outlet--x.json': 'transfer, same production' } }));
  assert.deepEqual(loadAcks(good), { 'show-a/outlet--x.json': 'transfer, same production' });
  fs.writeFileSync(path.join(dir, 'bad.json'), '{not json');
  assert.deepEqual(loadAcks(path.join(dir, 'bad.json')), {});
  assert.deepEqual(loadAcks(path.join(dir, 'missing.json')), {});
  assert.ok(typeof ACK_FILE === 'string' && ACK_FILE.endsWith('url-place-judged.json'));
});

test('urlPlaceMayStoreExclusion: high-confidence wrongProduction stores even though isValid is false; others are held', () => {
  assert.equal(urlPlaceMayStoreExclusion({ isValid: false, wrongProduction: true, confidence: 'high' }), true);
  assert.equal(urlPlaceMayStoreExclusion({ isValid: false, wrongProduction: true, confidence: 'low' }), false);
  assert.equal(urlPlaceMayStoreExclusion({ isValid: false, wrongProduction: true, confidence: 'high', wrongArticle: true }), false);
  assert.equal(urlPlaceMayStoreExclusion({ isValid: false, wrongProduction: true, confidence: 'high', isFilmTv: true }), false);
  assert.equal(urlPlaceMayStoreExclusion({ isValid: true, wrongProduction: false, confidence: 'high' }), false);
  assert.equal(urlPlaceMayStoreExclusion(null), false);
});

// BRO-8461 (1): an ack binds to the url it judged.
test('ack: a re-scraped different article under the same file is unjudged again; same url or legacy ack stays acked', () => {
  const { dir, reviews } = fixture();
  const k = `${SHOW.id}/a--one.json`;
  const same = collectUrlPlaceHits({ reviews, shows: [SHOW], reviewTextsDir: dir, acks: { [k]: { why: 'transfer', url: URL_BRUM } } });
  assert.equal(same.find((h) => h.file === 'a--one.json').acked, true);
  const changed = collectUrlPlaceHits({ reviews, shows: [SHOW], reviewTextsDir: dir, acks: { [k]: { why: 'transfer', url: 'https://old.example/other-article/' } } });
  const h = changed.find((x) => x.file === 'a--one.json');
  assert.equal(h.acked, false);
  assert.equal(h.ackStale, true);
  assert.deepEqual(unjudged(changed).map((x) => x.file), ['a--one.json']);
  assert.deepEqual(selectUrlPlaceUnjudged({ reviews, shows: [SHOW], reviewTextsDir: dir, acks: { [k]: { why: 'x', url: 'https://old.example/z/' } } }), [{ showId: SHOW.id, file: 'a--one.json' }]);
  const legacy = collectUrlPlaceHits({ reviews, shows: [SHOW], reviewTextsDir: dir, acks: { [k]: 'legacy string ack' } });
  assert.equal(legacy.find((x) => x.file === 'a--one.json').acked, true);
});

test('ackStatus: none / acked / stale', () => {
  const { ackStatus } = require('./url-place-included.js');
  assert.equal(ackStatus({}, 'k', 'u'), 'none');
  assert.equal(ackStatus({ k: 'why' }, 'k', 'u'), 'acked');
  assert.equal(ackStatus({ k: { why: 'w', url: 'u' } }, 'k', 'u'), 'acked');
  assert.equal(ackStatus({ k: { why: 'w', url: 'v' } }, 'k', 'u'), 'stale');
});

// BRO-8461 (2): --strict fails on contradicted rows too (real script, fixture-free: run as a child on a synthetic root is not possible, so check the exit expression via the source it ships).
test('audit --strict exits 1 on contradicted rows, not only unjudged', () => {
  const src = fs.readFileSync(new URL('../audit-url-place-included.js', import.meta.url), 'utf8');
  const m = src.match(/process\.exitCode = (.*);/);
  const exitCode = (out) => new Function('argv', 'out', `return ${m[1]};`)(['--strict'], out);
  assert.equal(exitCode({ unjudged: [], contradicted: [{}] }), 1);
  assert.equal(exitCode({ unjudged: [{}], contradicted: [] }), 1);
  assert.equal(exitCode({ unjudged: [], contradicted: [] }), 0);
});


// BRO-9323 class guard: a verdict the drain holds must leave a terminal marker, or the row stays
// "unjudged" and the daily audit re-files the card after every weekly drain (3 cards in 30 days).
test('BRO-9323: a held row is "held" (needs a look), not unjudged, until its url or text changes', () => {
  assert.equal(classifyUrlPlaceFile(base, SHOW).state, 'unjudged');
  const held = { ...base, urlPlaceHeld: buildUrlPlaceHeld(base, 'low confidence') };
  assert.equal(classifyUrlPlaceFile(held, SHOW, new Date(Date.parse(held.urlPlaceHeld.at) + 37 * 3600e3)).state, 'held', 'still unruled after the vote had 36 h');
  assert.equal(classifyUrlPlaceFile(held, SHOW, new Date(Date.parse(held.urlPlaceHeld.at) + 3600e3)).state, 'awaiting-vote');
  assert.equal(urlPlaceHeldIsCurrent(held), true);
  const hits = [{ state: 'held', acked: false }, { state: 'unjudged', acked: false }, { state: 'held', acked: true }];
  assert.equal(unjudged(hits).length, 1, 'held rows leave the re-verify queue / unjudged card');
  assert.equal(contradicted(hits).length, 1, 'held rows surface as needs-a-look');
  assert.equal(classifyUrlPlaceFile({ ...held, url: URL_BRUM + 'x' }, SHOW).state, 'unjudged', 'new url re-opens');
  assert.equal(classifyUrlPlaceFile({ ...held, fullText: 'y'.repeat(300) }, SHOW).state, 'unjudged', 'new text re-opens');
});

test('BRO-9323: stamp only a refused wrongProduction verdict on an unflagged row; hash covers the whole body; fails closed', () => {
  const low = { wrongProduction: true, confidence: 'low' };
  assert.equal(shouldStampUrlPlaceHeld({ data: base, result: low }), true);
  assert.equal(shouldStampUrlPlaceHeld({ data: base, result: { wrongProduction: true, confidence: 'high' } }), false, 'storable verdict is stored, not held');
  assert.equal(shouldStampUrlPlaceHeld({ data: { ...base, wrongShow: true }, result: low }), false, 'flagged rows get no marker');
  assert.equal(shouldStampUrlPlaceHeld({ data: base, result: { isValid: false, wrongProduction: false } }), false, 'error-shaped verdict retries');
  const long = { ...base, fullText: 'a'.repeat(3000) };
  const h = { ...long, urlPlaceHeld: buildUrlPlaceHeld(long, 'x') };
  assert.equal(urlPlaceHeldIsCurrent({ ...h, fullText: 'a'.repeat(2999) + 'b' }), false, 'change past char 2500 re-opens');
  assert.equal(urlPlaceHeldIsCurrent({ ...h, fullText: '' }), false);
  assert.equal(urlPlaceHeldIsCurrent({ ...h, urlPlaceHeld: { url: h.url } }), false);
});

test('BRO-9323: reverify --url-place hold path calls the stamp decision and checks the write (source guard)', () => {
  const src = fs.readFileSync(new URL('../reverify-stale-cv-promoted.js', import.meta.url), 'utf8');
  const hold = src.slice(src.indexOf('if (holdReason) {'), src.indexOf('if (!dryRun) {', src.indexOf('if (holdReason) {')));
  assert.match(hold, /shouldStampUrlPlaceHeld\(/);
  assert.match(hold, /buildUrlPlaceHeld\(/);
  assert.match(hold, /w\.wrote === false/);
});

// BRO-9323 class guard (cadence): ingest is daily, so a row judged only by a weekly drain is unjudged for days.
// Fresh rows are `pending` (grace, still drained), old rows are `unjudged`, and the daily cron must exist.
test('BRO-9323: row ingested <48h ago is pending (still drained), older is unjudged', async () => {
  const { withinGrace, GRACE_HOURS } = require('./url-place-included.js');
  const now = new Date('2026-12-16T12:00:00Z');
  const fresh = { ...base, addedAt: '2026-12-15T15:00:00Z' };
  const old = { ...base, addedAt: '2026-12-10T15:00:00Z', textFetchedAt: '2026-12-10T15:00:00Z' };
  assert.equal(GRACE_HOURS, 48);
  assert.equal(classifyUrlPlaceFile(fresh, SHOW, now).state, 'pending');
  assert.equal(classifyUrlPlaceFile(old, SHOW, now).state, 'unjudged');
  assert.equal(classifyUrlPlaceFile(base, SHOW, now).state, 'unjudged', 'no stamp, no grace');
  assert.equal(classifyUrlPlaceFile({ ...base, textFetchedAt: '2026-12-16T00:00:00Z' }, SHOW, now).state, 'unjudged', 're-fetch stamp alone gives no grace');
  const refetched = { ...base, addedAt: '2026-12-01T00:00:00Z', textFetchedAt: '2026-12-16T00:00:00Z' };
  assert.equal(classifyUrlPlaceFile(refetched, SHOW, now).state, 'unjudged', 're-fetch does not reset grace');
  assert.equal(withinGrace({ addedAt: '2026-12-20T00:00:00Z' }, now), false, 'future stamp gets no grace');
  const hits = [{ state: 'pending', acked: false }];
  assert.equal(unjudged(hits).length, 0, 'pending is not an audit failure');
});

test('BRO-9323: pending rows are queued for the drain', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upi-'));
  fs.mkdirSync(path.join(dir, SHOW.id));
  fs.writeFileSync(path.join(dir, SHOW.id, 'a--one.json'), JSON.stringify({ ...base, addedAt: new Date().toISOString() }));
  const reviews = [{ showId: SHOW.id, url: base.url }];
  assert.deepEqual(selectUrlPlaceUnjudged({ reviews, shows: [SHOW], reviewTextsDir: dir }), [{ showId: SHOW.id, file: 'a--one.json' }]);
  assert.equal(unjudged(collectUrlPlaceHits({ reviews, shows: [SHOW], reviewTextsDir: dir })).length, 0);
});

test('BRO-9323: a daily url-place-only drain is scheduled', () => {
  const y = fs.readFileSync(new URL('../../.github/workflows/reverify-cv-promoted-weekly.yml', import.meta.url), 'utf8');
  assert.match(y, /cron: '23 1 \* \* \*'/, 'daily cron');
  assert.match(y, /github\.event\.schedule/, 'weekly-only steps are skipped on the daily firing');
  assert.match(y, /--url-place --limit=100/);
  assert.match(y, /DAILY_URLPLACE_ONLY:\s*\$\{\{\s*github\.event\.schedule == '23 1 \* \* \*'/, 'gate keyed to the same cron string');
  assert.match(y, /if \[ "\$DAILY_URLPLACE_ONLY" != "true" \]; then/, 'weekly steps guarded');
});

test('BRO-9323: only-pending rows never resolve an open unjudged card', () => {
  const { decideUrlPlaceAlerts, UNJUDGED_KEY } = require('./url-place-included-alert.js');
  const keys = (o) => decideUrlPlaceAlerts(o).map((a) => a.conditionKey || a.key);
  const pendingOnly = decideUrlPlaceAlerts({ unjudged: [], contradicted: [], pending: 2 });
  assert.equal(pendingOnly.length, 1, 'unjudged decision withheld while rows are pending');
  assert.equal(decideUrlPlaceAlerts({ unjudged: [], contradicted: [], pending: 0 }).length, 2, 'clean resolves as before');
  assert.equal(decideUrlPlaceAlerts({ unjudged: [{ showId: 's', file: 'f', place: 'x-y' }], contradicted: [], pending: 2 }).length, 2);
  void keys; void UNJUDGED_KEY;
});

// BRO-9606: the Nottingham Playhouse Sweet Charity on the Donmar page. The content check approved it ("the venue is
// explicitly named as Donmar Warehouse"; it is not), so it was "contradicted" and nothing ever ruled on it.
test('a contradicted url place goes to the model vote, is a finding only after VOTE_HOURS, and is done once ruled on', () => {
  const S = require('./live-wrong-production-settlement.js');
  const at = Date.parse('2026-12-29T06:37:00Z');
  const approved = { ...base, contentVerification: { wrongProduction: false, confidence: 'high', verifiedAt: new Date(at).toISOString() } };
  const early = new Date(at + 3600e3), late = new Date(at + (VOTE_HOURS + 1) * 3600e3);
  assert.equal(classifyUrlPlaceFile(approved, SHOW, early).state, 'awaiting-vote');
  assert.equal(classifyUrlPlaceFile(approved, SHOW, late).state, 'contradicted');
  for (const now of [early, late]) assert.equal(needsUrlPlaceVote(approved, SHOW, {}, 'k', now), 'birmingham-rep');
  assert.equal(needsUrlPlaceVote(approved, SHOW, { k: { why: 'transfer', url: base.url } }, 'k', late), null, 'a reviewer already ruled');
  assert.equal(needsUrlPlaceVote(base, SHOW, {}, 'k', late), null, 'never checked: the re-verify queue owns it');
  const ruled = { ...approved, [S.STAMP]: { by: S.SETTLER, boundTo: S.binding(approved), verdict: 'review', votes: { review: 2 } } };
  assert.equal(classifyUrlPlaceFile(ruled, SHOW, late).state, 'settled');
  assert.equal(classifyUrlPlaceFile({ ...ruled, fullText: 'z'.repeat(300) }, SHOW, late).state, 'contradicted', 'new text re-opens it');
  assert.deepEqual(decideUrlPlaceAlerts({ unjudged: [], contradicted: [], awaitingVote: 1 }).map((x) => x.conditionKey), [UNJUDGED_KEY], 'waiting neither files nor clears the card');
});

test('the settler picks the row up and asks the vote to compare the people', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'url-place-vote-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = path.join(dir, 'review-texts', SHOW.id);
  fs.mkdirSync(rt, { recursive: true });
  const d = { ...base, showId: SHOW.id, outlet: 'The Reviews Hub', criticName: 'A Critic', assignedScore: 70, contentTier: 'complete', isFullReview: true, fullText: 'A lively staging with a fine cast and a clear verdict. '.repeat(40), contentVerification: { isValid: true, wrongProduction: false, confidence: 'high', reviewedVenue: 'Polka Theatre', verifiedAt: '2026-12-01T00:00:00Z' } };
  fs.writeFileSync(path.join(rt, 'thereviewshub--a-critic.json'), JSON.stringify(d));
  const showsPath = path.join(dir, 'shows.json');
  fs.writeFileSync(showsPath, JSON.stringify({ shows: [SHOW] }));
  const { collectRows } = require('../settle-live-wrong-production.js');
  const { rows } = collectRows({ reviewDir: path.join(dir, 'review-texts'), showsPath, now: Date.parse('2026-12-10T00:00:00Z') });
  assert.deepEqual(rows.map((r) => r.urlPlace), ['birmingham rep']);
  const S = require('./live-wrong-production-settlement.js');
  const directed = { ...SHOW, creativeTeam: [{ name: 'Pat Example', role: 'Director' }] };
  // the content check naming the other house too must not drop the row back to the weaker note
  const prompt = S.buildPrompt(directed, d, [], S.promptContext({ ...rows[0], venueInText: 'Birmingham Rep' }, () => 'x'));
  assert.match(prompt, /directed by Pat Example/);
  const plan = S.planRow(d, { tally: { outcome: 'decided', verdict: 'other_production', counts: { other_production: 2 }, answered: 2 }, urlPlace: rows[0].urlPlace });
  assert.match(plan.edits.wrongProductionReason, /birmingham rep/, 'names the place in the url, not our own venue');
  const touring = { ...SHOW, tourLegs: [{ venue: 'Birmingham Rep', startDate: '2026-11-20', endDate: '2026-11-28' }] };
  assert.equal(needsUrlPlaceVote(d, touring, {}, 'k', new Date('2026-12-10T00:00:00Z')), null, 'a leg the page declares is this production');
  assert.match(prompt, /birmingham rep[\s\S]*compare the people[\s\S]*Answer with one verdict:/);
});
