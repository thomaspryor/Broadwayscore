import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseReviewPost, parsePlainPost, postVenue, matchPostToShow } = require('./loureviews-match.js');

// Fixture: a slice of shows.json. Includes UK-market entries the poller should
// match AND historical same-title Broadway entries it must NOT match (because
// LouReviews only covers UK stage — the market restriction is the FP guard).
const SHOWS = [
  { id: 'the-p-word-off-west-end-2026', title: 'The P Word', category: 'off-west-end' },
  { id: 'avenue-q-west-end-2026', title: 'Avenue Q', category: 'west-end' },
  { id: 'kinky-boots-the-musical-west-end-2026', title: 'Kinky Boots The Musical', category: 'west-end' },
  { id: 'les-liaisons-dangereuses-west-end-2026', title: 'Les Liaisons Dangereuses', category: 'west-end' },
  { id: 'into-the-woods-west-end-2025', title: 'Into The Woods', category: 'off-west-end' },
  { id: 'six-the-musical-west-end-2021', title: 'SIX The Musical', category: 'west-end' },
  { id: 'broken-glass-west-end-2026', title: 'Broken Glass', category: 'off-west-end' },
  { id: 'john-proctor-is-the-villain-west-end-2026', title: 'John Proctor is the Villain', category: 'west-end' },
  // Historical Broadway decoys sharing a title — must never match.
  { id: 'company-1993', title: 'Company', category: 'broadway' },
  { id: 'saint-joan-1977', title: 'Saint Joan', category: 'broadway' },
  { id: 'our-town-2024', title: 'Our Town', category: 'broadway' },
  { id: 'teeth-n-smiles-west-end-2026', title: "Teeth 'n' Smiles", category: 'west-end' },
  // Distinct-production decoy: shares only the weak word "back".
  { id: 'back-to-the-future-west-end-2021', title: 'Back to the Future', category: 'west-end' },
];

test('parseReviewPost: accepts single-show stage reviews and strips venue/company', () => {
  assert.deepEqual(parseReviewPost('Play review: The P Word at Bush Theatre'), { showTitle: 'The P Word' });
  assert.deepEqual(parseReviewPost('Musical review: Avenue Q at Shaftesbury Theatre'), { showTitle: 'Avenue Q' });
  assert.deepEqual(parseReviewPost('Musical review: Company by Sedos'), { showTitle: 'Company' });
  assert.deepEqual(parseReviewPost('Play review: Saint Joan at Arches Lane Theatre'), { showTitle: 'Saint Joan' });
  assert.equal(parseReviewPost('Musical review: SIX at Vaudeville Theatre').showTitle, 'SIX');
  // Trailing "(Venue)" stripped, but a leading/embedded parenthetical in the
  // title itself is preserved (anchored trailing-bracket strip).
  assert.equal(parseReviewPost('Play review: Hamlet (Bristol Old Vic)').showTitle, 'Hamlet');
  assert.equal(parseReviewPost('Play review: (This Is Not A) Happy Room at Soho').showTitle, '(This Is Not A) Happy Room');
});

test('parseReviewPost: rejects non-stage reviews, previews, interviews, roundups', () => {
  assert.equal(parseReviewPost('Film review: Unbroken – The Untold Story'), null);
  assert.equal(parseReviewPost('Home media review: Children’s Film Foundation Bumper Box Vol 6'), null);
  assert.equal(parseReviewPost('Digital play review: Othello (Theatre Royal Haymarket)'), null);
  assert.equal(parseReviewPost('Female theatre reviewers project: Caroline'), null);
  assert.equal(parseReviewPost('Edinburgh Fringe preview: Dean Friedman'), null);
  assert.equal(parseReviewPost('Event preview: 10th anniversary of the Creative Women Forum'), null);
  assert.equal(parseReviewPost('Brighton Fringe reviews: Evangeline, and The Shape of Things Undone'), null);
});

