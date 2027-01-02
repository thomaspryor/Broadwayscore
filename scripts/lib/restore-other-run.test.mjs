// BRO-10536: a restored review must not bring another run's date or quote back with it. Real executor, real write
// guard, a self-contained corpus; never live data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { otherRunOfDate, isRestoreEdit } = require('./restore-other-run');
const { executeReviewFieldEditIn } = require('./review-field-edit');
const { preflight } = require('./preflight-review-fix-plan');
const { safeWriteReview, _setShowsCacheForTest } = require('./review-write-guard');

const { foreignExcerptsInWrite, scanStoredQuotes } = require('./excerpt-other-run');
const { urlCanonicallyChanged } = require('./url-change-invariant');
const { holdsBodyForSameArticle } = require('./review-normalization');

const title = 'Fixture Enemy';
const show2012 = { id: 'fixture-enemy-2012', title, category: 'broadway', market: 'broadway', status: 'closed', venue: 'Samuel J. Friedman Theatre', previewsStartDate: '2012-09-04', openingDate: '2012-09-27', closingDate: '2012-11-18' };
const show2024 = { id: 'fixture-enemy-2024', title, category: 'broadway', market: 'broadway', status: 'closed', venue: 'Circle in the Square Theatre', previewsStartDate: '2024-02-27', openingDate: '2024-03-18', closingDate: '2024-06-23' };
const shows = [show2012, show2024];
const quote = 'I greatly appreciated how this production trusts that we are smart enough to follow the argument.';
const own = 'The doctor of the title finds that the town baths are poisoned, and Boyd Gaines plays him with a stubborn charm that slowly curdles into contempt for his neighbours.';
const rel = 'fixture-enemy-2012/theatermania--david-gordon.json';
const hidden = {
  showId: show2012.id, outletId: 'theatermania', outlet: 'TheaterMania', criticName: 'David Gordon',
  url: 'https://www.theatermania.com/news/fixture-enemy_62887/', fullText: own,
  publishDate: 'March 18th, 2024', showScoreExcerpt: quote, wrongProduction: true,
};
const stamp = { fixId: 'fixture-plan', at: '2027-01-01T00:00:00Z' };
const marker = { type: 'review-field-edit', file: rel, field: 'wrongProductionManualClear', oldValue: null, newValue: true };
const clear = { type: 'review-field-edit', file: rel, field: 'wrongProduction', oldValue: true, newValue: false };
const undate = { type: 'review-field-edit', file: rel, field: 'publishDate', oldValue: hidden.publishDate, newValue: null };
const unquote = { type: 'review-field-edit', file: rel, field: 'showScoreExcerpt', oldValue: quote, newValue: null };

function corpus(t, record = hidden) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-other-run-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  for (const s of shows) fs.mkdirSync(path.join(root, s.id));
  fs.writeFileSync(path.join(root, rel), JSON.stringify(record));
  fs.writeFileSync(path.join(root, 'fixture-enemy-2024/theatermania--david-gordon.json'), JSON.stringify({
    showId: show2024.id, outletId: 'theatermania', criticName: 'David Gordon', publishDate: 'March 18, 2024',
    url: 'https://www.theatermania.com/news/review-a-battle_1734531/', fullText: `Jeremy Strong leads the cast. ${quote} It runs until June.`,
  }));
  _setShowsCacheForTest(new Map(shows.map((s) => [s.id, s])));
  t.after(() => _setShowsCacheForTest(null));
  return root;
}
const read = (root) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
/** Runs a plan's actions the way execute-approved-fix.js does. */
const run = (root, actions) => actions.map((a) => executeReviewFieldEditIn(root, a, stamp, { shows }));

test("refuses a restore whose publishDate falls in a sibling production's run", (t) => {
  const root = corpus(t, { ...hidden, showScoreExcerpt: null });
  const before = fs.readFileSync(path.join(root, rel), 'utf8');
  for (const r of run(root, [marker, clear])) {
    assert.equal(r.ok, false);
    assert.match(r.reason, /publishDate March 18th, 2024 belongs to the run fixture-enemy-2024/);
  }
  assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), before);
});

test("refuses a restore that still carries the sibling review's quote", (t) => {
  const root = corpus(t, { ...hidden, publishDate: null });
  const [r] = run(root, [marker]);
  assert.equal(r.ok, false);
  assert.match(r.reason, /showScoreExcerpt quotes fixture-enemy-2024\/theatermania--david-gordon\.json/);
  assert.doesNotMatch(r.reason, /publishDate/);
});

test('a review with no article of its own is held to the same rule', (t) => {
  // No date, and a date inside its own run: neither makes the quote this run's.
  for (const publishDate of [null, '2012-09-28']) {
    for (const r of run(corpus(t, { ...hidden, fullText: null, publishDate }), [marker, clear])) {
      assert.equal(r.ok, false, `publishDate ${publishDate}`);
      assert.match(r.reason, /showScoreExcerpt quotes fixture-enemy-2024/);
    }
  }
});

