// BRO-9685: the Sunday review passed four things Tom caught by eye on Dec 20
// 2026. These cases are the real Dec 20 draft content; each must be flagged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  quoteProblems,
  quoteCompletenessFindings,
  missingStoryFindings,
  returnRunFindings,
  subjectLeadFindings,
} = require('./newsletter-editorial-checks.js');

const RAVE = 'This is not merely one of the finest productions of A View From the Bridge I have seen.';
const PAN = 'This production\'s publicity promised Wedekind\'s "raw force," "feral, honest, compassionate, and unflinching."';

test('Dec 20 Rave: "not merely ..." with the "but" half cut off is flagged', () => {
  assert.match(quoteProblems(RAVE).join(' '), /cut off/);
});

test('Dec 20 Pan: a quote that is mostly the show\'s publicity is flagged', () => {
  assert.match(quoteProblems(PAN).join(' '), /quoting from someone else/);
});

test('complete quotes, including ones naming a title in quotes, pass', () => {
  for (const q of [
    'This new "Kiss Me, Kate" is a joy.',
    'Black Cypress Bayou is not simply entertaining, it is invigorating.',
    'It is not only funny but also deeply moving.',
    'A View from the Bridge is the best revival of the year.',
  ]) assert.deepEqual(quoteProblems(q), [], q);
});

test('cut-off and mid-sentence quotes are flagged', () => {
  assert.ok(quoteProblems('It is a blistering experience that realigns the source material...').length);
  assert.ok(quoteProblems('and the cast is up to the task.').length);
  assert.ok(quoteProblems('What was startling was how it was better than I had hoped').length);
  assert.ok(quoteProblems('She said "this is it and then left.').length);
});

test('quotes are read out of the rendered email HTML', () => {
  const html = `<div>&ldquo;${RAVE}&rdquo;</div><div>&ldquo;A complete and lovely sentence about the show.&rdquo;</div>`;
  const notes = quoteCompletenessFindings(html);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /not merely/);
});

// Dec 20 Broadway edition, trimmed to the shows that matter.
const shows = [
  { id: 'wild-rose', title: 'Wild Rose', category: 'off-broadway', openingDate: '2026-12-14' },
  { id: 'view-bridge', title: 'A View from the Bridge', category: 'off-broadway', openingDate: '2026-12-13' },
  { id: 'penelope', title: 'Penelope: An Epic New Musical', category: 'off-broadway', openingDate: '2026-12-11' },
  { id: 'old-hit', title: 'Old Hit', category: 'broadway', openingDate: '2019-03-01' },
  { id: 'london', title: 'London Show', category: 'west-end', openingDate: '2026-12-15' },
];
const scores = { 'wild-rose': 60.26, 'view-bridge': 86.46, penelope: 84.67, 'old-hit': 80, london: 90 };
const scoreOf = (id) => scores[id] ?? null;
const reviewsFor = (id, n, date = '2026-12-15') => Array.from({ length: n }, () => ({ showId: id, publishDate: date, assignedScore: 70 }));
const reviews = [
  ...reviewsFor('wild-rose', 16), ...reviewsFor('view-bridge', 16), ...reviewsFor('penelope', 4),
  ...reviewsFor('penelope', 3, '2026-12-12'), // last week: not counted
  ...reviewsFor('old-hit', 6), ...reviewsFor('london', 9),
];
const meta = {
  edition: 'broadway',
  weekStart: '2026-12-14',
  weekEnd: '2026-12-20',
  subject: 'Critics split on Wild Rose: 60/100 from 16 critics',
  ledeShows: [{ id: 'wild-rose', title: 'Wild Rose' }],
  openingShows: [{ id: 'view-bridge', title: 'A View from the Bridge' }, { id: 'wild-rose', title: 'Wild Rose' }],
};

test('Dec 20: Penelope (4 new reviews, not featured) is flagged; old shows and other markets are not', () => {
  const notes = missingStoryFindings({ meta, reviews, shows, scoreOf });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Penelope: An Epic New Musical" \(4 new, now 85\/100\)/);
  assert.doesNotMatch(notes[0], /Old Hit|London Show/);
});