test('matchPostToShow: matches UK productions', () => {
  const cases = [
    ['Play review: The P Word at Bush Theatre', 'the-p-word-off-west-end-2026'],
    ['Musical review: Avenue Q at Shaftesbury Theatre', 'avenue-q-west-end-2026'],
    ['Musical review: Kinky Boots at London Coliseum', 'kinky-boots-the-musical-west-end-2026'],
    ['Play review: Les Liaisons Dangereuses at National Theatre', 'les-liaisons-dangereuses-west-end-2026'],
    ['Musical review: Into The Woods at Bridge Theatre', 'into-the-woods-west-end-2025'],
    ['Musical review: SIX at Vaudeville Theatre', 'six-the-musical-west-end-2021'],
    ['Play review: Broken Glass at Young Vic', 'broken-glass-west-end-2026'],
    ['Play review: John Proctor is the Villain at Royal Court', 'john-proctor-is-the-villain-west-end-2026'],
    ["Play review: Teeth 'n' Smiles at Crucible Theatre", 'teeth-n-smiles-west-end-2026'],
  ];
  for (const [title, expected] of cases) {
    const parsed = parseReviewPost(title);
    assert.ok(parsed, `should parse: ${title}`);
    const m = matchPostToShow(parsed.showTitle, SHOWS);
    assert.ok(m, `should match: ${title}`);
    assert.equal(m.showId, expected, `${title} -> ${m && m.showId}`);
  }
});

test('matchPostToShow: rejects amateur/regional same-title shows (Broadway decoys excluded by market)', () => {
  // These only exist in our DB as historical Broadway — must NOT match.
  for (const title of [
    'Musical review: Company by Sedos',
    'Play review: Saint Joan at Arches Lane Theatre',
    'Play review: Our Town at Rose Theatre Kingston',
  ]) {
    const parsed = parseReviewPost(title);
    assert.ok(parsed, `should parse: ${title}`);
    assert.equal(matchPostToShow(parsed.showTitle, SHOWS), null, `should NOT match: ${title}`);
  }
});

test('matchPostToShow: weak shared word does not match a distinct production', () => {
  // "I'll Be Back" shares only "back" with "Back to the Future" — must not match.
  const parsed = parseReviewPost("Comedy review: I'll Be Back at Soho Theatre")
    || parseReviewPost("Play review: I'll Be Back at Soho Theatre");
  assert.ok(parsed);
  assert.equal(matchPostToShow(parsed.showTitle, SHOWS), null);
});

// BRO-10335: only London rows were considered, so a UK tour with no London run lost every LouReviews review.
const TOURS = [
  { id: 'murder-uk-tour', title: 'The Other Side of Murder', category: 'regional', venue: 'Theatr Clwyd, Mold (UK and Ireland Tour)', openingDate: '2026-09-04', closingDate: '2027-04-03' },
  { id: 'pride-uk-tour', title: 'Pride and Prejudice* (*sort of)', category: 'regional', venue: 'Theatre Royal, Glasgow (UK and Ireland Tour)', openingDate: '2026-09-01', closingDate: '2027-05-01' },
  { id: 'pride-we-2021', title: 'Pride and Prejudice* (*sort of)', category: 'west-end', venue: 'Criterion Theatre', openingDate: '2021-10-15', closingDate: '2022-02-13' },
  { id: 'murder-chicago', title: 'The Other Side of Murder', category: 'regional', venue: 'Goodman Theatre', openingDate: '2026-09-04', closingDate: '2027-04-03' },
  { id: 'evita-we', title: 'Evita', category: 'west-end', venue: 'London Palladium', openingDate: '2026-06-01', closingDate: '2026-12-31' },
  { id: 'evita-uk-tour', title: 'Evita', category: 'regional', venue: 'Leeds Grand Theatre (UK and Ireland Tour)', openingDate: '2026-08-01', closingDate: '2027-03-01' },
];
const pick = (title, date, shows = TOURS) => {
  const p = parseReviewPost(title);
  return (matchPostToShow(p.showTitle, shows, { date, venue: postVenue(title), fullTitle: p.fullTitle }) || {}).showId || null;
};

