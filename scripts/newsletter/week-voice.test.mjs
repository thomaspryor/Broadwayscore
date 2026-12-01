// Week voice (BRO-3921) — the owner-approved subject/lede drafts from three
// real 2026 weeks, plus the lead rule (most reviews, then score) that decides
// which show they name first. Imports the real functions (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composeWeekVoice, composeWeOpener } from './week-voice.mjs';
import { scoreCandidates } from './newsworthiness.mjs';
import { createRequire } from 'node:module';
const { compareOpeningStories, sortOpeningStoriesByNewsworthiness } = createRequire(import.meta.url)('../lib/opening-story-order.js');

const o = (title, raw, count, extra = {}) => ({
  show: { id: title.toLowerCase().replace(/\W+/g, '-'), slug: title.toLowerCase().replace(/\W+/g, '-'), title, category: extra.category || 'broadway' },
  agg: { raw, avg: Math.round(raw), count },
  ...extra,
});
const plain = (s) => s.replace(/<[^>]+>/g, '');

test('busy Broadway week (Apr 20): count in subject, packed opener, tie and the miss', () => {
  const v = composeWeekVoice({ bw: [
    o('Schmigadoon!', 79.2, 40), o("Joe Turner's Come and Gone", 78.8, 35), o('The Balusters', 79.1, 30),
    o('The Lost Boys', 70, 28), o('Some Show', 66, 20), o('Beaches', 44, 18),
  ] });
  assert.equal(v.subject, 'Schmigadoon! and 5 other shows open on Broadway this week');
  assert.equal(plain(v.sentences.join(' ')),
    "A packed week on Broadway, with six openings. Schmigadoon! opens at 79/100, tied with Joe Turner's Come and Gone and The Balusters. Beaches lands at 44/100.");
  assert.deepEqual(v.showRefs.map(r => r.title), ['Schmigadoon!', "Joe Turner's Come and Gone", 'The Balusters', 'Beaches']);
});

test('Off-Broadway week (Aug 10): a weak most-reviewed lead never claims the best reviews', () => {
  const ob = (t, s, c) => o(t, s, c, { category: 'off-broadway' });
  const v = composeWeekVoice({ ob: [ob('An American Daughter', 47, 22), ob('Benevolent', 84, 9), ob("The Winter's Tale", 80, 8), ob('Marlise', 70, 5)] });
  assert.equal(v.subject, 'An American Daughter and 3 other shows open off-Broadway this week');
  assert.equal(plain(v.sentences.join(' ')),
    "A steady week for Off Broadway. An American Daughter opens to a weak 47/100. Benevolent (84/100) and The Winter's Tale (80/100) are the ones to see.");
});

test('slow week (Aug 24): quiet-week subject, both markets named', () => {
  const v = composeWeekVoice({
    bw: [o('Paranormal Activity', 77.57, 30)],
    ob: [o('The Real Ivanov', 53, 6, { category: 'off-broadway' })],
  });
  assert.equal(v.subject, 'Paranormal Activity opens on Broadway in a quiet week');
  assert.equal(plain(v.sentences.join(' ')),
    'A slow week in New York, with just two openings. Paranormal Activity opens on Broadway at 78/100. Off Broadway, The Real Ivanov lands at 53.');
});

test('a long lead title falls back to a shorter subject instead of cutting mid-word', () => {
  const v = composeWeekVoice({
    bw: [o('School Girls; Or, The African Mean Girls Play', 84, 30)],
    ob: [1, 2, 3, 4, 5].map(i => o(`OB ${i}`, 80 - i, 10 - i, { category: 'off-broadway' })),
  });
  assert.equal(v.subject, 'School Girls; Or, The African Mean Girls Play opens on Broadway this week');
  assert.ok(v.subject.length <= 80);
  assert.match(plain(v.sentences[0]), /^A busy week in New York, with six openings\.$/);
  // Owner, 2026-11-02: the OB sentence names its highlights, not just the lead.
  assert.match(plain(v.sentences.at(-1)), /^Off Broadway, five shows opened\. OB 1 opens at 79\/100\. OB 2 earned the strongest reviews at 78\/100\.$/);
});

test('calendar counts keep "slow week" / "N other shows" true when some openings are too thinly reviewed to name', () => {
  const v = composeWeekVoice({ bw: [o('Big Show', 80, 30)], counts: { bw: 3, ob: 0 } });
  assert.equal(v.subject, 'Big Show and 2 other shows open on Broadway this week');
  assert.doesNotMatch(plain(v.sentences.join(' ')), /slow week|just one/);
});

