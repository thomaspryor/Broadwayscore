// 2026-12-27 Sunday review: a closed show took a catch-up card in both editions,
// two different "Cinderella" rows read as one show, and both subjects led with an
// opening fewer than 10 critics had reviewed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runEndedBefore } from './grace-window.mjs';
import { venueIfTitleShared } from './same-title-venue.mjs';
import { buildPool, checkCandidate, writerPrompt, quietThinWeek, showStatsOf } from './subject-writer.mjs';

test('a run that ended before the send day is over; one ending on it is not', () => {
  assert.equal(runEndedBefore({ closingDate: '2026-12-19', status: 'closed' }, '2026-12-27'), true);
  assert.equal(runEndedBefore({ closingDate: '2026-12-27', status: 'open' }, '2026-12-27'), false);
  assert.equal(runEndedBefore({ closingDate: null, status: 'open' }, '2026-12-27'), false);
  assert.equal(runEndedBefore({ closingDate: null, status: 'closed' }, '2026-12-27'), true);
});

test('the London catch-up window drops shows whose run is over', () => {
  const src = fs.readFileSync(new URL('./generate.mjs', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('function inLondonOpeningWindow'), src.indexOf('function weOpeningStories'));
  assert.match(fn, /if \(inWeek\(s\.openingDate\)\) return true;[\s\S]*runEndedBefore\(s, weekEndStr\)\) return false;/);
});

test('rows name the venue only when another running show in the city shares the title', () => {
  const lyric = { id: 'a', title: 'Cinderella', venue: 'Lyric Hammersmith Theatre', category: 'off-west-end', status: 'open' };
  const pall = { id: 'b', title: 'Cinderella', venue: 'London Palladium', category: 'west-end', status: 'open' };
  const nyc = { id: 'c', title: 'Cinderella', venue: 'Broadway Theatre', category: 'broadway', status: 'open' };
  const lear = { id: 'd', title: 'Lear', venue: 'Barbican', category: 'off-west-end', status: 'open' };
  const all = [lyric, pall, nyc, lear];
  assert.equal(venueIfTitleShared(lyric, all), 'Lyric Hammersmith Theatre');
  assert.equal(venueIfTitleShared(pall, all), 'London Palladium');
  assert.equal(venueIfTitleShared(nyc, all), '');
  assert.equal(venueIfTitleShared(lear, all), '');
  assert.equal(venueIfTitleShared(lyric, [lyric, { ...pall, status: 'closed' }]), '');
});

const facts = {
  edition: 'broadway',
  lines: [
    'The email covers the week of Monday, Dec 21 to Sunday, Dec 27.',
    "Editorial: this is the New York edition. Lead with this week's Broadway and Off-Broadway openings.",
    'Opening: Tim and Scrooge, Off-Broadway, musical at 59E59 Theaters, opened this week, on Monday, Dec 21. Critic Score 70/100 from 5 critics.',
    'Opening: Nutcracker, West End (secondary section), special at London Coliseum, opened recently, on Thursday, Dec 17. Critic Score 84/100 from 18 critics.',
    'Closing soon: SIX, Broadway at Lena Horne Theatre, opened Sunday, Oct 3. Final performance Sunday, Jan 3. Critic Score 82/100 from 40 critics.',
    'Closing soon: Bigfoot, Off-Broadway at Soho Playhouse, opened Sunday, Nov 29. Final performance Sunday, Jan 3. Critic Score 84/100 from 6 critics.',
  ],
  knownTitles: [],
  titles: ['Tim and Scrooge', 'Nutcracker', 'SIX', 'Bigfoot'].map((title, i) => ({ id: `s${i}`, slug: `s${i}`, title })),
  leadTitles: ['Tim and Scrooge'],
};
const lead = { angle: 'last chance', subject: 'SIX plays its last show Sunday at 82/100', preheader: 'Tim and Scrooge is the one new opening, at 70/100.', lede: 'SIX (82) plays its final performance Sunday, Jan 3. The one new arrival, Tim and Scrooge, sits at 70.' };

test('a week whose only opening is thinly reviewed leads with a well-reviewed closing', () => {
  const pool = buildPool(facts);
  assert.deepEqual(pool.quiet.leads, ['SIX']);
  assert.deepEqual(pool.quiet.thin.sort(), ['Bigfoot', 'Tim and Scrooge']);
  assert.deepEqual(checkCandidate(lead, pool), []);
  const thin = checkCandidate({ ...lead, subject: 'Tim and Scrooge earns 70/100', lede: 'Tim and Scrooge earns 70/100 this week. SIX (82) plays its final performance Sunday, Jan 3.' }, pool).join('; ');
  assert.match(thin, /the subject names Tim and Scrooge, which too few critics/);
  assert.match(thin, /first sentence names Tim and Scrooge/);
  const prompt = writerPrompt(pool);
  assert.match(prompt, /This is a quiet week/);
  assert.doesNotMatch(prompt, /Its main story is THIS WEEK'S OPENINGS|Editorial: this is the New York/);
});

test('one well-reviewed opening, or no well-reviewed closing, keeps the normal rules', () => {
  const well = { ...facts, lines: facts.lines.map(l => l.replace('from 5 critics', 'from 12 critics')) };
  assert.equal(quietThinWeek(well, showStatsOf(well)), null);
  const none = { ...facts, lines: facts.lines.map(l => l.replace('from 40 critics', 'from 8 critics')) };
  assert.equal(quietThinWeek(none, showStatsOf(none)), null);
  assert.match(writerPrompt(buildPool(well)), /Its main story is THIS WEEK'S OPENINGS/);
});

test('a well-reviewed recent opening can lead a quiet week, and never forces the thin one to', () => {
  const f = { ...facts, lines: [...facts.lines, 'Opening: Old, Off-Broadway, play at The Public, opened recently, on Friday, Dec 11. Critic Score 77/100 from 30 critics.'], titles: [...facts.titles, { id: 'o', slug: 'o', title: 'Old' }] };
  const pool = buildPool(f);
  assert.deepEqual(pool.quiet.leads, ['SIX', 'Old']);
  assert.deepEqual(checkCandidate(lead, pool), []);
});

test('three thin openings stay a roundup: the week leads, not a closing', () => {
  const extra = ['A One', 'B Two'];
  const f = { ...facts, leadTitles: ['Tim and Scrooge', ...extra], titles: [...facts.titles, ...extra.map(t => ({ id: t, slug: t, title: t }))],
    lines: [...facts.lines, ...extra.map(t => `Opening: ${t}, Off-Broadway, play at The Public, opened this week, on Tuesday, Dec 22. Critic Score 65/100 from 6 critics.`)] };
  const pool = buildPool(f);
  assert.equal(pool.quiet, null);
  assert.equal(pool.weekOpenings.length, 3);
});

test('closing and recent-opening rows are wired to the shared-title venue', () => {
  const src = fs.readFileSync(new URL('./generate.mjs', import.meta.url), 'utf8');
  const body = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
  assert.match(body('function closingSection', 'function recentOpeningRows'), /sameTitleVenue\(s\)/);
  assert.match(body('function recentOpeningRows', 'function catchupOpeningsSection'), /sameTitleVenue\(s\)/);
});
