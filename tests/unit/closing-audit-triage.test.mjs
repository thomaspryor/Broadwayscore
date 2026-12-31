// BRO-7275: replay of every finding behind the "closing date audit: N shows need
// review" cards (2026-10-05..12-18). Each case asserts what the audit does with it
// now, on the inputs it really had. Real closings must still be carded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { triageClosingFinding, decidePressWrite, storedCloseAsOf, pressExtensionAgreement, isCastRunQuote, isShowRunQuote, isAnnouncedClose, publisherOf } = require('../../scripts/lib/closing-audit-triage.js');
const { createShowIndexLoader, resolveSchedule, parseShowIndex, findShowSlug } = require('../../scripts/lib/broadway-com-slug.js');
const { parseWetRun, venuesAgree, identityDoubt, otherProductionReason } = require('../../scripts/lib/wet-page-evidence.js');
const { classifyMissingSchedule } = require('../../scripts/lib/closing-audit-classify.js');
const { discoverWestEndTheatreUrl, rejectWestEndTheatreUrl, loadSlugMap } = require('../../scripts/lib/westend-slug-discovery.js');
const { extractWestEndClosingDateDetailed } = require('../../scripts/lib/we-closing-date-extract.js');
const { decideWeRow } = require('../../scripts/lib/we-closing-audit-decision.js');
const { routeWeAuditResult } = require('../../scripts/lib/we-closing-date-classify.js');
const { publishedDateOf, quoteInText } = require('../../scripts/lib/closing-date-discovery.js');
const { findOpenTitlePrefix } = require('../../scripts/lib/card-dedupe.js');
const { decideFirstPreviewMove } = require('../../scripts/lib/first-preview-settlement.js');
const { decidePreviewsRefresh } = require('../../scripts/lib/ibdb-opening-refresh.js');

const src = (url, quote, publishedAt) => ({ url, quote, publishedAt });
const EXT = 'EXTENSION_SCHEDULE_ONLY_NEEDS_REVIEW';
const EARLIER = 'NEEDS_HUMAN_REVIEW';

const YANG = [
  src('https://www.broadway.com/buzz/207726/', 'Bowen Yang will continue his run in Oh, Mary! on Broadway as Mary Todd Lincoln for an additional six weeks, through January 17, 2027.'),
  src('https://playbill.com/article/bowen-yang-extends-broadway-run-in-oh-mary-into-2027', 'Yang will extend his run as Mary Todd Lincoln through January 17.'),
];
const MADIX = [
  src('https://www.broadwaynews.com/ariana-madix-extends/', 'Ariana Madix will continue her run in Broadway\'s "Just In Time" as Connie Francis through November 28.'),
  src('https://www.broadwayworld.com/article/Ariana-Madix-Extends-Run', 'Ariana Madix has extended her run in Just in Time through November 28.'),
];

// [card, day, row, expected reason]
const NO_CARD = [
  ['BRO-4753', '2026-10-05', { id: 'oh-mary-2024', action: EARLIER, stored: '2027-07-10', latestScheduled: '2027-03-12', tripleSignalConflict: { pressDate: '2027-01-17', sources: YANG } }, 'schedule-ends-at-booking-horizon'],
  ['BRO-7253', '2026-11-09', { id: 'just-in-time-2025', action: EXT, stored: '2027-04-27', latestScheduled: '2027-04-28', tripleSignalConflict: { pressDate: '2026-11-28', sources: MADIX } }, 'extension-unannounced-stored-close-far-off'],
  ['BRO-7253', '2026-11-09', { id: 'operation-mincemeat-2025', action: EXT, stored: '2027-04-17', latestScheduled: '2027-04-18' }, 'extension-unannounced-stored-close-far-off'],
  ['BRO-7253', '2026-11-10', { id: 'operation-mincemeat-2025', action: EARLIER, stored: '2027-07-04', latestScheduled: '2027-04-18' }, 'schedule-ends-at-booking-horizon'],
  ['BRO-7253', '2026-11-10', { id: 'the-rocky-horror-show-2026', action: EARLIER, stored: '2027-05-30', latestScheduled: '2027-04-16' }, 'schedule-ends-at-booking-horizon'],
  ['(create failed)', '2026-11-16', { id: 'downstate-2026', action: EXT, stored: '2027-01-10', latestScheduled: '2027-02-14' }, 'extension-unannounced-stored-close-far-off'],
  ['BRO-8732', '2026-12-03', { id: 'billy-crystal-860-2026', action: EXT, stored: '2027-02-14', latestScheduled: '2027-02-28' }, 'extension-unannounced-stored-close-far-off'],
  ['(next in line)', '2026-12-22', { id: 'galileo-2026', action: EXT, stored: '2027-01-10', latestScheduled: '2027-01-24', storedSource: 'Playbill/BroadwayWorld closing announcement 2026-12-15, final performance Jan 10, 2027' }, 'stored-date-is-an-announced-final-performance'],
  ['BRO-9191', '2026-12-11', { id: 'operation-mincemeat-2025', action: EARLIER, stored: '2028-01-16', latestScheduled: '2027-05-18' }, 'schedule-ends-at-booking-horizon'],
  ['BRO-9231', '2026-12-12', { id: 'operation-mincemeat-2025', action: EARLIER, stored: '2028-01-16', latestScheduled: '2027-05-20' }, 'schedule-ends-at-booking-horizon'],
];

for (const [card, todayStr, row, reason] of NO_CARD) {
  test(`${card} ${todayStr} ${row.id}: no card (${reason})`, () => {
    assert.deepEqual(triageClosingFinding(row, { todayStr }), { card: false, reason });
  });
}

test('BRO-9191 schmigadoon: an announced later close is applied, not carded; BRO-7253 rocky horror is carded', () => {
  assert.equal(pressExtensionAgreement({
    stored: '2027-04-04', storedAsOf: '2026-09-09', latestScheduled: '2027-05-16', pressDate: '2027-06-13',
    sources: [src('https://www.broadway.com/buzz/208078/', 'Schmigadoon! will play its final performance on June 13, 2027 at the Nederlander Theatre'),
      src('https://deadline.com/2026/12/schmigadoon-broadway-closing-date-2-1237244140/', 'Schmigadoon! will extend its run a third and final time, with a new closing date of June 13, 2027', '2026-12-08'),
      src('https://playbill.com/article/tony-winning-schmigadoon-sets-final-broadway-bow', 'Schmigadoon! will take its final bow at the Nederlander Theatre June 13, 2027', '2026-12-08')],
  }), true);
  // Rocky Horror's sentences only say "will run through": real, but too loose to write from. Carded with the date.
  const rocky = {
    stored: '2027-04-14', latestScheduled: '2027-04-16', pressDate: '2027-05-30',
    sources: [src('https://www.broadwaynews.com/x/', 'Directed by Sam Pinkleton, the production will continue to haunt Studio 54 until May 30, 2027.'),
      src('https://www.broadway.com/buzz/207910/', 'The musical revival will now run through May 30, 2027 at Studio 54')],
  };
  assert.equal(pressExtensionAgreement(rocky), false);
  assert.deepEqual(triageClosingFinding({ action: EXT, ...rocky, tripleSignalConflict: rocky }, { todayStr: '2026-11-09' }), { card: true, reason: 'press-names-another-date' });
});

