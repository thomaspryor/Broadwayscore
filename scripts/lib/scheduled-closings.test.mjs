import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { countScheduledClosingsSince } = require('./scheduled-closings.js');

const now = new Date('2026-11-02T12:54:00Z');
const baseline = { openShowIds: ['a', 'b', 'c', 'd', 'e'] };

test('counts only baseline-open shows now closed on or before their closingDate', () => {
  const shows = [
    { id: 'a', status: 'closed', closingDate: '2026-11-01' }, // scheduled closing: counted
    { id: 'b', status: 'closed', closingDate: '2026-11-02' }, // today: counted
    { id: 'c', status: 'closed', closingDate: '2026-11-05' }, // closed early, not on schedule
    { id: 'd', status: 'open', closingDate: '2026-11-01' },   // still open
    { id: 'z', status: 'closed', closingDate: '2026-11-01' }, // was not open at baseline
    { id: 'e', status: 'closed' },                            // no date
  ];
  assert.equal(countScheduledClosingsSince(shows, baseline, now), 2);
});

test('a show missing from shows.json is never excused', () => {
  assert.equal(countScheduledClosingsSince([], baseline, now), 0);
});

test('legacy baseline without openShowIds excuses nothing', () => {
  const shows = [{ id: 'a', status: 'closed', closingDate: '2026-11-01' }];
  assert.equal(countScheduledClosingsSince(shows, { openShows: 50 }, now), 0);
  assert.equal(countScheduledClosingsSince(shows, null, now), 0);
  assert.equal(countScheduledClosingsSince(null, baseline, now), 0);
});

// BRO-9607: approved retirements after the baseline excuse the total-show drop.
const { countRetiredSince } = require('./scheduled-closings.js');
const base9607 = { updatedAt: '2026-12-18T18:14:52.835Z' };

test('counts shows retired after the baseline and absent from shows.json', () => {
  const retired = [
    { id: 'evita-2027', retiredAt: '2026-12-18T22:49:38.403Z' }, // after baseline, gone: counted
    { id: 'evita-2027', retiredAt: '2026-12-18T22:49:38.403Z' }, // duplicate entry: once
    { id: 'old', retiredAt: '2026-12-13T23:27:02.982Z' },        // before baseline
    { id: 'back', retiredAt: '2026-12-19T01:00:00Z' },           // still in shows.json
    { id: 'nodate' },                                            // no retiredAt
  ];
  assert.equal(countRetiredSince([{ id: 'back' }, { id: 'x' }], retired, base9607), 1);
});

test('baseline without updatedAt, or bad inputs, excuses nothing', () => {
  const retired = [{ id: 'evita-2027', retiredAt: '2026-12-18T22:49:38.403Z' }];
  assert.equal(countRetiredSince([], retired, { totalShows: 1 }), 0);
  assert.equal(countRetiredSince([], retired, null), 0);
  assert.equal(countRetiredSince(null, retired, base9607), 0);
  assert.equal(countRetiredSince([], { not: 'array' }, base9607), 0);
});

test('onlyIds restricts the retirement count (open-show excuse)', () => {
  const retired = [
    { id: 'was-open', retiredAt: '2026-12-18T22:00:00Z' },
    { id: 'was-upcoming', retiredAt: '2026-12-18T22:00:00Z' },
  ];
  assert.equal(countRetiredSince([], retired, base9607, { onlyIds: ['was-open'] }), 1);
  assert.equal(countRetiredSince([], retired, base9607, { onlyIds: [] }), 0);
  assert.equal(countRetiredSince([], retired, base9607), 2);
});
