/**
 * BRO-9116 Round 2: the app's Cast changes feed (src/lib/mobile-cast-changes.ts).
 * Calls the real builder (CLAUDE.md rule 15) on fixture events: no data files are read.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCastChangesMobile, castChangesNote, eventPhrase, shortDate, EVENTS_PER_ROW } from '../../src/lib/mobile-cast-changes';
import type { RowShow } from '../../src/lib/mobile-collections';
import type { CastEvent } from '../../src/lib/data-types';

const ev = (o: Partial<CastEvent>): CastEvent => ({ type: 'arrival', name: 'Ann Lee', role: 'Elphaba', ...o } as CastEvent);
const show = (id: string, status = 'open'): RowShow => ({ id, title: id.toUpperCase(), status } as RowShow);
const rowOf = (s: RowShow, note: string | null): [string, string, null, null, string | null] => [s.id, s.title, null, null, note];

test('shortDate and eventPhrase', () => {
  assert.equal(shortDate('2027-01-06'), 'Jan 6');
  assert.equal(shortDate(undefined), null);
  assert.equal(eventPhrase(ev({ date: '2027-01-06' })), 'Joining: Ann Lee (Elphaba), Jan 6');
  assert.equal(eventPhrase(ev({ type: 'departure', date: '2027-02-01' })), 'Leaving: Ann Lee (Elphaba), Feb 1');
  assert.equal(eventPhrase(ev({ type: 'absence', role: '', date: '2027-03-01', endDate: '2027-03-05' })), 'Out: Ann Lee, Mar 1–Mar 5');
  assert.equal(eventPhrase(ev({ type: 'closure', date: '2027-05-30' })), 'Show closes May 30');
  assert.equal(eventPhrase(ev({ type: 'note', note: 'Extended through Jan 3' })), 'Extended through Jan 3');
  assert.equal(shortDate('2027-05-30', 2026), 'May 30, 2027', 'another year is spelled out');
  assert.equal(eventPhrase(ev({ type: 'closure', date: '2027-05-30' }), 2027), 'Show closes May 30');
});

test('castChangesNote: closures and departures first, capped with a count', () => {
  const note = castChangesNote([
    ev({ date: '2027-01-06' }), ev({ type: 'departure', name: 'Bo', role: '', date: '2027-01-05' }),
    ev({ type: 'closure', date: '2027-06-01' }), ev({ type: 'absence', name: 'Cy', role: '' }), ev({ type: 'note', note: 'x' }),
  ]);
  assert.equal(note, `Show closes Jun 1 · Leaving: Bo, Jan 5 · Joining: Ann Lee (Elphaba), Jan 6 · +${5 - EVENTS_PER_ROW} more`);
});

test('buildCastChangesMobile: the web page selection and order', () => {
  const feed = buildCastChangesMobile({
    generatedAt: 'G', lastUpdated: '2026-12-11', rowOf,
    items: [
      { show: show('late'), events: [ev({ date: '2027-03-01' })] },
      { show: show('soon'), events: [ev({ date: '2027-01-01' })] },
      { show: show('undated'), events: [ev({})] },
      { show: show('closed', 'closed'), events: [ev({ date: '2027-01-01' })] },
      { show: show('opening-cast', 'previews'), events: [ev({ date: '2027-01-01' })] },
      { show: show('previews-change', 'previews'), events: [ev({ type: 'departure', date: '2027-02-01' })] },
      { show: show('none'), events: [] },
    ],
  });
  assert.equal(feed.path, '/cast-changes');
  assert.deepEqual(feed.sections[0].rows.map((r) => r[0]), ['soon', 'previews-change', 'late', 'undated']);
  assert.deepEqual(buildCastChangesMobile({ generatedAt: 'G', lastUpdated: null, rowOf, items: [] }).sections, []);
});
