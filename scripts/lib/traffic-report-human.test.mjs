// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { buildHumanSummary, pageName, sourceName, isSearch, isOwnTooling, mergeSeries, utmName } = require('./traffic-report-human.js');
const { allWeeks } = require('../analyze-traffic-sources.js');

test('pageName turns paths into names a person would say, using shows.json titles when present', () => {
  const shows = new Map([['electra-persona-west-end', { slug: 'electra-persona-west-end', title: 'Electra / Persona', market: 'west-end' }]]);
  assert.equal(pageName('/', shows), 'the homepage');
  assert.equal(pageName('/west-end', shows), 'the West End page');
  assert.equal(pageName('/show/electra-persona-west-end', shows), 'Electra / Persona (West End) page');
  assert.equal(pageName('/show/trainspotting-the-musical-west-end', shows), 'Trainspotting the Musical (West End) page'); // slug fallback
  assert.equal(pageName('/show/the-dead-1904', shows), 'The Dead 1904 page'); // a pre-2000 "year" is part of the title
  assert.equal(pageName('/show/giant-2026', shows), 'Giant page'); // a production year is not
  assert.equal(pageName('/show/after-all-these-years-off-broadway'), 'After All These Years (Off-Broadway) page');
  assert.equal(pageName('/guides/best-broadway-musicals'), 'the "Best Broadway Musicals" guide');
  assert.equal(pageName('/browse/broadway-age-guide'), 'the "Broadway Age Guide" list');
  assert.equal(pageName('/compare/hadestown-vs-moulin-rouge'), 'the Hadestown vs Moulin Rouge comparison');
  assert.equal(pageName('/cast/cole-escola'), "Cole Escola's cast page");
});

test('sourceName merges variants into one human name and classifies search / own tooling', () => {
  assert.equal(sourceName('www.reddit.com'), 'Reddit');
  assert.equal(sourceName('com.reddit.frontpage'), 'Reddit');
  assert.equal(sourceName('l.facebook.com'), 'Facebook');
  assert.equal(sourceName('chatgpt.com'), 'ChatGPT');
  assert.equal(sourceName('$direct'), 'Direct');
  assert.equal(sourceName('awardsworthy.org'), 'awardsworthy.org');
  assert.equal(sourceName('www.google.com'), 'Google');
  assert.ok(isSearch('search.lilo.org') && isSearch('oceanhero.today') && isSearch('www.google.co.uk') && !isSearch('awardsworthy.org'));
  assert.ok(isOwnTooling('resend.com') && isOwnTooling('broadwayscorecard.com') && !isOwnTooling('protopage.com'));
  assert.equal(utmName('newsletter / email'), 'Newsletter');
  assert.equal(utmName('chatgpt.com / '), 'ChatGPT');
  const merged = mergeSeries({ 'www.reddit.com': { w1: 10 }, 'com.reddit.frontpage': { w1: 5, w2: 1 } }, sourceName);
  assert.deepEqual(merged, { Reddit: { w1: 15, w2: 1 } });
});