test('press extension needs two publishers, a show-level sentence, and a date the calendar does not contradict', () => {
  const base = { stored: '2027-04-04', storedAsOf: '2026-11-01', latestScheduled: '2027-05-16', pressDate: '2027-06-13' };
  const FINAL = 'It will play its final performance on June 13.';
  const two = [src('https://playbill.com/a', FINAL, '2026-12-01'), src('https://deadline.com/b', FINAL, '2026-12-02')];
  assert.equal(pressExtensionAgreement({ ...base, pressDate: '2027-06-10', sources: two.map(s => ({ ...s, date: '2027-06-13' })) }), false, 'the written date is one those sources gave');
  const part = 'Jane Smith will play the role through June 13.';
  assert.equal(pressExtensionAgreement({ ...base, sources: two }), true);
  assert.equal(pressExtensionAgreement({ ...base, sources: [src('https://playbill.com/a', part, '2026-12-01'), src('https://deadline.com/b', part, '2026-12-01')] }), false, 'a performer leaving is not a closing');
  assert.equal(pressExtensionAgreement({ ...base, sources: [src('https://www.broadway.com/a', FINAL, '2026-12-01'), src('https://orlando.broadway.com/b', FINAL, '2026-12-01')] }), false);
  assert.equal(pressExtensionAgreement({ ...base, sources: YANG }), false);
  assert.equal(pressExtensionAgreement({ ...base, sources: two, pressDate: '2027-05-01' }), false, 'before the last date on sale');
  assert.equal(pressExtensionAgreement({ ...base, sources: two, pressDate: '2027-03-01' }), false, 'earlier than stored');
  assert.equal(pressExtensionAgreement({ ...base, sources: two, pressDate: '2027-10-01' }), true, '180 days');
  assert.equal(pressExtensionAgreement({ ...base, sources: two, pressDate: '2027-10-02' }), false, 'over the 180-day cap');
  assert.equal(pressExtensionAgreement({ ...base, sources: two, storedAsOf: '2026-12-01' }), false, 'one story is not newer than the stored date');
  assert.equal(pressExtensionAgreement({ ...base, sources: two, storedAsOf: null }), false, 'age of the stored date unknown');
  assert.equal(pressExtensionAgreement({ ...base, sources: two, storedSource: 'Playbill closing announcement' }), false, 'an announced close is not overwritten');
  assert.equal(pressExtensionAgreement({ ...base, stored: '2027-06-01', sources: two }), false, 'nothing on sale past the stored date');
  assert.equal(publisherOf('https://www.theguardian.co.uk/x'), 'theguardian.co.uk');
});

// The write decision itself, on whole audit rows.
const TODAY = '2026-12-22';
const story = (host, date, publishedAt, quote = `It will play its final performance on ${date}.`) => ({ url: `https://${host}/x`, quote, date, publishedAt });
const press = (date, publishedAt, quote) => ({ date, sources: [story('playbill.com', date, publishedAt, quote), story('deadline.com', date, publishedAt, quote)] });
const decide = (row, discovery) => decidePressWrite(row, discovery, { todayStr: TODAY });

test('write decision: an old extension story never overwrites a newer early close', () => {
  // Extended to June 13 in November; early close Jan 10 announced and stored Dec 15; calendar still lists spring.
  const row = { action: EXT, stored: '2027-01-10', storedSource: 'broadwaynews.com', storedAsOf: '2026-12-15', latestScheduled: '2027-06-10' };
  const old = press('2027-06-13', '2026-11-25');
  assert.deepEqual(decide(row, old), { apply: false, reason: 'press-not-newer-than-stored', dayDelta: 3 });
  assert.equal(decide({ ...row, latestScheduled: '2027-03-01' }, old).apply, false, 'same past the calendar');
  assert.equal(decide(row, press('2027-06-13', null)).apply, false, 'undated story');
  assert.equal(decide({ ...row, storedAsOf: null }, old).apply, false, 'undated stored close');
  assert.equal(triageClosingFinding({ ...row, tripleSignalConflict: { pressDate: old.date, sources: old.sources } }, { todayStr: TODAY }).card, true, 'and a person sees it');
  assert.equal(decide(row, press('2027-06-13', '2026-12-20')).apply, true, 'a story from after the stored close');
  assert.equal(decide({ ...row, storedSource: 'Playbill closing announcement' }, press('2027-06-13', '2026-12-20')).apply, false, 'an announced close is only changed by a person');
});

test('write decision: nothing moves a close more than 180 days later', () => {
  const row = { action: EXT, stored: '2027-01-10', storedAsOf: '2026-10-01', latestScheduled: '2027-07-08' };
  assert.equal(decide(row, press('2027-07-09', '2026-12-20')).apply, true, '180 days');
  assert.equal(decide(row, press('2027-07-10', '2026-12-20')).reason, 'extension-over-cap');
  assert.equal(decide({ ...row, latestScheduled: '2027-05-01' }, press('2027-12-01', '2026-12-20')).reason, 'extension-over-cap', 'also past the calendar');
  assert.equal(decide({ ...row, action: 'EXTENSION_EXCEEDS_CAP_NEEDS_REVIEW', latestScheduled: '2027-07-12' }, press('2027-07-08', '2026-12-20')).reason, 'extension-over-cap');
});

test('write decision: early closings and removed pages still self-correct; a performer never does', () => {
  // Beaches: stored September, calendar and press both May.
  const beaches = { action: EARLIER, stored: '2026-09-06', storedAsOf: '2026-03-01', latestScheduled: '2026-05-24' };
  assert.deepEqual(decidePressWrite(beaches, press('2026-05-24', '2026-05-05'), { todayStr: '2026-05-10' }), { apply: true, reason: 'press-matches-calendar', dayDelta: 0 });
  assert.equal(decide({ action: EARLIER, stored: '2027-07-10', storedAsOf: '2026-01-01', latestScheduled: '2027-01-18' }, { date: '2027-01-17', sources: YANG }).reason, 'a-performer-not-the-show');
  const gone = { action: 'POSSIBLY_CLOSED_NEEDS_REVIEW', missingScheduleKind: 'title_mismatch', stored: '2027-02-01', storedAsOf: '2026-10-01', latestScheduled: null };
  assert.equal(decide(gone, press('2026-12-20', '2026-12-01')).apply, true);
  assert.equal(decide(gone, press('2027-01-10', '2026-12-01')).reason, 'press-does-not-confirm-closed', 'not past yet: could be another production');
  assert.equal(decide(gone, press('2026-12-20', '2026-09-20')).reason, 'press-not-newer-than-stored', 'the run was extended after that story');
  assert.equal(decide({ ...gone, missingScheduleKind: 'empty_schedule', stored: null, storedAsOf: null }, press('2026-12-20', null)).apply, true, 'nothing stored: nothing to overwrite');
  assert.equal(decide({ action: EXT, stored: '2027-04-04', storedAsOf: '2026-09-09', latestScheduled: '2027-05-16' }, press('2027-06-13', '2026-12-08')).reason, 'press-extends-past-calendar', 'Schmigadoon');
});

test('write decision: an old closing story never cuts a run that was extended since', () => {
  // Operation Mincemeat: extended to 2028-01-16; tickets on sale to 2027-05-20; an old article said May 23.
  const row = { action: EARLIER, stored: '2028-01-16', storedAsOf: '2026-12-11', latestScheduled: '2027-05-20' };
  const decideOn = (day, r, d) => decidePressWrite(r, d, { todayStr: day });
  assert.equal(decideOn('2026-12-22', row, press('2027-05-23', '2026-12-01')).reason, 'press-not-newer-than-stored');
  assert.equal(decideOn('2026-12-22', row, press('2027-05-23', null)).apply, false, 'undated story');
  assert.equal(decideOn('2026-12-12', row, press('2027-05-23', '2026-12-12')).reason, 'calendar-ends-at-booking-horizon', 'the calendar edge is no second signal');
  assert.equal(decideOn('2027-03-01', { ...row, storedSource: 'Playbill closing announcement' }, press('2027-05-23', '2027-02-20')).reason, 'stored-close-was-announced');
  assert.equal(decideOn('2027-03-01', row, press('2027-05-23', '2027-02-20')).apply, true, 'a new early closing, calendar already short of the horizon');
});

test('when the stored close was last checked', () => {
  const at = (updatedAt, source) => storedCloseAsOf({ updatedAt, source, todayStr: TODAY });
  assert.equal(at('2026-09-09', 'TheaterMania 2026-12-08 third extension, final performance June 13, 2027'), '2026-12-08');
  assert.equal(at(undefined, 'Playbill (Dec 16, 2026): Downstate to Close Early'), '2026-12-16');
  assert.equal(at('2026-11-01T10:00:00Z', null), '2026-11-01');
  assert.equal(at(null, 'IBDB enrichment'), null);
});