test('the plan must fix the date and the quote before the restore', (t) => {
  let root = corpus(t);
  for (const r of run(root, [undate, unquote, marker, clear])) assert.equal(r.ok, true, r.reason);
  const d = read(root);
  assert.deepEqual([d.wrongProduction, d.publishDate ?? null, d.showScoreExcerpt ?? null], [false, null, null]);
  assert.equal(run(corpus(t), [undate, marker])[1].ok, false, 'fixing only one of the two is not enough');
});

test('a correction later in the plan does not count: it may itself fail and leave the review live', (t) => {
  const root = corpus(t, { ...hidden, showScoreExcerpt: null });
  const stale = { ...undate, oldValue: 'March 17th, 2024' };
  const results = run(root, [marker, clear, stale]);
  assert.deepEqual(results.map((r) => r.ok), [false, false, false]);
  assert.equal(read(root).wrongProduction, true);
  const plan = { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'restore-order-')) };
  t.after(() => fs.rmSync(plan.dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(plan.dir, 'shows.json'), JSON.stringify({ shows }));
  const file = path.join(plan.dir, 'plan.json');
  fs.writeFileSync(file, JSON.stringify({ issueNumber: 'bro-0', status: 'pending', plan: { actions: [marker, clear, undate] } }));
  assert.equal(preflight([file], { reviewTextsDir: root, coreDataDir: plan.dir, log: () => {} }).failed, 2);
});

