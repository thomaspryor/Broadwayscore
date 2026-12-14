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

test('switch ships OFF', () => {
  assert.equal(s.SERIES_SEND_FROM, null);
  assert.deepEqual(s.seriesEligible({ userId: 'x', createdAt: '2027-01-01T00:00:00Z' }), { eligible: false, reason: 'off' });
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
const show = (id, extra = {}) => ({ id, title: id.toUpperCase(), slug: id, thumb: `/images/shows/${id}/thumbnail.webp`, venue: 'Some Theatre', criticScore: 80, audienceGrade: 'A', ...extra });
const base = { firstName: 'Ada', email: 'ada@example.com', stopUrl: 'https://broadwayscorecard.com/email-settings' };
const all = () => [
  t.welcomeA({ ...base, ratedCount: 6, rated: [], critics: { comparable: 6, aligned: 4, alignment: 4 / 6, label: 'Mostly with the critics' }, split: show('wicked', { stars: 2 }) }),
  t.welcomeA({ ...base, ratedCount: 3, rated: [show('a', { stars: 4 }), show('b', { stars: 3.5 })], critics: { comparable: 3 }, split: null }),
  t.welcomeB({ ...base, rated: [show('a', { stars: 5 })], seenCount: 1 }),
  t.welcomeC({ ...base, want: [show('c', { lottery: 47, rush: 43 })], showUpdatesOn: false }),
  t.welcomeD({ ...base, seen: [show('d1'), show('d2')], seenCount: 0 }),
  t.welcomeE({ ...base, viewed: [show('e1', { lottery: 49 })] }),
  t.welcomeF(base),
  t.noteQuestion(base), t.noteFound(base),
  t.day10Scorecard({ ...base, ratedCount: 6, wantCount: 2, added: ['Hadestown'], critics: { comparable: 6, aligned: 4, alignment: 0.67, label: 'Mostly with the critics' }, split: show('wicked', { stars: 2 }) }),
  t.day10News({ ...base, items: [{ show: show('n'), news: 'Closing January 17' }] }),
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
  const { html } = t.welcomeD({ ...base, seen: [show('hadestown')], seenCount: 0 });
  for (let n = 1; n <= 5; n++) assert.ok(html.includes(`/show/hadestown?rate=1&amp;stars=${n}`), `stars=${n}`);
  assert.ok(html.includes('&#9734;'), 'outline star');
  assert.ok(!html.includes('★') && !html.includes('&#9733;'), 'no filled stars on a rating ask');
});

test('save buttons use the one-tap save link', () => {
  const { html } = t.welcomeE({ ...base, viewed: [show('outsiders')] });
  assert.ok(html.includes('/show/outsiders?save=1'));
});

test('D copy counts the Scorecard gate from rows, not saves', () => {
  assert.match(t.welcomeD({ ...base, seen: [show('a'), show('b'), show('c')], seenCount: 0 }).text, /Rate these 3 and your Scorecard opens\./);
  assert.match(t.welcomeD({ ...base, seen: [show('a')], seenCount: 0 }).text, /Log 2 more shows you've seen/);
  assert.match(t.welcomeD({ ...base, seen: [show('a')], seenCount: 2 }).text, /Rate it and your Scorecard opens\./);
});

test('no name: plain greeting, no dangling comma in the subject', () => {
  const e = t.welcomeB({ ...base, firstName: null, rated: [show('a', { stars: 4 })], seenCount: 1 });
  assert.equal(e.subject, "Welcome. Here's how you compare with the critics");
  assert.match(e.text, /^Hi there,/);
});

test('C promises Thursday updates only while that email is on', () => {
  assert.ok(!/Thursdays/.test(t.welcomeC({ ...base, want: [show('c')], showUpdatesOn: false }).text));
  assert.ok(/Thursdays/.test(t.welcomeC({ ...base, want: [show('c')], showUpdatesOn: true }).text));
});

// Class guard (ship-check, Dec 14): switching the series on while nothing
// runs it would silence the old welcome for 4 in 5 new accounts, and a stop
// link nobody honours breaks the "easy to leave" promise.
test('the switch can only be on when the series is scheduled and its stop link works', () => {
  if (s.SERIES_SEND_FROM === null) return;
  const wf = fs.readFileSync(new URL('../../.github/workflows/send-welcome-emails.yml', import.meta.url), 'utf8');
  assert.match(wf, /send-welcome-series\.js/, 'send-welcome-emails.yml must run scripts/send-welcome-series.js');
  const runner = fs.readFileSync(new URL('../send-welcome-series.js', import.meta.url), 'utf8');
  assert.match(runner, /step: 'stop'|step === 'stop'|'stop'/, 'something must record a stop');
  assert.ok(!/stopUrl: `\$\{SITE\}\/email-settings`/.test(runner), 'stop link must be a signed one-click link, not the bare settings page');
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
  // The router ledger the series writes must still be committed.
  assert.match(stepOf('Commit alert ledger'), /if: always\(\)[\s\S]*alert-ledger\.json/);
  assert.match(stepOf('Notify on failure'), /inputs\.redispatched == 'true'/);
});
