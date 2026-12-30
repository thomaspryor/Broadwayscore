// BRO-5866: removing what a wrong-production Show Score page put on a show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { removeWrongProductionShowScore, findWrongProductionMappings, planWrongProductionPurge, isSupersededArchive, applyWrongProductionPurge } = require('./show-score-wrong-production.js');
const { isProductionMismatch, recordProductionMismatch } = require('./show-score-url-map.js');

const WRONG = 'https://www.show-score.com/off-broadway-shows/safe-house';
const show = { id: 'safe-house-off-broadway-2026', previewsStartDate: '2026-09-04', openingDate: '2026-09-18', venue: 'Theatre Row', status: 'open', category: 'off-broadway' };
const showsById = { [show.id]: show };
const stAnnsCritics = ['February 21st, 2025', 'February 24th, 2025', 'February 25th, 2025'].map((date) => ({ date }));

function fixture() {
  return {
    urlData: { shows: { [show.id]: WRONG } },
    showScoreData: { _meta: {}, shows: { [show.id]: { criticReviews: stAnnsCritics } } },
    audienceBuzz: { shows: { [show.id]: { combinedScore: 63.68, designation: 'Disliking', sources: { showScore: { score: 63, reviewCount: 17 }, mezzanine: { score: 66, reviewCount: 5 } } } } },
  };
}

test('sweep finds the Safe House mapping from show-score.json critic dates', () => {
  const f = fixture();
  const hits = findWrongProductionMappings({ urlMap: f.urlData.shows, showScoreData: f.showScoreData, showsById });
  assert.deepEqual(hits.map((h) => h.showId), [show.id]);
});

test('sweep trusts the extractor\'s recorded rejection for the same URL', () => {
  const hits = findWrongProductionMappings({
    urlMap: { [show.id]: `${WRONG}/` },
    showScoreData: { _meta: { wrongProduction: { [show.id]: { url: WRONG, reason: 'r' } } }, shows: {} },
    showsById,
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].evidence, 'extractor rejection');
});

test('remove drops mapping, critics and audience score, tombstones and recomputes', () => {
  const f = fixture();
  const r = removeWrongProductionShowScore({ showId: show.id, url: WRONG, ...f, show });
  assert.deepEqual([r.mappingRemoved, r.criticsRemoved, r.audienceRemoved], [true, true, true]);
  assert.equal(f.urlData.shows[show.id], undefined);
  assert.equal(isProductionMismatch(f.urlData, show.id, WRONG), true);
  assert.equal(f.showScoreData.shows[show.id], undefined);
  const rec = f.audienceBuzz.shows[show.id];
  assert.equal(rec.sources.showScore, undefined);
  assert.match(rec.sourcesRemoved.showScore, /BRO-5866/);
  assert.notEqual(rec.combinedScore, 63.68);
});

test('a show remapped to the right page since keeps its data', () => {
  const f = fixture();
  f.urlData.shows[show.id] = 'https://www.show-score.com/off-broadway-shows/safe-house-theatre-row';
  const r = removeWrongProductionShowScore({ showId: show.id, url: WRONG, ...f, show });
  assert.deepEqual([r.mappingRemoved, r.criticsRemoved, r.audienceRemoved], [false, false, false]);
  assert.ok(f.audienceBuzz.shows[show.id].sources.showScore);
});

test('recordProductionMismatch dedupes by normalized URL and keeps several pages', () => {
  const u = {};
  recordProductionMismatch(u, 'x', WRONG);
  recordProductionMismatch(u, 'x', `${WRONG}/`);
  assert.equal(u._productionMismatch.x, WRONG);
  recordProductionMismatch(u, 'x', `${WRONG}-2`);
  assert.deepEqual(u._productionMismatch.x, [WRONG, `${WRONG}-2`]);
  assert.equal(isProductionMismatch(u, 'x', `${WRONG}-2`), true);
  assert.equal(isProductionMismatch(u, 'y', WRONG), false);
});