test('publication date comes from the article\'s own metadata, oldest when in doubt', () => {
  assert.equal(publishedDateOf('<meta property="article:published_time" content="2026-12-08T10:00:00Z"><script>{"datePublished":"2020-01-01"}</script>'), '2026-12-08');
  assert.equal(publishedDateOf('{"datePublished":"2026-12-08T15:23:23Z"} {"datePublished": "2026-11-02T00:00:00Z"}'), '2026-11-02');
  assert.equal(publishedDateOf('<p>December 8, 2026</p>'), null);
  assert.equal(publishedDateOf(null), null);
});

test('a performer\'s last night is not the show\'s; a company\'s is', () => {
  assert.equal(isCastRunQuote('She plays her final performance January 3.'), true);
  assert.equal(isCastRunQuote('The musical will play its final performance on June 13.'), false);
  assert.equal(isCastRunQuote('The producers announced their final performance will be January 3.'), false);
  assert.equal(isCastRunQuote(null), false);
  for (const q of ["The musical's star Jane Smith will play Emma through June 13.", 'Jane Smith joins the show and will stay through June 13.', 'Tickets are on sale through June 13.', 'The production will continue with Jane Smith through June 13.', 'The musical will feature Jane Smith through March 1, 2027.', 'Jane Smith will give a final performance on June 13.', '']) assert.equal(isShowRunQuote(q), false, q);
});

test('ticket feeds and extension news are not an announced final performance', () => {
  for (const s of ['TodayTix (NYC (Broadway/OB))', 'broadway.com schedule (audit 2026-08-13)', 'IBDB enrichment', 'BroadwayWorld extension announcement 2026-11-02 (BRO-7251)', null]) assert.equal(isAnnouncedClose(s), false, String(s));
  assert.equal(isAnnouncedClose('Playbill (Dec 16, 2026): Downstate to Close Early on Broadway'), true);
});

test('real changes still get a card', () => {
  const card = (row, todayStr) => triageClosingFinding(row, { todayStr });
  // Beaches: stored 2026-09-06, calendar ended 2026-05-24 (the case the card path exists for).
  assert.equal(card({ action: EARLIER, stored: '2026-09-06', latestScheduled: '2026-05-24' }, '2026-05-10').card, true);
  // Selling past a stored close that is about to arrive.
  assert.equal(card({ action: EXT, stored: '2027-01-10', latestScheduled: '2027-02-14' }, '2026-12-01').card, true);
  // Press names an earlier close for the show.
  assert.equal(card({ action: EARLIER, stored: '2027-07-04', latestScheduled: '2027-04-18', tripleSignalConflict: { pressDate: '2027-01-10', sources: [src('https://playbill.com/x', 'The show will close January 10.')] } }, '2026-11-10').card, true);
  // One outlet names a later close: worth a look.
  assert.equal(card({ action: EXT, stored: '2027-04-04', latestScheduled: '2027-05-16', tripleSignalConflict: { pressDate: '2027-06-13', sources: [src('https://playbill.com/x', 'It will close June 13.')] } }, '2026-12-11').card, true);
  // Removed page, title not in broadway.com's list.
  assert.equal(card({ action: 'POSSIBLY_CLOSED_NEEDS_REVIEW', stored: '2026-09-06', latestScheduled: null }, '2026-07-14').card, true);
  // An older story repeating the stored date does not outweigh a removed page or a short schedule.
  const repeats = { pressDate: '2026-09-06', sources: [src('https://playbill.com/x', 'It closes September 6.')] };
  assert.equal(card({ action: 'POSSIBLY_CLOSED_NEEDS_REVIEW', stored: '2026-09-06', latestScheduled: null, tripleSignalConflict: repeats }, '2026-07-14').card, true);
  assert.equal(card({ action: EARLIER, stored: '2026-09-06', latestScheduled: '2026-05-24', tripleSignalConflict: repeats }, '2026-05-10').card, true);
  // Months on sale past an announced close is a new extension, not cancelled weeks.
  assert.equal(card({ action: EXT, stored: '2027-01-10', latestScheduled: '2027-04-10', storedSource: 'closing announcement' }, '2026-12-22').card, true);
  assert.equal(card({ action: EXT, stored: '2027-01-10', latestScheduled: '2027-04-10', tripleSignalConflict: { pressDate: '2027-01-10', sources: [src('https://playbill.com/x', 'It closes January 10.')] } }, '2026-12-22').card, true);
  // Two extra weeks still on sale in the last week: maybe a late extension.
  assert.equal(card({ action: EXT, stored: '2027-01-10', latestScheduled: '2027-01-24', storedSource: 'closing announcement' }, '2027-01-03').card, true);
  const same = { pressDate: '2027-01-10', sources: [src('https://playbill.com/x', 'It closes January 10.')] };
  assert.equal(card({ action: EXT, stored: '2027-01-10', latestScheduled: '2027-01-24', tripleSignalConflict: same }, '2027-01-03').card, true);
  assert.equal(card({ action: EXT, stored: '2027-01-10', latestScheduled: '2027-01-24', tripleSignalConflict: same }, '2026-12-22').card, false);
  // Six months on sale past the stored close is carded however far off it is.
  assert.equal(card({ action: EXT, stored: '2027-06-01', latestScheduled: '2027-12-01' }, '2027-01-01').card, true);
  // An early closing at the edge of the booking window is carded once the window moves past it.
  assert.equal(card({ action: EARLIER, stored: '2027-12-31', latestScheduled: '2027-06-01' }, '2027-01-01').card, false);
  assert.equal(card({ action: EARLIER, stored: '2027-12-31', latestScheduled: '2027-06-01' }, '2027-01-03').card, true);
  // Agreed date that could not be written.
  assert.equal(card({ action: EXT, stored: '2027-07-04', latestScheduled: '2027-07-05', tripleSignalWriteFailed: { newDate: '2027-08-01' } }, '2026-12-01').card, true);
});

const INDEX_HTML = ['860|860', "its-a-wonderful-life|It's a Wonderful Life: A Live Radio Play", 'school-girls-or-african-mean-girls-play|School Girls; Or, The African Mean Girls Play',
  'juliet|&amp; Juliet', 'the-heart|The Heart', 'mj|MJ', 'the-lost-boys-a-new-musical|The Lost Boys, A New Musical', 'two-strangers-new-world-stages|Two Strangers (Carry a Cake Across New York)']
  .map(x => x.split('|')).map(([s, t]) => `<a class="showlistpage__show-card-list--show-title" href="/shows/${s}/" translate="no" data-qa="show-name"> ${t} </a>`).join('\n');

const REAL_INDEX = fs.readFileSync(new URL('../fixtures/broadway-com-show-list.html', import.meta.url), 'utf8');

test('broadway.com\'s real show list markup parses, and resolves the shows that were carded', () => {
  const index = parseShowIndex(REAL_INDEX);
  assert.equal(index.length, 89);
  for (const [title, slug] of [['Billy Crystal 860', '860'], ['Hamilton', 'hamilton-broadway'], ['The Great Gatsby', 'the-great-gatsby'], ['Stranger Things: The First Shadow', 'stranger-things-the-first-shadow']]) assert.equal(findShowSlug(index, title), slug, title);
});

test('schedule lookup: wrong slug, closed show and unavailable list are three different answers', async () => {
  const pages = { '860': { latest: '2027-02-28' } };
  const run = (loadIndex, over = {}) => resolveSchedule({ title: 'Billy Crystal 860', slug: 'billy-crystal-860', pinned: false, loadIndex, fetchSchedule: async s => pages[s] || { latest: null, error: 'title_mismatch' }, ...over });
  const real = createShowIndexLoader(async () => ({ content: REAL_INDEX }));
  assert.equal((await run(real)).latest, '2027-02-28');
  assert.deepEqual(await run(real, { title: 'Celebrity Autobiography', slug: 'celebrity-autobiography' }), { latest: null, error: 'title_mismatch' }, 'searched and not listed: possibly closed');
  const quiet = { warn: () => {} };
  for (const broken of [async () => { throw new Error('blocked'); }, async () => ({ content: '<html>Just a moment</html>' }), async () => null]) {
    assert.equal((await run(createShowIndexLoader(broken, quiet))).indexUnavailable, true);
  }
  assert.equal((await run(async () => { throw new Error('not needed'); }, { pinned: true })).indexUnavailable, undefined);
});

