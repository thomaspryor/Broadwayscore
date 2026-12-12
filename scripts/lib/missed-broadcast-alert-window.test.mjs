// BRO-8703 (owner 2026-12-02): the "Opening Night Email Never Reached Subscribers"
// alert arrived 15 days after Blue Man Group opened, after the Sunday round-up
// had already gone out. A late alert is noise. The sweep now pages at most twice
// per show, the morning after opening (about 8 hours) and one day later (about
// 24 hours), and never after that. The show stays in the daily health snapshot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  findMissedBroadcasts, stagesToPage, neverSentConditionKey, stageAlertCopy,
  alertStageForAge, selectPageableStaleDrafts, STALE_DRAFT_MAX_ALERT_AGE_DAYS, countInFlightMissed,
} = require('./missed-broadcasts.js');
const { isPageWorthy } = require('./page-worthy-alerts.js');
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([]));

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 2, 7, 30, 0); // 2026-12-02T07:30Z, a typical sweep time
const dateDaysAgo = (n) => new Date(Date.UTC(2026, 11, 2) - n * DAY).toISOString().slice(0, 10);

const show = (over = {}) => ({
  id: 'x-2026', title: 'X', status: 'open', category: 'broadway', openingDate: dateDaysAgo(1), ...over,
});
// Broadway needs the review floor AND an aggregator (dtliThumb), see broadcast-readiness.js.
const reviewsFor = (id, n = 20) =>
  Array.from({ length: n }, (_, i) => ({ showId: id, assignedScore: 50 + (i % 40), ...(i === 0 ? { dtliThumb: 'up' } : {}) }));
const find = (over = {}, id = 'x-2026') =>
  findMissedBroadcasts({ shows: [show({ id })], sentShows: {}, reviews: reviewsFor(id), now: NOW, ...over });

test('pages on the morning after opening (8h check) and one day later (24h check)', () => {
  const first = find({ shows: [show({ openingDate: dateDaysAgo(1) })] });
  assert.equal(first.length, 1);
  assert.equal(first[0].alertable, true);
  assert.equal(first[0].alertStage, '8h');
  const second = find({ shows: [show({ openingDate: dateDaysAgo(2) })] });
  assert.equal(second[0].alertable, true);
  assert.equal(second[0].alertStage, '24h');
});

test('never pages from day 3 on, for either market, but the show stays in the report', () => {
  for (const category of ['broadway', 'west-end']) {
    for (const days of [3, 4, 7, 8, 15, 21, 22, 60]) {
      const missed = find({ shows: [show({ category, openingDate: dateDaysAgo(days) })] });
      assert.equal(missed.length, 1, `${category} ${days}d still reported`);
      assert.equal(missed[0].alertable, false, `${category} ${days}d must not page`);
      assert.equal(missed[0].alertStage, null, `${category} ${days}d has no stage`);
    }
  }
});

test('regression: Blue Man Group opened 2026-11-17 and was paged on 2026-12-02 (15 days late)', () => {
  const missed = findMissedBroadcasts({
    shows: [show({ id: 'blue-man-group-a-new-holiday-surprise-2026', title: 'Blue Man Group', openingDate: '2026-11-17' })],
    sentShows: {},
    reviews: reviewsFor('blue-man-group-a-new-holiday-surprise-2026', 11),
    now: NOW,
  });
  assert.equal(missed.length, 1, 'still visible in the daily health snapshot');
  assert.equal(missed[0].daysSinceOpening, 15);
  assert.deepEqual(stagesToPage(missed, {}), [], 'but nothing pages');
});

test('a show on its opening day is not paged yet (the reviews are not out)', () => {
  assert.deepEqual(find({ shows: [show({ openingDate: dateDaysAgo(0) })] }), []);
});

test('an early-window show that is not alertable stays out of the report (no digest noise for in-progress shows)', () => {
  // Round-up covered West End show at age 1 is the only early case that is not alertable.
  const covered = find({
    shows: [show({ category: 'west-end', openingDate: dateDaysAgo(1) })],
    reviews: reviewsFor('x-2026', 20),
    newsletterIssues: [{ edition: 'west-end', weekStart: dateDaysAgo(3), featuredShowIds: ['x-2026'] }],
  });
  assert.equal(covered.length, 1);
  assert.equal(covered[0].state, 'covered-by-roundup');
  assert.equal(covered[0].alertable, false);
});

