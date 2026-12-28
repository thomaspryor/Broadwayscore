// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-7239 class guard: every launched-hub show with a closingDate must say where it came from,
// and an open hub show may not carry a sourced closing date that has already passed.
// timebomb-audit-exempt-test: open hub shows are not past a sourced closing date | live data: the daily closer keeps these current, so a shifted clock always finds runs that will have closed by then
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const hubs = JSON.parse(fs.readFileSync('data/city-hubs.json', 'utf8')).hubs;
const raw = JSON.parse(fs.readFileSync('data/shows.json', 'utf8'));
const shows = Array.isArray(raw) ? raw : raw.shows;
const finderCities = Object.entries(hubs).filter(([, h]) => h.finder && h.launched).map(([slug]) => slug);
const hubShows = shows.filter((s) => finderCities.includes(s.city));

test('hub shows with a closingDate carry a closingDateSource', { skip: hubShows.length === 0 }, () => {
  const bad = hubShows.filter((s) => s.closingDate && !s.closingDateSource).map((s) => s.id);
  assert.deepEqual(bad, []);
});

test('open hub shows are not past a sourced closing date', { skip: hubShows.length === 0 }, () => {
  // auto-close-expired-shows.js runs once a day inside update-show-status.yml (cron 08:00 UTC,
  // observed starting ~16:30 UTC), so a run that closed yesterday is still 'open' until that
  // day's pass. Flag only runs whose closing date is three or more days back, so a closer run delayed
  // past midnight UTC still gets its full cycle (Codex review) (BRO-8915; the 2026-12-06 closings tripped this at 01:00 UTC).
  const cutoff = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const bad = hubShows
    .filter((s) => s.status !== 'closed' && s.closingDate && s.closingDateSource !== 'estimated' && s.closingDate < cutoff)
    .map((s) => s.id);
  assert.deepEqual(bad, []);
});