test('a failed show-list fetch is retried once and never remembered as an empty list', async () => {
  let calls = 0;
  const flaky = createShowIndexLoader(async () => { if (++calls === 1) throw new Error('timeout'); return { content: REAL_INDEX }; }, { warn: () => {} });
  assert.equal(await flaky(), null);
  assert.equal((await flaky()).length, 89);
  await flaky();
  assert.equal(calls, 2);
  calls = 0;
  const down = createShowIndexLoader(async () => { calls++; throw new Error('x'); }, { warn: () => {} });
  for (let i = 0; i < 5; i++) await down();
  assert.equal(calls, 2);
});

test('BRO-5855 / 7801 / 4753: a wrong slug guess is found in broadway.com\'s own list', () => {
  const index = parseShowIndex(INDEX_HTML);
  assert.equal(index.length, 8);
  const slug = t => findShowSlug(index, t);
  assert.equal(slug('Billy Crystal 860'), '860');
  assert.equal(slug('It’s A Wonderful Life: A Live Radio Play'), 'its-a-wonderful-life');
  assert.equal(slug('School Girls; Or, The African Mean Girls Play'), 'school-girls-or-african-mean-girls-play');
  assert.equal(slug('& Juliet'), 'juliet');
  assert.equal(slug('MJ The Musical'), 'mj');
  assert.equal(slug('The Lost Boys'), 'the-lost-boys-a-new-musical');
  assert.equal(slug('The Heart of Rock and Roll'), null, 'one shared word is not the show');
  assert.equal(slug('Celebrity Autobiography'), null, 'a removed page stays removed');
  assert.equal(slug('Two Strangers'), 'two-strangers-new-world-stages', 'the title without its subtitle');
  const other = t => findShowSlug([{ slug: 'x', title: t }], 'Harry Potter and the Cursed Child');
  assert.equal(other('Harry Potter and the Cursed Child in Concert'), null, 'extra words are another show');
  assert.equal(other('Harry Potter and the Cursed Child: The Concert'), null);
  assert.equal(other('Harry Potter and the Cursed Child: Parts One and Two'), 'x');
  assert.deepEqual(parseShowIndex(''), []);
});

const NUTCRACKER = "Matthew Bourne’s Nutcracker! Tickets Sadler's Wells Theatre No longer booking Venue Sadler&#039;s Wells Theatre , London Performance dates Booking to 30 January 2022 Running time 1 hour 55 minutes";
const ENB = { id: 'nutcracker-west-end-2026', title: 'Nutcracker', venue: 'London Coliseum', openingDate: '2026-12-17', closingDate: '2027-01-10' };

test('BRO-9567 nutcracker: the page is another production', () => {
  const run = parseWetRun(NUTCRACKER);
  assert.deepEqual(run, { found: true, venue: "Sadler's Wells Theatre", startDate: null, endDate: '2022-01-30', noLongerBooking: true });
  assert.match(otherProductionReason(run, ENB), /ended 2022-01-30/);
  // same theatre, last year's run / this year's dates, another theatre
  assert.match(otherProductionReason({ ...run, venue: 'London Coliseum', endDate: '2026-01-11' }, ENB), /before this production began/);
  assert.equal(otherProductionReason({ ...run, endDate: '2027-01-05' }, ENB), null, 'moved and closed early: kept, so it is carded');
  // still selling at another theatre: the show may have moved, so the page is kept and a person looks
  const live = { ...run, endDate: '2027-01-30', noLongerBooking: false };
  assert.equal(otherProductionReason(live, ENB), null);
  assert.match(identityDoubt(live, ENB, '2027-01-30'), /Sadler's Wells Theatre, we store London Coliseum/);
});

// Whole West End rows, from page text to what may be written.
const wePage = (title, venue, dates, prefix = '') => `${title} Tickets ${venue} ${prefix}Venue ${venue} , London Performance dates ${dates} Running time 2 hours`;
function weRow(show, page, over = {}) {
  const row = decideWeRow({
    show, resolved: { url: 'https://www.westendtheatre.com/1/shows/x-tickets/', source: 'westendtheatre.com' },
    extraction: extractWestEndClosingDateDetailed(page, show.title, new Date('2026-12-22T12:00:00Z')), run: parseWetRun(page), allowlisted: false, todayStr: TODAY, ...over,
  });
  return { ...row, write: routeWeAuditResult(row.action, true).write };
}

test('West End: only a page that is provably our run may extend it', () => {
  const show = { id: 'nutcracker-west-end-2026', title: 'Nutcracker', venue: 'London Coliseum', openingDate: '2026-12-17', closingDate: '2027-01-10' };
  const page = (venue, dates, prefix) => wePage('Nutcracker', venue, dates, prefix);
  const ok = weRow(show, page('London Coliseum', 'Booking to 24 January 2027'));
  assert.deepEqual([ok.action, ok.delta, ok.write], ['EXTENSION', 14, true]);
  const review = (row, why) => { assert.deepEqual([row.action, row.write], ['NEEDS_HUMAN_REVIEW', false], why); assert.ok(row.identityDoubt, why); };
  review(weRow(show, page("Sadler's Wells Theatre", 'Booking to 24 January 2027')), 'an overlapping production at another theatre');
  review(weRow(show, page("Sadler's Wells Theatre", '1 December 2026 - 14 January 2027')), 'even four days later than ours');
  review(weRow(show, page("Sadler's Wells Theatre", 'Booking to 24 January 2027', 'No longer booking ')), 'and when it has stopped booking');
  review(weRow({ ...show, venue: null }, page('London Coliseum', 'Booking to 24 January 2027')), 'our venue is missing');
  review(weRow(show, page('London Coliseum', '1 February 2027 - 28 February 2027')), 'a later season at the same theatre');
  review(weRow(show, 'Nutcracker Tickets. Booking until 24 January 2027'), 'no header');
  review(weRow(show, page('London Coliseum', 'Booking to 24 January 2027', 'No longer booking ')), 'our page, but booking has ended: not an extension');
  assert.equal(weRow(show, page('London Coliseum', 'Booking to 24 January 2028')).action, 'EXTENSION_EXCEEDS_CAP_NEEDS_REVIEW');
  assert.equal(weRow(show, page("Sadler's Wells Theatre", 'Booking to 10 January 2027')).action, 'MATCH', 'the date is ours');
  // nothing stored: listed, blank, and barred from press confirmation
  const blank = weRow({ ...show, closingDate: null }, page("Sadler's Wells Theatre", 'Booking to 24 January 2027'));
  assert.deepEqual([blank.action, blank.write, !!blank.identityDoubt], ['NEW_CLOSING_NEEDS_REVIEW', false, true]);
});

test('West End: another production\'s old page, a silent page and a closed page', () => {
  const other = weRow(ENB, NUTCRACKER);
  assert.deepEqual([other.action, other.write], ['ERROR', false]);
  assert.match(other.otherProduction, /ended 2022-01-30/);
  assert.equal(weRow(ENB, wePage('Nutcracker', 'London Coliseum', 'to be announced')).action, 'ERROR');
  assert.equal(weRow(ENB, wePage('Nutcracker', 'London Coliseum', 'to be announced', 'No longer booking ')).action, 'POSSIBLY_CLOSED_NEEDS_REVIEW');
});

test('BRO-9567: the wrong page is forgotten, then checked again a month later', async (t) => {
  const map = path.join(makeTmpDir(t, 'wet-'), 'map.json');
  const bad = 'https://www.westendtheatre.com/14329/shows/matthew-bournes-nutcracker-tickets/';
  const good = 'https://www.westendtheatre.com/99/shows/nutcracker-tickets/';
  const hit = u => ({ url: u, title: 'Nutcracker Tickets' });
  const day = n => Date.parse('2026-12-01T12:00:00Z') + n * 86400000;
  const find = (results, nowMs = day(0)) => discoverWestEndTheatreUrl(ENB, map, { serpQuery: async () => results, nowMs });
  assert.equal(await find([hit(bad)]), bad);
  rejectWestEndTheatreUrl(ENB.id, bad, map, 'other venue', day(0));
  assert.equal(await find([hit(bad)]), null);
  const entry = loadSlugMap(map).shows[ENB.id];
  assert.deepEqual(entry.rejectedUrls, { [bad]: '2026-12-01' });
  assert.equal(entry.onlyMatchRejected, bad);
  assert.equal('collidedWith' in entry, false, 'rejected, not claimed by another show');
  rejectWestEndTheatreUrl(ENB.id, bad, map, 'other venue', day(1));
  assert.equal(await find([hit(bad), hit(good)], day(1)), good);
  rejectWestEndTheatreUrl(ENB.id, good, map, 'other venue', day(20));
  assert.deepEqual(loadSlugMap(map).shows[ENB.id].rejectedUrls, { [bad]: '2026-12-02', [good]: '2026-12-21' });
  assert.equal(await find([hit(good), hit(bad)], day(35)), bad, 'the older rejection has expired, the newer has not');
});

test('theatres: a stage, a rename and a nickname agree; two theatres do not', () => {
  for (const [a, b] of [['National Theatre - Lyttelton Theatre', 'National Theatre'], ['National Theatre - Olivier Theatre', 'National Theatre (Olivier)'],
    ["The Tom Stoppard Theatre (formerly the Duke of York&#039;s Theatre)", "Duke of York's Theatre"], ['@sohoplace Theatre', 'Soho Place'], ['Old Vic', 'The Old Vic'],
    ['Noël Coward Theatre', 'Noel Coward Theatre'], ['Royal Court Theatre', 'Royal Court'], ['Lyric Theatre', null]]) assert.equal(venuesAgree(a, b), true, `${a} / ${b}`);
  for (const [a, b] of [["Sadler's Wells Theatre", 'London Coliseum'], ['Theatre Royal Drury Lane', 'Theatre Royal Haymarket'], ['Garrick Theatre', 'Duchess Theatre'],
    ['Palace Theatre', 'Victoria Palace Theatre'], ['Apollo Theatre', 'Apollo Victoria Theatre'], ['Prince Edward Theatre', 'Prince of Wales Theatre']]) assert.equal(venuesAgree(a, b), false, `${a} / ${b}`);
});

test('BRO-8818 / BRO-4808: these pages state the date, and it is the stored one', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  for (const [title, venue, dates, stored] of [
    ['Black Is The Color Of My Voice', 'Garrick Theatre', '11 January 2027 - 18 January 2027', '2027-01-18'],
    ['Jesus Christ Superstar', 'Theatre Royal Drury Lane', 'Booking to 9 January 2027', '2027-01-09'],
    ['Harry Potter and the Cursed Child', 'Palace Theatre', 'Booking to 27 June 2027', '2027-06-27'],
  ]) {
    const page = `${title} Tickets ${venue} Venue ${venue} , London Performance dates ${dates} Running time 2 hours`;
    assert.equal(extractWestEndClosingDateDetailed(page, title, now).date, stored, title);
    assert.equal(parseWetRun(page).endDate, stored, title);
  }
});

