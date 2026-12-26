import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseDtli } = require('../../scripts/lib/review-census.js');

const item = (outlet, date, href) => `<div class="review-item"><div class="review_image"><div>${outlet}</div></div>
<h2 class="review-item-critic-name">Some<br/>Critic</h2><h3 class="review-item-date">${date}</h3>
<p class="paragraph">Text of the notice that is long enough to count as an excerpt for the parser here.</p>
<a href="${href}" target="_blank" class="button-pink review-item-button">READ THE REVIEW</a></div>`;
const page = [
  item('The New York Times', 'November 24, 2014', 'http://www.nytimes.com/2014/11/25/theater/old-run.html'),
  item('TheaterMania', 'November 12, 2026', 'https://www.theatermania.com/new-run.html'),
].join('\n');
const show = { id: 'x-off-broadway-2026', title: 'X', category: 'off-broadway', openingDate: '2026-11-10', previewsStartDate: '2026-10-28', status: 'open' };

test('DTLI census drops a prior staging notice dated years before this production', () => {
  const urls = parseDtli(page, 'x-off-broadway-2026', show).map((r) => r.url);
  assert.deepEqual(urls, ['https://www.theatermania.com/new-run.html']);
});

test('without a show record every notice is kept (fail open)', () => {
  assert.equal(parseDtli(page, 'x-off-broadway-2026').length, 2);
});

test('a page with only prior-staging notices is empty but not a broken parser', () => {
  const oldOnly = item('The New York Times', 'November 24, 2014', 'http://www.nytimes.com/2014/11/25/theater/old-run.html');
  const rows = parseDtli(oldOnly, 'x-off-broadway-2026', show);
  assert.equal(rows.length, 0);
  assert.equal(rows.droppedOutOfRun, 1);
  assert.equal(parseDtli(page, 'x-off-broadway-2026', show).droppedOutOfRun, 1);
});

test('buildCensusFromArchives: an archive page of only prior-staging notices gives an empty census and no zero-extract alarm', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { buildCensusFromArchives } = require('../../scripts/lib/review-census.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtli-census-'));
  try {
    fs.mkdirSync(path.join(dir, 'dtli'));
    const only = (html) => fs.writeFileSync(path.join(dir, 'dtli', 'x-off-broadway-2026.html'), html);
    const run = () => buildCensusFromArchives('x-off-broadway-2026', { show, market: 'nyc', archiveDir: dir });
    only(item('The New York Times', 'November 24, 2014', 'http://www.nytimes.com/2014/11/25/theater/old-run.html'));
    const stale = run();
    assert.equal(stale.entries.length, 0);
    assert.ok(!stale.zeroExtract.includes('dtli'), 'all rows out of run is not a broken parser');
    // a page the parser cannot read at all still raises the alarm
    only('<html><body>no review items here</body></html>');
    assert.ok(run().zeroExtract.includes('dtli'), 'a genuinely empty parse is still flagged');
    // a current-run notice is censused
    only(page);
    assert.deepEqual(run().entries.map((e) => e.outletId), ['theatermania']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a production listed as continuing its earlier staging keeps its older DTLI notices (Drunk Shakespeare); declared priorRuns turn the gate back on', () => {
  const old = item('The New York Times', 'November 24, 2014', 'http://www.nytimes.com/2014/11/25/theater/old-run.html');
  const cont = { id: 'drunk-shakespeare-off-broadway-2022', title: 'Drunk Shakespeare', openingDate: '2022-10-01', previewsStartDate: '2022-09-20', status: 'open' };
  assert.equal(parseDtli(old, cont.id, cont).length, 1);
  assert.equal(parseDtli(old, cont.id, { ...cont, priorRuns: [{ openingDate: '2019-01-01', closingDate: '2019-06-01' }] }).length, 0);
});
