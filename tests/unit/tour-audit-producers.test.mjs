/**
 * BRO-7118: every data error the daily tour page audit can raise has a job
 * that clears it, over the same tours the audit reads.
 *
 * The audit and the jobs that fill the data (fetch-tour-schedules.js,
 * fetch-tour-tickets.js, fetch-tour-images.js, applyTourInheritance) each
 * choose tours and stops by their own rule. Where the job's rule was narrower,
 * the audit reported the same tour every day and nothing ever fixed it: art
 * for closed tours (BRO-10009), schedules of retired tours (BRO-4878), stops
 * past a closing (BRO-8575). tour-audit-oracle-parity and tour-audit-real-pages
 * compare the audit with the PAGES; this file compares it with the JOBS.
 *
 * A new data error code fails the first test until it is listed here, either
 * with the job that clears it (HEALED) or with why no job can (NOT_HEALED).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { auditTourPages } = require('../../scripts/audit-tour-pages.js');
const { checkTourData } = require('../../scripts/lib/tour-page-audit.js');
const { pruneOrphanSchedules, settleSavedStops, scheduleFetchTargets } = require('../../scripts/lib/tour-schedule.js');
const { pruneTicketRows, mergeTickets } = require('../../scripts/lib/todaytix-tour-tickets.js');
const { artSearchTours } = require('../../scripts/lib/tour-art.js');
const { applyTourInheritance } = require('../../scripts/lib/tour-family.js');

const TODAY = '2026-12-27';
const URL_ = 'https://www.todaytix.com/chicago/shows/1-x';
const stop = (city, start, end = start, venue = 'Civic Center') => ({ city, venue, start, end });
const tour = over => ({
  id: 'x-tour-2026', title: 'X', category: 'tour', status: 'open', openingDate: '2026-09-01', closingDate: null, synopsis: 's'.repeat(60),
  images: { poster: '/images/shows/x-tour-2026/poster.webp' }, ...over,
});
const row = (city, start) => ({ city, start, url: URL_, onSale: true, todaytixId: 1, locationId: 3 });
const STOPS = [stop('Ames, IA', '2026-12-01', '2026-12-06'), stop('Chicago, IL', '2027-01-05', '2027-01-10')];
const world = ({ shows = [tour()], stops = STOPS, source = 'https://tourstoyou.org/shows/x/', tickets = {}, id = 'x-tour-2026' } = {}) =>
  structuredClone({ shows, schedules: { [id]: { source, stops } }, tickets, artAttempts: {}, hubs: {} });

/** Error codes of the audit's own data pass, wired as the daily job wires it. */
async function errors(data) {
  const { findings } = await auditTourPages({ data, today: TODAY, dataOnly: true });
  return [...new Set(findings.filter(f => f.severity === 'error').map(f => f.code))].sort();
}

const settle = d => { settleSavedStops(d.schedules, d.shows); };
const prune = d => { pruneOrphanSchedules(d.schedules, d.shows); };
// fetch-tour-tickets.js main() on a day the row's TodayTix metro does not answer.
const tickets = d => {
  const open = d.shows.filter(s => s.category === 'tour' && s.status !== 'closed' && d.schedules[s.id]);
  d.tickets = pruneTicketRows(mergeTickets(d.tickets, {}, [3]), open, d.schedules);
};
const other = tour({ id: 'other-tour-2026', title: 'Other', images: { poster: '/images/shows/other-tour-2026/poster.webp' } });
const parent = { id: 'x-2010', title: 'X', category: 'broadway', status: 'closed', closingDate: '2011-01-01', synopsis: 'p'.repeat(60), images: { poster: '/images/shows/x-2010/poster.webp' } };