test('a West End page without a date is silence; "No longer booking" is a closing', () => {
  const base = { closingDate: '2027-01-18', todayStr: '2026-12-05', minDays: 5, allowlisted: false, kind: 'empty_schedule' };
  assert.equal(classifyMissingSchedule({ ...base, closedMarker: false }).action, 'ERROR');
  assert.equal(classifyMissingSchedule({ ...base, closedMarker: true }).action, 'POSSIBLY_CLOSED_NEEDS_REVIEW');
  assert.equal(classifyMissingSchedule(base).action, 'POSSIBLY_CLOSED_NEEDS_REVIEW', 'the Broadway calendar rule is unchanged');
  assert.equal(classifyMissingSchedule({ ...base, kind: 'title_mismatch', closedMarker: false }).action, 'POSSIBLY_CLOSED_NEEDS_REVIEW');
});

test('a postponed first preview follows IBDB, and only a postponed one', () => {
  const show = { id: 'inter-alia-2026', status: 'previews', category: 'broadway', previewsStartDate: '2026-11-10', openingDate: '2026-12-01', humanCorrectedOpeningDate: null };
  const at = d => Date.parse(`${d}T20:00:00Z`);
  const ask = (over, ibdbPreview, day = '2026-11-10', opening = '2026-12-01') => decidePreviewsRefresh({ ...show, ...over }, { previewsStartDate: ibdbPreview, openingDate: opening }, at(day)).refresh;
  assert.equal(ask({}, '2026-11-11'), true, 'moved on the day itself');
  assert.equal(decidePreviewsRefresh(show, { previewsStartDate: '2026-11-11', openingDate: '2026-12-01' }, Date.parse('2026-11-11T03:00:00Z')).refresh, true, 'still November 10 in New York');
  assert.equal(ask({}, '2026-11-11', '2026-11-11'), false, 'it has happened: never rewritten');
  assert.equal(ask({}, '2026-11-10'), false);
  assert.equal(ask({}, '2026-12-01'), false, 'not before opening');
  assert.equal(ask({ previewsStartDate: '2026-11-01', openingDate: '2026-12-10' }, '2026-12-05', '2026-10-30', '2026-12-10'), false, 'over 30 days');
  assert.equal(ask({ humanCorrectedOpeningDate: '2026-12-01' }, '2026-11-11'), false);
  assert.equal(ask({ humanCorrectedPreviewsStartDate: true }, '2026-11-11'), false);
  assert.equal(ask({}, '2026-11-11', '2026-11-10', '2026-11-28'), false, 'IBDB disagrees on the opening: it may be behind');
  // BRO-5556: Downstate corrected from press to 10-22 while IBDB still said 10-17.
  assert.equal(ask({ previewsStartDate: '2026-10-22', openingDate: '2026-11-15' }, '2026-10-17', '2026-10-16', '2026-11-15'), false);
});

test('the root-cause card does not count as an open audit card', () => {
  const root = { identifier: 'BRO-7275', title: 'Root cause: "Opening-date audit: show need review" keeps coming back (5 cards in 30 days)' };
  const we = { identifier: 'BRO-9567', title: 'WE closing date audit: 1 show need review (2026-12-18)' };
  assert.equal(findOpenTitlePrefix([root, we], 'Opening-date audit:'), null);
  assert.equal(findOpenTitlePrefix([root, we], 'Closing date audit:'), null);
  assert.equal(findOpenTitlePrefix([root, we], 'WE closing date audit:'), we);
  assert.equal(findOpenTitlePrefix([we], ''), null);
});

// The real scripts, run whole with only the network, clock, press search and board replaced
// (scripts/lib/audit-e2e-preload.cjs). What they write and file is the test.
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
function runAudit(t, script, scenario, args = []) {
  const dir = makeTmpDir(t, 'audit-e2e-');
  const files = {
    'data/closing-date-audit-config.json': { slugOverrides: {}, openRunSkip: { ids: [] }, ambiguousAllowlist: { entries: {} } },
    'data/we-closing-date-audit-config.json': { urlOverrides: {}, openRunSkip: { ids: [] }, ambiguousAllowlist: { entries: {} } },
    ...scenario.files,
  };
  fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify({ now: `${TODAY}T15:00:00Z`, board: [ROOT_CARD], ...scenario, files }));
  const out = spawnSync(process.execPath, ['-r', path.join(ROOT, 'scripts/lib/audit-e2e-preload.cjs'), path.join(ROOT, 'scripts', script), ...args], {
    encoding: 'utf8', timeout: 60_000, cwd: ROOT,
    env: { ...process.env, AUDIT_E2E_DIR: dir, LINEAR_API_KEY: 'test', ANTHROPIC_API_KEY: 'test', DISCORD_WEBHOOK_ALERTS: '' },
  });
  assert.equal(out.status, 0, out.stderr || out.stdout);
  const read = f => (fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) : null);
  return { out: out.stdout, saved: Object.fromEntries((read('saved.json') || []).map(s => [s.id, s.closingDate])), cards: read('cards.json') || [], read };
}
// Quotes every audit's title: matching it by body is what silenced the opening-date audit.
const ROOT_CARD = { identifier: 'BRO-7275', title: 'Root cause: date audits', body: 'Closing date audit: / WE closing date audit: / Opening-date audit:' };
const bw = (id, title, closingDate, over = {}) => ({ id, slug: id.replace(/-\d{4}$/, ''), title, name: title, status: 'open', category: 'broadway', openingDate: '2026-03-01', closingDate, closingDateUpdatedAt: '2026-10-01', ...over });
const schedule = slug => `https://www.broadway.com/shows/${slug}/schedule/`;
const LIST_URL = 'https://www.broadway.com/shows/tickets/';