test('buildHumanSummary writes the owner-facing sections in plain language from real-shaped rows', () => {
  const weeks = allWeeks('2026-06-15', '2026-09-15');
  const currentWeek = '2026-09-14';
  const full = weeks.filter((w) => w !== currentWeek);
  const rows = (key, f, extra = {}) => full.map((w, i) => ({ date: w, key, sessions: f(i, w), users: Math.round(f(i, w) * 0.8), ...extra })).filter((r) => r.sessions);
  const ph = {
    channelType: [...rows('Organic Search', () => 2000), ...rows('Direct', () => 900), ...rows('Organic Social', (i) => (i < 9 ? 70 : 30)), ...rows('Email', (i) => (i === 12 ? 20 : 45))],
    referringDomain: [
      ...rows('www.google.com', () => 1500),
      ...rows('www.reddit.com', (i) => (i === 5 ? 300 : i < 9 ? 45 : 20)),
      ...rows('com.reddit.frontpage', (i) => (i === 5 ? 25 : 5)),
      ...rows('awardsworthy.org', (i) => (i >= 11 ? 7 : 0)),
      ...rows('search.lilo.org', (i) => (i >= 11 ? 6 : 0)),
      ...rows('resend.com', (i) => (i >= 11 ? 6 : 0)),
    ],
    landing: [
      ...rows('/', () => 500),
      ...rows('/show/trainspotting-the-musical-west-end', (i) => (i === 5 ? 610 : 2)),
      ...rows('/show/electra-persona-west-end', (i) => (i >= 9 ? 72 : 18)),
      ...rows('/show/wicked', (i) => (i < 9 ? 70 : 2)),
    ],
    referralLanding: [
      ...rows('www.reddit.com → /show/trainspotting-the-musical-west-end', (i) => (i === 5 ? 287 : 0)),
      ...rows('www.reddit.com → /', () => 15),
      ...rows('awardsworthy.org → /show/electra-persona-west-end', (i) => (i >= 11 ? 7 : 0)),
      ...rows('search.lilo.org → /lotteries', (i) => (i >= 11 ? 6 : 0)),
      ...rows('resend.com → /box-office', (i) => (i >= 11 ? 6 : 0)),
    ],
    country: [...rows('United States', () => 2500), ...rows('Hong Kong', (i) => (i >= 9 ? 300 : 0)).map((r) => ({ ...r, users: r.sessions }))],
    utmSource: [...rows('newsletter / email', () => 40)],
    errors: {},
  };
  const ga = { channel: [{ date: '20260914', key: 'Unassigned', sessions: 272, engagedSessions: 1 }, { date: '20260915', key: 'Unassigned', sessions: 111, engagedSessions: 0 }], errors: {} };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trh-'));
  const showsPath = path.join(dir, 'shows.json');
  fs.writeFileSync(showsPath, JSON.stringify({ shows: [
    { slug: 'electra-persona-west-end', title: 'Electra / Persona', market: 'west-end', status: 'open', openingDate: '2026-09-01' },
    { slug: 'wicked', title: 'Wicked', market: 'broadway', status: 'open' },
    { slug: 'annie-off-broadway', title: 'Annie', market: 'broadway', category: 'off-broadway', status: 'open' },
  ] }));
  assert.equal(pageName('/show/annie-off-broadway', require('./traffic-report-human.js').loadShows(showsPath)), 'Annie (Off-Broadway) page'); // category beats market

  const md = buildHumanSummary({ ph, ga, weeks, currentWeek, showsPath });
  assert.match(md, /^# Your traffic, week of Sep 7/m);
  assert.match(md, /\*\*In short\.\*\* Last week the site had 2,950 visits \(known bots excluded\), about the same as a typical week/);
  assert.match(md, /Search brought 2,000 of them \(68%\), about the same as usual\. Search is where most/);
  // BRO-9305: an opening bump is told under Show openings, never as "what's working".
  assert.match(md, /## Show openings and closings[\s\S]*\*\*Electra \/ Persona \(West End\)\*\* \(opened Sep 1\): about 72 visits a week, up from 18 \(\+300%\)\.[^\n]*14 from awardsworthy\.org/);
  assert.ok(!/## What's working[\s\S]*Electra[\s\S]*## Show openings/.test(md), 'the opening bump is not also listed as working');
  assert.ok(!/\+4600%|up from 1 \(/.test(md));
  assert.match(md, /Biggest single weeks[\s\S]*Week of Jul 20: \*\*Trainspotting the Musical \(West End\) page\*\* got 610 visits \(usually 2\)\. 287 of them came from Reddit\./);
  assert.ok(!/## What's fading[\s\S]*\*\*Reddit\*\* is sending less/.test(md.split('## New sites')[0]), 'Reddit is told once, in its own section');
  assert.match(md, /four-week view|Nothing fell/);
  assert.match(md, /## Keep an eye on[\s\S]*\*\*Wicked \(Broadway\) page\*\* went from 70 visits a week to 2 while the show is still running\. Could be a bot or a removed link/);
  assert.match(md, /## New sites sending you visitors[\s\S]*\*\*awardsworthy\.org\*\*: 14 visits since Aug 31, all to Electra \/ Persona \(West End\) page/);
  assert.ok(!/lilo|resend\.com/.test(md.split('## Reddit and social')[0])); // search engine + own tooling never listed as new sites
  assert.match(md, /## Reddit and social[\s\S]*\*\*Reddit\*\*: 100 visits in the last 4 weeks \(a typical week is 25, it was 50 a month earlier\), mostly to the homepage \(60\)\. Your best Reddit week was Jul 20: 325 visits, 287 of them to Trainspotting the Musical \(West End\) page\. The page then got 2, 2, 2 visits in the following weeks\. One good week brought about 3 months of normal Reddit traffic/);
  assert.match(md, /Traffic from \*\*Hong Kong\*\* might be automated: 1,200 visits/);
  assert.match(md, /Google Analytics logged 383 extra visits/);
  assert.match(md, /Email brought only 20 visits last week, below every other week/);
  assert.match(md, /\| Search \(Google, Bing, etc\.\) \| 2,000 \| 2,000 \| 0% \|/);
  assert.ok(!/Week of Aug 17: \*\*Electra/.test(md), 'a rising page is not also listed as a one-off big week');
  assert.ok(!/\/show\//.test(md), 'no raw URL slugs anywhere in the summary');
});

test('buildHumanSummary never throws on missing data and never reassures when it cannot know', () => {
  const md = buildHumanSummary({ ph: { skipped: 'no key' }, ga: { skipped: 'no key' }, weeks: ['2026-09-07', '2026-09-14'], currentWeek: '2026-09-14', problems: ['PostHog skipped: no key'] });
  assert.match(md, /^# Your traffic, week of Sep 7/m);
  assert.match(md, /Part of the data did not load/);
  assert.match(md, /Needs 8 full weeks of data/);
  assert.match(md, /Referrer data did not load/);
  assert.match(md, /Nothing looks broken in the data that loaded/);
  assert.ok(!/Nothing grew by more than 40%/.test(md));
  // referrer query failed → no "mostly search and direct" guesses
  const weeks = allWeeks('2026-06-15', '2026-09-15');
  const full = weeks.filter((w) => w !== '2026-09-14');
  const ph = { errors: { referralLanding: 'boom' }, referralLanding: [], channelType: [], referringDomain: [], country: [], utmSource: [],
    landing: full.map((w, i) => ({ date: w, key: '/show/x', sessions: i >= 9 ? 60 : 10, users: 1 })) };
  const md2 = buildHumanSummary({ ph, ga: { skipped: 'x' }, weeks, currentWeek: '2026-09-14' });
  assert.match(md2, /\*\*X page\*\*: about 60 visits a week, up from 10/);
  assert.ok(!/Mostly search and direct/.test(md2));
});

test('a page whose direct visits stopped while Google visits held is a removed link, not a broken page', () => {
  const weeks = allWeeks('2026-06-15', '2026-09-15');
  const cur = '2026-09-14';
  const full = weeks.filter((w) => w !== cur);
  const ph = { errors: {}, channelType: [], referringDomain: [], utmSource: [], country: [], referralLanding: [],
    landing: full.map((w, i) => ({ date: w, key: '/show/wicked', sessions: i < 9 ? 100 : 1, users: 1 })) };
  const ga = { errors: {}, channel: [], landing: full.map((w) => ({ date: w.replace(/-/g, ''), key: '/show/wicked', sessions: 700, engagedSessions: 500 })) };
  const md = buildHumanSummary({ ph, ga, weeks, currentWeek: cur });
  assert.match(md, /Direct visits to \*\*Wicked( \(Broadway\))? page\*\* stopped \(about 100 a week to 1\)\. Google visits to it are unchanged, so this is a bot or a removed link/);
  assert.ok(!/That is a collapse/.test(md));
});

test('buildHumanSummary notes when show titles could not be loaded instead of crashing', () => {
  const weeks = allWeeks('2026-06-15', '2026-09-15');
  const md = buildHumanSummary({ ph: { skipped: 'x' }, ga: { skipped: 'y' }, weeks, currentWeek: '2026-09-14', showsPath: '/nonexistent/shows.json' });
  assert.match(md, /Show titles could not be loaded/);
});

test('sourceName does not over-match look-alike domains', () => {
  assert.equal(sourceName('unreddit.com'), 'unreddit.com');
  assert.equal(sourceName('pilotcopilot.com'), 'pilotcopilot.com');
  assert.equal(sourceName('old.reddit.com'), 'Reddit');
  assert.ok(isSearch('www.search.com') && isSearch('metacrawler.com'));
});

test('plainProblem says a PostHog 504 timed out instead of calling it unreachable (BRO-6358)', () => {
  const { plainProblem } = require('./traffic-report-human.js');
  assert.equal(plainProblem('PostHog country query failed: PostHog API 504: {"detail":"Query has hit the max execution time"}'), 'PostHog country query failed: PostHog timed out');
  assert.equal(plainProblem('PostHog country query failed: PostHog API 503: Service Unavailable'), 'PostHog country query failed: PostHog was unreachable');
  assert.equal(plainProblem('PostHog landing query failed: The operation was aborted due to timeout'), 'PostHog landing query failed: PostHog timed out');
  assert.equal(plainProblem('PostHog country query failed: skipped: PostHog time budget (12 min) used up'), 'PostHog country query failed: PostHog timed out');
  assert.equal(plainProblem('GA4 landing query failed: quota'), 'GA4 landing query failed: quota');
});

test('runPhase: previews and opening are buzz, the 12 weeks after are settling, long runs are neither (BRO-9305)', () => {
  const { runPhase } = require('./traffic-report-human.js');
  const last = '2026-11-30'; // week Nov 30 - Dec 6
  assert.equal(runPhase({ openingDate: '2026-12-09' }, last), 'buzz');
  assert.equal(runPhase({ openingDate: '2026-11-08' }, last), 'buzz');
  assert.equal(runPhase({ openingDate: '2026-10-21' }, last), 'settling');
  assert.equal(runPhase({ openingDate: '2026-09-20' }, last), 'settling');
  assert.equal(runPhase({ openingDate: '2026-08-01' }, last), null);
  assert.equal(runPhase({ openingDate: '2027-03-01', previewsStartDate: '2026-12-01' }, last), 'buzz');
  assert.equal(runPhase({ status: 'open' }, last), null);
  assert.equal(runPhase(null, last), null);
});

test('show pages settling after opening are normal, not fading or "check the page" (BRO-9305, the Dec 7 email)', () => {
  // The Dec 7 email told the owner to "check the page still loads" for three shows that had simply opened a month earlier.
  const weeks = allWeeks('2026-09-07', '2026-12-08');
  const currentWeek = '2026-12-07';
  const full = weeks.filter((w) => w !== currentWeek);
  const n = full.length;
  const rows = (key, f) => full.map((w, i) => ({ date: w, key, sessions: f(i, w), users: f(i, w) })).filter((r) => r.sessions);
  const ph = {
    channelType: [...rows('Organic Search', () => 5000), ...rows('Direct', () => 3000)],
    referringDomain: [...rows('www.google.com', () => 4000)],
    landing: [
      ...rows('/', () => 1200),
      // opened Oct 29: big in the prior month, settled now (-84%)
      ...rows('/show/a-few-good-men-2026', (i) => (i >= n - 8 && i < n - 4 ? 166 : i >= n - 4 ? 26 : 10)),
      // opened in June, still running: a real collapse worth a look
      ...rows('/show/old-hit', (i) => (i < n - 4 ? 120 : 10)),
      // opened Oct 29 but now almost nothing: further than a normal settle
      ...rows('/show/vanished', (i) => (i >= n - 8 && i < n - 4 ? 200 : i >= n - 4 ? 3 : 10)),
      // closed
      ...rows('/show/phyl', (i) => (i < n - 4 ? 75 : 2)),
    ],
    referralLanding: [], country: [...rows('United States', () => 6000)], utmSource: [], errors: {},
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trh-'));
  const showsPath = path.join(dir, 'shows.json');
  fs.writeFileSync(showsPath, JSON.stringify({ shows: [
    { slug: 'a-few-good-men-2026', title: 'A Few Good Men', category: 'broadway', status: 'open', openingDate: '2026-10-29', previewsStartDate: '2026-10-08' },
    { slug: 'old-hit', title: 'Old Hit', category: 'broadway', status: 'open', openingDate: '2026-06-01' },
    { slug: 'vanished', title: 'Vanished', category: 'broadway', status: 'open', openingDate: '2026-10-29' },
    { slug: 'phyl', title: 'Phyl', category: 'off-broadway', status: 'closed', openingDate: '2026-10-22' },
  ] }));
  const md = buildHumanSummary({ ph, ga: null, weeks, currentWeek, showsPath });
  const openings = (md.split('## Show openings and closings')[1] || '').split(/\n## /)[0];
  assert.match(openings, /Settling down after previews or opening:\*\* A Few Good Men \(Broadway\) \(166 to 26 a week\)/);
  assert.match(openings, /Closed, so expected:\*\* Phyl \(Off-Broadway\)/);
  assert.ok(!/A Few Good Men/.test(md.split('## Show openings')[0] + (md.split('## What\'s fading')[1] || '')), 'a settling show is never "fading" or "keep an eye on"');
  assert.match(md, /## Keep an eye on[\s\S]*\*\*Old Hit \(Broadway\) page\*\* went from 120 visits a week to 10 while the show is still running/);
  assert.match(md, /## Keep an eye on[\s\S]*\*\*Vanished \(Broadway\) page\*\* fell much further than a normal after-opening drop/);
});

test('a show not yet in previews is never "settling after opening"; long lists are capped (BRO-9305 review)', () => {
  const { hasStarted, capList } = createRequire(import.meta.url)('./traffic-report-human.js');
  assert.equal(hasStarted({ previewsStartDate: '2027-01-05', openingDate: '2027-01-20' }, '2026-12-07'), false);
  assert.equal(hasStarted({ previewsStartDate: '2026-12-10', openingDate: '2027-01-20' }, '2026-12-07'), true);
  assert.equal(hasStarted(null, '2026-12-07'), false);
  const many = Array.from({ length: 11 }, (_, i) => `S${i}`);
  assert.equal(capList(many), 'S0, S1, S2, S3, S4, S5, S6, S7 and 3 more');
  assert.equal(capList(['A', 'B']), 'A, B');
});
