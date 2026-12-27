// BRO-9936: a hand-set or announced closing date moves later when the press announces an extension, and only then.
// Headlines and date sentences are the real ones; the rest of each article is left out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decidePinnedExtension, settlePinnedExtensions, parseVote, voteConfirms, buildVotePrompt, needsExtensionCheck, headlineIsAboutRun, laterRunEnds } = require('../../scripts/lib/pinned-closing-extension.js');
const { extendPinnedClosingDate } = require('../../scripts/lib/closing-date-guard.js');
const { applyDataEdit } = require('../../scripts/lib/data-edit-action.js');

const TODAY = '2026-12-22';
const page = (url, published, headline, body) => ({
  url,
  html: `<html><head><title>${headline}</title><meta property="article:published_time" content="${published}T12:00:00Z"></head><body><p>${body}</p></body></html>`,
});
const PLAYBILL = page('https://playbill.com/article/galileo-delays-broadway-closing', '2026-12-22', 'Galileo Delays Broadway Closing With 2-Week Extension, Free Educator Tickets | Playbill',
  'The musical at the Shubert Theatre has pushed off its previously announced closing date of&nbsp;January 10, 2027. The musical&nbsp;will now close January 24, 2027, adding two more weeks.');
const PEOPLE = page('https://people.com/galileo-starring-raul-esparza', '2026-12-21', 'Broadway’s ‘Galileo’ Will Extend Its Run Thanks to Holiday Miracle from Mystery Donor',
  'Raúl Esparza announced that Broadway’s Galileo will extend its run by two weeks, through Jan. 24, thanks to a generous gift. It would close at the Shubert Theatre on Jan. 10.');
const CLOSING = page('https://playbill.com/article/broadways-galileo-will-close-in-january', '2026-12-15', "Broadway's Galileo Will Close in January | Playbill",
  'Galileo will play its final performance on January 10, 2027 at the Shubert Theatre.');
const galileo = () => ({
  id: 'galileo-2026', title: 'Galileo', category: 'broadway', status: 'open', venue: 'Shubert Theatre', closingDate: '2027-01-10', humanCorrectedClosingDate: true,
  closingDateSource: 'Playbill/BroadwayWorld closing announcement 2026-12-15, final performance Jan 10, 2027',
});
const decide = (show, pages, opts = {}) => decidePinnedExtension(show, pages, { todayStr: TODAY, ...opts });

test('Galileo: two outlets announce January 24 after the January 10 close was stored', () => {
  const d = decide(galileo(), [PLAYBILL, PEOPLE, CLOSING]);
  assert.equal(d.apply, true, d.reason);
  assert.equal(d.date, '2027-01-24');
  assert.equal(d.announcedAt, '2026-12-21');
});

test('one outlet is not enough, nor the same one twice, nor a social post', () => {
  assert.equal(decide(galileo(), [PLAYBILL]).reason, 'not-two-publishers-on-one-date');
  assert.equal(decide(galileo(), [PLAYBILL, { ...PEOPLE, url: 'https://www.playbill.com/other' }]).apply, false);
  assert.equal(decide(galileo(), [PLAYBILL, { ...PEOPLE, url: 'https://www.facebook.com/x' }]).apply, false);
});

test('a search result whose link was hidden can second a story, never stand alone', () => {
  const row = { title: "'Galileo' Starring Raúl Esparza Extends Broadway Run After Closing ...", snippet: "Raúl Esparza announced that Broadway's Galileo will extend its run by two weeks, through Jan. 24, thanks to", displayed_link: 'https://people.com › Entertainment › Theater' };
  assert.equal(decide(galileo(), [PLAYBILL], { hiddenRows: [row] }).date, '2027-01-24');
  assert.equal(decide(galileo(), [], { hiddenRows: [row, { ...row, displayed_link: 'https://www.theatermania.com › News' }] }).apply, false);
  assert.equal(decide(galileo(), [PLAYBILL], { hiddenRows: [{ ...row, displayed_link: 'https://www.reddit.com › r' }] }).apply, false);
  assert.equal(decide(galileo(), [PLAYBILL], { hiddenRows: [{ ...row, displayed_link: 'www.playbill.com' }] }).apply, false, 'same publisher, link shown without https');
});

test('Downstate: an extension story older than the early close never brings the old date back', () => {
  const show = { id: 'downstate-2026', title: 'Downstate', category: 'broadway', status: 'open', venue: 'Booth Theatre', closingDate: '2027-01-10', closingDateSource: 'Playbill (Dec 16, 2026): Downstate to Close Early on Broadway', humanCorrectedClosingDate: true };
  const old = h => page(`https://${h}/a`, '2026-11-17', 'Downstate Extends Broadway Run', 'The play at the Booth Theatre will now run through February 14, 2027.');
  assert.equal(decide(show, [old('playbill.com'), old('deadline.com')]).reason, 'no-newer-extension-story');
  // The early-close story itself repeats the old date.
  const early = h => page(`https://${h}/b`, '2026-12-17', 'Downstate to Close Early on Broadway', 'Previously extended through February 14, 2027, it will play its final performance at the Booth Theatre January 10.');
  assert.equal(decide(show, [early('playbill.com'), early('deadline.com')]).apply, false);
  assert.equal(decide({ ...show, closingDateSource: null }, [old('playbill.com'), old('deadline.com')]).reason, 'stored-close-never-dated');
});