test('the 8h page is skipped when the overdue pager already told the owner; the 24h page is not', () => {
  const sentShows = { 'overdue-alert:x-2026': { sentAt: '2026-12-02T04:10:00.000Z' } };
  const eight = find({ shows: [show({ openingDate: dateDaysAgo(1) })] });
  const twentyFour = find({ shows: [show({ openingDate: dateDaysAgo(2) })] });
  assert.deepEqual(stagesToPage(eight, sentShows), [], '8h suppressed after the overdue page');
  assert.equal(stagesToPage(eight, {}).length, 1, '8h pages when the overdue pager stayed quiet');
  assert.equal(stagesToPage(twentyFour, sentShows).length, 1, '24h always pages');
});

test('conditions are per stage so the 24h page is not eaten by the 8h cooldown, and both stay page-worthy', () => {
  assert.equal(neverSentConditionKey('x-2026', '8h'), 'broadcast:never-sent:x-2026:8h');
  assert.equal(neverSentConditionKey('x-2026', '24h'), 'broadcast:never-sent:x-2026:24h');
  assert.equal(isPageWorthy(neverSentConditionKey('x-2026', '8h')), true);
  assert.equal(isPageWorthy(neverSentConditionKey('x-2026', '24h')), true);
});

test('alert copy matches the timing: no "never reached" or "pipeline will not retry" claims at 8h', () => {
  const m8 = find({ shows: [show({ openingDate: dateDaysAgo(1) })] })[0];
  const m24 = find({ shows: [show({ openingDate: dateDaysAgo(2) })] })[0];
  const c8 = stageAlertCopy(m8);
  const c24 = stageAlertCopy(m24);
  assert.match(c8.title, /not out yet/i);
  assert.match(c24.title, /still not out/i);
  for (const c of [c8, c24]) assert.doesNotMatch(c.title + c.footer, /never reached|stops on its own|days ago/i);
  assert.match(c8.footer, /one more check/i);
  assert.match(c24.footer, /last alert/i);
});

test('alertStageForAge: only ages 1 and 2 have a stage', () => {
  assert.deepEqual([0, 1, 2, 3, 15].map(alertStageForAge), [null, '8h', '24h', null, null]);
});

test('weekly unsent-draft paging (3 to 30 days) is off; nothing is pageable by default', () => {
  assert.equal(STALE_DRAFT_MAX_ALERT_AGE_DAYS, 0);
  const stale = [3, 5, 12, 29, 30].map((ageDays, i) => ({ draftId: `d${i}`, showIds: [`s${i}`], ageDays }));
  assert.deepEqual(selectPageableStaleDrafts(stale), []);
});

test('the sweep script pages through the stage helpers, never a per-show weekly key', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../check-missed-broadcasts.js', import.meta.url), 'utf8');
  assert.match(src, /neverSentConditionKey\(m\.id, m\.alertStage\)/, 'conditions are per show and stage');
  assert.match(src, /for \(const m of toPage\)/, 'only stagesToPage output is paged');
  assert.doesNotMatch(src, /`broadcast:never-sent:\$\{/, 'no hand-built unstaged condition key');
  assert.doesNotMatch(src, /ageBoundDays|stops on its own/, 'no age-bound footer');
});

test('the stage ages assume ONE sweep per day: data-health-check.yml keeps a single daily cron', async () => {
  const { readFileSync } = await import('node:fs');
  const yml = readFileSync(new URL('../../.github/workflows/data-health-check.yml', import.meta.url), 'utf8');
  const crons = [...yml.matchAll(/^\s*- cron: '([^']+)'/gm)].map((m) => m[1]);
  assert.equal(crons.length, 1, 'a second schedule would add sweeps and a stage page per sweep would double');
  assert.match(crons[0], /^\d+ \d+ \* \* \*$/, 'daily, not hourly or weekly');
});

test('the 8h page is skipped when a draft is already waiting (the first-day reminders cover it); 24h still pages', () => {
  const stuck = { 'x-2026': { completed: true, draftStatus: 'draft', sentAt: null, draftId: 'abc' } };
  const eight = find({ shows: [show({ openingDate: dateDaysAgo(1) })], sentShows: stuck });
  const twentyFour = find({ shows: [show({ openingDate: dateDaysAgo(2) })], sentShows: stuck });
  assert.equal(eight[0].state, 'draft-stuck');
  assert.deepEqual(stagesToPage(eight, stuck), []);
  assert.equal(stagesToPage(twentyFour, stuck).length, 1);
});

test('the digest does not say "all reached subscribers" over a show that is still inside its alert window', () => {
  const missed = find({ shows: [show({ openingDate: dateDaysAgo(1) })] });
  assert.equal(countInFlightMissed({ missed }), 1);
  assert.equal(countInFlightMissed({ missed: find({ shows: [show({ openingDate: dateDaysAgo(5) })] }) }), 0);
  assert.equal(countInFlightMissed(null), 0);
  assert.equal(countInFlightMissed({ missedCount: 2 }), 0, 'older snapshot format');
});