test('purge plan picks up recorded mismatches once the public mapping is gone (CI apply path)', () => {
  const f = fixture();
  // The PR already removed the mapping and show-score.json entry; only private buzz is left.
  f.urlData = { shows: {}, _productionMismatch: { [show.id]: WRONG } };
  f.showScoreData = { _meta: {}, shows: {} };
  const plan = planWrongProductionPurge({ ...f, showsById });
  assert.deepEqual(plan.map((p) => p.showId), [show.id]);
  const done = applyWrongProductionPurge(plan, { ...f, showsById });
  assert.equal(done[0].audienceRemoved, true);
  // Second run: nothing left to do.
  assert.equal(planWrongProductionPurge({ ...f, showsById }).length, 0);
});

test('a mismatch record lapses after the recheck window (remounts reuse the page)', () => {
  const u = {};
  const day = 24 * 60 * 60 * 1000;
  const t0 = Date.parse('2026-10-01T00:00:00Z');
  recordProductionMismatch(u, 'x', WRONG, t0);
  assert.equal(u._productionMismatchAt.x, '2026-10-01');
  assert.equal(isProductionMismatch(u, 'x', WRONG, t0 + 29 * day), true);
  assert.equal(isProductionMismatch(u, 'x', WRONG, t0 + 31 * day), false);
  // Found wrong again: the record is refreshed, not duplicated.
  recordProductionMismatch(u, 'x', `${WRONG}/`, t0 + 31 * day);
  assert.equal(u._productionMismatch.x, WRONG);
  assert.equal(isProductionMismatch(u, 'x', WRONG, t0 + 32 * day), true);
});

test('a recorded page mapped again and now in-window is not purged', () => {
  const f = fixture();
  f.urlData = { shows: { [show.id]: WRONG }, _productionMismatch: { [show.id]: WRONG } };
  f.showScoreData = { _meta: {}, shows: { [show.id]: { criticReviews: ['Sep 20, 2026', 'Sep 21, 2026', 'Sep 22, 2026'].map((date) => ({ date })) } } };
  assert.equal(planWrongProductionPurge({ ...f, showsById }).length, 0);
});

test('sweep also judges show-score.json entries that have no mapping', () => {
  const hits = findWrongProductionMappings({
    urlMap: {},
    showScoreData: { _meta: {}, shows: { [show.id]: { showScoreUrl: WRONG, criticReviews: stAnnsCritics } } },
    showsById,
  });
  assert.deepEqual(hits.map((h) => [h.showId, h.evidence]), [[show.id, 'unmapped show-score.json entry']]);
});

test('an unmapped entry that kept no URL is found and removed', () => {
  const f = fixture();
  f.urlData = { shows: {} };
  f.showScoreData = { _meta: {}, shows: { [show.id]: { showScoreUrl: null, criticReviews: stAnnsCritics } } };
  const plan = planWrongProductionPurge({ ...f, showsById });
  assert.deepEqual(plan.map((p) => [p.showId, p.url]), [[show.id, null]]);
  const [done] = applyWrongProductionPurge(plan, { ...f, showsById });
  assert.deepEqual([done.criticsRemoved, done.audienceRemoved], [true, true]);
  assert.equal(f.urlData._productionMismatch, undefined);
});

test('a lapsed record is reported as awaiting re-check; a fresh one is not', async () => {
  const { isLapsedProductionMismatch } = require('./show-score-url-map.js');
  const day = 24 * 60 * 60 * 1000;
  const t0 = Date.parse('2026-10-01T00:00:00Z');
  const u = {};
  recordProductionMismatch(u, 'x', WRONG, t0);
  assert.equal(isLapsedProductionMismatch(u, 'x', `${WRONG}/`, t0 + 5 * day), false);
  assert.equal(isLapsedProductionMismatch(u, 'x', `${WRONG}/`, t0 + 31 * day), true);
  // An unreadable day lapses instead of blocking for good.
  u._productionMismatchAt.x = 'garbage';
  assert.equal(isProductionMismatch(u, 'x', WRONG, t0), false);
});

