// BRO-10269: a run ends on the site only when the models agree and the words on the page say so.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('./missing-closing-settler');
const { runEndCandidates } = require('./run-end-from-text');
const { isAnnouncedClose } = require('./closing-audit-triage');

const TODAY = '2026-12-29';
const row = (o = {}) => ({ id: 'twelfth-night-crucible-regional-2026', title: 'Twelfth Night', venue: 'Crucible Theatre, Sheffield', category: 'regional', status: 'open', openingDate: '2026-10-17', closingDate: null, ...o });
const doc = (host, text, o = {}) => ({ label: host, published: '2026-10-20', url: `https://${host}/r`, text, ours: true, ...o });
const vote = (end, quote, source = 1) => ({ verdict: { end, quote, source } });
const ends = (t, opening = '2026-10-01') => S.runEnds(t, opening, null).map((c) => c.date);
const run = (show, docs, end, quote, o = {}) => {
  const sources = S.buildSources(docs, show.openingDate);
  return S.decide(show, [vote(end, quote), vote(end, quote)], sources, { today: TODAY, searched: true, ...o });
};

describe('runEnds', () => {
  it('reads the ends the card names', () => {
    assert.deepEqual(ends('Antigone Exits is at Chichester Festival Theatre until 17 October.'), ['2026-10-17']);
    assert.deepEqual(ends('Twelfth Night runs at the Crucible, Sheffield, until Saturday 31st October 2026'), ['2026-10-31']);
    assert.deepEqual(ends('Hope Mill Theatre 25 September – 29 November 2026', '2026-09-25'), ['2026-11-29']);
  });
  it('leaves out booking periods and a performer\'s stint', () => {
    assert.deepEqual(ends('Now booking until 3 January 2027.'), []);
    assert.deepEqual(ends('Tickets on sale until 3 January 2027.'), []);
    assert.deepEqual(ends('She is in the cast until 5 March 2027.'), []);
    assert.deepEqual(ends('The exhibition runs until 5 March 2027.'), []);
    assert.deepEqual(ends('Jane Smith stars in the role until 5 March 2027.'), []);
  });
  it('leaves the US hub reading alone unless asked', () => {
    assert.deepEqual(runEndCandidates('runs until 31 October', { opening: '2026-10-01' }), []);
  });
});

describe('overdue', () => {
  // Dec 30 2026: another job cleared a date at 14:11 and the 16:25 health check called the daily reader late.
  it('a show whose date was cleared today is not late until the daily job has had its turn', () => {
    const cleared = row({ status: 'closed', closingDateUpdatedAt: '2026-12-29' });
    assert.deepEqual(S.overdue([cleared], TODAY), []);
    assert.equal(S.overdue([{ ...cleared, closingDateUpdatedAt: '2026-12-20' }], TODAY).length, 1, 'nine days later it is');
    const readBefore = { ...cleared, closingDateCheck: { at: '2026-10-20T01:00:00Z' } };
    assert.deepEqual(S.overdue([readBefore], TODAY), [], 'read long ago, cleared today');
    assert.equal(S.overdue([{ ...readBefore, closingDateUpdatedAt: '2026-10-01' }], TODAY).length, 1, 'changed before the last read: late');
    assert.equal(S.overdue([row()], TODAY).length, 1, 'a show nobody read since October is');
  });
});