/** code -> [what happened, the data after it, the job that clears it]. */
const HEALED = {
  'schedule-orphan': [['the tour was retired (BRO-4878)', world({ shows: [other] }), prune]],
  'schedule-non-tour': [['the show turned out to be a regional run', world({ shows: [other, tour({ category: 'regional' })] }), prune]],
  'stops-after-closing': ['open', 'closed'].map(status => [`closing announced after the stops were saved, ${status} (BRO-8574, BRO-8575)`, world({ shows: [tour({ status, closingDate: '2026-12-26' })] }), settle]),
  'stops-before-opening': ['open', 'closed'].map(status => [`opening corrected after the stops were saved, ${status} (BRO-4978)`,
    world({ shows: [tour({ status, openingDate: '2026-12-01', closingDate: status === 'closed' ? '2026-12-26' : null })], stops: [stop('Utica, NY', '2026-11-20'), STOPS[0]] }), settle]),
  'stop-no-venue': [['a stop listed before its house is named', world({ stops: [STOPS[0], stop('Chicago, IL', '2027-01-05', '2027-01-10', '')] }), settle]],
  'stops-unsorted': [['a date override moved a stop past its neighbour', world({ stops: [stop('Chicago, IL', '2027-01-05'), stop('Ames, IA', '2026-12-01')] }), settle]],
  'ticket-no-stop': [['the stop moved while its TodayTix metro was down', world({ tickets: { 'x-tour-2026': [row('Chicago, IL', '2027-01-06')] } }), tickets]],
  'ticket-on-closed-tour': [['the tour closed while its TodayTix metro was down',
    world({ shows: [tour({ status: 'closed', closingDate: '2026-12-06' })], stops: [STOPS[0]], tickets: { 'x-tour-2026': [row('Ames, IA', '2026-12-01')] } }), tickets]],
  'tickets-orphan': [['the tour was retired while its TodayTix metro was down', world({ shows: [other], id: 'other-tour-2026', tickets: { 'x-tour-2026': [row('Ames, IA', '2026-12-01')] } }), tickets]],
  'poster-missing': [
    ['a new tour of an old production (BRO-4877, BRO-5491)', world({ shows: [parent, tour({ tourOf: 'x-2010', images: {}, synopsis: '' })] }), d => applyTourInheritance(d.shows)],
    ['no art to borrow: the daily search covers it, closed or not, and an empty search is not an error (BRO-10009)',
      world({ shows: [tour({ status: 'closed', closingDate: '2026-12-06', images: {} })], stops: [STOPS[0]] }),
      d => { for (const t of artSearchTours(d.shows)) d.artAttempts[t.id] = { triedAt: TODAY, result: 'refused' }; }],
    ['the parent has no art either', world({ shows: [{ ...parent, images: {} }, tour({ tourOf: 'x-2010', images: {} })] }),
      d => { applyTourInheritance(d.shows); for (const t of artSearchTours(d.shows)) d.artAttempts[t.id] = { triedAt: TODAY, result: 'none' }; }],
  ],
  // The re-read itself is a network fetch: what matters is that the tour is picked.
  'schedule-source-mismatch': ['open', 'closed'].map(status => [`the Tours To You slug was corrected, ${status}`,
    world({ shows: [tour({ status, closingDate: status === 'closed' ? '2026-12-06' : null, tourScheduleSlug: 'x-2' })], stops: [STOPS[0]] }),
    d => { for (const t of scheduleFetchTargets(d.shows, d.schedules)) d.schedules[t.id].source = `https://tourstoyou.org/shows/${t.tourScheduleSlug}/`; }]),
};

/** Codes no job clears: the audit is the only one who can say so, and should. */
const NOT_HEALED = {
  'tourof-dangling': 'validate-data.js (tourLinkProblems) refuses the write',
  'tourof-is-tour': 'validate-data.js (tourLinkProblems) refuses the write',
  'tourof-title-mismatch': 'a wrong parent link needs a person to say which production tours',
  'art-from-other-production': 'the tour art job checks tourImageProblems, the same allowedTourArtIds list',
  'status-past-closing': 'check-show-freshness.js closes an open show the day after closingDate',
  'closed-tour-has-future-stops': 'kept visible on purpose: a tour closed by mistake while playing (tour-closure-guards.js, BRO-4876)',
  'stops-overlap': 'singleCompanyPath and struck rows at fetch time (BRO-5066); left over only from a bad hand override',
  'stop-bad-dates': 'parseDateRange never returns one',
  'schedule-copied': 'duplicateScheduleOf at fetch time, same three-stop rule',
  'ticket-bad-url': 'buildTodayTixUrl only builds TodayTix URLs',
  'schedule-missing': 'a listed tour with no readable Tours To You page needs its slug set',
};

