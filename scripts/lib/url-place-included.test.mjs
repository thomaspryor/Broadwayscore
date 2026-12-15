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
const { classifyUrlPlaceFile, collectUrlPlaceHits, unjudged, contradicted, selectUrlPlaceUnjudged, urlPlaceMayStoreExclusion, loadAcks, ACK_FILE, buildUrlPlaceHeld, urlPlaceHeldIsCurrent, shouldStampUrlPlaceHeld } = require('./url-place-included.js');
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
  assert.equal(classifyUrlPlaceFile(held, SHOW).state, 'held');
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

// BRO-9323 root cause: new ingests sat "unjudged" until the weekly drain while the audit alerted daily.
test('BRO-9323: a fresh ingest is pending (queued, not alerted) for 48h; no stamp means no grace; short text needs a look', () => {
  const { pending, URL_PLACE_GRACE_MS, ingestedAtMs } = require('./url-place-included.js');
  const now = Date.parse('2026-12-15T02:15:00Z');
  const fresh = { ...base, firstSeenAt: '2026-12-14T14:44:03Z' };
  assert.equal(classifyUrlPlaceFile(fresh, SHOW, now).state, 'pending');
  assert.equal(classifyUrlPlaceFile(fresh, SHOW, now + URL_PLACE_GRACE_MS).state, 'unjudged', 'past the window it alerts');
  assert.equal(classifyUrlPlaceFile({ ...base, addedAt: '2026-12-01T00:00:00Z', textFetchedAt: '2026-12-14T20:00:00Z' }, SHOW, now).state, 'unjudged', 'a re-fetch does not restart the window: earliest stamp wins');
  assert.equal(classifyUrlPlaceFile({ ...base, textFetchedAt: '2026-12-14T20:00:00Z' }, SHOW, now).state, 'pending');
  assert.equal(ingestedAtMs({ addedAt: 'garbage' }), null);
  assert.equal(classifyUrlPlaceFile(base, SHOW, now).state, 'unjudged', 'no stamp, no grace');
  assert.equal(classifyUrlPlaceFile({ ...fresh, fullText: 'short' }, SHOW, now).state, 'pending', 'a fresh short-text ingest gets the grace too');
  assert.equal(classifyUrlPlaceFile({ ...fresh, fullText: 'short' }, SHOW, now + URL_PLACE_GRACE_MS).state, 'untextable');
  assert.equal(classifyUrlPlaceFile({ ...base, fullText: undefined }, SHOW, now).state, 'untextable');
  const hits = [{ state: 'pending', acked: false }, { state: 'untextable', acked: false }];
  assert.equal(unjudged(hits).length, 0, 'neither files the unjudged card');
  assert.equal(pending(hits).length, 1);
  assert.equal(contradicted(hits).length, 1, 'untextable surfaces as needs-a-look (the drain skips it forever)');
});

test('BRO-9323: the drain queue includes pending rows and excludes untextable ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'urlplace-q-'));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, SHOW.id));
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(dir, SHOW.id, 'p--new.json'), JSON.stringify({ ...base, firstSeenAt: nowIso }));
  fs.writeFileSync(path.join(dir, SHOW.id, 's--short.json'), JSON.stringify({ ...base, url: URL_BRUM + 's/', fullText: 'tiny' }));
  const reviews = [URL_BRUM, URL_BRUM + 's/'].map((url) => ({ showId: SHOW.id, url }));
  assert.deepEqual(selectUrlPlaceUnjudged({ reviews, shows: [SHOW], reviewTextsDir: dir }), [{ showId: SHOW.id, file: 'p--new.json' }]);
});

test('BRO-9323: the min-text constant matches the drain\'s [NO TEXT] skip', () => {
  const { URL_PLACE_MIN_TEXT } = require('./url-place-included.js');
  const src = fs.readFileSync(new URL('../reverify-stale-cv-promoted.js', import.meta.url), 'utf8');
  assert.match(src, new RegExp(`fullText\\.length < ${URL_PLACE_MIN_TEXT}\\)`));
});

test('BRO-9323 cousin: a held LLM non-review / wrong-article verdict is stamped; a heuristic one retries', () => {
  assert.equal(shouldStampUrlPlaceHeld({ data: base, result: { isValid: false, wrongArticle: true, wrongProduction: false, verifiedBy: 'llm:claude' } }), true);
  assert.equal(shouldStampUrlPlaceHeld({ data: base, result: { isValid: false, wrongProduction: false, verifiedBy: 'heuristic' } }), false);
  assert.equal(shouldStampUrlPlaceHeld({ data: base, result: { isValid: true, wrongProduction: false, verifiedBy: 'llm:claude' } }), false, 'a clean verdict is stored, not held');
});
