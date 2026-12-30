// BRO-10355: the Dec 29 2026 weekly linked Trending's Degenerates to the run
// that closed on Nov 8, and its labels read "PLAYREOPENED" in plain text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pillRow } from './pill-row.mjs';

const require = createRequire(import.meta.url);
const { currentRunSlugs } = require('../lib/current-run.js');
const { rankTrendingShowPages } = require('../lib/newsletter-trending.js');
const { closedRunLinkFindings, joinedLabelFindings } = require('../lib/newsletter-editorial-checks.js');

const show = (slug, extra) => ({ id: slug, slug, title: 'Degenerates', category: 'off-broadway', status: 'open', ...extra });
const FALL = show('degenerates-off-broadway', { status: 'closed', openingDate: '2026-09-29', closingDate: '2026-11-08' });
const NOW = show('degenerates-return-off-broadway', { openingDate: '2026-12-15', aliases: ['degenerates-dec-jan-off-broadway'], priorRuns: [{ openingDate: '2026-09-29', closingDate: '2026-11-08' }] });
const row = (slug, range, views, channel = 'Organic Search') => ({ dimensionValues: [`/show/${slug}`, channel, range].map((value) => ({ value })), metricValues: [{ value: String(views) }] });

test('views of the closed run and of a renamed address count for the run playing now', () => {
  const rows = [
    row('degenerates-off-broadway', 'thisWeek', 60), row('degenerates-off-broadway', 'priorWeek', 30),
    row('degenerates-return-off-broadway', 'thisWeek', 40), row('degenerates-return-off-broadway', 'priorWeek', 20),
    row('degenerates-dec-jan-off-broadway', 'thisWeek', 10),
  ];
  const [top, ...rest] = rankTrendingShowPages(rows, { slugMap: currentRunSlugs([FALL, NOW]) });
  assert.deepEqual(top, { slug: 'degenerates-return-off-broadway', views: 110, prior: 50, growth: 2.2 });
  assert.equal(rest.length, 0);
});

test('a closed run keeps its page unless a run playing now, in the same city, declares it', () => {
  const maps = (now, old = FALL) => currentRunSlugs([old, now]).has(FALL.slug);
  assert.equal(maps(NOW), true);
  assert.equal(maps({ ...NOW, status: 'previews' }), true);
  assert.equal(maps({ ...NOW, status: 'upcoming' }), false, 'not started yet');
  assert.equal(maps({ ...NOW, status: 'closed' }), false);
  assert.equal(maps({ ...NOW, priorRuns: undefined }), false, 'a different staging with the same title');
  assert.equal(maps({ ...NOW, title: 'Something Else' }), false);
  assert.equal(maps({ ...NOW, category: 'west-end' }), false, 'another city');
  assert.equal(maps(NOW, { ...FALL, status: 'open' }), false, 'both runs on at once');
  assert.equal(maps(NOW, { ...FALL, openingDate: null, previewsStartDate: '2026-09-29' }), true, 'Totoro: the declared date is the first preview');
  assert.equal(maps({ ...NOW, title: 'Degenerates - Sharp Theater', venue: 'Sharp Theater' }), true, 'venue in the title');
  assert.equal(currentRunSlugs([FALL, { ...FALL, id: 'twin', slug: 'twin' }, NOW]).size, 1, 'two pages on one date: only the alias moves');
});

test('the send check names a link to a closed run whose show is playing now', () => {
  const html = (slug) => `<a href="https://broadwayscorecard.com/show/${slug}?utm_source=newsletter">Degenerates</a>`;
  assert.match(closedRunLinkFindings({ html: html(FALL.slug), shows: [FALL, NOW] })[0], /degenerates-off-broadway \(should be \/show\/degenerates-return-off-broadway\)/);
  assert.deepEqual(closedRunLinkFindings({ html: html(NOW.slug), shows: [FALL, NOW] }), []);
});

test('every combination of labels reads as separate words in plain text', () => {
  const markets = ['', 'BWAY', 'OFF-BWAY', 'WEST END', 'OFF WEST END', 'REGIONAL', 'TOUR'];
  const formats = ['', 'PLAY', 'MUSICAL', 'OPERA', 'EVENT'];
  const pill = (label, cls) => label && `<span class="${cls}" style="color:#fff">${label}</span>`;
  let n = 0;
  for (const m of markets) for (const f of formats) for (const revival of ['', 'REVIVAL']) for (const reopened of ['', 'REOPENED']) {
    const html = pillRow(pill(m, 'mp zt'), pill(f, 'gp z7'), pill(revival, 'gp'), pill(reopened, 'gp'));
    assert.equal(html.replace(/<[^>]+>/g, ''), [m, f, revival, reopened].filter(Boolean).join(' '));
    assert.deepEqual(joinedLabelFindings(html), []);
    n += 1;
  }
  assert.equal(n, 140);
});

test('the send check catches labels with nothing between them', () => {
  const p = (l) => `<span class="gp z4" style="color:#fff">${l}</span>`;
  assert.match(joinedLabelFindings(p('PLAY') + p('REOPENED'))[0], /PLAYREOPENED/);
  assert.match(joinedLabelFindings(p('MUSICAL') + p('REVIVAL') + p('REOPENED'))[0], /MUSICALREVIVAL, REVIVALREOPENED/);
});

test('the generator never writes two labels back to back', () => {
  const src = fs.readFileSync(new URL('./generate.mjs', import.meta.url), 'utf8');
  assert.deepEqual(src.match(/\$\{(?:\w*[pP]ill\([^`]*?\)|\w+(?:Pill|Tag))\}\$\{\w*(?:[pP]ill|Tag)\b/g), null);
});
