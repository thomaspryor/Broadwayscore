import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const G = require('./growth-brief.js');
const { sendOwnerEmail, findEarlierSend } = require('./owner-email-send.js');

const win = G.lastFullWeek(new Date('2026-12-02T12:00:00Z'));
const ok = { ok: true, windowLabel: 'x' };

test('lastFullWeek: Mon-Sun UTC week before today, 4 baseline weeks', () => {
  assert.equal(win.start, '2026-11-23'); assert.equal(win.end, '2026-11-29');
  assert.equal(win.baselineStart, '2026-10-26'); assert.equal(win.baselineEnd, '2026-11-22');
  assert.equal(win.weeks.length, 5);
  assert.equal(G.lastFullWeek(new Date('2026-11-30T00:01:00Z')).start, '2026-11-23'); // Monday itself
});

test('rankMovements: ranks by absolute change, new sources have no percent', () => {
  const r = G.rankMovements([
    { label: 'a', current: 100, baseline: 300 }, { label: 'b', current: 500, baseline: 0 },
    { label: 'c', current: 10, baseline: 12 }, { label: 'd', current: 200, baseline: 190 },
  ], { minVolume: 30, topN: 5 });
  assert.deepEqual(r.map((m) => m.label), ['b', 'a', 'd']);
  assert.equal(r[0].isNew, true); assert.equal(r[0].pct, null); assert.equal(r[1].pct, -67);
});

test('attachCauses: show opening is a possible link, otherwise no cause', () => {
  const shows = new Map([['x-show', { title: 'X Show', openingDate: '2026-11-25' }]]);
  assert.match(G.attachCauses({ key: '/show/x-show', section: 'page' }, win, { shows })[0], /possible link: X Show opened on 2026-11-25/);
  assert.deepEqual(G.attachCauses({ key: '/show/other', section: 'page' }, win, { shows }), []);
  const commits = [{ date: '2026-11-26', subject: 'fix sitemap for hamilton' }];
  assert.match(G.attachCauses({ key: '/', section: 'search' }, win, { commits })[0], /possible link: change on 2026-11-26/);
  assert.deepEqual(G.attachCauses({ key: '/', section: 'page' }, win, { commits }), []);
});

test('buildBrief: prose stays under the 250-word cap even with many long movements', () => {
  const movements = Array.from({ length: 30 }, (_, i) => ({ label: `Page: ${'very long show name '.repeat(3)}${i}`, current: 900 - i, baseline: 100, delta: 800 - i, pct: 800, causes: ['possible link: something opened on 2026-11-25', 'possible link: another thing'] }));
  const b = G.buildBrief({ win, movements, sources: { posthog: ok, affiliate: ok, gsc: ok }, totals: { sessions: 5000, sessionsPct: 5 } });
  assert.ok(b.words <= G.MAX_PROSE_WORDS, `words=${b.words}`);
  assert.ok(b.shown >= 1 && b.shown < 30);
});

test('buildBrief: missing source is named, subject says Partial; no PostHog means cannot send', () => {
  const partial = G.buildBrief({ win, movements: [], sources: { posthog: ok, affiliate: ok, gsc: { ok: false, reason: 'no key' } }, totals: { sessions: 10 } });
  assert.match(partial.subject, /^Partial: /); assert.match(partial.markdown, /gsc: no key/); assert.equal(partial.canSend, true);
  const noPh = G.buildBrief({ win, movements: [], sources: { posthog: { ok: false, reason: 'down' }, affiliate: ok, gsc: ok }, totals: {} });
  assert.equal(noPh.canSend, false);
  const noSecondary = G.buildBrief({ win, movements: [], sources: { posthog: ok, affiliate: { ok: false }, gsc: { ok: false } }, totals: { sessions: 1 } });
  assert.equal(noSecondary.canSend, false);
});

test('buildBrief: em dashes never appear in generated copy', () => {
  const b = G.buildBrief({ win, movements: [{ label: 'L', current: 5, baseline: 50, delta: -45, pct: -90, causes: [] }], sources: { posthog: ok, affiliate: ok, gsc: { ok: false, reason: 'r' } }, totals: { sessions: 5, sessionsPct: -3 } });
  assert.ok(!b.markdown.includes('—')); assert.ok(!b.subject.includes('—'));
});

test('weeklyByKey buckets by UTC Monday and itemsFromSeries averages 4 baseline weeks', () => {
  const s = G.weeklyByKey([{ date: '2026-11-23', key: 'k', sessions: 3 }, { date: '2026-11-29', key: 'k', sessions: 4 }, { date: '2026-10-26', key: 'k', sessions: 40 }]);
  assert.equal(s.k['2026-11-23'], 7);
  const [it] = G.itemsFromSeries(s, win, { section: 'x' });
  assert.equal(it.current, 7); assert.equal(it.baseline, 10);
});

