import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { triageOpeningFinding: t } = require('../../scripts/lib/opening-date-triage.js');

// Real past cards: BRO-6792/7093 (860), BRO-7255 (Other Desert Cities)
test('next-day opening-night coverage is not flagged (past BRO-6792, 7093, 7255)', () => {
  assert.equal(t({ fieldType: 'opening', stored: '2026-10-21', discoveredDate: '2026-10-22', today: '2026-11-07', status: 'open' }).flag, false);
  assert.equal(t({ fieldType: 'opening', stored: '2026-10-18', discoveredDate: '2026-10-19', today: '2026-11-09', status: 'open' }).flag, false);
});
test('real drifts still flag', () => {
  // BRO-5556 Downstate previews shift
  assert.equal(t({ fieldType: 'previews-start', stored: '2026-10-17', discoveredDate: '2026-10-20', today: '2026-10-17', status: 'previews' }).flag, true);
  assert.equal(t({ fieldType: 'opening', stored: '2026-10-21', discoveredDate: '2026-10-24', today: '2026-11-07', status: 'open' }).flag, true);
  assert.equal(t({ fieldType: 'opening', stored: '2026-10-21', discoveredDate: '2026-10-20', today: '2026-11-07', status: 'open' }).flag, true);
  assert.equal(t({ fieldType: 'opening', stored: '2026-12-01', discoveredDate: '2026-12-02', today: '2026-11-07', status: 'open' }).flag, true);
  assert.equal(t({ fieldType: 'opening', stored: null, discoveredDate: '2026-12-02', today: '2026-11-07', status: 'open' }).flag, true);
});
test('audit script routes through the triage (guard against unwiring)', () => {
  const src = fs.readFileSync(new URL('../../scripts/audit-opening-dates.js', import.meta.url), 'utf8');
  assert.match(src, /triageOpeningFinding\(/);
});
test('still-in-previews show with past stored date flags; stored==today flags', () => {
  assert.equal(t({ fieldType: 'opening', stored: '2026-11-09', discoveredDate: '2026-11-10', today: '2026-11-10', status: 'previews' }).flag, true);
  assert.equal(t({ fieldType: 'opening', stored: '2026-11-10', discoveredDate: '2026-11-11', today: '2026-11-10', status: 'open' }).flag, true);
  assert.equal(t({ fieldType: 'opening', stored: '2026-10-21', discoveredDate: '2026-10-22', today: '2026-11-07', status: 'open' }).reason, 'next-day-opening-night-coverage');
});

// The opening-date audit's log of 2026-11-27: stored first preview Saturday 10-31, press "2026-11-02" from one
// story published 11-02 (the duplicate-card bug hid it). The same mistake as the opening-night photos.
test('a date that is only the publication day of coverage is not flagged; a delay story is', () => {
  const video = { url: 'https://www.broadwayworld.com/article/Video-Inside-the-First-Preview-of-MUCH-ADO-ABOUT-NOTHING-on-Broadway-20261102', date: '2026-11-02', publishedAt: '2026-11-02', quote: 'Step inside the first preview of Much Ado About Nothing' };
  const base = { fieldType: 'previews-start', stored: '2026-10-31', discoveredDate: '2026-11-02', today: '2026-11-27', status: 'open', sources: [video] };
  assert.deepEqual(t(base), { flag: false, reason: 'publication-date-of-coverage' });
  assert.equal(t({ ...base, fieldType: 'opening' }).flag, false, 'opened Saturday, photos Monday');
  assert.equal(t({ ...base, fieldType: 'opening', status: 'previews' }).flag, true, 'not open yet: likeliest a real delay');
  for (const sources of [undefined, [], [{ ...video, publishedAt: null }], [{ ...video, publishedAt: '2026-10-30' }], [video, { ...video, publishedAt: '2026-11-01' }],
    [{ ...video, url: 'https://playbill.com/article/much-ado-delays-first-preview' }], [{ ...video, quote: 'The first preview was postponed.' }], [{ ...video, quote: 'First previews begin tonight, November 2.' }]]) assert.equal(t({ ...base, sources }).flag, true, JSON.stringify(sources));
  for (const quote of ['Much Ado About Nothing began previews November 2.', 'The revival officially opened November 2.', 'Previews started Monday.', 'The production gave its first preview November 2.', 'Opening night took place November 2.', 'Opening night, November 2, drew a crowd.', 'The first preview was held on Monday, November 2.', null]) {
    for (const fieldType of ['previews-start', 'opening']) assert.equal(t({ ...base, fieldType, sources: [{ ...video, quote }] }).flag, true, `${fieldType}: ${quote}`);
  }
  assert.equal(t({ fieldType: 'opening', stored: '2026-11-02', discoveredDate: '2026-11-03', today: '2026-11-10', status: 'open', sources: [{ ...video, date: '2026-11-03', publishedAt: '2026-11-03', quote: 'It officially opened November 3.' }] }).flag, true, 'a day out, and the story says so');
  // The sentences on the real cards: BRO-6792/7093 and BRO-7255.
  assert.equal(t({ fieldType: 'opening', stored: '2026-10-21', discoveredDate: '2026-10-22', today: '2026-11-07', status: 'open', sources: [{ quote: "Robert De Niro, Spike Lee and More Toast Billy Crystal at 860 's Broadway Opening Night October 22nd, 2026" }] }).flag, false);
  assert.equal(t({ fieldType: 'opening', stored: '2026-10-18', discoveredDate: '2026-10-19', today: '2026-11-09', status: 'open', sources: [{ quote: 'Photo Op by Sophia Rubino \u2022 Oct 19, 2026' }] }).flag, false);
  assert.equal(t({ ...base, today: '2026-10-31' }).flag, true, 'has not happened yet');
  assert.equal(t({ ...base, stored: '2026-10-28' }).flag, true, 'five days is no weekend');
  assert.equal(t({ ...base, stored: '2026-11-03' }).flag, true, 'earlier than stored');
});