test('matchPostToShow: a UK tour whose dates cover the post is matched, a US regional run never is', () => {
  assert.equal(pick('Play review: The Other Side of Murder at Churchill Theatre, Bromley', '2026-11-04T09:00:00'), 'murder-uk-tour');
  assert.equal(pick('Play review: The Other Side of Murder at Churchill Theatre', '2026-11-04', TOURS.filter((s) => s.id !== 'murder-uk-tour')), null);
  assert.equal(pick('Play review: The Other Side of Murder at Churchill Theatre', '2025-01-04'), null);
});
test('matchPostToShow: the run on stage at the post date beats an older London run', () => {
  assert.equal(pick('Play review: Pride and Prejudice* (*sort of) at Richmond Theatre', '2026-11-17'), 'pride-uk-tour');
  assert.equal(pick('Play review: Pride and Prejudice* (*sort of) at Criterion Theatre', '2021-11-03'), 'pride-we-2021');
});
test('matchPostToShow: with London and the tour both running, the named theatre decides', () => {
  assert.equal(pick('Musical review: Evita at London Palladium', '2026-09-01'), 'evita-we');
  assert.equal(pick('Musical review: Evita at New Wimbledon Theatre', '2026-09-01'), 'evita-uk-tour');
  assert.equal(pick('Musical review: Evita', '2026-09-01'), 'evita-we');
});
test('matchPostToShow: a run that opens long after the post is not the one reviewed', () => {
  const later = [{ id: 'company-2027', title: 'Company', category: 'off-west-end', venue: 'Menier Chocolate Factory', openingDate: '2027-02-01' }];
  assert.equal(pick('Musical review: Company by Sedos', '2026-05-09', later), null);
  assert.equal(pick('Musical review: Company at Menier Chocolate Factory', '2027-02-02', later), 'company-2027');
});
test('matchPostToShow: one regional house needs its theatre named; a run that closed long before the post is out', () => {
  const krapp = [{ id: 'krapp-york', title: "Krapp's Last Tape", category: 'regional', venue: 'York Theatre Royal', openingDate: '2025-04-14', closingDate: '2025-05-17' }];
  assert.equal(pick("Play review: Krapp's Last Tape at Barbican Theatre", '2025-05-07', krapp), null);
  assert.equal(pick("Play review: Krapp's Last Tape at York Theatre Royal", '2025-05-02', krapp), 'krapp-york');
  assert.equal(pick("Play review: Krapp's Last Tape (York Theatre Royal)", '2025-05-02', krapp), 'krapp-york');
  assert.equal(pick("Play review: Krapp's Last Tape at Theatre Royal Drury Lane", '2025-05-02', krapp), null);
  assert.equal(pick('Theatre review: Assassins (SEDOS)', '2025-09-25', [{ id: 'assassins-west-end-2027', title: 'Assassins', category: 'west-end' }]), null);
  const lear = [{ id: 'lear', title: 'King Lear', category: 'off-west-end', venue: 'Almeida Theatre', openingDate: '2024-02-15', closingDate: '2024-03-30' }];
  assert.equal(pick('Theatre review: King Lear (Riverside Studios)', '2024-05-04', lear), null);
  const old = [{ id: 'caesar-2012', title: 'Julius Caesar', category: 'west-end', venue: 'Donmar Warehouse', openingDate: '2012-12-04', closingDate: '2013-02-09' }];
  assert.equal(pick('Play review: Julius Caesar at Southwark Playhouse', '2025-06-07', old), null);
});
test('matchPostToShow: one shared word does not make two theatres the same', () => {
  const run = (id, title, category, venue) => ({ id, title, category, venue, openingDate: '2026-01-01', closingDate: '2026-12-31' });
  const cases = [
    ['Musical review: Hamilton at Palace Theatre', [run('we', 'Hamilton', 'west-end', 'Victoria Palace Theatre'), run('tour', 'Hamilton', 'regional', 'Palace Theatre, Manchester (UK and Ireland Tour)')], 'tour'],
    ['Musical review: Hamilton at Victoria Palace Theatre', [run('we', 'Hamilton', 'west-end', 'Victoria Palace Theatre'), run('tour', 'Hamilton', 'regional', 'Palace Theatre, Manchester (UK and Ireland Tour)')], 'we'],
    ['Play review: Hamlet at Chichester Festival Theatre', [run('pit', 'Hamlet', 'regional', 'Pitlochry Festival Theatre')], null],
    ['Play review: Hamlet at Bristol Old Vic', [run('we', 'Hamlet', 'west-end', 'The Old Vic'), run('tour', 'Hamlet', 'regional', 'Theatre Royal, Bath (UK Tour)')], 'tour'],
    ['Play review: Hamlet at Arts Theatre', [run('we', 'Hamlet', 'west-end', 'Arts Theatre'), run('tour', 'Hamlet', 'regional', 'Theatre Royal, Bath (UK Tour)')], 'we'],
    ['Play review: Hamlet at Southwark Playhouse Borough', [run('we', 'Hamlet', 'off-west-end', 'Southwark Playhouse'), run('tour', 'Hamlet', 'regional', 'Theatre Royal, Bath (UK Tour)')], 'we'],
    ['Play review: As You Like It at Royal Shakespeare Theatre', [run('globe', 'As You Like It', 'off-west-end', "Shakespeare's Globe"), run('rsc', 'As You Like It', 'regional', 'Royal Shakespeare Theatre, Stratford-upon-Avon')], 'rsc'],
    ['Play review: Hamlet (London)', [run('we', 'Hamlet', 'west-end', 'Arts Theatre'), run('tour', 'Hamlet', 'regional', 'Theatre Royal, Bath (UK Tour)')], 'we'],
    ['Play review: Pride and Prejudice* (*sort of)', [run('we', 'Pride and Prejudice* (*sort of)', 'west-end', 'Criterion Theatre'), run('tour', 'Pride and Prejudice* (*sort of)', 'regional', 'Theatre Royal, Bath (UK Tour)')], 'we'],
  ];
  for (const [title, shows, want] of cases) assert.equal(pick(title, '2026-06-01', shows), want, title);
});
test('the older "Title (Theatre)" posts match only when theatre and dates both fit', () => {
  const we = (id, title, venue, openingDate, closingDate) => ({ id, title, category: 'west-end', venue, openingDate, closingDate });
  const shows = [we('dreamgirls', 'Dreamgirls', 'Savoy Theatre', '2016-12-14', '2019-01-12'), we('jane-eyre', 'Jane Eyre', 'Lyttelton Theatre', '2015-09-17', '2016-01-10'), we('cruise', 'Cruise', 'Duchess Theatre', '2021-05-20', '2021-06-13')];
  const plain = (title, date) => {
    const p = parsePlainPost(title);
    return (p && matchPostToShow(p.showTitle, shows, { date, venue: postVenue(title), strict: p.strict }) || {}).showId || null;
  };
  assert.equal(plain('Dreamgirls (Savoy)', '2019-01-09'), 'dreamgirls');
  assert.equal(plain('Jane Eyre (National Theatre)', '2015-09-27'), 'jane-eyre');
  assert.equal(plain('Dreamgirls (Savoy)', '2019-03-15'), null); // two months after closing
  assert.equal(plain('Jane Eyre (National Theatre of Scotland)', '2015-09-27'), null);
  assert.equal(plain('Dreamgirls (Questors)', '2018-01-09'), null);
  for (const t of ['NT Live: Hedda Gabler (National Theatre)', 'DVD: Hamlet (National Theatre)', 'Review: Cruise (stream.theatre, online)', 'Lockdown review: Talking Heads (BBC)', 'Vault Festival preview: Heroes (Vaults)', 'Interview: Holy Sh*t (Riverside Studios)', 'My favourite musicals']) assert.equal(parsePlainPost(t), null, t);
});
