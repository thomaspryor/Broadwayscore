// BRO-8646: the write-time rule against replacing a stored review with a
// shorter text that drops its prose. Shapes taken from the 2026-12-01 scan of
// the review-texts history (Vulture lede-only re-fetch, chrome-stripped clean
// extraction, doubled body, deliberate trims).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// No live data: the chokepoint tests run against an empty shows fixture.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const G = require('./review-text-downgrade-guard.js');

const VOCAB = ['production', 'staging', 'actors', 'director', 'evening', 'score', 'lyrics', 'tension', 'humour', 'design', 'lighting', 'audience', 'ending', 'grief', 'family', 'memory', 'rhythm', 'ensemble', 'portrait', 'conflict', 'scene', 'dialogue', 'silence', 'chorus'];
let seed = 7;
const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
const word = () => VOCAB[Math.floor(rnd() * VOCAB.length)];
/** n sentences of running review prose, each distinct. */
function prose(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const w = Array.from({ length: 14 }, word);
    out.push(`The ${w[0]} gives the ${w[1]} a sense of ${w[2]} and ${w[3]} while the ${w[4]} keeps finding ${w[5]} in ${w[6]}, ${w[7]} and ${w[8]} through the ${w[9]} of the ${w[10]}.`);
  }
  return out.join(' ');
}
const CHROME_HEAD = 'Share on Facebook Share to X Share to LinkedIn Copy link More ways to share Email WhatsApp Subscribe to our newsletter for the latest theatre news and offers. Sign up now.\n\n';
const CHROME_TAIL = '\n\nWe and our partners use cookies to store and access personal data on your device for advertising purposes. Manage preferences. All rights reserved. Things you buy through our links may earn us a commission.';

const REVIEW_URL = 'https://www.example.com/theater/review-some-show.html';
const record = (fullText, extra = {}) => ({ url: REVIEW_URL, fullText, contentTier: 'complete', fetchMethod: 'playwright', ...extra });

test('a lede-only re-fetch of a long review is refused (Vulture 15037 -> 2005 shape)', () => {
  const body = prose(60);
  const lede = body.slice(0, 1500);
  const v = G.textDowngrade(record(body), record(lede));
  assert.equal(v.block, true);
  assert.match(v.reason, /BRO-8646/);
});

test('a cleaner extraction that drops only page chrome is allowed', () => {
  const body = prose(10);
  const v = G.textDowngrade(record(CHROME_HEAD + body + CHROME_TAIL + CHROME_TAIL + CHROME_TAIL), record(body));
  assert.equal(v.block, false);
});

test('a doubled body cut to one copy is allowed (cats northjersey shape)', () => {
  const body = prose(12);
  assert.equal(G.textDowngrade(record(body + '\n\n' + body), record(body)).block, false);
});

test('small shrinks and short stored texts are not this guard\'s business', () => {
  const body = prose(30);
  assert.equal(G.textDowngrade(record(body), record(body.slice(0, Math.ceil(body.length * 0.8)))).block, false);
  const short = prose(5).slice(0, 900);
  assert.equal(G.textDowngrade(record(short), record(short.slice(0, 200))).block, false);
});

test('allowed: different url, stored text judged wrong, explicit reason, tier upgrade', () => {
  const body = prose(40);
  const lede = body.slice(0, 1200);
  assert.equal(G.textDowngrade(record(body), { ...record(lede), url: 'https://other.example.org/another-article' }).block, false);
  assert.equal(G.textDowngrade(record(body, { needsRefetch: true }), record(lede)).block, false);
  assert.equal(G.textDowngrade(record(body, { contentTier: 'invalid' }), record(lede)).block, false);
  assert.equal(G.textDowngrade(record(body, { contentVerification: { wrongArticle: true } }), record(lede)).block, false);
  assert.equal(G.textDowngrade(record(body), record(lede), { reason: 'forced refetch' }).block, false);
  assert.equal(G.textDowngrade(record(body, { contentTier: 'truncated' }), record(body.slice(0, Math.floor(body.length * 0.5)), { contentTier: 'complete' })).block, false);
});

test('a write that sets or changes a trim marker is a deliberate cut', () => {
  const body = prose(40);
  const section = body.slice(0, 1500);
  assert.equal(G.textDowngrade(record(body), record(section, { multiShowSectionIsolatedAt: '2026-11-19T23:19:07Z' })).block, false);
  assert.equal(G.textDowngrade(record(body, { multiShowSplitParent: true }), record(section, { multiShowSplitParent: true, multiShowSplitSectionHash: 'a37f' })).block, false);
  assert.equal(G.textDowngrade(record(body), record(section, { pageBleedRepair: { previousLength: body.length } })).block, false);
  // An old marker carried along unchanged is not permission.
  assert.equal(G.textDowngrade(record(body, { multiShowSplitParent: true }), record(section, { multiShowSplitParent: true })).block, true);
  // A regrown split parent cut back to its recorded section length (BRO-8292 re-trim).
  assert.equal(G.textDowngrade(record(body, { multiShowSplitParent: true }), record(section, { multiShowSplitParent: true, multiShowSplitTextLength: section.length })).block, false);
});

test('gap-recovered texts keep the stricter recoveredTextDowngrade rule (BRO-8632)', () => {
  const body = prose(30);
  const v = G.textDowngrade(record(body, { fetchMethod: 'wayback-recovery' }), record(body.slice(0, Math.floor(body.length * 0.8))));
  assert.equal(v.block, true);
  assert.match(v.reason, /BRO-8632/);
});