describe('which shows', () => {
  it('takes undated rows of the three groups, playing or closed on a guess', () => {
    assert.equal(S.isCandidate(row(), TODAY), true);
    assert.equal(S.isCandidate(row({ status: 'closed' }), TODAY), true);
    assert.equal(S.isCandidate(row({ category: 'off-west-end' }), TODAY), true);
    assert.equal(S.isCandidate(row({ category: 'off-broadway' }), TODAY), true);
  });
  it('leaves long runs, tours, dated and hand-set rows alone', () => {
    assert.equal(S.isCandidate(row({ category: 'off-broadway', openingDate: '2019-09-17' }), TODAY), false, 'Little Shop: its opening stories say "through Jan. 19, 2020"');
    assert.equal(S.isCandidate(row({ venue: 'New Wimbledon Theatre, London (UK Tour)' }), TODAY), false);
    assert.equal(S.isCandidate(row({ closingDate: '2026-10-31' }), TODAY), false);
    assert.equal(S.isCandidate(row({ humanCorrectedClosingDate: true }), TODAY), false);
    assert.equal(S.isCandidate(row({ category: 'west-end' }), TODAY), false);
  });
  it('reads a stored end again around its last night, whoever stored it', () => {
    const dated = row({ closingDate: '2026-12-31', closingDateSource: `${S.SOURCE_PREFIX}https://x.example` });
    const checked = (day) => ({ closingDateCheck: { at: `${day}T09:00:00Z` } });
    assert.equal(S.needsReread(dated, TODAY), true);
    assert.equal(S.needsReread({ ...dated, ...checked('2026-12-28') }, TODAY), false, 'read yesterday');
    assert.equal(S.needsReread({ ...dated, ...checked('2026-12-27') }, TODAY), true);
    assert.equal(S.needsReread({ ...dated, status: 'closed' }, '2027-01-02'), true, 'an extension announced on the last night');
    assert.equal(S.needsReread(dated, '2027-01-10'), false);
    assert.equal(S.needsReread({ ...dated, closingDateSource: 'ShowScore' }, TODAY), true);
    assert.equal(S.needsReread({ ...dated, closingDateSource: 'ShowScore', status: 'closed' }, TODAY), false, 'somebody else closed it');
    assert.equal(S.needsReread({ ...dated, humanCorrectedClosingDate: true }, TODAY), true);
    assert.equal(S.needsReread({ ...dated, humanCorrectedClosingDate: true, category: 'off-broadway' }, TODAY), false, 'has its own press check');
    assert.equal(S.needsReread({ ...dated, category: 'broadway' }, TODAY), false);
    assert.equal(S.needsReread({ ...dated, openingDate: '2026-01-05' }, TODAY), false, 'too long a run for the parser to read');
    assert.equal(isAnnouncedClose(dated.closingDateSource), true, 'the daily press check must follow it too');
  });
  it('is overdue only when the daily job missed its own schedule', () => {
    assert.equal(S.overdue([row()], TODAY).length, 1);
    assert.equal(S.overdue([row({ closingDateCheck: { at: '2026-12-20T00:00:00Z' } })], TODAY).length, 0);
    assert.equal(S.overdue([row({ closingDateCheck: { at: '2026-12-10T00:00:00Z' } })], TODAY).length, 1);
    assert.equal(S.overdue([row({ openingDate: '2019-09-17' })], TODAY).length, 0);
  });
});

