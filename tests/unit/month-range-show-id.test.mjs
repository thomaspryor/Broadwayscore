// LIVE-DATA-LANE: reads data/shows.json (the private catalogue CI commits without a code change).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// BRO-9689: a TodayTix run window ("Degenerates (Dec-Jan)") was minted into a show id.
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)';
test('no show id or slug carries a month range', () => {
  const doc = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  const re = new RegExp(`-${MONTH}-${MONTH}-`);
  assert.deepEqual(doc.shows.filter((s) => re.test(`${s.id}-`) || re.test(`${s.slug}-`)).map((s) => s.id), []);
});