test('chartConfigs yields at most 3 charts', () => {
  const c = G.chartConfigs({ win, weeklyTotals: win.weeks.map((w) => ({ week: w, value: 1 })), movements: [{ label: 'a', delta: 1 }], secondary: { labels: ['a'], values: [1], title: 't' } });
  assert.ok(Object.keys(c).length <= 3);
});

test('sendOwnerEmail: transactional only, idempotency key, single recipient, id required', async () => {
  const calls = [];
  const post = async (url, body, headers) => { calls.push({ url, body, headers }); return { id: 'em_1' }; };
  const r = await sendOwnerEmail({ subject: 's', html: '<p>x</p>', to: 'a@b.co', keyPrefix: 'growth-brief', weekKey: '2026-11-23', apiKey: 'k', post });
  assert.equal(r.id, 'em_1'); assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.ok(calls[0].headers['Idempotency-Key']); assert.deepEqual(calls[0].body.to, ['a@b.co']);
  await assert.rejects(sendOwnerEmail({ subject: 's', html: 'h', to: 'a@b.co,c@d.co', keyPrefix: 'p', weekKey: 'w', apiKey: 'k', post }), /one recipient/);
  await assert.rejects(sendOwnerEmail({ subject: 's', html: 'h', to: 'a@b.co', keyPrefix: 'p', weekKey: 'w', apiKey: 'k', post: async () => ({}) }), /did not return an email id/);
});