describe('decide', () => {
  const said = 'runs at the Crucible until 31 October';
  const two = [doc('a.example', `It ${said}.`), doc('b.example', `Twelfth Night ${said}.`)];
  it('closes a finished regional run two sites agree on', () => {
    assert.equal(run(row(), two, '2026-10-31', said).end, '2026-10-31');
  });
  it('needs two sites and a search for a day already past', () => {
    assert.match(run(row(), two.slice(0, 1), '2026-10-31', said).reason, /only one site/);
    assert.match(run(row(), two, '2026-10-31', said, { searched: false }).reason, /web search/);
  });
  it('stores a coming end from one site', () => {
    const show = row({ openingDate: '2026-12-01' });
    assert.equal(run(show, [doc('a.example', 'It runs until 16 January 2027.', { published: '2026-12-02' })], '2027-01-16', 'runs until 16 January 2027').end, '2027-01-16');
  });
  it('refuses an unquoted date, another production\'s page, and models that disagree', () => {
    assert.match(run(row(), two, '2026-11-07', said).reason, /no quote states/);
    assert.match(run(row(), two.map((d) => ({ ...d, ours: false })), '2026-10-31', said).reason, /no quote states/);
    const sources = S.buildSources(two, '2026-10-17');
    assert.match(S.decide(row(), [vote('2026-10-31', said), vote('2026-11-07', said)], sources, { today: TODAY }).reason, /disagree/);
    assert.equal(S.decide(row(), [vote('2026-10-31', said), { verdict: null }], sources, { today: TODAY }).outage, true);
  });
  it('refuses a past end when a source says the run was extended, or critics came later', () => {
    const ext = [...two, doc('c.example', 'The run has been extended until 14 November.')];
    assert.match(run(row(), [...two, doc('d.example', 'The Crucible has extended the play, now live until 14 November.')], '2026-10-31', said).reason, /extended/);
    assert.match(run(row(), ext, '2026-10-31', said).reason, /extended/);
    assert.match(run(row(), two, '2026-10-31', said, { reviewDays: ['2026-11-20', '2026-11-22'] }).reason, /reviewed after/);
  });
  it('does not close a longer London or New York run on its first booking period', () => {
    const show = row({ category: 'off-broadway', venue: 'Westside Theatre', openingDate: '2026-08-20' });
    const docs = (t) => ['a.example', 'b.example'].map((h) => doc(h, t, { published: '2026-08-22' }));
    assert.match(run(show, docs('An open-ended show, it plays through November 20 at the Westside.'), '2026-11-20', 'through November 20').reason, /stops there/);
    assert.equal(run(show, docs('Its final performance is November 20 at the Westside.'), '2026-11-20', 'final performance is November 20').end, '2026-11-20');
  });
  it('asks the same of a longer run whose end is still to come', () => {
    const show = row({ category: 'off-broadway', venue: 'Westside Theatre', openingDate: '2026-12-01' });
    const docs = (t) => ['a.example', 'b.example'].map((h) => doc(h, t, { published: '2026-12-03' }));
    assert.match(run(show, docs('A highlight of the season, it plays through February 20 at the Westside.'), '2027-02-20', 'through February 20').reason, /stops there/);
    assert.match(run(show, docs('This strictly limited run plays through February 20.'), '2027-02-20', 'plays through February 20', { searched: false }).reason, /web search/);
  });
  it('does not reopen a New York show somebody reported closed, but reopens a regional one closed by age', () => {
    const docs = ['a.example', 'b.example'].map((h) => doc(h, 'It runs until 16 January 2027.', { published: '2026-12-02' }));
    const closed = { status: 'closed', openingDate: '2026-12-01', closingDateSource: 'estimated' };
    assert.match(run(row({ ...closed, category: 'off-broadway' }), docs, '2027-01-16', 'runs until 16 January 2027').reason, /already closed/);
    assert.equal(run(row(closed), docs, '2027-01-16', 'runs until 16 January 2027').end, '2027-01-16');
  });
  it('leaves closed a regional show somebody reported closed', () => {
    const docs = ['a.example', 'b.example'].map((h) => doc(h, 'It runs until 16 January 2027.', { published: '2026-12-02' }));
    assert.match(run(row({ status: 'closed', openingDate: '2026-12-01', statusSource: 'theatre notice' }), docs, '2027-01-16', 'runs until 16 January 2027').reason, /already closed/);
  });
  it('takes an extension of a stored end without asking for closing words', () => {
    const show = row({ category: 'off-west-end', openingDate: '2026-10-20', closingDate: '2026-12-31' });
    assert.equal(run(show, ['a.example', 'b.example'].map((h) => doc(h, 'Extended until 30 January 2027.', { published: '2026-12-20' })), '2027-01-30', 'Extended until 30 January 2027').end, '2027-01-30');
  });
  it('reads the usual ways of saying a run closes', () => {
    for (const t of ['The show closes on October 25.', 'It closes on 25 October.', 'It ends on Sunday 25 October.', 'Performances end October 25.', 'Must end 25 October!', 'Booking now and runs until 25 October.'])
      assert.deepEqual([...new Set(S.runEnds(t, '2026-10-01', '2026-10-03').map((c) => c.date))], ['2026-10-25'], t);
  });
  it('refuses a quote that does not cover the date', () => {
    const docs = two.map((d) => ({ ...d, text: `A fine evening for everyone. ${d.text}` }));
    assert.match(run(row(), docs, '2026-10-31', 'A fine evening for everyone').reason, /no quote states/);
    assert.match(run(row(), two, '2026-10-31', 'runs at the Crucible until').reason, /no quote states/);
  });
  it('does not read last year\'s undated-year run as this one', () => {
    assert.deepEqual(S.runEnds('It plays until 3 January.', '2026-11-20', '2025-12-02').map((c) => c.date), []);
    assert.deepEqual(S.runEnds('It plays until 3 January 2027.', '2026-11-20', '2026-06-02').map((c) => c.date), ['2027-01-03']);
  });
  it('takes the extended end the later reviews print (All My Sons, Boston 2026)', () => {
    const show = row({ openingDate: '2026-09-18' });
    const docs = [doc('late1.example', 'It runs through October 25.', { published: '2026-09-28' }), doc('late2.example', 'The theater has extended the play, live at the Crucible through Sunday, October 25.', { published: '2026-10-05' }),
      ...[1, 2, 3, 4, 5].map((i) => doc(`p${i}.example`, 'It runs through October 18.', { published: '2026-09-21' }))];
    assert.equal(run(show, docs, '2026-10-25', 'runs through October 25').end, '2026-10-25');
    assert.match(run(show, docs.map((d) => ({ ...d, text: d.text.replace('October 25', 'October 11') })), '2026-10-11', 'runs through October 11').reason, /most sites say 2026-10-18/);
    const stale = docs.map((d) => ({ ...d, text: d.text.replace(/The theater has extended.*through/, 'It runs through') }));
    assert.match(run(show, stale, '2026-10-25', 'runs through October 25').reason, /most sites say 2026-10-18/, 'nobody says extended');
    assert.equal(run({ ...show, status: 'open', closingDate: '2026-10-18' }, docs, '2026-10-25', 'runs through October 25').end, '2026-10-25');
  });
  it('does not undo an early closing because old listings still print the first plan (Music City, 2026)', () => {
    const show = row({ category: 'off-broadway', openingDate: '2026-06-24', closingDate: '2026-09-19' });
    const docs = ['a.example', 'b.example', 'c.example'].map((h) => doc(h, 'Music City plays through October 31 at the Crucible.', { published: '2026-06-27' }));
    assert.match(run(show, docs, '2026-10-31', 'plays through October 31').reason, /no source says it was extended/);
    const ext = docs.map((d) => ({ ...d, text: d.text.replace('plays', 'extended') }));
    for (const t of ['After an extended run in London, it plays through October 31 at the Crucible.', 'With an extended second act, it plays through October 31.', 'The run has not been extended and it plays through October 31.'])
      assert.match(run(show, docs.map((d) => ({ ...d, text: t })), '2026-10-31', 'plays through October 31').reason, /no source says it was extended/, t);
    assert.match(run({ ...show, closingDateSource: 'new closing date, early close announced x' }, ext, '2026-10-31', 'extended through October 31').reason, /early closing/);
    assert.match(run({ ...show, closingExtensions: [{ to: '2026-10-31' }] }, ext, '2026-10-31', 'extended through October 31').reason, /taken back/);
  });
});

describe('parseReply', () => {
  it('reads an answer and refuses a broken one', () => {
    assert.deepEqual(S.parseReply('```json\n{"end":"2026-10-31","source":2,"quote":"until 31 October","why":"x"}\n```'), { end: '2026-10-31', source: 2, quote: 'until 31 October' });
    assert.equal(S.parseReply('{"end":"31 October"}'), null);
    assert.equal(S.parseReply('no idea'), null);
  });
});
