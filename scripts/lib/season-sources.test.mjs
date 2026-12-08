// BRO-8476: every pro theatre on a finder allowlist has a season source or an explicit opt-out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const C = createRequire(import.meta.url)('./city-finder-config.js');

test('every pro theatre has a SEASON_SOURCES entry or is in SEASON_SOURCE_OPT_OUT', () => {
  const missing = [];
  for (const [city, f] of Object.entries(C.FINDERS)) for (const t of f.theatres || []) {
    if (t.pro && !C.SEASON_SOURCES[t.name] && !C.SEASON_SOURCE_OPT_OUT.has(t.name)) missing.push(`${city}: ${t.name}`);
  }
  assert.deepEqual(missing, []);
});

test('an opt-out is never also a season source, and the Wheelock and Company Theatre pages exist', () => {
  for (const n of C.SEASON_SOURCE_OPT_OUT) assert.equal(C.SEASON_SOURCES[n], undefined, n);
  assert.deepEqual(C.SEASON_SOURCES['Wheelock Family Theatre'].pages, ['https://www.wheelockfamilytheatre.org/']);
  assert.deepEqual(C.SEASON_SOURCES['The Company Theatre'].pages, ['https://www.companytheatre.com/shows']);
});

test('every opt-out names a real pro theatre on a finder (no stale entries)', () => {
  const pro = new Set();
  for (const f of Object.values(C.FINDERS)) for (const t of f.theatres || []) if (t.pro) pro.add(t.name);
  const stale = [...C.SEASON_SOURCE_OPT_OUT].filter((n) => !pro.has(n));
  assert.deepEqual(stale, []);
});

// The Company Theatre's home page carries no season (0 rows read, 2026-11-29); its /shows page lists every
// production with dates. Fixture = the real /shows listing (titles, date text, ticket links) reduced to plain markup.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const { pageToText } = createRequire(import.meta.url)('./season-page-reader.js');

test('The Company Theatre /shows page text keeps each production with its dates and ticket link inside the 24000-char prompt window', () => {
  const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'company-theatre-shows.html'), 'utf8');
  const { text, links } = pageToText(html, 'https://www.companytheatre.com/shows');
  assert.ok(text.length < 24000);
  for (const [title, dates] of [['Frozen', 'November 27–December 20'], ['Finding Neverland', 'March 12–28'], ['The Shark is Broken', 'May 7–16']]) {
    assert.ok(text.includes(`${title} ${dates}`), `${title} ${dates} missing from page text`);
  }
  assert.ok(links.includes('https://ci.ovationtix.com/35067/production/1255535'));
});

// BRO-7976: enrich-fallback-ticket-links.js compares siteHosts to a link's host with www. dropped.
test('siteHosts, when present, is an array of bare lowercase hostnames', () => {
  const bad = [];
  for (const [name, src] of Object.entries(C.SEASON_SOURCES)) {
    if (src.siteHosts === undefined) continue;
    if (!Array.isArray(src.siteHosts)) { bad.push(`${name}: not an array`); continue; }
    for (const h of src.siteHosts) {
      if (typeof h !== 'string' || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) || h.startsWith('www.')) bad.push(`${name}: ${h}`);
    }
  }
  assert.deepEqual(bad, []);
  assert.deepEqual(C.SEASON_SOURCES['Cygnet Theatre'].siteHosts, ['cygnettheatre.org']);
});