test('every data error code of the audit has a job that clears it, or a reason none can', () => {
  const lib = fs.readFileSync(new URL('../../scripts/lib/tour-page-audit.js', import.meta.url), 'utf8');
  const script = fs.readFileSync(new URL('../../scripts/audit-tour-pages.js', import.meta.url), 'utf8');
  const dataChecks = lib.slice(lib.indexOf('function checkTourData('), lib.indexOf('const EVENT_TYPES'));
  const scriptChecks = script.slice(script.indexOf('// 1. Data checks'), script.indexOf('// 2. Tours list'));
  const codes = new Set();
  // finding('error', 'code', ...) and finding(cond ? 'error' : 'warn', cond ? 'a' : 'code', ...)
  for (const m of dataChecks.matchAll(/finding\(([^,]+), ([^,]+),/g)) {
    if (m[1].includes("'error'")) for (const c of m[2].matchAll(/'([a-z-]+)'/g)) codes.add(c[1]);
  }
  for (const m of scriptChecks.matchAll(/severity: 'error', code: '([a-z-]+)'/g)) codes.add(m[1]);
  codes.delete('poster-unfindable'); // the warn half of poster-missing
  assert.ok(codes.size >= 20, `only ${codes.size} codes read from the source: did the finding() call shape change?`);
  const listed = [...Object.keys(HEALED), ...Object.keys(NOT_HEALED)];
  assert.deepEqual([...codes].sort(), listed.sort(), 'list the new code in HEALED (with its job) or NOT_HEALED (with the reason)');
});

for (const [code, cases] of Object.entries(HEALED)) {
  for (const [what, data, job] of cases) {
    test(`${code}: ${what}`, async () => {
      assert.ok((await errors(data)).includes(code), `setup: the audit reports ${code}`);
      const d = structuredClone(data);
      job(d);
      assert.deepEqual(await errors(d), [], `after its job ran, no ${code} and nothing new`);
    });
  }
}

test('no rule empties a schedule: wrong dates stay visible to the audit', () => {
  const show = tour({ openingDate: '2027-06-01' });
  const saved = { [show.id]: { stops: structuredClone(STOPS) } };
  assert.deepEqual(settleSavedStops(saved, [show]), { dropped: [], sorted: [] });
  assert.ok(checkTourData({ show, schedule: saved[show.id], today: TODAY }).some(f => f.code === 'stops-before-opening'));
});

test('a healthy closed tour is not fetched again, and good rows and schedules are left alone', () => {
  const closed = tour({ status: 'closed', closingDate: '2027-01-10', tourScheduleSlug: 'x' });
  const d = world({ shows: [closed], tickets: { 'x-tour-2026': [row('Chicago, IL', '2027-01-05')] } });
  assert.deepEqual(scheduleFetchTargets([closed], d.schedules), []);
  assert.deepEqual(scheduleFetchTargets([closed], d.schedules, closed.id), [closed], '--show ignores the rule');
  assert.deepEqual(scheduleFetchTargets([closed], {}), [closed], 'a closed tour with no stops is read');
  const before = structuredClone(d.schedules);
  assert.deepEqual(settleSavedStops(d.schedules, d.shows), { dropped: [], sorted: [] });
  assert.deepEqual(d.schedules, before);
  assert.deepEqual(pruneTicketRows(d.tickets, [tour()], d.schedules), d.tickets);
});

test('the jobs call these rules', () => {
  const src = p => fs.readFileSync(new URL(`../../scripts/${p}`, import.meta.url), 'utf8');
  const schedules = src('fetch-tour-schedules.js');
  assert.match(schedules, /const targets = scheduleFetchTargets\(shows, out\.tours, only\)/);
  assert.ok(schedules.indexOf('settleSavedStops(out.tours, shows)') > schedules.indexOf('applyAllOverrides(out.tours'), 'over every saved schedule, after the hand overrides');
  const tix = src('fetch-tour-tickets.js');
  assert.match(tix, /tours: pruneTicketRows\(mergeTickets\(/);
  assert.doesNotMatch(tix.slice(0, tix.indexOf('pruneTicketRows(mergeTickets(')), /process\.exit\(1\)/, 'a full TodayTix outage still drops dead rows');
});
