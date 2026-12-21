// Unit tests for the getting-started series (BRO-9316):
// scripts/lib/welcome-series.js (who and when) and welcome-series-templates.js (copy).
// Run: node --test scripts/lib/welcome-series.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const s = require('./welcome-series.js');
const t = require('./welcome-series-templates.js');

const NY = 'America/New_York';

test('switch is OFF (null) or a UTC switch-on time, and off means nobody is eligible', () => {
  if (s.SERIES_SEND_FROM !== null) {
    assert.match(s.SERIES_SEND_FROM, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(!Number.isNaN(Date.parse(s.SERIES_SEND_FROM)));
    assert.equal(s.seriesEligible({ userId: 'x', createdAt: '2026-01-01T00:00:00Z' }).reason, 'before-switch');
  }
  assert.deepEqual(s.seriesEligible({ userId: 'x', createdAt: '2027-01-01T00:00:00Z' }, null), { eligible: false, reason: 'off' });
});

test('paths follow the owner-approved split', () => {
  assert.equal(s.classifyPath({ rated: 3 }), 'A');
  assert.equal(s.classifyPath({ rated: 9, want: 4 }), 'A');
  assert.equal(s.classifyPath({ rated: 1, seenNoStars: 3 }), 'B');
  assert.equal(s.classifyPath({ rated: 2 }), 'B');
  assert.equal(s.classifyPath({ want: 2 }), 'C');
  assert.equal(s.classifyPath({ seenNoStars: 1 }), 'D');
  assert.equal(s.classifyPath({ seenNoStars: 1, want: 5 }), 'D', 'a Seen show is one step from a rating');
  assert.equal(s.classifyPath({ viewed: 4 }), 'E');
  assert.equal(s.classifyPath({}), 'F');
});

test('control group is about 1 in 5 and stable per account', () => {
  let n = 0;
  for (let i = 0; i < 5000; i++) if (s.isHoldout(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)) n++;
  assert.ok(n > 900 && n < 1100, `holdout share ${n / 5000}`);
  assert.equal(s.isHoldout('abc'), s.isHoldout('abc'));
  assert.equal(s.seriesEligible({ userId: 'u', createdAt: '2026-01-01T00:00:00Z' }, '2027-01-01T00:00:00Z').reason, 'before-switch');
});

test('control group ends after 12 weeks', () => {
  const from = '2027-01-04T15:00:00Z';
  assert.equal(s.inHoldoutWindow('2027-01-05T00:00:00Z', from), true);
  assert.equal(s.inHoldoutWindow('2027-04-01T00:00:00Z', from), false);
});

test('E and F get the welcome one hour after sign-up, A-D the next evening at 6pm local', () => {
  const created = '2027-01-05T14:10:00Z'; // Tue 9:10am New York
  assert.equal(s.baseDueAt('welcome', 'E', created, NY).toISOString(), '2027-01-05T15:10:00.000Z');
  assert.equal(s.baseDueAt('welcome', 'A', created, NY).toISOString(), '2027-01-06T23:00:00.000Z');
  assert.equal(s.baseDueAt('welcome', 'A', created, 'Europe/London').toISOString(), '2027-01-06T18:00:00.000Z');
  assert.equal(s.baseDueAt('note', 'B', created, NY).toISOString(), '2027-01-07T23:00:00.000Z');
  assert.equal(s.baseDueAt('day10', 'B', created, NY).toISOString(), '2027-01-15T23:00:00.000Z');
});

test('6pm holds across a DST change', () => {
  // US clocks spring forward 2027-03-14.
  assert.equal(s.eveningAfter(new Date('2027-03-13T15:00:00Z'), 1, NY).toISOString(), '2027-03-14T22:00:00.000Z');
});

test('evening sends move off Sunday, Thursday and opening nights, never skipped', () => {
  const sat = new Date('2027-01-09T23:00:00Z'); // Saturday 6pm NY
  assert.equal(s.deferDue(sat, { tz: NY }).toISOString(), sat.toISOString());
  const sun = new Date('2027-01-10T23:00:00Z');
  assert.equal(s.deferDue(sun, { tz: NY }).toISOString(), '2027-01-11T23:00:00.000Z', 'Sunday -> Monday');
  const thu = new Date('2027-01-07T23:00:00Z');
  assert.equal(s.deferDue(thu, { tz: NY }).toISOString(), '2027-01-08T23:00:00.000Z', 'Thursday -> Friday');
  const tue = new Date('2027-01-05T23:00:00Z');
  assert.equal(s.deferDue(tue, { tz: NY, openingDays: new Set(['2027-01-05']) }).toISOString(), '2027-01-06T23:00:00.000Z');
  // Wednesday opening night, Thursday quiet: lands Friday.
  const wed = new Date('2027-01-06T23:00:00Z');
  assert.equal(s.deferDue(wed, { tz: NY, openingDays: new Set(['2027-01-06']) }).toISOString(), '2027-01-08T23:00:00.000Z');
});

test('the within-the-hour welcome is not held for a quiet day', () => {
  const sunMorning = new Date('2027-01-10T15:00:00Z');
  assert.equal(s.deferDue(sunMorning, { tz: NY, evening: false }).toISOString(), sunMorning.toISOString());
});

test('never two series emails within 20 hours', () => {
  const due = new Date('2027-01-06T23:00:00Z');
  const last = new Date('2027-01-06T15:00:00Z');
  assert.equal(s.deferDue(due, { tz: NY, lastSentAt: last }).toISOString(), '2027-01-08T23:00:00.000Z',
    'Wednesday too soon -> Thursday is quiet -> Friday');
});

test('nextAction walks welcome, note, day 10 in order', () => {
  const created = '2027-01-04T14:00:00Z'; // Monday
  const base = { createdAt: created, path: 'B', tz: NY };
  assert.equal(s.nextAction({ ...base, now: new Date('2027-01-04T14:30:00Z') }).action, 'wait');
  const w = s.nextAction({ ...base, now: new Date('2027-01-05T23:05:00Z') });
  assert.deepEqual(w, { action: 'send', step: 'welcome', path: 'B' });
  const hist = { welcome: { at: '2027-01-05T23:05:00Z', status: 'sent' } };
  const n = s.nextAction({ ...base, history: hist, now: new Date('2027-01-06T23:30:00Z') });
  assert.equal(n.action, 'send');
  assert.equal(n.step, 'note');
  const h2 = { ...hist, note: { at: '2027-01-06T23:30:00Z', status: 'sent' } };
  // Day 10 from Monday the 4th is Thursday the 14th: quiet, so Friday.
  assert.equal(s.nextAction({ ...base, history: h2, now: new Date('2027-01-14T23:30:00Z') }).action, 'wait');
  assert.equal(s.nextAction({ ...base, history: h2, now: new Date('2027-01-15T23:30:00Z') }).step, 'day10');
  const done = { ...h2, day10: { at: '2027-01-15T23:30:00Z', status: 'skipped' } };
  assert.equal(s.nextAction({ ...base, history: done, now: new Date('2027-02-01T00:00:00Z') }).action, 'done');
});

test('a step that could not go out in its window is recorded as missed', () => {
  const r = s.nextAction({ createdAt: '2027-01-04T14:00:00Z', path: 'A', tz: NY, now: new Date('2027-01-07T12:00:00Z') });
  assert.deepEqual(r, { action: 'miss', step: 'welcome' });
});

test('day 10: Scorecard only when it moved, news only for path E', () => {
  assert.equal(s.day10Kind({ path: 'A', seenCount: 5, addedSinceWelcome: 1, newsCount: 0 }), 'scorecard');
  assert.equal(s.day10Kind({ path: 'A', seenCount: 5, addedSinceWelcome: 0, newsCount: 0 }), null);
  assert.equal(s.day10Kind({ path: 'B', seenCount: 2, addedSinceWelcome: 1, newsCount: 0 }), null);
  assert.equal(s.day10Kind({ path: 'E', seenCount: 0, addedSinceWelcome: 0, newsCount: 1 }), 'news');
  assert.equal(s.day10Kind({ path: 'C', seenCount: 0, addedSinceWelcome: 0, newsCount: 3 }), null, 'C saves get the Thursday show updates email');
  assert.equal(s.noteKind('D'), 'question');
  assert.equal(s.noteKind('E'), 'found');
});

test('Scorecard gate in the copy matches the site', () => {
  const bundle = fs.readFileSync(new URL('../../src/lib/stats-ui/bundle.ts', import.meta.url), 'utf8');
  assert.match(bundle, new RegExp(`export const MIN_ENTRIES_FOR_STATS = ${t.MIN_ENTRIES_FOR_STATS};`));
});

// ── Templates ──
const show = (id, extra = {}) => ({ id, title: id.toUpperCase(), slug: id, images: { poster: `/images/shows/${id}/poster.webp` }, venue: 'Some Theatre', criticScore: 80, audienceGrade: 'A', ...extra });
const base = { firstName: 'Ada', email: 'ada@example.com', stopUrl: 'https://broadwayscorecard.com/email-settings' };
const all = () => [
  t.welcomeEducate({ ...base, seenCount: 6, rated: [show('w', { stars: 2 })], critics: { comparable: 6, aligned: 4, alignment: 4 / 6, label: 'Mostly with the critics' }, split: show('wicked', { stars: 2 }) }),
  t.welcomeEducate({ ...base, seenCount: 3, rated: [show('a', { stars: 4 }), show('b', { stars: 3.5 })], critics: { comparable: 3 }, split: null }),
  t.welcomeEducate({ ...base, rated: [show('a', { stars: 5 })], seenCount: 1 }),
  t.welcomeEducate({ ...base, want: [show('c', { lottery: 47, rush: 43 })], showUpdatesOn: false }),
  t.welcomeEducate({ ...base, seen: [show('d1'), show('d2')], seenCount: 0 }),
  t.welcomeEducate({ ...base, viewed: [show('e1', { lottery: 49 })] }),
  t.welcomeEducate(base),
  t.noteQuestion(base), t.noteFound(base),
  t.day10Scorecard({ ...base, ratedCount: 6, wantCount: 2, added: ['Hadestown'], critics: { comparable: 6, aligned: 4, alignment: 0.67, label: 'Mostly with the critics' }, split: show('wicked', { stars: 2 }) }),
  t.day10News({ ...base, items: [{ show: show('n'), kind: 'closing', dateText: 'January 17', leftText: 'about 5 weeks from now', news: 'Closes January 17' }] }),
  t.day10News({ ...base, items: [{ show: show('r'), kind: 'reviews', news: 'Reviews are in: critics gave it 82' }] }),
  t.day10News({ ...base, items: [{ show: show('n'), kind: 'closing', dateText: 'January 17', leftText: 'about 5 weeks from now', news: 'Closes January 17' }, { show: show('r'), kind: 'reviews', news: 'Reviews are in: critics gave it 82' }] }),
];

test("every email follows Tom's reader voice", () => {
  for (const e of all()) {
    const body = `${e.subject}\n${e.preheader}\n${e.text}`;
    assert.ok(!/[—–]/.test(body.replace(/One Day – The/g, '')), `em/en dash in "${e.subject}"`);
    assert.ok(!/™/.test(body), `™ in "${e.subject}"`);
    assert.ok(!/\b(we|us|our)\b/i.test(body), `"we/us/our" in "${e.subject}"`);
    assert.ok(/\bTom\b/.test(e.text), `signed Tom: "${e.subject}"`);
    assert.ok(/Hi Ada,/.test(e.text), `greets by first name: "${e.subject}"`);
    assert.ok(e.html.includes('Stop these getting-started emails'), `stop link: "${e.subject}"`);
  }
});

test('star rows are empty stars that open the rating with that many set', () => {
  const { html } = t.welcomeEducate({ ...base, seen: [show('hadestown')], seenCount: 0 });
  for (let n = 1; n <= 5; n++) assert.ok(html.includes(`/show/hadestown?rate=1&amp;stars=${n}`), `stars=${n}`);
  // The site's rate strip: an unfilled gold outline, never a filled star, on a rating ask (Tom, Dec 14).
  const row = html.slice(html.indexOf('stars=1'), html.indexOf('stars=5') + 400);
  assert.match(row, /email\/icons\/rate-star\.png/, 'site rate-strip star');
  assert.ok(!/star-(full|half)\.png/.test(row) && !row.includes('★'), 'no filled stars on a rating ask');
});

test('a reader with rated shows hears which seen shows lack stars, never a smaller total', () => {
  const e = t.welcomeEducate({ ...base, seen: [show('d1')], rated: [show('a', { stars: 4 }), show('b', { stars: 3 })], seenCount: 82 });
  assert.ok(!/You've marked 1 show as seen/.test(e.text), 'no total that contradicts the Scorecard count');
  assert.match(e.text, /1 show you've seen has no stars yet\. Tap the stars to rate it:/);
  assert.match(t.welcomeEducate({ ...base, seen: [show('d1'), show('d2')], seenCount: 9 }).text, /2 shows you've seen have no stars yet/);
  // Marks outside the diary next to rated shows: never called "in your diary".
  const mixed = t.welcomeEducate({ ...base, seen: [show('d1'), show('d2'), show('d3')], rated: [show('a', { stars: 4 }), show('b', { stars: 3 })], seenCount: 2, seenAddable: 3 });
  assert.ok(!/in your diary have no stars/.test(mixed.text));
  assert.match(mixed.text, /3 shows you've seen have no stars yet/);
  assert.match(mixed.text, /Rate 1 of the 3 shows you marked as seen and your Scorecard opens\./);
});

test('marked-seen shows that the Scorecard does not count yet are explained next to "Log 3 shows"', () => {
  const three = (n) => Array.from({ length: n }, (_, i) => show(`d${i}`));
  assert.match(t.welcomeEducate({ ...base, seen: three(3), seenCount: 0, seenAddable: 3 }).text, /Rate the 3 shows you marked as seen and your Scorecard opens\./);
  assert.match(t.welcomeEducate({ ...base, seen: three(5), seenCount: 0, seenAddable: 5 }).text, /Rate 3 of the 5 shows you marked as seen and your Scorecard opens\./);
  assert.match(t.welcomeEducate({ ...base, seen: three(1), seenCount: 0, seenAddable: 1 }).text, /The show you marked as seen counts once you rate it\./);
  assert.match(t.welcomeEducate({ ...base, seen: three(2), seenCount: 0, seenAddable: 2 }).text, /The 2 shows you marked as seen count once you rate them\./);
  // Never more shows than the email lists (unknown ids are dropped, and the F fallback lists none).
  assert.match(t.welcomeEducate({ ...base, seen: three(1), seenCount: 2, seenAddable: 3 }).text, /Rate the show you marked as seen and your Scorecard opens\./);
  assert.ok(!/marked as seen/.test(t.welcomeEducate({ ...base, seen: [], seenCount: 0, seenAddable: 3 }).text));
});

test('save buttons use the one-tap save link', () => {
  const { html } = t.welcomeEducate({ ...base, viewed: [show('outsiders')] });
  assert.ok(html.includes('/show/outsiders?save=1'));
});

test('seen-without-stars readers lead with their diary and a rating ask', () => {
  const e = t.welcomeEducate({ ...base, seen: [show('a'), show('b'), show('c'), show('d')], seenCount: 0 });
  assert.ok(e.text.indexOf('Your diary') < e.text.indexOf('Your Scorecard'), 'diary first');
  assert.match(e.text, /You've marked 4 shows as seen\. Tap the stars to rate the first 3:/);
  assert.match(e.text, /Rate my 4 shows/);
  assert.match(t.welcomeEducate({ ...base, seen: [show('a')], seenCount: 0 }).text, /Rate the show I saw/);
});

test('no name: plain greeting, no dangling comma in the subject', () => {
  const e = t.welcomeEducate({ ...base, firstName: null, rated: [show('a', { stars: 4 })], seenCount: 1 });
  assert.equal(e.subject, "Welcome. Here's what your account does");
  assert.match(e.text, /^Hi there,/);
});

test('the To See part promises Thursday updates only while that email is on', () => {
  assert.ok(!/Thursdays/.test(t.welcomeEducate({ ...base, want: [show('c')], showUpdatesOn: false }).text));
  assert.ok(/Thursdays/.test(t.welcomeEducate({ ...base, want: [show('c')], showUpdatesOn: true }).text));
});

// Class guard (ship-check, Dec 14): switching the series on while nothing
// runs it would silence the old welcome for 4 in 5 new accounts, and a stop
// link nobody honours breaks the "easy to leave" promise.
test('the switch can only be on when the series is scheduled and its stop link works', () => {
  if (s.SERIES_SEND_FROM === null) return;
  const wf = fs.readFileSync(new URL('../../.github/workflows/send-welcome-emails.yml', import.meta.url), 'utf8');
  assert.match(wf, /send-welcome-series\.js/, 'send-welcome-emails.yml must run scripts/send-welcome-series.js');
  const runner = fs.readFileSync(new URL('../send-welcome-series.js', import.meta.url), 'utf8');
  assert.match(runner, /status: 'stopped'/, 'a step for a reader who stopped is recorded as stopped, not sent');
  assert.ok(!/stopUrl: `\$\{SITE\}\/email-settings`/.test(runner), 'stop link must be a signed one-click link, not the bare settings page');
  assert.match(runner, /TOPIC_KEY = 'getting_started'/, 'the series sends under its own Resend topic');
  assert.match(runner, /topic_id: topicIdFor\(TOPIC_KEY\)/, 'every send carries the topic id');
  assert.match(runner, /'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'/, 'mail apps get a one-click unsubscribe');
  assert.match(runner, /checkStopped\(u\.email/, 'each send first checks whether the reader stopped the series');
});

test('stopReason: unsubscribed or the getting_started topic off stops the series; anything else keeps it', () => {
  const topicId = 'gs';
  assert.equal(s.stopReason({ contact: null, topics: [], topicId }), null, 'not a contact yet: nothing chosen');
  assert.equal(s.stopReason({ contact: { unsubscribed: true }, topics: [], topicId }), 'unsubscribed');
  assert.equal(s.stopReason({ contact: {}, topics: [{ id: 'gs', subscription: 'opt_out' }], topicId }), 'topic-off');
  assert.equal(s.stopReason({ contact: {}, topics: [{ id: 'gs', subscription: 'opt_in' }, { id: 'other', subscription: 'opt_out' }], topicId }), null, 'another topic off does not stop the series');
});

// Sends are due at set local times and dropped 12h late, but GitHub fires the
// */15 schedule only 2-3 times a day (Dec 2026). The workflow must run the
// series, opt into cron-redispatch at a tight band, and stay watched.
test('the series is wired into a workflow that runs about hourly', () => {
  const { acceptsRedispatch, redispatchBandHours, parseCriticalCronEntries } = require('./re-dispatcher.js');
  const wfDir = new URL('../../.github/workflows/', import.meta.url);
  const wf = fs.readFileSync(new URL('send-welcome-emails.yml', wfDir), 'utf8');
  assert.match(wf, /node scripts\/send-welcome-series\.js/, 'send-welcome-emails.yml must run the series');
  const entry = parseCriticalCronEntries(fs.readFileSync(new URL('check-cron-health.yml', wfDir), 'utf8'))
    .find((e) => e.workflow === 'send-welcome-emails.yml');
  assert.ok(entry, 'send-welcome-emails.yml must stay in CRITICAL_CRONS');
  assert.ok(acceptsRedispatch(wf), 'the workflow must accept cron-redispatch');
  const band = redispatchBandHours(wf, entry.maxHours);
  assert.ok(band <= 2 && band < s.SEND_WINDOW_HOURS / 4, `redispatch band ${band}h must sit well inside the ${s.SEND_WINDOW_HOURS}h send window`);
  const stepOf = (name) => { const i = wf.indexOf(`- name: ${name}`); assert.ok(i >= 0, name); const j = wf.indexOf('\n      - ', i + 1); return wf.slice(i, j < 0 ? undefined : j); };
  // A series problem must not redden the old welcome; series-dry-run must never run the old real send.
  assert.match(stepOf('Send getting-started series'), /continue-on-error: true/);
  assert.match(stepOf('Send getting-started series'), /timeout \d+ node scripts\/send-welcome-series\.js/);
  assert.match(stepOf('Send welcome emails'), /if: inputs\.mode != 'series-dry-run'/);
  // A refused preview_since run sends nothing from the series either.
  assert.match(stepOf('Is the getting-started series on?'), /PREVIEW_SINCE[\s\S]*run=no/);
  // A module that fails to load must not fail the gate step (it has no continue-on-error);
  // it falls through to the series step, which reports the crash to the digest.
  assert.match(stepOf('Is the getting-started series on?'), /welcome-series\.js'\)[^\n]*\) \|\| \{/);
  assert.match(stepOf('Is the getting-started series on?'), /run\) if \[ "\$on" = no \]; then run=no; else run=yes; fi/);
  // The router ledger the series writes must still be committed.
  assert.match(stepOf('Commit alert ledger'), /if: always\(\)[\s\S]*alert-ledger\.json/);
  assert.match(stepOf('Notify on failure'), /inputs\.redispatched == 'true'/);
});

// Review fixes (Dec 14): a failed read of a reader's choices must never count
// as "keep sending", and every Resend call is paced.
function fakeResend(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const p = String(url).replace('https://api.resend.com', '');
    const key = `${init.method || 'GET'} ${p}`;
    calls.push({ key, at: Date.now() });
    const r = routes[key] || routes[`${init.method || 'GET'} *`] || { status: 500, body: {} };
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}
async function withFetch(fake, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = fake.fetchImpl;
  try { return await fn(); } finally { globalThis.fetch = real; }
}
const runner = require('../send-welcome-series.js');
const gsId = require('../../src/lib/email-topics.js').topicIdFor('getting_started');
const addr = 'reader@example.com';

test('checkStopped: topic off stops, topic on or new contact keeps sending', async () => {
  const off = fakeResend({
    [`GET /contacts/${encodeURIComponent(addr)}`]: { status: 200, body: { id: 'c1', unsubscribed: false } },
    'GET /contacts/c1/topics': { status: 200, body: { data: [{ id: gsId, subscription: 'opt_out' }] } },
  });
  assert.equal(await withFetch(off, () => runner.checkStopped(addr, { dryRun: false })), 'topic-off');
  const on = fakeResend({
    [`GET /contacts/${encodeURIComponent(addr)}`]: { status: 200, body: { id: 'c1', unsubscribed: false } },
    'GET /contacts/c1/topics': { status: 200, body: { data: [] } },
  });
  assert.equal(await withFetch(on, () => runner.checkStopped(addr, { dryRun: false })), null);
  const fresh = fakeResend({
    [`GET /contacts/${encodeURIComponent(addr)}`]: { status: 404, body: {} },
    'POST /contacts': { status: 409, body: {} },
  });
  assert.equal(await withFetch(fresh, () => runner.checkStopped(addr, { dryRun: false })), null, 'a 409 on create is someone else creating it first');
  assert.deepEqual(fresh.calls.map(c => c.key), [`GET /contacts/${encodeURIComponent(addr)}`, 'POST /contacts']);
});

test('checkStopped fails closed: a topics read that 404s or errors throws (never "keep sending")', async () => {
  for (const status of [404, 500]) {
    const fake = fakeResend({
      [`GET /contacts/${encodeURIComponent(addr)}`]: { status: 200, body: { id: 'c1', unsubscribed: false } },
      'GET /contacts/c1/topics': { status, body: {} },
    });
    await assert.rejects(withFetch(fake, () => runner.checkStopped(addr, { dryRun: false })), `topics ${status} must throw`);
  }
  const noList = fakeResend({
    [`GET /contacts/${encodeURIComponent(addr)}`]: { status: 200, body: { id: 'c1', unsubscribed: false } },
    'GET /contacts/c1/topics': { status: 200, body: { nope: 1 } },
  });
  await assert.rejects(withFetch(noList, () => runner.checkStopped(addr, { dryRun: false })));
});

test('checkStopped paces Resend calls and retries a 429', async () => {
  let n = 0;
  const fake = fakeResend({});
  fake.fetchImpl = async (url, init = {}) => {
    const p = String(url).replace('https://api.resend.com', '');
    fake.calls.push({ key: `${init.method || 'GET'} ${p}`, at: Date.now() });
    if (p.endsWith('/topics')) return new Response('{"data":[]}', { status: 200 });
    if (n++ === 0) return new Response('{}', { status: 429, headers: { 'retry-after': '1' } });
    return new Response('{"id":"c1"}', { status: 200 });
  };
  assert.equal(await withFetch(fake, () => runner.checkStopped(addr, { dryRun: false })), null);
  assert.equal(fake.calls.length, 3, '429, retry, topics');
  for (let i = 1; i < fake.calls.length; i++) {
    assert.ok(fake.calls[i].at - fake.calls[i - 1].at >= runner.RESEND_GAP_MS - 5, 'calls are spaced');
  }
});

test('a stopped reader drops only the current step (no permanent stop latch)', () => {
  const src = fs.readFileSync(new URL('../send-welcome-series.js', import.meta.url), 'utf8');
  assert.ok(!/h\.stop\)/.test(src), 'no "stopped forever" check: a pause or a switch back on must let later steps go');
  assert.ok(!/step: 'stop'/.test(src), 'stops are recorded per step');
  // The history row for a stopped step ends that step like a skip, so it is never counted as missed.
  const d = s.nextAction({ now: new Date('2026-12-20T23:00:00Z'), createdAt: '2026-12-14T15:00:00Z', path: 'B', tz: 'America/New_York',
    history: { welcome: { at: '2026-12-14T23:00:00Z', status: 'sent' }, note: { at: '2026-12-16T23:00:00Z', status: 'stopped' } } });
  assert.notEqual(d.step, 'note');
});

// Tom, Dec 14: the day-10 heads-up said "Quick update" when nothing had
// changed, the score box had a caption the site badge never has, and the Save
// button used "+" instead of the site's To See bookmark.
test('day 10 heads-up never calls a reminder an update or news', () => {
  for (const e of all().filter(x => /closes|reviews are in|closing/i.test(x.subject))) {
    const body = `${e.subject}\n${e.preheader}\n${e.text}`;
    assert.ok(!/\b(update|news)\b/i.test(body), `"update/news" in "${e.subject}"`);
  }
  const one = t.day10News({ ...base, items: [{ show: show('n'), kind: 'closing', dateText: 'January 17', leftText: 'about 5 weeks from now', news: 'Closes January 17' }] });
  assert.match(one.text, /You looked at .* closes January 17, about 5 weeks from now/);
});

test('score badge matches the site (56px square, number only) and Save carries the To See icon', () => {
  for (const e of all()) {
    assert.ok(!/text-transform:uppercase;">Critics</i.test(e.html), `caption inside the badge in "${e.subject}"`);
    for (const m of e.html.matchAll(/<td width="56" height="(\d+)"/g)) assert.equal(m[1], '56', 'badge is square');
    if (/\?save=1/.test(e.html)) {
      assert.match(e.html, /email\/icons\/to-see-bookmark\.png/, `Save button without the bookmark in "${e.subject}"`);
      assert.ok(!/\+ Save to my To See list/.test(e.html));
    }
  }
  assert.ok(fs.existsSync(new URL('../../public/email/icons/to-see-bookmark.png', import.meta.url)), 'icon file ships with the site');
});

test('ratings use the site star images and the day-2 notes name what the reader did', () => {
  const { html, text } = t.welcomeEducate({ ...base, rated: [show('a', { stars: 3.5 })], seenCount: 1 });
  assert.match(html, /stars\/full\.png/); assert.match(html, /stars\/half\.png/); assert.match(html, /stars\/empty\.png/);
  assert.match(text, /★★★½(?!★)/, 'plain text keeps the stars');
  const q = t.noteQuestion({ ...base, signupDay: 'Saturday', rated: ['Hamilton', 'Wicked'] });
  assert.match(q.text, /signed up for Broadway Scorecard on Saturday\. You've rated Hamilton and Wicked so far\./);
  const f = t.noteFound({ ...base, signupDay: 'Sunday', viewed: ['Hamilton', 'Wicked', 'Chicago', 'Hadestown', 'Six'] });
  assert.match(f.text, /You had a look at Hamilton, Wicked, Chicago and 2 others\. Did you find what you were looking for\?/);
  assert.ok(!/the show you were looking for/.test(f.text));
});

test('rated rows say plainly how the reader lined up with the critics, with the site window', () => {
  const critics = fs.readFileSync(new URL('../../src/lib/stats-ui/critics.ts', import.meta.url), 'utf8');
  assert.match(critics, new RegExp(`export const ALIGNMENT_WINDOW = ${t.ALIGNMENT_WINDOW};`));
  assert.deepEqual(t.criticVerdict(4, 75), { kind: 'aligned', points: 5 });
  assert.deepEqual(t.criticVerdict(4, 70), { kind: 'aligned', points: 10 }, 'exactly 10 points is in step, as on the site');
  assert.deepEqual(t.criticVerdict(5, 62), { kind: 'higher', points: 38 });
  assert.deepEqual(t.criticVerdict(2, 88), { kind: 'lower', points: 48 });
  assert.deepEqual(t.criticVerdict(undefined, 88), { kind: null, points: 0 });
  const rated = [show('a', { stars: 4, criticScore: 75 }), show('b', { stars: 5, criticScore: 62 }), show('c', { stars: 2, criticScore: 88 })];
  const { html, text } = t.welcomeEducate({ ...base, seenCount: 2, critics: null, split: null, rated });
  assert.match(text, /In step with the critics/);
  assert.match(text, /You liked it more than the critics \(38 points higher\)/);
  assert.match(text, /The critics liked it more than you \(48 points lower\)/);
  // Escaped markup is the bug that made rated emails 46,000px wide: no builder may emit it.
  for (const [name, out] of [['A', { html, text }], ['B', t.welcomeEducate({ ...base, rated, seenCount: 1 })]]) {
    assert.ok(!/&lt;(img|b|span|table|td|a)\b/.test(out.html), `${name} html has escaped markup`);
    assert.ok(!/<img|&lt;/.test(out.text), `${name} text has markup`);
  }
});

test('notes that ask the reader something are plain personal emails from Tom (Dec 14)', () => {
  for (const n of [t.noteQuestion({ ...base, signupDay: 'Monday', rated: ['Wicked'] }), t.noteFound({ ...base, signupDay: 'Monday' })]) {
    assert.equal(n.personal, true, 'sender uses Tom as the From');
    assert.ok(!/<table|background|#0f0f14|bgcolor|<img|newsletter-badge|Scorecard<\/span>/i.test(n.html), 'no designed layout');
    assert.match(n.text, /Tom/);
  }
  assert.ok(!t.welcomeEducate({ ...base }).personal, 'product emails keep the designed layout');
  const src = fs.readFileSync(new URL('../send-welcome-series.js', import.meta.url), 'utf8');
  assert.match(src, /from: email\.personal \? PERSONAL_FROM : buildFromAddress/);
});

test('take-six welcome: claims match the site and never overcount', () => {
  const critics = fs.readFileSync(new URL('../../src/lib/stats-ui/critics.ts', import.meta.url), 'utf8');
  assert.match(critics, new RegExp(`export const MIN_RATED_WITH_SCORE = ${t.MIN_RATED_WITH_SCORE};`));
  const rated = ['a', 'b', 'c', 'd'].map(id => show(id, { stars: 4, criticScore: 75 }));
  const b = t.welcomeEducate({ ...base, rated, seenCount: 2, critics: { comparable: 4, aligned: 4 } });
  assert.match(b.text, /3 of your 4 ratings next to the critics/);
  assert.match(b.text, /Rate 5 that critics reviewed/);
  assert.match(b.html, /EXAMPLE/);
  const a = t.welcomeEducate({ ...base, rated, seenCount: 9, critics: { comparable: 9, aligned: 6, label: 'Mostly with the critics' }, split: rated[0] });
  assert.match(a.text, /Your Scorecard is already open/);
  assert.ok(!/EXAMPLE/.test(a.html.split('Your To See list')[0]), 'an open Scorecard and a diary with shows use their own, not an example');
  assert.match(a.text, /Yours already has 9 shows/);
  const c = t.welcomeEducate({ ...base, want: ['x', 'y', 'z', 'w', 'v'].map(id => show(id)) });
  assert.match(c.text, /3 of your 5 saved shows/);
  assert.ok(!/To See list, with the critics' score and lottery/.test(c.text), 'the To See list itself shows no scores or prices');
  const dd = t.welcomeEducate({ ...base, seen: [show('s1'), show('s2')] });
  assert.match(dd.html, /rate-star\.png" alt="1 star"/);
  assert.match(dd.text, /Rate my 2 shows/);
});

test('sending waits until every email image is live on the site', async () => {
  const sender = require('../send-welcome-series.js');
  for (const p of sender.EMAIL_ASSETS) assert.ok(fs.existsSync(new URL(`../../public${p}`, import.meta.url)), `${p} ships in public/`);
  const ok = async () => ({ ok: true, headers: new Map([['content-type', 'image/png']]) });
  assert.deepEqual(await sender.missingEmailAssets(ok), []);
  const html404 = async (u) => (u.endsWith('rate-star.png') ? { ok: true, headers: new Map([['content-type', 'text/html']]) } : ok());
  assert.deepEqual(await sender.missingEmailAssets(html404), ['/email/icons/rate-star.png'], 'a 404 page served as HTML counts as missing');
  // Every image URL the templates use is on the checked list.
  const tplSrc = fs.readFileSync(new URL('./welcome-series-templates.js', import.meta.url), 'utf8');
  for (const m of tplSrc.matchAll(/\/email\/(icons|welcome)\/([a-z-]+)\.(png|jpg)/g)) assert.ok(sender.EMAIL_ASSETS.includes(m[0]), `${m[0]} is checked`);
  // ...and so is every image the rendered emails point at (names built at
  // run time, like the welcome screenshots, don't appear literally above).
  const rendered = [...all(), t.noteQuestion({ ...base }), t.noteFound({ ...base })].filter(Boolean).map(e => e.html).join('\n');
  const used = new Set([...rendered.matchAll(/https:\/\/broadwayscorecard\.com(\/email\/[a-z-]+\/[a-z0-9-]+\.(?:png|jpg))/g)].map(m => m[1]));
  assert.ok(used.size >= 5, `found the emails' own images (${[...used].join(', ')})`);
  for (const u of used) assert.ok(sender.EMAIL_ASSETS.includes(u), `${u} is checked before sending`);
});

// BRO-9316 review round 3 (Gemini): day 10 counts every new rating, shows at most 3.
test('day 10 counts every show rated since the welcome, not just the rows shown', () => {
  const addedRated = ['a', 'b', 'c', 'd', 'e'].map(id => show(id, { stars: 4 }));
  const e = t.day10Scorecard({ ...base, ratedCount: 7, wantCount: 0, addedRated, added: addedRated.map(r => r.title) });
  assert.match(e.text, /rated 5 more shows\. Here's how 3 of them lined up/);
  const one = t.day10Scorecard({ ...base, ratedCount: 3, addedRated: [show('a', { stars: 4 })], added: ['A'] });
  assert.match(one.text, /you rated A\./);
  const none = t.day10Scorecard({ ...base, ratedCount: 3, addedRated: [], added: [] });
  assert.ok(!/logged \./.test(none.text), 'no empty title list');
});

test('only Broadway openings quiet an evening (other markets get no opening-night email to General)', () => {
  const { broadwayOpeningDays } = require('../send-welcome-series.js');
  const days = broadwayOpeningDays({
    a: { opening: '2026-12-16', category: 'off-broadway' },
    b: { opening: '2026-12-16T19:00:00', category: 'regional' },
    c: { opening: '2026-12-17', category: 'west-end' },
    d: { opening: '2027-01-07T19:00:00', category: 'broadway' },
    e: { opening: null, category: 'broadway' },
  });
  assert.deepEqual([...days], ['2027-01-07']);
  // Wednesday Dec 16 2026 had only off-Broadway/regional openings: a next-evening welcome is not held.
  const a = s.nextAction({ now: new Date('2026-12-16T23:30:00Z'), createdAt: '2026-12-15T18:31:35Z', path: 'B', tz: NY, history: {}, openingDays: days });
  assert.equal(a.action, 'send');
  // A Broadway opening that evening still holds it.
  const held = s.nextAction({ now: new Date('2026-12-16T23:30:00Z'), createdAt: '2026-12-15T18:31:35Z', path: 'B', tz: NY, history: {}, openingDays: broadwayOpeningDays({ x: { opening: '2026-12-16', category: 'broadway' } }) });
  assert.equal(held.action, 'wait');
});