test('an early close announced after the extension stops it', () => {
  const later = page('https://deadline.com/x', '2026-12-22', 'Galileo To Close On Broadway After All', 'It closes at the Shubert Theatre on January 10, 2027.');
  const d = decide(galileo(), [{ ...PLAYBILL, html: PLAYBILL.html.replace('2026-12-22T', '2026-12-21T') }, PEOPLE, later]);
  assert.equal(d.reason, 'newer-story-gives-another-date');
});

test('a performer extending is not the show extending', () => {
  assert.equal(headlineIsAboutRun('Bowen Yang Extends Broadway Run in Oh, Mary! Into 2027 | Playbill', 'Oh, Mary!', /extends/i), false);
  assert.equal(headlineIsAboutRun('Oh, Mary! Star Bowen Yang Extends Run', 'Oh, Mary!', /extends/i), false);
  assert.equal(headlineIsAboutRun('‘Galileo’ Starring Raúl Esparza Extends Broadway Run', 'Galileo', /extends/i), true);
  const ctx = { after: '2026-12-31', publishedAt: '2026-12-10', london: false };
  assert.deepEqual(laterRunEnds('Josh Radnor and Beth Behrs will assume the leading roles for a six-week engagement beginning January 19 and continuing through February 28.', ctx), []);
  assert.deepEqual(laterRunEnds('The show in the West End extends until September 18, 2027. The tour runs through June 1, 2027.', ctx), []);
});

test('Schmigadoon: a "sets closing date" story seconds the one that calls it an extension; London day-first dates parse', () => {
  const show = { title: 'Schmigadoon!', category: 'broadway', status: 'open', venue: 'Nederlander Theatre', closingDate: '2027-04-04', closingDateUpdatedAt: '2026-09-09' };
  const ext = page('https://www.ticketnews.com/s', '2026-12-10', '‘Schmigadoon!’ Announces Final Broadway Extension Through June 2027', 'Performances now scheduled to continue through June 13, 2027, at the Nederlander Theatre.');
  const end = page('https://www.broadway.com/s', '2026-12-08', 'Tony-Winning Musical Schmigadoon! Sets Broadway Closing Date', 'It will now play through June 13, 2027 at the Nederlander Theatre.');
  assert.equal(decide(show, [ext, end]).date, '2027-06-13');
  assert.equal(decide(show, [end]).apply, false);
  assert.deepEqual(laterRunEnds('The production is now booking through to 17 January 2027.', { after: '2027-01-03', publishedAt: '2026-10-19', london: true }), ['2027-01-17']);
});

test('the same title at another theatre does not count', () => {
  const other = h => page(`https://${h}/c`, '2026-12-20', 'Cinderella Extends Run', 'The pantomime at the Hackney Empire now runs until 24 January 2027.');
  const show = { title: 'Cinderella', category: 'west-end', status: 'open', venue: 'London Palladium', closingDate: '2027-01-10', closingDateUpdatedAt: '2026-12-06' };
  assert.equal(decide(show, [other('whatsonstage.com'), other('theatreweekly.com')]).apply, false);
});