// BRO-7655: the extractor recorded a wrong-production page in show-score.json
// but left the mapping, so the strict URL audit failed until a hand purge.
const { unmapRecordedWrongProduction } = require('./show-score-wrong-production.js');

function recordedFixture() {
  return {
    urlData: { shows: { [show.id]: WRONG, 'other-show-2026': 'https://www.show-score.com/broadway-shows/other' } },
    showScoreData: { _meta: { wrongProduction: {
      [show.id]: { url: `${WRONG}/`, reason: 'wrong-production page: dates' },
      'gone-show-2020': { url: null, reason: 'unmapped' },
    } }, shows: {} },
  };
}

test('unmapRecordedWrongProduction drops the rejected mapping and records the mismatch', () => {
  const f = recordedFixture();
  const healed = unmapRecordedWrongProduction({ ...f, showsById });
  assert.deepEqual(healed.map((h) => h.showId), [show.id]);
  assert.equal(f.urlData.shows[show.id], undefined);
  assert.equal(f.urlData.shows['other-show-2026'], 'https://www.show-score.com/broadway-shows/other');
  assert.equal(isProductionMismatch(f.urlData, show.id, WRONG), true, 'writers must not map it back');
  // The strict audit's predicate now finds nothing for it.
  assert.deepEqual(findWrongProductionMappings({ urlMap: f.urlData.shows, showScoreData: f.showScoreData, showsById }), []);
});

test('unmapRecordedWrongProduction leaves a show remapped to a different page alone', () => {
  const f = recordedFixture();
  f.urlData.shows[show.id] = 'https://www.show-score.com/off-broadway-shows/safe-house-theatre-row';
  assert.deepEqual(unmapRecordedWrongProduction({ ...f, showsById }), []);
  assert.equal(f.urlData.shows[show.id], 'https://www.show-score.com/off-broadway-shows/safe-house-theatre-row');
  assert.equal(f.urlData._productionMismatch, undefined);
});

test('unmapRecordedWrongProduction skips a page named for this production\'s venue (exemption)', () => {
  const venueUrl = 'https://www.show-score.com/off-broadway-shows/safe-house-theatre-row';
  const f = { urlData: { shows: { [show.id]: venueUrl } }, showScoreData: { _meta: { wrongProduction: { [show.id]: { url: venueUrl, reason: 'r' } } } } };
  assert.deepEqual(unmapRecordedWrongProduction({ ...f, showsById }), []);
  assert.equal(f.urlData.shows[show.id], venueUrl);
});

// extract-show-score-reviews.js reads data/shows.json at module load.
test('extractor wiring: main() heals the url map right after writing show-score.json (not in --check)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../extract-show-score-reviews.js', import.meta.url), 'utf8');
  const main = src.slice(src.indexOf('function main()'));
  const write = main.indexOf('fs.writeFileSync(outputPath');
  const heal = main.indexOf('healUrlMap(showScoreData)');
  assert.ok(write > 0 && heal > write, 'healUrlMap(showScoreData) must follow the show-score.json write in main()');
  const checkBranch = main.indexOf('if (CHECK_MODE)');
  const elseBranch = main.indexOf('} else {', checkBranch);
  assert.ok(heal > elseBranch, 'the heal must sit in the non --check branch (--check is read-only)');
});

test('unmapRecordedWrongProduction heals a mapping even when Show Score redirects it (miles-for-mary shape: archive canonical differs from the mapped URL)', () => {
  const f = recordedFixture();
  f.showScoreData._meta.wrongProduction[show.id].archiveCanonical = 'https://www.show-score.com/off-broadway-shows/some-redirect-target';
  assert.deepEqual(unmapRecordedWrongProduction({ ...f, showsById }).map((h) => h.showId), [show.id]);
  assert.equal(f.urlData.shows[show.id], undefined);
});

