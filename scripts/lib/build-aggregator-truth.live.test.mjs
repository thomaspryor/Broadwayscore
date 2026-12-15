// LIVE-DATA-LANE: asserts on real Show Score archives, shows.json and review-texts (private core data), so a bot data commit could change it.
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const __dirname = require('path').dirname(fileURLToPath(import.meta.url));
// Real-archive companions to build-aggregator-truth.test.mjs (fixture-only).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0;
function check(name, fn) { fn(); pass++; console.log('ok -', name); }

const real = path.join(__dirname, '..', '..', 'data', 'aggregator-archive', 'show-score', 'the-dead-1904-off-broadway-2026.html');
const realShows = path.join(__dirname, '..', '..', 'data', 'shows.json');
if (fs.existsSync(real) && fs.existsSync(realShows)) {
  const mod = require('../build-aggregator-truth.js');
  // BRO-9375: this was pinned to 0 while the show was pre-opening; it opened 2026-12-01 and the archive now holds
  // real reviews (13). Assert the durable property (earlier-run reviews dropped) so a data refresh can't flip it.
  check('real archive: The Dead, 1904 (2026) drops earlier-run reviews and counts only its own', () => {
    const r = mod.extractShowScoreCount('the-dead-1904-off-broadway-2026');
    assert.ok(Number.isInteger(r.reviewCount) && r.reviewCount >= 0, JSON.stringify(r));
    assert.ok(r.previousProductionExcluded >= 1, JSON.stringify(r));
  });
  // BRO-9375: the 2015 archive is not in the Show Score archive (only the 2025 run is); gate like Mexodus below.
  if (fs.existsSync(path.join(path.dirname(real), 'henry-iv-off-broadway-2015.html'))) check('real archive: Henry IV (2015) counts its 12 own reviews, drops 28 from 2014', () => {
    const r = mod.extractShowScoreCount('henry-iv-off-broadway-2015');
    assert.strictEqual(r.reviewCount, 12, JSON.stringify(r));
  });
  check('real archive: Betrayal (2013) no longer counts later-revival reviews', () => {
    const r = mod.extractShowScoreCount('betrayal-2013');
    assert.ok(r.previousProductionExcluded >= 1, JSON.stringify(r));
  });
  if (fs.existsSync(path.join(__dirname, '..', '..', 'data', 'review-texts', 'mexodus-off-broadway-2026'))) check('real archive: Mexodus (2026) keeps its pooled 2025 Minetta Lane reviews', () => {
    const r = mod.extractShowScoreCount('mexodus-off-broadway-2026');
    assert.ok(!r.previousProductionExcluded, JSON.stringify(r));
  });
}
console.log(`${pass} passed${pass ? '' : ' (no private data here; skipped)'}`);