test('Broadway audit, whole script: writes and cards only what the evidence supports', (t) => {
  const extension = press('2027-06-13', '2026-12-08');
  const shows = [
    bw('schmigadoon-2026', 'Schmigadoon!', '2027-04-04'),
    bw('stale-extension-2026', 'Midnight Harbor', '2027-01-20', { closingDateUpdatedAt: '2026-12-15' }),
    bw('operation-mincemeat-2025', 'Operation Mincemeat', '2028-01-16', { closingDateUpdatedAt: '2026-12-11' }),
    bw('billy-crystal-860-2026', 'Billy Crystal 860', '2027-02-14'),
    bw('far-horizon-2026', 'Copper Kettle', '2027-09-05'),
    bw('celebrity-autobiography-2026', 'Celebrity Autobiography', '2027-02-01'),
  ];
  const pages = {
    [LIST_URL]: REAL_INDEX,
    [schedule('schmigadoon')]: 'Schmigadoon! May 16, 2027',
    [schedule('stale-extension')]: 'Midnight Harbor June 10, 2027',
    [schedule('operation-mincemeat')]: 'Operation Mincemeat May 28, 2027',
    [schedule('far-horizon')]: 'Copper Kettle May 28, 2027',
    [schedule('billy-crystal-860')]: 'Page not found',
    [schedule('860')]: 'Billy Crystal 860 Feb 14, 2027',
    [schedule('celebrity-autobiography')]: 'Page not found',
  };
  const r = runAudit(t, 'audit-closing-dates.js', { shows, pages, press: { 'Schmigadoon!': extension, 'Midnight Harbor': press('2027-06-13', '2026-11-25'), 'Operation Mincemeat': press('2027-05-23', '2026-12-01') } });
  assert.deepEqual(r.saved, {
    'schmigadoon-2026': '2027-06-13', 'stale-extension-2026': '2027-01-20', 'operation-mincemeat-2025': '2028-01-16',
    'billy-crystal-860-2026': '2027-02-14', 'far-horizon-2026': '2027-09-05', 'celebrity-autobiography-2026': '2027-02-01',
  });
  assert.equal(r.cards.length, 1, 'the root-cause card does not count as an open audit card');
  const { title, notes } = r.cards[0];
  assert.match(title, /^Closing date audit: 3 shows need review/);
  for (const id of ['stale-extension-2026', 'operation-mincemeat-2025', 'celebrity-autobiography-2026']) assert.ok(notes.includes(`**${id}**`), id);
  assert.equal(notes.includes('far-horizon-2026'), false, 'a calendar that stops at the booking horizon is not a finding');
  assert.match(notes, /not applied: press-not-newer-than-stored/);
});

test('Broadway audit, whole script: no show list means an error, not a closing; an open card is not repeated', (t) => {
  const gone = bw('celebrity-autobiography-2026', 'Celebrity Autobiography', '2027-02-01');
  const page = { [schedule('celebrity-autobiography')]: 'Page not found' };
  const r = runAudit(t, 'audit-closing-dates.js', { shows: [gone], pages: page });
  assert.equal(r.cards.length, 0);
  assert.equal(r.read('data/audit/closing-date-discrepancies.json').errors[0].reason, 'broadway_com_show_list_unavailable');
  const again = runAudit(t, 'audit-closing-dates.js', { shows: [gone], pages: { ...page, [LIST_URL]: REAL_INDEX }, board: [{ identifier: 'BRO-2', title: 'Closing date audit: 1 show need review (2026-12-21)', body: '' }] });
  assert.equal(again.cards.length, 0);
  assert.equal(again.read('data/audit/closing-date-discrepancies.json').ambiguous.length, 1);
});

test('West End audit, whole script: extends our run, never another production\'s', (t) => {
  const we = (id, title, venue, closingDate) => ({ id, title, name: title, venue, status: 'open', category: 'west-end', openingDate: '2026-12-01', closingDate });
  const url = n => `https://www.westendtheatre.com/${n}/shows/x-tickets/`;
  const shows = [
    we('ours-west-end-2026', 'Harbour Lights', 'Garrick Theatre', '2027-01-10'), we('elsewhere-west-end-2026', 'Silver Birches', 'Garrick Theatre', '2027-01-10'),
    we('blank-west-end-2026', 'Copper Kettle', 'Garrick Theatre', null), { ...ENB, name: 'Nutcracker', status: 'open', category: 'west-end' },
  ];
  const mapFile = 'data/westend-slug-map.json';
  const r = runAudit(t, 'audit-we-closing-dates.js', {
    shows,
    pages: {
      [url(1)]: wePage('Harbour Lights', 'Garrick Theatre', 'Booking to 24 January 2027'), [url(2)]: wePage('Silver Birches', 'Lyric Theatre', 'Booking to 24 January 2027'),
      [url(3)]: wePage('Copper Kettle', 'Lyric Theatre', 'Booking to 24 January 2027'), [url(4)]: NUTCRACKER,
    },
    press: { 'Copper Kettle': press('2027-01-24', '2026-12-20') },
    serp: [{ url: url(4), title: 'Nutcracker Tickets' }],
    files: { [mapFile]: { _meta: {}, shows: Object.fromEntries(shows.map((s, i) => [s.id, { url: url(i + 1) }])) } },
  });
  assert.deepEqual(r.saved, { 'ours-west-end-2026': '2027-01-24', 'elsewhere-west-end-2026': '2027-01-10', 'blank-west-end-2026': null, [ENB.id]: ENB.closingDate });
  assert.equal(r.cards.length, 1);
  assert.match(r.cards[0].title, /^WE closing date audit: 1 show need review/);
  assert.match(r.cards[0].notes, /elsewhere-west-end-2026.*page is for Lyric Theatre, we store Garrick Theatre/);
  const entry = r.read(mapFile).shows[ENB.id];
  assert.equal(entry.onlyMatchRejected, url(4), 'dropped, looked up again, not picked again');
  assert.equal('collidedWith' in entry, false);
});

test('daily IBDB pass, whole script: plans the postponed first preview and nothing else', (t) => {
  const show = (id, title, previewsStartDate) => ({ id, slug: id, title, status: 'previews', category: 'broadway', previewsStartDate, openingDate: '2026-12-01' });
  const dates = previewsStartDate => ({ found: true, previewsStartDate, openingDate: '2026-12-01' });
  const r = runAudit(t, 'enrich-ibdb-dates.js', {
    now: '2026-11-10T15:00:00Z', shows: [show('inter-alia-2026', 'Inter Alia', '2026-11-10'), show('played-2026', 'Harbour Lights', '2026-11-08')],
    ibdb: { 'Inter Alia': dates('2026-11-11'), 'Harbour Lights': dates('2026-11-09') },
  }, ['--near-opening', '--dry-run']);
  const planned = r.out.split('Planned Changes')[1] || '';
  assert.match(planned, /previewsStartDate: 2026-11-10 → 2026-11-11/);
  assert.equal(planned.includes('played-2026'), false);
});