test('an archive of the wrong page a show was mapped to before does not unmap its right page (BRO-10153)', () => {
  const RIGHT = 'https://www.show-score.com/broadway-shows/a-chorus-line-broadway-revival';
  const OLD = 'https://www.show-score.com/broadway-shows/a-chorus-line';
  const acl = { id: 'a-chorus-line-2006', title: 'A Chorus Line', category: 'broadway', status: 'closed', venue: 'Gerald Schoenfeld Theatre', openingDate: '2006-10-05', closingDate: '2008-08-17' };
  const page = (url) => `<link rel="canonical" href="${url}">` + ['July 1st, 2018', 'July 2nd, 2018', 'July 3rd, 2018', 'July 4th, 2018'].map((d) => `<div>${d}</div>`).join('');
  const urlData = { shows: { [acl.id]: RIGHT }, _productionMismatch: { [acl.id]: OLD } };
  const plan = (archive, data = urlData) => planWrongProductionPurge({ urlData: data, showScoreData: { shows: {} }, showsById: { [acl.id]: acl }, readArchive: () => archive });
  assert.deepEqual(plan(page(OLD)), [], 'evidence about the old page');
  // What Show Score really serves at OLD: London's page, under London's canonical.
  assert.deepEqual(plan(page('https://www.show-score.com/uk/london/off-west-end-shows/a-chorus-line')), []);
  assert.equal(plan(page(RIGHT)).length, 1, 'the mapped page itself is still judged');
  assert.equal(plan(page(OLD), { shows: { [acl.id]: OLD } }).length, 1, 'and so is a wrong page still mapped');
  assert.equal(isSupersededArchive(page(OLD), acl.id, RIGHT, undefined), false);
  assert.equal(isSupersededArchive(page(OLD), acl.id, null, urlData._productionMismatch), true, 'unmapped since: still the wrong page');
  // The header (what was fetched) wins: a mapped URL that redirects to the wrong page is still judged.
  assert.equal(isSupersededArchive(`<!--\nArchive: show-score - A Chorus Line\nURL: ${RIGHT}\n-->\n${page(OLD)}`, acl.id, RIGHT, urlData._productionMismatch), false);
  assert.equal(isSupersededArchive(`<!--\n  Archived: x\n  Source: ${RIGHT}\n-->\n<html></html>`, acl.id, RIGHT, urlData._productionMismatch), false, 'gather-reviews header');
  assert.equal(isSupersededArchive(`<!--\nURL: ${OLD}\n-->\n<html></html>`, acl.id, RIGHT, urlData._productionMismatch), true);
});