test('emptying the flag restores the review as surely as setting it to false', (t) => {
  for (const newValue of [null, false]) {
    assert.equal(isRestoreEdit({ field: 'wrongProduction', newValue }), true);
    assert.equal(isRestoreEdit({ field: 'wrongShow', newValue }), true);
    const [r] = run(corpus(t), [{ ...clear, newValue }]);
    assert.equal(r.ok, false);
    assert.match(r.reason, /another production's details/);
  }
});

test('a plain restore, and every edit that is not a restore, still applies', (t) => {
  const fine = { ...hidden, publishDate: '2012-09-28', showScoreExcerpt: null };
  for (const r of run(corpus(t, fine), [marker, clear])) assert.equal(r.ok, true, r.reason);
  assert.equal(isRestoreEdit({ field: 'wrongProduction', newValue: true }), false);
  assert.equal(isRestoreEdit({ field: 'wrongShow', newValue: false }), true);
  assert.equal(run(corpus(t), [undate])[0].ok, true);
});

test('preflight fails the plan before it lands, reading the other run from the full corpus', (t) => {
  const root = corpus(t);
  const core = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-other-run-core-'));
  t.after(() => fs.rmSync(core, { recursive: true, force: true }));
  fs.writeFileSync(path.join(core, 'shows.json'), JSON.stringify({ shows }));
  const check = (actions) => {
    const plan = path.join(core, 'plan.json');
    fs.writeFileSync(plan, JSON.stringify({ issueNumber: 'bro-0', status: 'pending', plan: { actions } }));
    const lines = [];
    const { failed } = preflight([plan], { reviewTextsDir: root, coreDataDir: core, log: (m) => lines.push(m) });
    return { failed, text: lines.join('\n') };
  };
  const bad = check([marker, clear]);
  assert.equal(bad.failed > 0, true);
  assert.match(bad.text, /publishDate March 18th, 2024 belongs to/);
  assert.match(bad.text, /showScoreExcerpt quotes/);
  const good = check([undate, unquote, marker, clear]);
  assert.equal(good.failed, 0, good.text);
});

test('a date is only refused on solid evidence', () => {
  const of = (publishDate, own = {}, sib = {}) => otherRunOfDate({ publishDate }, { ...show2012, ...own }, [{ ...show2012, ...own }, { ...show2024, ...sib }]);
  assert.deepEqual(of('2024-03-19'), { sibId: show2024.id, why: 'class-a' });
  // Weeks into the sibling's run: too far from its opening for the contamination gate, still not this run's review.
  assert.deepEqual(of('2024-06-01'), { sibId: show2024.id, why: 'inside-sibling-run' });
  assert.equal(of('2012-09-28'), null, 'own run');
  assert.equal(of('2018-01-01'), null, 'in nobody\'s run');
  assert.equal(of(null), null);
  assert.equal(of('2024-06-01', {}, { closingDate: null }), null, 'a run with no closing date proves nothing');
  assert.equal(of('2026-12-05', {}, { openingDate: '2019-10-17', previewsStartDate: null, closingDate: '2027-06-01' }), null, 'a years-long run holds any date');
  assert.equal(of('2024-06-01', { closingDate: null }), null, 'this run may still have been on');
  assert.equal(of('2024-06-01', { priorRuns: [{ openingDate: '2024-05-20', closingDate: '2024-06-10' }] }), null, 'a declared run of this show');
  assert.equal(of('2024-06-01', { category: 'regional', venue: 'Leeds Playhouse (UK Tour)' }), null, 'a UK tour runs past the closing date on its page');
  assert.equal(of('2024-03-19', { category: 'tour' }), null);
  assert.equal(of('2024-03-19', {}, { title: 'Another Play' }), null);
  assert.equal(otherRunOfDate({ publishDate: '2024-03-19', _auditAllowCrossMarket: true }, show2012, shows), null);
});

test("an aggregator merge cannot add another run's quote to a review with its own article", (t) => {
  const clean = { ...hidden, publishDate: '2012-09-28', wrongProduction: false, showScoreExcerpt: null };
  const file = (root) => path.join(root, rel);
  let root = corpus(t, clean);
  assert.notEqual(safeWriteReview(file(root), { ...clean, showScoreExcerpt: quote, dtliThumb: 'Up' }).wrote, false);
  assert.equal(read(root).showScoreExcerpt ?? null, null);
  assert.equal(read(root).dtliThumb, 'Up', 'the rest of the write still lands');
  // A payload without the article is judged against the stored one.
  root = corpus(t, clean);
  safeWriteReview(file(root), { showId: clean.showId, outletId: clean.outletId, criticName: clean.criticName, url: clean.url, showScoreExcerpt: quote });
  assert.equal(read(root).showScoreExcerpt ?? null, null);
  // A good quote already there survives, and a quote of this review's own article is accepted.
  const ownQuote = own.slice(0, 90);
  root = corpus(t, { ...clean, showScoreExcerpt: ownQuote });
  safeWriteReview(file(root), { ...clean, showScoreExcerpt: quote });
  assert.equal(read(root).showScoreExcerpt, ownQuote);
  root = corpus(t, clean);
  safeWriteReview(file(root), { ...clean, showScoreExcerpt: ownQuote });
  assert.equal(read(root).showScoreExcerpt, ownQuote);
});

test('a new spelling of the same url keeps the stored article, so the new quote is still judged', (t) => {
  // merge-showscore-urls.js sends only the url and the quote; the url invariant keeps the body for these two.
  const text = `${own} `.repeat(12);
  const clean = { ...hidden, publishDate: '2012-09-28', wrongProduction: false, showScoreExcerpt: null, fullText: text, outletId: 'variety', outlet: 'Variety', criticName: 'Marilyn Stasio',
    url: 'https://variety.com/2012/legit/reviews/fixture-enemy-1117948446/', contentTier: 'complete' };
  const root = corpus(t, clean);
  const sib = path.join(root, 'fixture-enemy-2024/theatermania--david-gordon.json');
  fs.writeFileSync(sib, JSON.stringify({ ...JSON.parse(fs.readFileSync(sib, 'utf8')), outletId: 'variety' }));
  const url = 'https://variety.com/2012/scene/reviews/fixture-enemy-2-1117948446/';
  assert.equal(urlCanonicallyChanged(clean.url, url), true, 'fixture: the url normalizer sees two urls');
  assert.equal(holdsBodyForSameArticle(clean, url), true, 'fixture: the invariant sees one article');
  const hits = foreignExcerptsInWrite({ filePath: path.join(root, rel), review: { url, showScoreExcerpt: quote }, shows });
  assert.deepEqual(hits.map((h) => [h.field, h.showId]), [['showScoreExcerpt', 'fixture-enemy-2024']]);
});

test("a linked review dated in its own run, but with no article stored, does not take another run's quote either", (t) => {
  const clean = { ...hidden, publishDate: '2012-09-28', wrongProduction: false, showScoreExcerpt: null, fullText: null };
  let root = corpus(t, clean);
  const res = safeWriteReview(path.join(root, rel), { ...clean, showScoreExcerpt: quote, dtliThumb: 'Up' });
  assert.notEqual(res.wrote, false, 'only the quote is dropped, never the write');
  assert.deepEqual([read(root).showScoreExcerpt ?? null, read(root).dtliThumb], [null, 'Up']);
  // Also on a first write, and a quote already there stays.
  root = corpus(t, clean);
  fs.unlinkSync(path.join(root, rel));
  assert.notEqual(safeWriteReview(path.join(root, rel), { ...clean, showScoreExcerpt: quote }).wrote, false);
  assert.equal(read(root).showScoreExcerpt ?? null, null);
  const other = 'Boyd Gaines gives the doctor a stubborn charm that slowly curdles into contempt.';
  root = corpus(t, { ...clean, showScoreExcerpt: other });
  safeWriteReview(path.join(root, rel), { ...clean, showScoreExcerpt: quote });
  assert.equal(read(root).showScoreExcerpt, other);
});

test('the corpus scan lists that shape too', (t) => {
  const root = corpus(t, { ...hidden, publishDate: '2012-09-28', wrongProduction: false, fullText: null });
  const scan = scanStoredQuotes({ shows, rootDir: root });
  assert.deepEqual(scan.stubs, []);
  assert.deepEqual(scan.quotes.map((q) => [q.at, q.field, q.showId]), [[rel, 'showScoreExcerpt', 'fixture-enemy-2024']]);
});