test('"draws the most reviews" is never said (review count is a sort key, not news)', () => {
  const ob = (t, s, c) => o(t, s, c, { category: 'off-broadway' });
  const v = composeWeekVoice({ ob: [ob('Tied Lead', 50, 10), ob('Tied Other', 48, 10)] });
  const text = plain(v.sentences.join(' '));
  assert.doesNotMatch(text, /most reviews/);
  assert.match(text, /Tied Lead opens off-Broadway to a weak 50\/100\./);
});

test('Free Shakespeare in the Park is never called off-Broadway', () => {
  const sitp = o('Twelfth Night', 82, 20, { category: 'off-broadway' });
  sitp.show.venue = 'Delacorte Theater';
  const w = composeWeekVoice({ ob: [sitp] });
  assert.equal(w.subject, 'Twelfth Night opens at Free Shakespeare in the Park in a quiet week');
  assert.doesNotMatch(w.subject + plain(w.sentences.join(' ')), /off-Broadway|Off Broadway/);
});

test('sentences are plain text (generate.mjs italicizes; the preheader must stay tag-free)', () => {
  const v = composeWeekVoice({ bw: [o('Paranormal Activity', 77.57, 30)], ob: [o('The Real Ivanov', 53, 6, { category: 'off-broadway' })] });
  assert.ok(v.sentences.every(s => !/[<>]/.test(s)));
});

test('no scored New York opening → null (caller keeps the old subject)', () => {
  assert.equal(composeWeekVoice({ bw: [], ob: [] }), null);
});

test('lead rule: most reviews first, then score — never a thinly reviewed gold show', () => {
  const marquee = { raw: 72, avg: 72, count: 30 };
  const small = { raw: 91, avg: 91, count: 6 };
  assert.ok(compareOpeningStories(marquee, small) < 0);
  assert.ok(compareOpeningStories({ raw: 80, count: 10 }, { raw: 70, count: 10 }) < 0);
  assert.deepEqual(sortOpeningStoriesByNewsworthiness([small, marquee], x => x), [marquee, small]);
});

test('subject scorer keeps input (most-reviewed) order even when a later show is gold', () => {
  const shows = { marquee: { id: 'm', slug: 'm', title: 'Marquee', category: 'broadway' }, small: { id: 's', slug: 's', title: 'Small', category: 'broadway' }, ob: { id: 'g', slug: 'g', title: 'OB Gold', category: 'off-broadway' } };
  const scores = { m: 72, s: 91, g: 95 };
  const c = scoreCandidates({
    bwOpenings: [{ show: shows.marquee }, { show: shows.small }],
    obOpenings: [{ show: shows.ob }],
    aggregateScore: (id) => ({ avg: scores[id] }),
  });
  assert.deepEqual(c.filter(x => /opening/.test(x.kind)).map(x => x.show.id), ['m', 's', 'g']);
  assert.equal(c[0].show.id, 'm');
});

test('a gold second opening still lifts the week above a score mover (the lead is never pushed down)', () => {
  const lead = { id: 'l', slug: 'l', title: 'Lead', category: 'off-broadway' };
  const gold = { id: 'g', slug: 'g', title: 'Gold', category: 'off-broadway' };
  const mover = { id: 'mv', slug: 'mv', title: 'Mover', category: 'broadway' };
  const scores = { l: 70, g: 92 };
  const c = scoreCandidates({
    obOpenings: [{ show: lead }, { show: gold }],
    topMover: { show: mover, before: 70, after: 73, delta: 3 },
    aggregateScore: (id) => ({ avg: scores[id] }),
  });
  assert.deepEqual(c.slice(0, 3).map(x => x.show.id), ['l', 'g', 'mv']);
});

test('packed week: calendar count stays, and the lede says how many got a Critic Score and who scored highest', () => {
  const ob = (t, s, c) => o(t, s, c, { category: 'off-broadway' });
  const list = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((t, i) => ob(`Show ${t}`, 60 + i, 20 - i));
  const v = composeWeekVoice({ ob: list, counts: { ob: 12 } });
  assert.equal(v.subject, '7 off-Broadway shows get reviews, Show G scores highest with critics');
  const text = plain(v.sentences.join(' '));
  assert.match(text, /^A packed week Off Broadway, with 12 openings\. 7 got enough reviews for a Critic Score, and Show G scored the highest with 66\/100\./);
  assert.doesNotMatch(text, /most reviews/);
});