test('extractor wiring: a superseded archive is skipped before it is read as this show', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../extract-show-score-reviews.js', import.meta.url), 'utf8');
  const skip = src.indexOf('isSupersededArchive(html, showId, sourceUrl');
  assert.ok(skip > 0 && skip < src.indexOf('extractShowData(html, showId, sourceUrl)', skip));
  // The excerpt merge skips it too, and the fetcher replaces it with the mapped page.
  assert.match(fs.readFileSync(new URL('../merge-aggregator-excerpts.js', import.meta.url), 'utf8'), /isSupersededArchive\(html, showId, /);
  assert.match(fs.readFileSync(new URL('../re-extract-aggregator-reviews.js', import.meta.url), 'utf8'), /isSupersededArchive\(html, showId, /);
  assert.match(fs.readFileSync(new URL('../fetch-aggregator-pages.ts', import.meta.url), 'utf8'), /&& !archiveIsSuperseded\(aggregator, showId, showScoreUrls\[showId\]\)/);
});

test('BRO-10168: an archive of the page a corrected mapping replaced does not unmap the right one (Putnam 2025)', () => {
  const s = { id: 'putnam-off-broadway-2025', title: 'Putnam', category: 'off-broadway', status: 'closed', openingDate: '2025-11-17', closingDate: '2026-10-11', venue: 'New World Stages' };
  const oldUrl = 'https://www.show-score.com/off-broadway-shows/putnam';
  const newUrl = 'https://www.show-score.com/off-broadway-shows/putnam-new-world-stages';
  // Archived from the off-broadway address; Show Score's own canonical names the Broadway section.
  const archive = '<link rel="canonical" href="https://www.show-score.com/broadway-shows/putnam"><dt>Theatre</dt><dd>Circle in the Square</dd><dt>Opened</dt><dd>May 2, 2005</dd><dt>Closed</dt><dd>January 20, 2008</dd>';
  const plan = (url, mismatch) => planWrongProductionPurge({
    urlData: { shows: { [s.id]: url }, _productionMismatch: mismatch }, showScoreData: { shows: {} }, audienceBuzz: { shows: {} }, showsById: { [s.id]: s }, readArchive: () => archive,
  }).map((h) => h.showId);
  assert.deepEqual(plan(oldUrl), [s.id], 'the wrong page is found');
  assert.deepEqual(plan(newUrl, { [s.id]: oldUrl }), [], 'corrected: the old archive is no evidence');
  assert.deepEqual(plan(oldUrl, { [s.id]: oldUrl }), [s.id], 'mapped back to the wrong page: still found');
});

test('BRO-10185: the entry a replaced page left is no evidence against the right page, and goes', () => {
  const s = { id: 'last-ship-west-end-2026', title: 'The Last Ship', category: 'west-end', status: 'closed', openingDate: '2026-09-23', closingDate: '2026-10-03', venue: 'Theatre Royal Drury Lane' };
  const oldUrl = 'https://www.show-score.com/uk/london/west-end-shows/last-ship';
  const newUrl = 'https://www.show-score.com/uk/london/west-end-shows/last-ship-west-end';
  const run = (entryUrl, mapped = newUrl) => {
    const args = {
      urlData: { shows: { [s.id]: mapped }, _productionMismatch: { [s.id]: oldUrl }, _productionMismatchAt: { [s.id]: '2026-12-30' } },
      showScoreData: { shows: { [s.id]: { showScoreUrl: entryUrl, criticReviews: ['October 26, 2014', 'October 27, 2014', 'October 28, 2014'].map((date) => ({ date })) } } },
      audienceBuzz: { shows: { [s.id]: { combinedScore: 78, sources: { showScore: { score: 78, reviewCount: 112, lastUpdated: '2026-12-28T00:00:00Z' } } } } },
      showsById: { [s.id]: s },
    };
    applyWrongProductionPurge(planWrongProductionPurge(args), args);
    return { url: args.urlData.shows[s.id], entry: !!args.showScoreData.shows[s.id], rating: !!args.audienceBuzz.shows[s.id].sources.showScore };
  };
  assert.deepEqual(run(oldUrl), { url: newUrl, entry: false, rating: true }, 'the rating is left to the re-read queue');
  assert.deepEqual(run(newUrl), { url: undefined, entry: false, rating: false }, "the mapped page's own dates still count");
  assert.deepEqual(run(oldUrl, oldUrl), { url: undefined, entry: false, rating: false }, 'mapped back to the wrong page');
});

test('BRO-10185: a London show loses a recorded New York page even when the address names its venue', () => {
  const { checkPageMarket } = require('./show-score-production-window.js');
  const s = { id: 'fences-off-west-end-2026', title: 'Fences', category: 'off-west-end', status: 'closed', openingDate: '2026-10-09', closingDate: '2026-10-31', venue: 'Lyric Hammersmith' };
  const url = 'https://www.show-score.com/uk/london/west-end-shows/fences-lyric-hammersmith';
  const market = checkPageMarket('<link rel="canonical" href="https://www.show-score.com/broadway-shows/fences">', s).reason;
  const run = (reason) => {
    const urlData = { shows: { [s.id]: url } };
    const showScoreData = { shows: {}, _meta: { wrongProduction: { [s.id]: { url, reason } } } };
    const planned = planWrongProductionPurge({ urlData, showScoreData, audienceBuzz: { shows: {} }, showsById: { [s.id]: s } }).length;
    return [planned, unmapRecordedWrongProduction({ urlData, showScoreData, showsById: { [s.id]: s } }).length];
  };
  assert.deepEqual(run(market), [1, 1]);
  assert.deepEqual(run('4/4 page dates predate this production'), [0, 0], 'the venue exemption still covers dates');
});
