// BRO-9584: the pick-a-date page against the real data files (live data lane: these
// read data/*.json, which CI commits to without a code change).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const W = require('../../src/lib/whats-playing.js');

const open = (id, extra = {}) => ({ id, status: 'open', openingDate: '2026-01-01', ...extra });

test('index size cap with the real schedule file, and the index stays inside the horizon', () => {
  const sched = JSON.parse(readFileSync(new URL('../../data/show-schedules.json', import.meta.url))).shows;
  // Every scheduled show of one city, as if all were running: a worst case for size.
  // No page or feed indexes both cities at once (BRO-10206: the trip planner has one file per city).
  const LONDON = /-(west-end|off-west-end)-/;
  // Start at the schedule file's own current Monday so the days measured always hold real weeks.
  const from = JSON.parse(readFileSync(new URL('../../data/show-schedules.json', import.meta.url))).currentMonday.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  const ttWorst = JSON.parse(readFileSync(new URL('../../data/todaytix-showtimes.json', import.meta.url))).shows;
  for (const [city, inCity] of [['New York', (id) => !LONDON.test(id)], ['London', (id) => LONDON.test(id)]]) {
    const shows = Object.keys(sched).filter(inCity).map((id) => open(id));
    assert.ok(shows.length > 20, `${city} has scheduled shows`);
    const idx = W.buildIndex(shows, (id) => sched[id], from, (id) => ttWorst[id] && ttWorst[id].showtimes);
    assert.ok(W.indexBytes(idx) <= W.INDEX_MAX_BYTES, `${city} index is ${W.indexBytes(idx)} bytes, cap ${W.INDEX_MAX_BYTES}`);
    assert.ok(idx.last <= W.addDays(from, W.HORIZON_DAYS));
    assert.ok(Object.values(idx.days).some((d) => d.p.length > 0), `${city} index holds real performances`);
  }
  // The page's own set (Broadway + Off-Broadway, open or previews) is far smaller.
  let all;
  try { all = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url))); } catch { return; }
  const list = Array.isArray(all) ? all : all.shows;
  const real = list.filter((s) => (s.category === 'broadway' || s.category === 'off-broadway') && (s.status === 'open' || s.status === 'previews'));
  const ttAll = JSON.parse(readFileSync(new URL('../../data/todaytix-showtimes.json', import.meta.url))).shows;
  const ri = W.buildIndex(real, (id) => sched[id], from, (id) => ttAll[id] && ttAll[id].showtimes);
  assert.ok(W.indexBytes(ri) <= 120 * 1024, `page index is ${W.indexBytes(ri)} bytes`);
});

test('real data: dropping the whole schedule file keeps the same shows on the same days', () => {
  const sched = JSON.parse(readFileSync(new URL('../../data/show-schedules.json', import.meta.url))).shows;
  const tts = JSON.parse(readFileSync(new URL('../../data/todaytix-showtimes.json', import.meta.url))).shows;
  const shows = Object.keys(tts).filter((id) => sched[id]).map((id) => open(id));
  assert.ok(shows.length > 20, 'ticket listings and schedules overlap on real shows');
  const from = W.nyToday(new Date());
  const getTT = (id) => tts[id] && tts[id].showtimes;
  const withS = W.buildIndex(shows, (id) => sched[id], from, getTT);
  const withoutS = W.buildIndex(shows, () => undefined, from, getTT);
  // Past a show's last listed day the schedule may still add a day, which is the fallback working, so compare inside the listings.
  const range = (id) => { const k = Object.keys(tts[id].showtimes).sort(); return [k[0], k[k.length - 1]]; };
  const inside = (id, day) => { const [lo, hi] = range(id); return day >= lo && day <= hi; };
  // The schedule may add a slot the listings dropped, or a day past them; it never removes a listed performance.
  const rows = (idx, day) => new Map(W.playingOn(idx, day).playing.filter((p) => inside(p.id, day)).map((p) => [p.id, `${p.m ? 'm' : ''}${p.e ? 'e' : ''}`]));
  let checked = 0;
  for (let d = from; d <= W.addDays(from, 60); d = W.addDays(d, 1)) {
    const a = rows(withoutS, d);
    const bb = rows(withS, d);
    for (const [id, f] of a) assert.ok(bb.has(id) && [...f].every((c) => bb.get(id).includes(c)), `${id} on ${d}`);
    if (a.size) checked += 1;
  }
  assert.ok(checked > 30, 'real days with performances were compared');
});

