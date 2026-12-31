// LIVE-DATA-LANE: reads data/tour-tickets.json (read by the test); data/tour-schedules.json (read by the test). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { checkShowCompleteness, hasTourTickets, hasTourSchedule } = createRequire(import.meta.url)('./check-show-freshness.js');

const tour = { id: 'x-tour-2026', status: 'open', category: 'tour', ticketLinks: [] };
const types = (s, t, sch) => checkShowCompleteness(s, t, sch).map(i => i.type);

test('open show with no links and no tour tickets is missing_tickets', () => {
  assert.ok(types(tour, {}).includes('missing_tickets'));
});
test('tour with per-stop tour-tickets entries is not missing_tickets (BRO-5455)', () => {
  const t = { 'x-tour-2026': [{ city: 'A', start: '2026-01-01', url: 'https://x', onSale: true }] };
  assert.ok(!types(tour, t).includes('missing_tickets'));
  assert.equal(hasTourTickets(tour, t), true);
});
test('empty tour-tickets array still counts as missing', () => {
  assert.ok(types(tour, { 'x-tour-2026': [] }).includes('missing_tickets'));
});
test('tour with only onSale:false rows is still missing_tickets (site shows no button)', () => {
  const t = { 'x-tour-2026': [{ city: 'A', start: '2026-01-01', url: 'https://x', onSale: false }] };
  assert.ok(types(tour, t).includes('missing_tickets'));
});
test('non-tour show is not covered by a tour-tickets key', () => {
  const t = { 'x-tour-2026': [{ city: 'A', start: '2026-01-01', url: 'https://x', onSale: true }] };
  assert.ok(types({ ...tour, category: 'broadway' }, t).includes('missing_tickets'));
});
test('show with its own ticketLinks and a closed show are not flagged', () => {
  assert.ok(!types({ ...tour, ticketLinks: [{ url: 'https://y' }] }, {}).includes('missing_tickets'));
  assert.ok(!types({ ...tour, status: 'closed' }, {}).includes('missing_tickets'));
});
test('undefined tourTickets and an on-sale row without url do not cover a tour', () => {
  assert.ok(types(tour, undefined).includes('missing_tickets'));
  assert.ok(types(tour, { 'x-tour-2026': [{ city: 'A', start: 's', onSale: true }] }).includes('missing_tickets'));
});
test('real data/tour-tickets.json keeps the {tours:{id:[rows]}} shape this check reads', async () => {
  const fs = await import('node:fs');
  const f = new URL('../data/tour-tickets.json', import.meta.url);
  if (!fs.existsSync(f)) return;
  const d = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.ok(d.tours && typeof d.tours === 'object');
  assert.ok(Object.values(d.tours).every(Array.isArray));
});

const future = { 'x-tour-2026': { stops: [{ city: 'A', start: '2099-01-01', end: '2099-01-10' }] } };
const past = { 'x-tour-2026': { stops: [{ city: 'A', start: '2000-01-01', end: '2000-01-10' }] } };
test('tour with an upcoming stop schedule and nothing on sale is medium, not missing_tickets (BRO-5455)', () => {
  const t = { 'x-tour-2026': [{ city: 'A', start: '2099-01-01', url: 'https://x', onSale: false }] };
  const issues = checkShowCompleteness(tour, t, future);
  assert.ok(!issues.some(i => i.type === 'missing_tickets'));
  assert.deepEqual(issues.find(i => i.type === 'tour_tickets_not_on_sale'), { type: 'tour_tickets_not_on_sale', severity: 'medium' });
});
test('tour whose every scheduled stop has ended stays missing_tickets', () => {
  assert.ok(types(tour, {}, past).includes('missing_tickets'));
  assert.equal(hasTourSchedule(tour, past), false);
});
test('a tour whose last stop has just been played is not missing tickets; a month later it is (BRO-10359)', () => {
  const ended = { 'x-tour-2026': { stops: [{ city: 'A', start: '2026-12-29', end: '2026-12-30' }] } };
  assert.equal(hasTourSchedule(tour, ended, '2026-12-31'), true);
  assert.equal(hasTourSchedule(tour, ended, '2027-02-15'), false);
});
test('a schedule never downgrades a non-tour show, and a stop with only a start date counts', () => {
  assert.ok(types({ ...tour, category: 'regional' }, {}, future).includes('missing_tickets'));
  assert.equal(hasTourSchedule(tour, { 'x-tour-2026': { stops: [{ start: '2099-02-01' }] } }), true);
  assert.equal(hasTourSchedule(tour, { 'x-tour-2026': { stops: [] } }), false);
  assert.equal(hasTourSchedule(tour, undefined), false);
});
test('real data/tour-schedules.json keeps the {tours:{id:{stops:[]}}} shape this check reads', async () => {
  const fs = await import('node:fs');
  const f = new URL('../data/tour-schedules.json', import.meta.url);
  if (!fs.existsSync(f)) return;
  const d = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.ok(d.tours && typeof d.tours === 'object');
  assert.ok(Object.values(d.tours).every(e => Array.isArray(e.stops)));
});