// BRO-8561: 2026-11-30 template fallback said "1 off-Broadway shows get reviews,
// A Kidman Carol scores highest" and then repeated the score in the next sentence.
test('packed week with ONE reviewed show: no highest-of-one, no repeated score', () => {
  const ob = (t, s, c) => o(t, s, c, { category: 'off-broadway' });
  for (const typical of [null, { total: 6 }]) {
    const v = composeWeekVoice({ ob: [ob('A Kidman Carol', 68, 12)], counts: { ob: 9 }, typical });
    assert.doesNotMatch(v.subject, /\b1 \S+ shows|highest/, `subject (typical=${JSON.stringify(typical)}): ${v.subject}`);
    const text = plain(v.sentences.join(' '));
    assert.match(text, typical ? /Only one of the nine openings Off Broadway got enough reviews for a Critic Score\./ : /^A packed week Off Broadway, with nine openings\. Only one got enough reviews for a Critic Score\./);
    assert.doesNotMatch(text, /highest/);
    assert.equal((text.match(/68\/100/g) || []).length, 1, text);
  }
});

// BRO-8064: 2026-11-16 said "The Fantasticks scores highest" when Much Ado About Nothing had the same 79.
test('packed week: a tie at the top names both shows, never one as the highest', () => {
  const list = [o('The Fantasticks', 79, 29), o('Much Ado About Nothing', 79, 23), o('Now You See Me Live', 60, 8), o('Blue Man Group', 48, 9)];
  const v = composeWeekVoice({ bw: list, counts: { bw: 5 } });
  assert.match(v.subject, /The Fantasticks and Much Ado About Nothing tie for highest|^The Fantasticks and \d other shows/);
  assert.doesNotMatch(v.subject, /The Fantasticks scores highest/);
  const text = plain(v.sentences.join(' '));
  assert.doesNotMatch(text, /The Fantasticks scored the highest/);
  assert.match(text, /The Fantasticks and Much Ado About Nothing tied for the highest with 79\/100/);
});

// Oct 26 2026 (owner, 2026-11-02): A Few Good Men already had its own
// opening-night email, so the weekly leads with Off Broadway and names the
// owner's three picks: most-reviewed (The Heart), best-reviewed with 5+
// reviews (I Became We, not 3-review Hospital Hour), and the famous revival
// (In the Heights at City Center).
const oct26 = () => {
  const ob = (t, s, c) => o(t, s, c, { category: 'off-broadway' });
  return {
    bw: [o('A Few Good Men', 61.22, 27)],
    ob: [ob('The Heart', 77.24, 17), ob('I Became We', 80.69, 8), ob('In the Heights', 75.25, 4), ob('Hospital Hour', 83.53, 3)],
    counts: { bw: 1, ob: 9 },
    notableIds: new Set(['in-the-heights']),
  };
};

test('Oct 26: already-announced Broadway opening never leads the subject or lede', () => {
  const v = composeWeekVoice({ ...oct26(), announcedIds: new Set(['a-few-good-men']) });
  assert.equal(v.subject, '9 off-Broadway shows + A Few Good Men opened this week');
  assert.ok(!/^A Few Good Men/.test(v.subject));
  assert.equal(plain(v.sentences.join(' ')),
    'A busy week Off Broadway, with nine openings. The Heart opens at 77/100. I Became We earned the strongest reviews at 81/100 and the In the Heights revival scored 75/100. On Broadway, A Few Good Men opened at 61/100.');
  assert.equal(v.lead.title, 'The Heart');
  assert.deepEqual(v.showRefs.map(r => r.title).sort(), ['A Few Good Men', 'I Became We', 'In the Heights', 'The Heart']);
});

test('Oct 26: a Broadway opening NOT yet announced still leads, with the three OB highlights', () => {
  const v = composeWeekVoice({ ...oct26(), announcedIds: new Set() });
  assert.match(v.subject, /^A Few Good Men opens on Broadway/);
  const lede = plain(v.sentences.join(' '));
  assert.match(lede, /Off Broadway, nine shows opened\. The Heart opens at 77\/100\. I Became We earned the strongest reviews at 81\/100 and the In the Heights revival scored 75\/100\./);
  assert.ok(!lede.includes('Hospital Hour'));
});

test('WE opener counts only in-week openings and frames size only when unusual (owner, 2026-11-08)', () => {
  const st = (avg, isCatchUp = false) => ({ agg: { avg }, isCatchUp });
  const four = [st(47), st(77), st(76), st(30), st(65, true)];
  // Nov 2-8 2026: four openings against a typical ~9 is a quiet week, never "big".
  assert.equal(composeWeOpener(four, { typical: 9 }), 'A quieter week in London, with four openings.');
  assert.equal(composeWeOpener(four, { typical: 5 }), '');
  assert.equal(composeWeOpener(Array.from({ length: 14 }, () => st(70)), { typical: 9 }), 'An unusually busy week in London, with 14 openings.');
  assert.equal(composeWeOpener(four), '', 'no baseline, no framing');
  assert.ok(!/big week/i.test(composeWeOpener(Array.from({ length: 14 }, () => st(80)), { typical: 9 })));
});