test('the date moves, the pin stays, the extension is recorded; dry run and a silent search change nothing', async () => {
  const says = d => ['a', 'b'].map(model => ({ model, ask: async () => JSON.stringify({ finalPerformance: d }) }));
  const byUrl = { [PLAYBILL.url]: PLAYBILL.html, [PEOPLE.url]: PEOPLE.html };
  const deps = {
    serpQuery: async () => [{ url: PLAYBILL.url, title: 'Galileo Delays Broadway Closing With 2-Week Extension' }, { url: PEOPLE.url, title: 'Galileo Extends' }],
    fetchPage: async url => ({ content: byUrl[url] }),
    voters: says('2027-01-24'),
  };
  const opts = { todayStr: TODAY, log: () => {}, deps };
  const dry = galileo();
  assert.equal((await settlePinnedExtensions([dry], { ...opts, dryRun: true })).moved.length, 1);
  assert.equal(dry.closingDate, '2027-01-10');
  const show = galileo();
  await settlePinnedExtensions([show], opts);
  assert.equal(show.closingDate, '2027-01-24');
  assert.equal(show.humanCorrectedClosingDate, true);
  assert.deepEqual(show.closingExtensions.map(e => [e.announcedAt, e.from, e.to]), [['2026-12-21', '2027-01-10', '2027-01-24']]);
  // Settled: the same stories do not move it again.
  assert.equal((await settlePinnedExtensions([show], opts)).moved.length, 0);
  // Fail closed: a model that sees no date for this run, only one model, or a closing story nobody could read.
  for (const [voters, want] of [[says(null), 'unchanged'], [says('2027-01-24').slice(1), 'failed'], [[...says('2027-01-24'), ...says('2027-01-03')], 'unchanged']]) {
    const s = galileo();
    const r = await settlePinnedExtensions([s], { ...opts, deps: { ...deps, voters } });
    assert.equal(r[want].length, 1);
    assert.equal(s.closingDate, '2027-01-10');
  }
  const unread = galileo();
  const early = { url: 'https://deadline.com/galileo-to-close-early', title: 'Galileo To Close Early On Broadway' };
  const r2 = await settlePinnedExtensions([unread], { ...opts, deps: { ...deps, serpQuery: async () => [...await deps.serpQuery(), early] } });
  assert.match(r2.failed[0].reason, /could not read/);
  assert.equal(unread.closingDate, '2027-01-10');
  const reversal = galileo();
  const r3 = await settlePinnedExtensions([reversal], { ...opts, deps: { ...deps, serpQuery: async () => [...await deps.serpQuery(), { url: 'https://deadline.com/galileo-2', title: 'Galileo Cancels Extension' }] } });
  assert.match(r3.failed[0].reason, /could not read/, 'an unread story about dropping the extension');
  const second = galileo();
  let n = 0;
  await settlePinnedExtensions([second], { ...opts, deps: { ...deps, serpQuery: async () => (n++ ? null : deps.serpQuery()) } });
  assert.equal(second.closingDate, '2027-01-10', 'the closing-news search has to answer too');
  // An announced close that was never pinned stays protected after the move.
  const announced = { ...galileo(), humanCorrectedClosingDate: undefined };
  await settlePinnedExtensions([announced], opts);
  assert.equal(announced.closingDate, '2027-01-24');
  assert.equal(needsExtensionCheck(announced, TODAY), true);
  // A short day is reported as deferred, not checked.
  const late = await settlePinnedExtensions([galileo()], opts, { canStartItem: () => false });
  assert.deepEqual([late.checked, late.deferred], [0, 1]);
  const failed = await settlePinnedExtensions([galileo()], { ...opts, deps: { ...deps, serpQuery: async () => null } });
  assert.equal(failed.failed.length, 1, 'a search that did not answer is reported, not read as "no news"');
});

test('which shows are checked, and the guard only moves later', () => {
  assert.equal(needsExtensionCheck(galileo(), TODAY), true);
  assert.equal(needsExtensionCheck({ ...galileo(), humanCorrectedClosingDate: false }, TODAY), true, 'announced close, not pinned');
  assert.equal(needsExtensionCheck({ ...galileo(), humanCorrectedClosingDate: false, closingDateSource: 'TodayTix' }, TODAY), false, 'the ordinary writers move this one');
  assert.equal(needsExtensionCheck({ ...galileo(), status: 'closed' }, TODAY), false);
  const s = galileo();
  assert.equal(extendPinnedClosingDate(s, '2027-01-03', 'x', { todayStr: TODAY }), false);
  assert.equal(s.closingDate, '2027-01-10');
});

test('a hand fix stamps when the date was checked, and the daily audit runs the check', () => {
  const data = { shows: [{ id: 'a-2026', title: 'A', closingDate: '2027-05-01' }] };
  applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'closingDate', oldValue: '2027-05-01', newValue: '2027-05-01' }, { today: '2026-12-26' });
  assert.equal(data.shows[0].closingDateUpdatedAt, '2026-12-26');
  const audit = fs.readFileSync(new URL('../../scripts/audit-closing-dates.js', import.meta.url), 'utf8');
  assert.match(audit, /await settlePinnedExtensions\(/);
});

test('a vote: "no date" is an answer and vetoes, an unreadable reply is not, and the proposed date is never leaked', () => {
  assert.equal(parseVote('{"finalPerformance": null, "why": "performer"}'), 'none');
  assert.equal(parseVote('sorry'), null);
  const v = (...a) => a.map(verdict => ({ verdict }));
  assert.equal(voteConfirms(v('2027-01-24', '2027-01-24', null), '2027-01-24'), true);
  assert.equal(voteConfirms(v('2027-01-24', '2027-01-24', 'none'), '2027-01-24'), false);
  assert.equal(voteConfirms(v('2027-01-24', null, null), '2027-01-24'), false);
  assert.doesNotMatch(buildVotePrompt(galileo(), [], [], { todayStr: TODAY }), /2027-01-24|2027-01-10/);
});

test('the daily job has all three model keys', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/audit-closing-dates.yml', import.meta.url), 'utf8');
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']) assert.match(yml, new RegExp(`${k}: \\$\\{\\{ secrets\\.${k}`));
});

test('"West End" in a headline is a place, not closing news', () => {
  const show = { title: 'Titanique', category: 'west-end', status: 'open', venue: 'Criterion Theatre', closingDate: '2027-01-03', closingDateUpdatedAt: '2026-12-01' };
  const ext = h => page(`https://${h}/t`, '2026-12-10', 'Titanique Extends West End Run', 'The musical now runs at the Criterion Theatre until 28 March 2027.');
  const photos = page('https://www.whatsonstage.com/p', '2026-12-20', 'Titanique West End first look photos', 'See the new cast.');
  assert.equal(decide(show, [ext('londontheatre.co.uk'), ext('broadwayworld.com'), photos]).date, '2027-03-28');
});