test('a featured show is not flagged as missing', () => {
  const m = { ...meta, openingShows: [...meta.openingShows, { id: 'penelope' }] };
  assert.deepEqual(missingStoryFindings({ meta: m, reviews, shows, scoreOf }), []);
});

test('Dec 20: subject on Wild Rose (60) over A View from the Bridge (86, as many reviews) is flagged', () => {
  const notes = subjectLeadFindings({ meta, reviews, shows, scoreOf });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^Subject leads with "Wild Rose".*"A View from the Bridge" got 16 reviews this week and scored 86/);
});

test('a subject on the strongest story passes', () => {
  const m = { ...meta, subject: 'A View from the Bridge earns 86/100', ledeShows: [{ id: 'view-bridge', title: 'A View from the Bridge' }] };
  assert.deepEqual(subjectLeadFindings({ meta: m, reviews, shows, scoreOf }), []);
});

test('a subject using a short name ("Penelope") still matches a colon title', () => {
  const m = {
    ...meta,
    subject: 'Penelope sails in at 85',
    ledeShows: [{ id: 'penelope', title: 'Penelope: An Epic New Musical' }],
    openingShows: [{ id: 'penelope' }, { id: 'view-bridge' }, { id: 'wild-rose' }],
  };
  // Penelope (85, 4 this week) vs Bridge (86, 16): gap under 10, so no note,
  // but the match must happen: drop Penelope's score and it must flag.
  assert.deepEqual(subjectLeadFindings({ meta: m, reviews, shows, scoreOf }), []);
  const low = (id) => (id === 'penelope' ? 50 : scoreOf(id));
  assert.match(subjectLeadFindings({ meta: m, reviews, shows, scoreOf: low }).join(' '), /leads with "Penelope: An Epic New Musical"/);
});

test('banner notes escape HTML from critic text and titles', () => {
  const notes = quoteCompletenessFindings('&ldquo;and the <b>cast</b> &lt;script&gt; is up to it&rdquo;');
  assert.equal(notes.length, 1);
  assert.doesNotMatch(notes[0], /<script>/);
});

test('opera is not flagged as a missing story', () => {
  const s2 = [...shows, { id: 'opera', title: 'Elektra', category: 'broadway', type: 'opera', openingDate: '2026-12-10' }];
  const notes = missingStoryFindings({ meta, reviews: [...reviews, ...reviewsFor('opera', 6)], shows: s2, scoreOf });
  assert.doesNotMatch(notes.join(' '), /Elektra/);
});

test('timestamped Sunday reviews count; unscored and flagged rows do not', () => {
  const r2 = [
    ...reviews.filter((r) => r.showId !== 'penelope'),
    ...reviewsFor('penelope', 2, '2026-12-20T09:00:00Z'),
    ...reviewsFor('penelope', 2),
    { showId: 'penelope', publishDate: '2026-12-15', assignedScore: null },
    { showId: 'penelope', publishDate: '2026-12-15', assignedScore: 80, wrongProduction: true },
  ];
  assert.match(missingStoryFindings({ meta, reviews: r2, shows, scoreOf }).join(' '), /Penelope: An Epic New Musical" \(4 new/);
});

test('a subject show with no critic score says the check could not run', () => {
  const none = (id) => (id === 'wild-rose' ? null : scoreOf(id));
  assert.match(subjectLeadFindings({ meta, reviews, shows, scoreOf: none }).join(' '), /could not run for "Wild Rose"/);
});

test('Dec 20: generic subject, but the intro still leads with Wild Rose (60) over Bridge (86): flagged as the intro', () => {
  const m = { ...meta, subject: "How NYC's three openings scored this week, from 59 to 87", lede: 'A quieter week in New York, with four openings. Wild Rose opens at 60/100.' };
  const notes = subjectLeadFindings({ meta: m, reviews, shows, scoreOf });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^The intro leads with "Wild Rose"/);
});

