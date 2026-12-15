// LIVE-DATA-LANE: reads data/commercial.json, data/grosses*.json and data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-9111: the app's Profitability + Box Office cards are built by the website's
// own helpers (scripts/lib/mobile-show-commercial.ts). Class guards over every
// real show: never a recoupment claim the record does not make, Broadway only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const m = require('tsx/cjs/api').require('../../scripts/lib/mobile-show-commercial.ts', import.meta.url);
const commercialFile = JSON.parse(readFileSync(new URL('../../data/commercial.json', import.meta.url), 'utf8'));
const commercialShows = commercialFile.shows || commercialFile;
const shows = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8')).shows;
const grossesFile = JSON.parse(readFileSync(new URL('../../data/grosses.json', import.meta.url), 'utf8'));

test('toneFromTextClass maps website text classes onto app palette keys', () => {
  assert.equal(m.toneFromTextClass('text-yellow-400'), 'gold');
  assert.equal(m.toneFromTextClass('text-emerald-400'), 'green');
  assert.equal(m.toneFromTextClass('text-status-open'), 'green');
  assert.equal(m.toneFromTextClass('text-cyan-400'), 'teal');
  assert.equal(m.toneFromTextClass('text-orange-400'), 'amber');
  assert.equal(m.toneFromTextClass('text-rose-300'), 'red');
  assert.equal(m.toneFromTextClass('text-gray-400'), 'muted');
});

test('no show reads Recouped unless its record says recouped: true', () => {
  let built = 0;
  for (const show of shows) {
    const c = commercialShows[show.slug];
    if (!c) continue;
    const pf = m.buildMobileProfitability(show);
    if (!pf) continue;
    built++;
    const claimsRecouped = !!pf.rc || (pf.ch ?? []).some((x) => x.t === 'Recouped');
    if (claimsRecouped) assert.equal(c.recouped, true, `${show.id} reads Recouped without recouped:true`);
    assert.match(pf.src, /^Source: .+ · ~ marks an estimate$/, show.id);
    assert.ok(pf.st?.length, `${show.id}: capitalization tile always present`);
  }
  assert.ok(built > 50, `expected many Broadway profitability cards, got ${built}`);
});

test('Off-Broadway and London shows get no profitability card (site gate)', () => {
  const offMarket = shows.filter((s) => s.category === 'off-broadway' || s.category === 'west-end').slice(0, 40);
  assert.ok(offMarket.length > 0);
  for (const s of offMarket) assert.equal(m.buildMobileProfitability(s), null, s.id);
});

test('a recouped hit carries the record, its source and confidence', () => {
  const hamilton = shows.find((s) => s.slug === 'hamilton');
  const pf = m.buildMobileProfitability(hamilton);
  assert.ok(pf.rc?.h.startsWith('Recouped'));
  assert.ok(pf.cf?.l.endsWith('confidence'));
  assert.ok(!pf.eb, 'a recouped show never shows an estimate bar');
});

test('box office history extras match the BoxOfficeStats rules', () => {
  const hamilton = shows.find((s) => s.slug === 'hamilton');
  const bh = m.buildMobileBoxOfficeHistory(hamilton.slug, grossesFile.weekEnding);
  assert.match(bh.wk, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(bh.rk >= 1 && bh.rk <= bh.rn);
  assert.match(bh.ms, /^\d+(\.\d)?% market share$/);
  assert.ok(bh.sp.length >= 4 && bh.sp.length <= 12);
  assert.equal(m.buildMobileBoxOfficeHistory('no-such-show-slug', grossesFile.weekEnding), null);
});

// BRO-9399: a running show with a fresh trade-reported payback shows that figure,
// never our estimate or a "Recoupment estimate: ..." hold note beside it.
test('a running show with a reported payback carries rp and no estimate beside it', () => {
  let checked = 0;
  for (const show of shows) {
    if (show.status !== 'open' && show.status !== 'previews') continue;
    const p = m.buildMobileProfitability(show);
    if (!p?.rp?.running) continue;
    checked++;
    const text = JSON.stringify(p);
    assert.ok(!/Recoupment estimate:/.test(text), `${show.slug}: hold note beside a reported figure`);
    assert.equal(p.eb, undefined, `${show.slug}: estimate bar beside a reported figure`);
    assert.ok(!/"Est\. [^"]*returned"/.test(text), `${show.slug}: estimate line beside a reported figure`);
    assert.match(p.rp.c, /\b[A-Z][a-z]{2} \d{4}$/, `${show.slug}: reported figure carries its month`);
  }
  console.log(`# running shows with a reported payback: ${checked}`);
});