// What Playbill and broadway.com really printed about Downstate (BRO-5556) and Inter Alia.
const delay = (host, slug, date, publishedAt, quote) => ({ sourceUrl: `https://${host}/${slug}`, sourceTitle: null, date, confidence: 'high', publishedAt, quote, quoteVerified: true });
const DOWNSTATE = { id: 'downstate-2026', slug: 'downstate', title: 'Downstate', name: 'Downstate', status: 'previews', category: 'broadway', previewsStartDate: '2026-10-17', openingDate: '2026-11-15' };
const found = (...extractions) => ({ date: extractions[0].date, extractions, sources: extractions.map(e => ({ ...e, url: e.sourceUrl })) });
const downstateStory = (date, publishedAt) => found(delay('playbill.com', 'article/downstate-delays-first-broadway-preview', date, publishedAt, `Now the first preview will begin October ${Number(date.slice(8))} at the Booth Theatre.`));

test('BRO-5556 Downstate, both whole scripts: each postponement is written the day it is announced, and never carded', (t) => {
  let show = DOWNSTATE;
  for (const [day, announced, published] of [['2026-10-17', '2026-10-20', '2026-10-17'], ['2026-10-19', '2026-10-22', '2026-10-19'], ['2026-10-20', '2026-10-22', '2026-10-19']]) {
    const scenario = { now: `${day}T17:00:00Z`, previews: { Downstate: downstateStory(announced, published) } };
    // Before: the opening-date audit on the stored date files the card.
    const was = show.previewsStartDate;
    if (was !== announced) assert.equal(runAudit(t, 'audit-opening-dates.js', { ...scenario, shows: [show] }).cards.length, 1, day);
    const closing = runAudit(t, 'audit-closing-dates.js', { ...scenario, shows: [show] });
    const saved = closing.read('saved.json');
    assert.deepEqual(closing.read('data/audit/closing-date-discrepancies.json').firstPreviews.moved.map(m => [m.from, m.to]), was === announced ? [] : [[was, announced]], day);
    show = saved ? saved[0] : show;
    assert.equal(show.previewsStartDate, announced, day);
    if (was !== announced) {
      assert.equal(show.previewsStartDatePrevious, was);
      assert.match(show.previewsStartDateSource, /^press delay story, 2026-10-2\d \(audit .*playbill\.com/);
    }
    const audit = runAudit(t, 'audit-opening-dates.js', { ...scenario, shows: [show] });
    assert.equal(audit.cards.length, 0, day);
    assert.equal(audit.read('data/audit/opening-date-discrepancies.json').summary.matches, 1, day);
  }
});

test('opening audit, whole script: coverage published after the first preview is not a finding (Much Ado, 2026-11-27)', (t) => {
  const show = { id: 'much-ado-about-nothing-2026', title: 'Much Ado About Nothing', name: 'Much Ado About Nothing', status: 'open', category: 'broadway', previewsStartDate: '2026-10-31', openingDate: '2026-11-19' };
  const video = { url: 'https://www.broadwayworld.com/article/Video-Inside-the-First-Preview-of-MUCH-ADO-ABOUT-NOTHING-on-Broadway-20261102', date: '2026-11-02', publishedAt: '2026-11-02', quote: 'Step inside the first preview of Much Ado About Nothing' };
  const r = runAudit(t, 'audit-opening-dates.js', { now: '2026-11-27T23:00:00Z', shows: [show], previews: { [show.title]: { date: video.date, sources: [video] } } });
  assert.equal(r.cards.length, 0);
  assert.equal(r.read('data/audit/opening-date-discrepancies.json').suppressed[0].reason, 'publication-date-of-coverage');
});

test('first preview: only a dated delay story moves it, only later, only around the day', () => {
  const ask = (story, over = {}, todayStr = '2026-10-19') => decideFirstPreviewMove({ ...DOWNSTATE, ...over }, story, { todayStr });
  const good = downstateStory('2026-10-22', '2026-10-19');
  const change = patch => found(...good.extractions.map(s => ({ ...s, ...patch })));
  assert.deepEqual(ask(good), { apply: true, reason: 'press-announced-delay', date: '2026-10-22', sources: [good.extractions[0].sourceUrl] });
  // Inter Alia, on the day; the sentence names both days.
  assert.equal(decideFirstPreviewMove({ ...DOWNSTATE, previewsStartDate: '2026-11-10', openingDate: '2026-12-01' }, found(delay('playbill.com', 'article/inter-alia-delays-broadway-start', '2026-11-11', '2026-11-10',
    'The play, which was scheduled to begin previews tonight, November 10, is now scheduled to begin performances November 11 at the Music Box Theatre')), { todayStr: '2026-11-10' }).date, '2026-11-11');
  // The newer story replaces the older one.
  assert.equal(ask(found(...downstateStory('2026-10-20', '2026-10-17').extractions, ...good.extractions)).date, '2026-10-22');
  // The new date is the odd one out, over three days off, so discovery's own cluster is still the old one.
  const older = downstateStory('2026-10-20', '2026-10-17').extractions[0];
  const later = downstateStory('2026-10-26', '2026-10-19').extractions[0];
  assert.equal(ask({ ...found(older, older), extractions: [older, older, later] }).date, '2026-10-26');
  assert.equal(ask({ ...found(older, older), extractions: [older, older, { ...later, quoteVerified: false }] }).reason, 'newer-story-gives-another-date');
  assert.equal(ask(found(...downstateStory('2026-10-20', '2026-10-19').extractions, ...good.extractions)).reason, 'newest-stories-disagree');
  // Unsure is no: a same-day reading we could not verify, or an undated later one.
  assert.equal(ask({ extractions: [...good.extractions, { ...later, quoteVerified: false }] }).apply, false);
  assert.equal(ask({ extractions: [...good.extractions, { ...later, publishedAt: null }] }).apply, false);
  for (const [label, patch] of [['sentence not in the article', { quoteVerified: false }], ['no publication date', { publishedAt: null }], ['old story', { publishedAt: '2026-10-08' }],
    ['only a guess', { confidence: 'medium' }], ['the old date', { quote: 'Previews were originally scheduled for October 22; the opening remains November 15.' }], ['a date with nothing new about it', { quote: 'The first preview was scheduled for October 22.' }],
    ['not about a delay', { sourceUrl: 'https://playbill.com/article/meet-the-cast' }], ['sentence names another day', { quote: 'Now the first preview will begin October 2 at the Booth Theatre.' }],
    ['performances pick up again', { quote: 'Performances will resume October 22.' }], ['previews pick up again', { quote: 'Previews will now resume October 22.' }],
    ['no first preview named', { quote: 'The play will now continue performances October 22.' }], ['a performer', { quote: 'Jane Smith will now begin previews in her role October 22.' }],
    ['moved from', { quote: 'The first preview is delayed from October 22 to October 25.' }], ['its old date', { quote: 'The production has postponed its October 22 first preview to October 25.' }],
    ['not', { quote: 'Previews will not begin October 22 as planned.' }], ['old date first', { quote: 'The first preview will not be October 22 but will now begin October 25.' }],
    ['two candidate days', { quote: 'The first preview will now begin October 22, or October 25 for members.' }],
    ['given up again', { quote: 'The first preview, postponed to October 22, has now been delayed indefinitely.' }], ['given up again, no other hint', { quote: 'The first preview was postponed to October 22 and is being rescheduled.' }],
    ['only the earliest day', { quote: 'The first preview has been postponed to October 22 at the earliest.' }], ['only expected', { quote: 'The first preview is now expected to begin October 22.' }],
    ['instead of', { quote: 'The first preview moves to October 25 instead of October 22.' }],
    ['a later date in the same sentence', { quote: 'The first preview will now begin October 22, then moved to October 25.' }], ['sentence is not about previews', { quote: 'The box office reopens October 22.' }]]) assert.equal(ask(change(patch)).reason, 'no-dated-delay-story', label);
  for (const quote of ['Previews will now begin Thursday, October 22.', 'Now the first preview will begin Thurs., Oct. 22 at the Booth Theatre.', 'The production has postponed its October 20 first preview to October 22.',
    'The first preview has been delayed from October 17 to October 22.', 'Previews have been pushed back to October 22.', 'The first preview will now be Thursday, October 22.', 'The musical will now begin previews on October 22.', 'The first preview was pushed back to Oct. 19 and later to Oct. 22.', 'Previews will now begin on October 22, with opening set for November 15.']) assert.equal(ask(change({ quote })).date, '2026-10-22', quote);
  assert.equal(ask(change({ date: '2026-10-20', quote: 'The production has postponed its October 20 first preview to October 22.' })).apply, false);
  assert.equal(ask(change({ date: '2026-10-20', quote: 'Previews will not begin October 20 as planned.' })).apply, false);
  // A date that belongs to something else in a sentence about the delay, or a day that was given up.
  for (const quote of ['The first preview is delayed; a new date will be announced on October 22.', 'The first preview is delayed; producers will have an update on October 22.',
    'The first preview is delayed; a new performance schedule will be released on October 22.', 'The first preview is delayed; ticket holders will be contacted about exchanges on October 22.',
    'Previews have been delayed; producers will share an update on when previews will begin on October 22.', 'Previews have been delayed; producers will say when previews will begin on October 22.',
    'The first preview, moved to October 22, has now been called off.', 'The first preview, pushed to October 22, has been scrapped.', 'The first preview, now moved to October 22, is off.', 'The first preview was moved to October 22 but has been scrapped.',
    'The first preview is delayed; the box office will now open on October 22.', 'The first preview is delayed and tickets will now be valid until October 22.', 'The first preview is delayed; the understudy rehearsal is now set for October 22.',
    'The play will now begin performances October 22.']) assert.equal(ask(change({ quote })).apply, false, quote);
  assert.equal(ask(change({ sourceUrl: 'https://playbill.com/article/what-pushed-the-writer' })).reason, 'no-dated-delay-story', 'a loose "pushed" is no delay story');
  assert.equal(ask(good, { previewsStartDate: '2026-10-22' }).reason, 'stored-date-is-current');
  assert.equal(ask(good, { previewsStartDate: '2026-10-25' }).reason, 'earlier-than-stored');
  assert.equal(ask(good, { openingDate: '2026-10-22' }).reason, 'not-before-opening');
  assert.equal(ask(change({ date: '2026-10-18', quote: 'The first preview will begin October 18.' })).reason, 'before-the-story');
  for (const over of [{ category: 'off-broadway' }, { status: 'closed' }, { humanCorrectedPreviewsStartDate: true }, { humanCorrectedOpeningDate: '2026-11-15' }, { previewsStartDate: '2026-10-01' }, { previewsStartDate: '2026-11-20' }]) {
    assert.equal(ask(good, over).reason, 'not-around-its-first-preview', JSON.stringify(over));
  }
  assert.equal(ask(null).apply, false);
  assert.equal(quoteInText('Broadway’s “Downstate” begins October 22', '<b>Broadway&rsquo;s</b> "Downstate"  begins October 22.'.replace(/<[^>]+>/g, ' ')), true);
  assert.equal(quoteInText('The first preview is October 22', 'The first preview is October 20'), false);
  assert.equal(quoteInText('', 'anything'), false);
});

test('BRO-7253 Rocky Horror, whole script: a loosely worded extension two outlets headline is written after a vote, else carded', (t) => {
  const show = bw('the-rocky-horror-show-2026', 'The Rocky Horror Show', '2027-04-14', { venue: 'Studio 54', closingDateSource: 'TodayTix (NYC (Broadway/OB))' });
  const urls = ['https://www.broadwaynews.com/broadways-the-rocky-horror-show-extends-through-the-spring/', 'https://www.broadway.com/buzz/207910/broadways-the-rocky-horror-show-extends-through-the-spring/'];
  const article = `<title>Broadway's The Rocky Horror Show Extends Through the Spring</title><script>{"datePublished":"2026-11-02"}</script><h1>Extends</h1><p>The musical revival will now run through May 30, 2027 at Studio 54.</p>`;
  const quote = 'The musical revival will now run through May 30, 2027 at Studio 54';
  const scenario = {
    now: '2026-11-09T17:00:00Z', shows: [show], serp: urls.map(url => ({ url, title: "Broadway's The Rocky Horror Show Extends Through the Spring" })),
    pages: { [LIST_URL]: REAL_INDEX, [schedule('the-rocky-horror-show')]: 'The Rocky Horror Show April 16, 2027', [urls[0]]: article, [urls[1]]: article },
    press: { 'The Rocky Horror Show': { date: '2027-05-30', sources: urls.map(url => ({ url, quote, date: '2027-05-30', publishedAt: '2026-11-02' })) } },
  };
  const agreed = runAudit(t, 'audit-closing-dates.js', { ...scenario, votes: { claude: '2027-05-30', gemini: '2027-05-30' } });
  assert.deepEqual(agreed.saved, { 'the-rocky-horror-show-2026': '2027-05-30' });
  assert.equal(agreed.cards.length, 0);
  assert.equal(agreed.read('data/audit/closing-date-discrepancies.json').contestedPress.moved.length, 1, 'in the report');
  assert.deepEqual(agreed.read('saved.json')[0].closingExtensions.map(e => [e.from, e.to]), [['2027-04-14', '2027-05-30']], 'recorded as an extension');
  for (const votes of [{ claude: '2027-05-30', gemini: null }, { claude: '2027-05-30' }, {}]) {
    const r = runAudit(t, 'audit-closing-dates.js', { ...scenario, votes });
    assert.equal(r.read('saved.json'), null, JSON.stringify(votes));
    assert.equal(r.cards.length, 1, 'no agreement: a person looks');
  }
});

test('a dry run of any date audit files no card and saves nothing', (t) => {
  const gone = bw('celebrity-autobiography-2026', 'Celebrity Autobiography', '2027-02-01');
  const elsewhere = { id: 'elsewhere-west-end-2026', title: 'Silver Birches', name: 'Silver Birches', venue: 'Garrick Theatre', status: 'open', category: 'west-end', openingDate: '2026-12-01', closingDate: '2027-01-10' };
  const page = 'https://www.westendtheatre.com/2/shows/x-tickets/';
  for (const [script, scenario] of [
    ['audit-closing-dates.js', { shows: [gone], pages: { [schedule('celebrity-autobiography')]: 'Page not found', [LIST_URL]: REAL_INDEX } }],
    ['audit-we-closing-dates.js', { shows: [elsewhere], pages: { [page]: wePage('Silver Birches', 'Lyric Theatre', 'Booking to 24 January 2027') }, files: { 'data/westend-slug-map.json': { _meta: {}, shows: { [elsewhere.id]: { url: page } } } } }],
    ['audit-opening-dates.js', { now: '2026-10-17T17:00:00Z', shows: [DOWNSTATE], previews: { Downstate: downstateStory('2026-10-20', '2026-10-17') } }],
  ]) {
    assert.equal(runAudit(t, script, scenario).cards.length, 1, `${script}: a real run files it`);
    const dry = runAudit(t, script, scenario, ['--dry-run']);
    assert.equal(dry.cards.length, 0, script);
    assert.equal(dry.read('saved.json'), null, script);
  }
  const moved = runAudit(t, 'audit-closing-dates.js', { now: '2026-10-17T17:00:00Z', shows: [DOWNSTATE], previews: { Downstate: downstateStory('2026-10-20', '2026-10-17') } }, ['--dry-run']);
  assert.match(moved.out, /PREVIEW-MOVE downstate-2026: 2026-10-17 → 2026-10-20/);
  assert.equal(moved.read('saved.json'), null);
});

// A rule about source, so it reads source: audits find their own open card by title prefix.
test('lint: every audit that files a rollup card dedups by title prefix', () => {
  for (const f of ['audit-closing-dates.js', 'audit-we-closing-dates.js', 'audit-opening-dates.js', 'city-hub-weekly-audit.js']) {
    assert.match(fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8'), /'find', [^\]]*'--title-prefix'\]/, f);
  }
});