test('subject on Bridge but the intro opens on Wild Rose: the intro is flagged against Bridge', () => {
  const m = { ...meta, subject: 'A View from the Bridge earns 86/100',
    lede: 'Wild Rose opens at 60/100, and A View from the Bridge earns 86.',
    ledeShows: [{ id: 'view-bridge', title: 'A View from the Bridge' }, { id: 'wild-rose', title: 'Wild Rose' }] };
  const notes = subjectLeadFindings({ meta: m, reviews, shows, scoreOf });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^The intro leads with "Wild Rose".*"A View from the Bridge"/);
});

test('intro order comes from the intro text, not the ledeShows list order', () => {
  const m = { ...meta, subject: "How NYC's openings scored",
    lede: 'A View from the Bridge earns 86, and Wild Rose lands at 60.',
    ledeShows: [{ id: 'wild-rose', title: 'Wild Rose' }, { id: 'view-bridge', title: 'A View from the Bridge' }] };
  assert.deepEqual(subjectLeadFindings({ meta: m, reviews, shows, scoreOf }), []);
});

test('subject names both shows but the intro opens on Wild Rose: one note, for subject and intro', () => {
  const m = { ...meta, subject: 'Wild Rose and A View from the Bridge open',
    lede: 'Wild Rose opens at 60/100. A View from the Bridge earns 86.',
    ledeShows: [{ id: 'wild-rose', title: 'Wild Rose' }, { id: 'view-bridge', title: 'A View from the Bridge' }] };
  const notes = subjectLeadFindings({ meta: m, reviews, shows, scoreOf });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^The subject and intro lead with "Wild Rose"/);
});

test('a show the intro names that is not an opening (closing or recoup line) is not the intro lead', () => {
  const m = { ...meta, subject: "How NYC's openings scored", lede: 'Old Hit posts its closing notice.',
    ledeShows: [{ id: 'old-hit', title: 'Old Hit' }] };
  assert.deepEqual(subjectLeadFindings({ meta: m, reviews, shows, scoreOf }), []);
});

test('no lede text: the intro check is skipped, not guessed from list order', () => {
  const m = { ...meta, subject: "How NYC's openings scored", lede: undefined };
  assert.deepEqual(subjectLeadFindings({ meta: m, reviews, shows, scoreOf }), []);
});

test('Dec 29: an Opened card for a show back within a year at another theatre asks for a decision', () => {
  const choir = { id: 'choir-26', title: 'The Choir of Man', category: 'off-west-end', venue: 'The Arts at Marble Arch', openingDate: '2026-12-16' };
  const old = { id: 'choir-25', title: 'The Choir of Man', category: 'west-end', venue: 'Arts Theatre', closingDate: '2026-01-04' };
  const m = { openingShows: [{ id: 'choir-26' }] };
  const run = (all, decisions = []) => returnRunFindings({ meta: m, shows: all, decisions });
  assert.match(run([choir, old])[0], /Choir of Man" \(choir-26; earlier run at Arts Theatre closed 2026-01-04\)/);
  for (const reopened of [true, false]) assert.deepEqual(run([choir, old], [{ showId: 'choir-26', reopened }]), []);
  assert.equal(run([{ ...choir, title: 'The Choir of Man - The Arts at Marble Arch' }, old]).length, 1, 'title stored with its theatre');
  assert.deepEqual(run([choir, { ...old, closingDate: '2026-11-01' }]), [], 'a quick move is a transfer');
  assert.deepEqual(run([choir, { ...old, category: 'broadway' }]), [], 'another city is not a return');
  assert.deepEqual(run([choir, { ...old, closingDate: '2024-12-31' }]), [], 'two years ago is not a return');
  assert.deepEqual(run([{ ...choir, priorRuns: [{ venue: 'Arts at Marble Arch', closingDate: '2026-06-01' }] }]), [], 'the card already says Reopened');
  assert.equal(run([choir, { ...old, venue: 'Arts at Marble Arch', closingDate: '2026-12-01' }]).length, 1, 'same theatre, earlier run not linked to the show');
});