test('class guard: growth brief sources never touch the broadcasts endpoint', () => {
  for (const f of ['./growth-brief.js', './owner-email-send.js', '../weekly-growth-brief.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/\/broadcasts/.test(src), `${f} mentions /broadcasts`);
  }
});

test('partial source (ok with a reason) is listed as missing and prefixes the subject', () => {
  const b = G.buildBrief({ win, movements: [], sources: { posthog: { ok: true, reason: 'some PostHog lists failed (landing: x)' }, affiliate: ok, gsc: ok }, totals: { sessions: 100 } });
  assert.match(b.subject, /^Partial: /); assert.match(b.markdown, /landing: x/); assert.equal(b.canSend, true);
});

test('search items carry their own unit and never reach the visits movers chart', () => {
  const items = G.gscItems([{ keys: ['https://x/a'], clicks: 50, impressions: 9000 }], [], {});
  assert.deepEqual(items.map((i) => i.unit).sort(), ['clicks', 'impressions']);
  const c = G.chartConfigs({ win, weeklyTotals: [], movements: [{ label: 'v', delta: 5 }, ...items.map((i) => ({ ...i, delta: 1 }))], secondary: null });
  assert.equal(c.movers.data.labels.length, 1);
});

test('attachCauses ignores short generic show titles in commit subjects', () => {
  const shows = new Map([['cats', { title: 'Cats', openingDate: '2020-01-01' }]]);
  const m = { key: '/show/cats', section: 'page' };
  const causes = G.attachCauses(m, win, { shows, commits: [{ date: '2026-11-25', subject: 'Fix concatenation of cats and dogs' }] });
  assert.deepEqual(causes, []);
});

test('fetchPostHog only: rejects empty and unknown selectors before any query', async () => {
  const { fetchPostHog } = require('../analyze-traffic-sources.js');
  await assert.rejects(fetchPostHog({ startDate: '2026-11-01', endDate: '2026-11-07' }, { only: [] }), /non-empty array/);
  await assert.rejects(fetchPostHog({ startDate: '2026-11-01', endDate: '2026-11-07' }, { only: ['nope'] }), /unknown query name/);
});

test('findEarlierSend: finds a delivered brief for the week, ignores bounced and other recipients, null on failure', async () => {
  const list = (data) => async () => ({ ok: true, json: async () => ({ data }) });
  const n = 'Weekly growth brief, 2026-11-23 to 2026-11-29';
  const args = { subjectNeedle: n, to: 'Me@x.co', apiKey: 'k' };
  assert.equal((await findEarlierSend({ ...args, fetchFn: list([{ id: 'e1', subject: `${n}: 7,959 visits`, to: ['me@x.co'], last_event: 'delivered' }]) })).id, 'e1');
  assert.equal(await findEarlierSend({ ...args, fetchFn: list([{ id: 'e2', subject: n, to: ['me@x.co'], last_event: 'bounced' }]) }), null);
  assert.equal(await findEarlierSend({ ...args, fetchFn: list([{ id: 'e3', subject: n, to: ['other@x.co'], last_event: 'delivered' }]) }), null);
  assert.equal(await findEarlierSend({ ...args, fetchFn: async () => { throw new Error('down'); } }), null);
});

test('explain layer: holiday context names Thanksgiving week and the comparison-week effect', () => {
  assert.match(G.calendarContext(win)[0], /Thanksgiving/);
  assert.match(G.calendarContext(G.lastFullWeek(new Date('2026-12-09T12:00:00Z')))[0], /comparison weeks included Thanksgiving/);
  assert.deepEqual(G.calendarContext(G.lastFullWeek(new Date('2026-11-04T12:00:00Z'))), []);
});

test('explain layer: concentration separates a few pages from a broad drop', () => {
  const few = [{ label: 'Page: A', current: 0, baseline: 400 }, { label: 'Page: B', current: 90, baseline: 100 }, ...Array.from({ length: 6 }, (_, i) => ({ label: `Page: P${i}`, current: 95, baseline: 100 }))];
  assert.match(G.concentration(few), /concentrated: A/);
  const broad = Array.from({ length: 20 }, (_, i) => ({ label: `Page: P${i}`, current: 50, baseline: 100 }));
  assert.match(G.concentration(broad), /spread across 20 pages/);
  assert.equal(G.concentration([{ label: 'Page: A', current: 10, baseline: 12 }]), null);
});

test('explain layer: search diagnosis tells demand from ranking', () => {
  const b = { clicks: 1000, impressions: 20000, position: 10 };
  assert.match(G.searchDiagnosis({ current: { clicks: 800, impressions: 15000, position: 10.2 }, baseline: b }), /lower demand/);
  assert.match(G.searchDiagnosis({ current: { clicks: 800, impressions: 19000, position: 12.5 }, baseline: b }), /ranking us lower/);
  assert.match(G.searchDiagnosis({ current: { clicks: 1010, impressions: 20100, position: 10 }, baseline: b }), /steady/);
  assert.equal(G.searchDiagnosis(null), null);
});

test('buildBrief: explanations are counted in the word cap and unexplained movements get one closing line', () => {
  const movements = Array.from({ length: 8 }, (_, i) => ({ label: `Channel: C${i}`, current: 100, baseline: 200, delta: -100, pct: -50, causes: [] }));
  const explain = ['Last week included Thanksgiving: holiday weeks usually run differently from ordinary weeks (travel, shopping, family plans). A dip this week may be calendar, not the site.'];
  const b = G.buildBrief({ win, movements, sources: { posthog: ok, affiliate: ok, gsc: ok }, totals: { sessions: 5000, sessionsPct: -10 }, explain });
  assert.ok(b.words <= G.MAX_PROSE_WORDS, `words=${b.words}`);
  assert.match(b.markdown, /What probably explains it/);
  assert.equal((b.markdown.match(/None of these tie to a show/g) || []).length, 1);
  assert.ok(!/cause unknown/.test(b.markdown));
});

test('buildBrief: holiday week closing line points at the holiday, not "ordinary variation"', () => {
  const movements = [{ label: 'Channel: X', current: 100, baseline: 200, delta: -100, pct: -50, causes: [] }];
  const b = G.buildBrief({ win, movements, sources: { posthog: ok, affiliate: ok, gsc: ok }, totals: { sessions: 5000, sessionsPct: -10 }, holiday: true });
  assert.match(b.markdown, /holiday is the most likely reason/);
  assert.ok(!/ordinary week-to-week variation/.test(b.markdown));
});

test('unexplainedLine: holiday week with only some movements unexplained does not claim they tie to a show', () => {
  assert.match(G.unexplainedLine(2, 5, true), /^2 of these have no link to a show date/);
  assert.match(G.unexplainedLine(3, 3, true), /^None of these tie to a show date/);
});

test('searchDiagnosis: zero-click baseline reads as new, names the search window', () => {
  const s = G.searchDiagnosis({ window: '2026-11-26 to 2026-12-02', current: { clicks: 5, impressions: 1000, position: 12 }, baseline: { clicks: 0, impressions: 900, position: 12 } });
  assert.match(s, /new, no clicks in the comparison weeks/);
  assert.ok(!/up 0%/.test(s));
  assert.match(s, /search data for 2026-11-26 to 2026-12-02/);
});

test('calendarEvents: Jan 1 flags New Year once even when Dec 31 and Jan 1 share a week', () => {
  assert.equal(G.calendarEvents('2027-01-01', '2027-01-07')[0].name, 'New Year');
  const ctx = G.calendarContext({ start: '2026-12-28', end: '2027-01-03', baselineStart: '2026-11-30', baselineEnd: '2026-12-27' });
  assert.equal((ctx[0].match(/New Year/g) || []).length, 1);
});

test('concentration: wording says share of movement among pages that moved that way, not net', () => {
  const items = [{ label: 'Page: /a', current: 0, baseline: 1000 }, { label: 'Page: /b', current: 800, baseline: 0 }, { label: 'Page: /c', current: 50, baseline: 150 }];
  assert.match(G.concentration(items), /across pages that moved that way/);
});

test('unexplainedLine: baseline-only holiday does not say nothing ties to the calendar', () => {
  const l = G.unexplainedLine(3, 3, 'baseline');
  assert.match(l, /comparison weeks included a holiday/);
  assert.ok(!/calendar/.test(l));
});
