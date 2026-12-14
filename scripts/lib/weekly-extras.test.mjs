import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const X = require('./weekly-extras.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

// The Dec 7 growth brief's real numbers (BRO-9305).
const dec7 = {
  builtAt: new Date().toISOString(),
  calendar: ['The comparison weeks included Thanksgiving, which can make a normal week look like growth.'],
  search: { current: { impressions: 128806, clicks: 2596, position: 10.5 }, baseline: { impressions: 109158, clicks: 2520, position: 9.3 } },
  affiliate: { commission: 227, baseline: 248, clicks: 410 },
};

test('more impressions with a worse average spot reads as growth, not a ranking problem (the Dec 7 brief got this wrong)', () => {
  const l = X.searchLine(dec7.search);
  assert.match(l, /128,806 times \(up 18%\)/);
  assert.match(l, /2,596 times \(about usual\)|2,596 times \(up 3%\)/);
  assert.match(l, /new searches rather than a lower ranking/);
  assert.doesNotMatch(l, /ranking us (a bit )?lower/);
});

test('a worse spot without more searches is a real slip', () => {
  const l = X.searchLine({ current: { impressions: 100000, clicks: 2000, position: 11 }, baseline: { impressions: 100000, clicks: 2300, position: 9.5 } });
  assert.match(l, /ranking the site a bit lower/);
});

test('extras paragraph lands right after In short; tiles swap Top referrer/Top country for commission and search', () => {
  const md = '# Your traffic, week of Nov 30\n\n**In short.** Last week the site had 8,402 visits.\n\n## What\'s working\n';
  const out = X.insertExtras(md, dec7);
  const lines = out.split('\n');
  const i = lines.findIndex((l) => l.startsWith('**In short.**'));
  assert.match(lines[i + 2], /^\*\*Search, ticket sales and the calendar\.\*\* The comparison weeks included Thanksgiving/);
  assert.match(lines[i + 2], /earned \$227 in commission, down 8% on a typical week \(\$248\), from 410 ticket clicks\./);
  const tiles = X.mergeTiles([{ label: 'Visits' }, { label: 'Top referrer' }, { label: 'Top country' }], dec7);
  assert.deepEqual(tiles.map((t) => t.label), ['Visits', 'Ticket commission', 'Google search clicks']);
  assert.equal(tiles[1].value, '$227');
  assert.equal(tiles[1].lines[0], '−8% vs typical week');
});

test('a failed source is named, never silently dropped', () => {
  const p = X.extrasMarkdown({ calendar: [], search: { error: 'Search Console did not load (403)' }, affiliate: { error: 'ticket sales data was incomplete (impact: 500)' } });
  assert.match(p, /Not in this email: Search Console did not load \(403\); ticket sales data was incomplete/);
  const t = X.extrasTiles({ search: { error: 'x' }, affiliate: { error: 'y' } });
  assert.deepEqual(t.map((x) => x.value), ['—', '—']);
});

test('loadExtras: no path is off, a missing or stale file says so', (t) => {
  assert.equal(X.loadExtras(null), null);
  const dir = makeTmpDir(t, 'wx-');
  assert.match(X.loadExtras(path.join(dir, 'nope.json')).search.error, /did not run/);
  const f = path.join(dir, 'old.json');
  fs.writeFileSync(f, JSON.stringify({ ...dec7, builtAt: '2026-01-01T00:00:00Z' }));
  assert.match(X.loadExtras(f).search.error, /out of date/);
});

test('buildExtras uses the last full Monday-Sunday week and keeps going when a source throws', async () => {
  const x = await require('./weekly-extras-gather.js').buildExtras({ now: new Date('2026-12-07T12:00:00Z'), gather: { gatherAffiliate: async () => ({ error: 'boom' }), gatherSearch: async () => ({ error: 'bang' }) } });
  assert.deepEqual(x.week, { start: '2026-11-30', end: '2026-12-06' });
  assert.ok(x.calendar.some((l) => /Thanksgiving/.test(l)));
});

test('calendar: Thanksgiving in the comparison weeks, Christmas in the week itself', () => {
  assert.equal(X.calendarEvents('2026-11-01', '2026-11-30').find((e) => e.name === 'Thanksgiving').date, '2026-11-26');
  assert.match(X.calendarContext(X.lastFullWeek(new Date('2026-12-07T12:00:00Z')))[0], /^The comparison weeks included Thanksgiving/);
  assert.match(X.calendarContext(X.lastFullWeek(new Date('2026-12-28T12:00:00Z')))[0], /^Last week included Christmas/);
  assert.deepEqual(X.calendarContext(X.lastFullWeek(new Date('2026-10-19T12:00:00Z'))), []);
});

test('extras are never dropped when the summary has no "In short" line; search names its dates (BRO-9305 review)', () => {
  const { insertExtras, searchLine } = createRequire(import.meta.url)('./weekly-extras.js');
  const x = { affiliate: { commission: 100, baseline: 100, clicks: 50 }, search: { error: 'x' }, calendar: null };
  const out = insertExtras('# Heading\n\nNo short line here.', x);
  assert.match(out, /^\*\*Search, ticket sales and the calendar\.\*\*/);
  const l = searchLine({ end: '2026-12-11', current: { clicks: 100, impressions: 1000, position: 9 }, baseline: { clicks: 100, impressions: 1000, position: 9 } });
  assert.match(l, /^In the 7 days to Dec 11/);
});

test('extras with an unreadable build time count as out of date (BRO-9305 review)', (t) => {
  const { loadExtras } = createRequire(import.meta.url)('./weekly-extras.js');
  const dir = makeTmpDir(t, 'wx-');
  const p = path.join(dir, 'x.json');
  fs.writeFileSync(p, JSON.stringify({ builtAt: 'not a date', affiliate: {} }));
  assert.match(loadExtras(p).search.error, /out of date/);
});
