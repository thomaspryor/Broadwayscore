/**
 * Playbill photo reading (BRO-10205): cleanup of the model's answer. It reads
 * a user's photo, so every value is untrusted until it passes here.
 *
 * Run: node --test tests/unit/playbill-photo-normalize.test.mjs
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import {
  MAX_PLAYBILL_SHOWS,
  PLAYBILL_OUTPUT_SCHEMA,
  kindOf,
  normalizePlaybillShows,
  reservationArgs,
} from '../../supabase/functions/theatr-screenshot-import/playbill.mjs';

const TODAY = '2026-12-29';
const row = (over = {}) => ({ title: 'Hadestown', venue: 'Walter Kerr Theatre', date: null, year: 2019, yearPrinted: true, confident: true, ...over });
const clean = (...shows) => normalizePlaybillShows({ shows, unreadable_images: 0 }, TODAY);

describe('normalizePlaybillShows', () => {
  it('keeps a well-read cover as is', () => {
    assert.deepStrictEqual(clean(row()), { shows: [row()], dropped: 0, unnamed: 0 });
  });

  it('drops rows with no title and survives a malformed answer', () => {
    assert.deepStrictEqual(clean(row({ title: '  ' }), row({ title: 42 }), null), { shows: [], dropped: 3, unnamed: 0 });
    for (const bad of [null, {}, { shows: 'x' }, []]) {
      assert.deepStrictEqual(normalizePlaybillShows(bad, TODAY), { shows: [], dropped: 0, unnamed: 0 });
    }
  });

  it('nulls impossible, ancient and future dates and years', () => {
    for (const date of ['2024-02-30', '1850-01-01', '2027-01-15', 'June 2019', 20190601]) {
      assert.strictEqual(clean(row({ date })).shows[0].date, null, String(date));
    }
    assert.strictEqual(clean(row({ date: '2019-06-01' })).shows[0].date, '2019-06-01');
    for (const year of [1492, 2090, 2019.5, '2019']) assert.strictEqual(clean(row({ year })).shows[0].year, null, String(year));
  });

  it('merges one programme seen twice but keeps two productions of a title', () => {
    const { shows } = clean(row(), row(), row({ title: 'Gypsy', venue: 'St. James Theatre', year: 2008 }), row({ title: 'Gypsy', venue: 'Majestic Theatre', year: 2024 }));
    assert.deepStrictEqual(shows.map((s) => `${s.title} ${s.year}`), ['Hadestown 2019', 'Gypsy 2008', 'Gypsy 2024']);
    const bare = { title: 'Macbeth', venue: null, year: null };
    assert.strictEqual(clean(row(bare), row(bare)).shows.length, 2, 'title-only covers may be different productions');
  });

  it('calls a year printed only when the model says so and there is one', () => {
    assert.strictEqual(clean(row({ yearPrinted: undefined })).shows[0].yearPrinted, false);
    assert.strictEqual(clean(row({ year: null })).shows[0].yearPrinted, false);
  });

  it('counts covers it could not name', () => {
    for (const [given, want] of [[3, 3], [-1, 0], ['2', 0], [1e9, MAX_PLAYBILL_SHOWS]]) {
      assert.strictEqual(normalizePlaybillShows({ shows: [], unnamed_items: given }, TODAY).unnamed, want);
    }
  });

  it('caps a runaway answer', () => {
    const { shows, dropped } = clean(...Array.from({ length: MAX_PLAYBILL_SHOWS + 5 }, (_, i) => row({ title: `Show ${i}` })));
    assert.strictEqual(shows.length, MAX_PLAYBILL_SHOWS);
    assert.strictEqual(dropped, 5);
  });

  it('asks the model for exactly the fields it reads', () => {
    const item = PLAYBILL_OUTPUT_SCHEMA.properties.shows.items;
    assert.deepStrictEqual(Object.keys(item.properties).sort(), [...item.required].sort());
    assert.deepStrictEqual(Object.keys(clean(row()).shows[0]).sort(), [...item.required].sort());
  });
});

describe('limits', () => {
  it('counts each kind on its own, and an older app with no kind as Theatr', () => {
    assert.deepStrictEqual([{}, { kind: 'playbill' }, { kind: 'x' }, { kind: null }].map(kindOf), ['theatr', 'playbill', null, null]);
    assert.deepStrictEqual(reservationArgs('u', 2, 'playbill'), { p_user_id: 'u', p_image_count: 2, p_user_hourly: 40, p_user_daily: 120, p_all_daily: 300, p_kind: 'playbill' });
    assert.deepStrictEqual(reservationArgs('u', 6, 'theatr'), { p_user_id: 'u', p_image_count: 6, p_user_hourly: 15, p_user_daily: 60, p_all_daily: 300, p_kind: 'theatr' });
  });
});

describe('theatr-screenshot-import index.ts', () => {
  const src = readFileSync(new URL('../../supabase/functions/theatr-screenshot-import/index.ts', import.meta.url), 'utf8');
  it('checks images and spend limits before a Playbill photo reaches the model', () => {
    const order = ['validateImages(body)', 'kindOf(body)', 'await checkAndLogRateLimit(', "if (limit !== 'ok')", 'messages.create('].map((s) => src.indexOf(s));
    assert.ok(order.every((n) => n > 0), JSON.stringify(order));
    assert.deepStrictEqual(order, [...order].sort((a, b) => a - b));
  });
});
