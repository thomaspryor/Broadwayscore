import { createRequire } from 'module';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const __dirname = require('path').dirname(fileURLToPath(import.meta.url));
// Show Score tiles labelled "For a previous production" must not count toward
// the expected review total in aggregator-truth (BRO: The Dead, 1904 showed
// 21 "expected" reviews, all from 2016-2024 runs, so the gap check said ~15 missing).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agg-truth-'));
process.env.SHOW_SCORE_ARCHIVE_DIR = tmp;
fs.writeFileSync(path.join(tmp, 'shows.json'), JSON.stringify({ shows: ['t-all-prev','t-mixed','t-none','t-tiles','t-own-old'].map(id => ({ id, title: 'Test', openingDate: id === 't-own-old' ? '2015-11-06' : '2026-12-01' })) }));
process.env.AGG_TRUTH_SHOWS_PATH = path.join(tmp, 'shows.json');
const { extractShowScoreCount } = require('../build-aggregator-truth.js');

function tile(prev, date) {
  const d = date || (prev ? 'December 8th, 2016' : 'December 1st, 2026');
  return `<div class="review-tile-v2 -critic"><div class="review-tile-v2__date">\n ${d} </div>${prev ? '<div class="review-tile-v2__date-based-label">For a previous production</div>' : ''}</div>`;
}
function page(id, heading, tiles) {
  fs.writeFileSync(path.join(tmp, `${id}.html`),
    `<html><head><title>Show Score | Test NYC Reviews and Tickets (Broadway)</title><link rel="canonical" href="https://www.show-score.com/off-broadway-shows/${id}"></head><body>` +
    (heading == null ? '' : `<h2>Critic Reviews (${heading})</h2>`) + tiles.map(p => tile(p)).join('') + '</body></html>');
}

let pass = 0;
function check(name, fn) { fn(); pass++; console.log('ok -', name); }

check('all previous-production tiles -> 0 expected', () => {
  page('t-all-prev', 3, [true, true, true]);
  const r = extractShowScoreCount('t-all-prev');
  assert.strictEqual(r.reviewCount, 0, JSON.stringify(r));
  assert.strictEqual(r.previousProductionExcluded, 3);
});
check('mixed tiles -> only current production counted', () => {
  page('t-mixed', 5, [false, false, true, true, true]);
  assert.strictEqual(extractShowScoreCount('t-mixed').reviewCount, 2);
});
check('no previous production -> heading unchanged', () => {
  page('t-none', 4, [false, false, false, false]);
  const r = extractShowScoreCount('t-none');
  assert.strictEqual(r.reviewCount, 4);
  assert.strictEqual(r.previousProductionExcluded, undefined);
});
check('tile fallback also excludes previous production', () => {
  page('t-tiles', null, [false, true]);
  assert.strictEqual(extractShowScoreCount('t-tiles').reviewCount, 1);
});

check('old archive keeps its own reviews (labelled, but dated at its opening)', () => {
  fs.writeFileSync(path.join(tmp, 't-own-old.html'),
    '<html><head><title>Show Score | Test NYC Reviews and Tickets (Broadway)</title></head><body><h2>Critic Reviews (2)</h2>' +
    '<div class="review-tile-v2 -critic"><div class="review-tile-v2__date"> November 11th, 2015 </div>For a previous production</div>' +
    '<div class="review-tile-v2 -critic"><div class="review-tile-v2__date"> November 12th, 2015 </div>For a previous production</div></body></html>');
  assert.strictEqual(extractShowScoreCount('t-own-old').reviewCount, 2);
});
const { countShowScorePreviousProduction: cpp } = require('../build-aggregator-truth.js');
const T = (date, prev) => `<div class="review-tile-v2 -critic"><div class="review-tile-v2__date"> ${date} </div>${prev ? 'For a previous production' : ''}</div>`;
check('no opening date -> nothing dropped on a guess', () => {
  assert.strictEqual(cpp(T('December 8th, 2016', true), null).count, 0);
});
check('labelled tile dated after closing (later revival) is excluded', () => {
  assert.strictEqual(cpp(T('March 14th, 2019', true), '2013-10-27', '2014-01-05').count, 1);
});
check('labelled tile inside the run is kept even with a closing date', () => {
  assert.strictEqual(cpp(T('October 28th, 2013', true), '2013-10-27', '2014-01-05').count, 0);
});
check('last critic tile does not read member-review text', () => {
  const html = T('December 1st, 2026', false) + '<div class="review-tile-v2 -member">For a previous production</div>';
  assert.strictEqual(cpp(html, '2026-12-01').count, 0);
});
check('class attribute with extra classes is still recognised', () => {
  const html = '<div class="js-x review-tile-v2 -critic foo"><div class="review-tile-v2__date"> May 1st, 2016 </div>For a previous production</div>';
  assert.deepStrictEqual(cpp(html, '2026-12-01'), { count: 1, tiles: 1 });
});

const real = path.join(__dirname, '..', '..', 'data', 'aggregator-archive', 'show-score', 'the-dead-1904-off-broadway-2026.html');
const realShows = path.join(__dirname, '..', '..', 'data', 'shows.json');
if (fs.existsSync(real) && fs.existsSync(realShows)) {
  delete process.env.AGG_TRUTH_SHOWS_PATH;
  delete require.cache[require.resolve('../build-aggregator-truth.js')];
  delete process.env.SHOW_SCORE_ARCHIVE_DIR;
  const mod = require('../build-aggregator-truth.js');
  check('real archive: The Dead, 1904 (2026) expects 0 from Show Score', () => {
    const r = mod.extractShowScoreCount('the-dead-1904-off-broadway-2026');
    assert.strictEqual(r.reviewCount, 0, JSON.stringify(r));
  });
  check('real archive: Henry IV (2015) counts its 12 own reviews, drops 28 from 2014', () => {
    const r = mod.extractShowScoreCount('henry-iv-off-broadway-2015');
    assert.strictEqual(r.reviewCount, 12, JSON.stringify(r));
  });
  check('real archive: Betrayal (2013) no longer counts later-revival reviews', () => {
    const r = mod.extractShowScoreCount('betrayal-2013');
    assert.ok(r.previousProductionExcluded >= 1, JSON.stringify(r));
  });
}
console.log(`${pass} passed`);