test('BRO-8535: a regional show with an on-sale matched TodayTix listing is not missing_tickets', () => {
  const show = { id: 'cult-of-love-regional-2026', category: 'regional', status: 'open', ticketLinks: [] };
  assert.equal(hasTourTickets(show, {}, { 'cult-of-love-regional-2026': { url: 'u', onSale: true } }), true);
  assert.equal(hasTourTickets(show, {}, { 'cult-of-love-regional-2026': { url: 'u', onSale: false } }), false);
  assert.equal(hasTourTickets(show, {}), false);
});

// BRO-7833: the site's poster slot falls back poster -> thumbnail -> hero
// (ShowImage source chains), so a show whose thumbnail or hero renders is not
// a blank-poster gap. Only a show with no renderable image at all is high.
test('no poster but a renderable thumbnail or hero is medium poster_from_fallback, not missing_poster (BRO-7833)', () => {
  const { posterRendersFromFallback } = createRequire(import.meta.url)('./check-show-freshness.js');
  const base = { id: 'p-regional-2026', status: 'open', category: 'regional' };
  const thumbOnly = { ...base, images: { poster: null, thumbnail: 'https://cdn.example.com/t.jpg', hero: null } };
  const heroOnly = { ...base, images: { poster: null, thumbnail: null, hero: 'https://cdn.example.com/h.jpg' } };
  for (const s of [thumbOnly, heroOnly]) {
    const issues = checkShowCompleteness(s, {}, {});
    assert.ok(!issues.some(i => i.type === 'missing_poster'), `${JSON.stringify(s.images)} renders an image`);
    assert.deepEqual(issues.find(i => i.type === 'poster_from_fallback'), { type: 'poster_from_fallback', severity: 'medium' });
    assert.equal(posterRendersFromFallback(s), true);
  }
});
test('no renderable image at all (none, or only phantom local paths) stays high missing_poster (BRO-7833)', () => {
  const base = { id: 'p-regional-2026', status: 'open', category: 'regional' };
  const none = { ...base, images: { poster: null, thumbnail: null, hero: null } };
  const phantom = { ...base, images: { poster: null, thumbnail: '/images/shows/__no-such-show__/thumbnail.jpg', hero: null } };
  for (const s of [none, phantom, { ...base }]) {
    const issues = checkShowCompleteness(s, {}, {});
    assert.deepEqual(issues.find(i => i.type === 'missing_poster'), { type: 'missing_poster', severity: 'high' });
    assert.ok(!issues.some(i => i.type === 'poster_from_fallback'));
  }
});
test('a phantom (non-empty, no file) poster path stays high even with a good thumbnail (BRO-7833, Codex review)', () => {
  const s = { id: 'p-regional-2026', status: 'open', category: 'regional',
    images: { poster: '/images/shows/__no-such-show__/poster.jpg', thumbnail: 'https://cdn.example.com/t.jpg', hero: null } };
  const issues = checkShowCompleteness(s, {}, {});
  assert.deepEqual(issues.find(i => i.type === 'missing_poster'), { type: 'missing_poster', severity: 'high' });
  assert.ok(!issues.some(i => i.type === 'poster_from_fallback'));
});
test('a show with its poster on disk gets neither poster issue (BRO-7833)', () => {
  const s = { id: 'p', status: 'open', images: { poster: 'https://cdn.example.com/p.jpg', thumbnail: null } };
  const t = checkShowCompleteness(s, {}, {}).map(i => i.type);
  assert.ok(!t.includes('missing_poster') && !t.includes('poster_from_fallback'));
});