test('applyTextDowngradeGuard puts the stored text back and strips the transient reason', () => {
  const body = prose(40);
  const existing = record(body, { textWordCount: 900, contentTierReason: 'Full review text' });
  const incoming = record(body.slice(0, 1200), { textWordCount: 200, contentTier: 'truncated', incompleteReason: 'partial_text', assignedScore: 70 });
  const v = G.applyTextDowngradeGuard(existing, incoming);
  assert.equal(v.block, true);
  assert.equal(incoming.fullText, body);
  assert.equal(incoming.contentTier, 'complete');
  assert.equal(incoming.textWordCount, 900);
  assert.equal('incompleteReason' in incoming, false);
  assert.equal(incoming.assignedScore, 70); // non-text fields still go through

  const named = record(body.slice(0, 1200), { _allowTextShrink: 'approved fix: trim to own section' });
  assert.equal(G.applyTextDowngradeGuard(existing, named).block, false);
  assert.equal('_allowTextShrink' in named, false);
  assert.equal(named.fullTextShrunk.reason, 'approved fix: trim to own section');
});

const { makeTmpDir } = require('./tmpdir-for-tests.js');
function tmpShowDir(t, tag) {
  return path.join(makeTmpDir(t, `bro8646-${tag}-`), 'some-show-2026');
}

test('safeWriteReview (the shared chokepoint) keeps the stored review against a teaser write', (t) => {
  const { safeWriteReview } = require('./review-write-guard.js');
  const dir = tmpShowDir(t, 'safe');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'example--jane-critic.json');
  const body = prose(40);
  fs.writeFileSync(file, JSON.stringify({ showId: 'some-show-2026', outletId: 'example', outlet: 'Example', criticName: 'Jane Critic', ...record(body) }, null, 2));
  const r = safeWriteReview(file, { showId: 'some-show-2026', outletId: 'example', outlet: 'Example', criticName: 'Jane Critic', ...record(body.slice(0, 1100)), textFetchedAt: '2026-12-01T00:00:00Z', publishDate: '2026-11-30' });
  assert.equal(r.wrote, true);
  assert.match(r.textDowngradeRefused, /BRO-8646/);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.fullText, body);
  assert.equal(disk.publishDate, '2026-11-30');

  const r2 = safeWriteReview(file, { ...disk, fullText: body.slice(0, 1100) }, { allowTextShrink: 'owner-approved trim' });
  assert.equal(r2.textDowngradeRefused, undefined);
  const disk2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk2.fullText, body.slice(0, 1100));
  assert.equal(disk2.fullTextShrunk.reason, 'owner-approved trim');
  assert.equal('_allowTextShrink' in disk2, false);
});

test('persistReviewSnapshot (the collector write path) applies the same rule', (t) => {
  const { readReviewForUpdate, persistReviewSnapshot } = require('./persist-review-snapshot.js');
  const dir = tmpShowDir(t, 'persist');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'example--jane-critic.json');
  const body = prose(40);
  fs.writeFileSync(file, JSON.stringify({ showId: 'some-show-2026', ...record(body) }, null, 2));
  const data = readReviewForUpdate(file);
  data.fullText = body.slice(0, 1100);
  data.contentTier = 'truncated';
  data.textFetchedAt = '2026-12-01T00:00:00Z';
  const res = persistReviewSnapshot({ filePath: file, data }, () => {});
  assert.match(res.textDowngradeRefused, /BRO-8646/);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.fullText, body);
  assert.equal(disk.contentTier, 'complete');

  const forced = readReviewForUpdate(file);
  forced.fullText = body.slice(0, 1100);
  forced._allowTextShrink = 'forced refetch';
  persistReviewSnapshot({ filePath: file, data: forced }, () => {});
  const disk2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk2.fullText, body.slice(0, 1100));
  assert.equal('_allowTextShrink' in disk2, false);
});

test('the scorer never stores its chrome-stripped selection (BRO-8646 cause 3)', () => {
  const src = fs.readFileSync(new URL('../llm-scoring/index.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /if \(strippedSelection\) reviewFile\.fullText = strippedSelection;/);
  assert.match(src, /__preTrimFullText = reviewFile\.fullText;\s*\n\s*reviewFile\.fullText = strippedSelection;/);
});

test('ship-check: a missing stored url is the same record, not "url changed"', () => {
  const body = prose(40);
  assert.equal(G.textDowngrade({ ...record(body), url: null }, record(body.slice(0, 1200))).block, true);
});

test('ship-check: a "complete" teaser cannot authorise itself over a recovered or much longer text', () => {
  const body = prose(40);
  assert.equal(G.textDowngrade(record(body, { contentTier: 'truncated', fetchMethod: 'wayback-recovery' }), record(body.slice(0, 1200), { contentTier: 'complete' })).block, true);
  assert.equal(G.textDowngrade(record(body, { contentTier: 'truncated' }), record(body.slice(0, Math.floor(body.length * 0.2)), { contentTier: 'complete' })).block, true);
});

test('ship-check: a refused write keeps the stored text\'s own verification', () => {
  const body = prose(40);
  const existing = record(body, { contentVerification: { isValid: true, truncated: false } });
  const incoming = record(body.slice(0, 1200), { contentVerification: { isValid: true, truncated: true } });
  assert.equal(G.applyTextDowngradeGuard(existing, incoming).block, true);
  assert.deepEqual(incoming.contentVerification, { isValid: true, truncated: false });
});
