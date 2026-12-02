// BRO-7291 class 2: the printed byline beats listing names and site-wide accounts. Replays the BRO-7256/7257
// hand fixes (anastasia: "TheShowReport" -> Chris Daniels; heartbreak-house: "Steven Morris" -> Kayden J.
// Merritt) and the cousins the sweep found (puppet-up, the-music-man, the-notebook). Fixtures are only the
// header/credit lines, never review prose.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { printedBylineOverride, extractBylineFromText } = require('./byline-from-text.js');

const CASES = [
  ['the-show-report', 'TheShowReport', 'TheShowReport Jun 14 6 min read Updated: Jun 15 ANASTASIA ... CHRIS DANIELS ARTS & ENTERTAINMENT REVIEWER THE SHOW REPORT', 'Chris Daniels'],
  ['the-show-report', 'TheShowReport', 'Orchestra seating at 7:30 PM. CHRIS DANIELS ARTS & ENTERTAINMENT REVIEWER THE SHOW REPORT Photo Credits ROGER MASTROIANNI', 'Chris Daniels'],
  ['stage-raw', 'Steven Morris', 'Echoes of the Future from 1916, in Antaeus Theatre\'s Marvelous "Heartbreak House" By Kayden J. Merritt RECOMMENDED Elinore Gunn', 'Kayden J. Merritt'],
  ['stage-raw', 'Steven Morris', '(Photo by Omar Gaieck) Reviewed by Joel Beers Ricardo Montalbán Theatre Through August 9 RECOMMENDED', 'Joel Beers'],
  ['stage-raw', 'Steven Morris', 'The Company (Photo by Marshall Meadows) Reviewed by G. Bruce Smith Ahmanson Theatre Through Nov. 8 RECOMMENDED', 'G. Bruce Smith'],
  ['stage-raw', 'Martín Hernández', 'Rachel Sorsa (Photo by Keith Stevenson) Reviewed by Martίn Hernández Ruskin Group Theatre Through August 9', null],
];

for (const [outlet, stored, text, want] of CASES) {
  test(`${outlet}: stored "${stored}" -> ${want || 'kept'}`, () => {
    assert.equal(printedBylineOverride(outlet, text, 'https://example.org/review', stored), want);
  });
}

test('an unknown Stage Raw name glued to the venue is not trusted (no "Name Venue Theatre" bylines)', () => {
  assert.equal(extractBylineFromText('stage-raw', 'Reviewed by Pat Newcritic Odyssey Theatre Through May 3'), null);
});

test('a Show Report page with no printed credit keeps whatever the record has', () => {
  assert.equal(printedBylineOverride('the-show-report', 'TheShowReport Jun 14 6 min read a review with no credit line', null, 'TheShowReport'), null);
});

// BRO-8640: Chicago Theater and Arts posts guest reviews under editor Jodie Jacobs' account. The guest
// critic is in the "Guest Reviewer" category, a sign-off, or a category of their own. Fixtures are the
// post footers of the four files the BRO-8640 sweep re-credited, plus Jacobs' own post (no guest category).
const CTA = 'chicagotheaterandarts';
const CTA_CASES = [
  ['a-chorus-line (name is its own category)', 'Jodie Jacobs', 'tickets and information visit skokietheatre.org. Reno Lovison For more shows visit Theatre in Chicago Photo by MadKap Productions Author Jodie Jacobs Posted on September 11, 2023 Categories Guest Reviewer , Musicals , Reno Lovison , Reviews , Theater Tags A Chorus Line , MadKap Productions', 'Reno Lovison'],
  ['neighborhood-watch', 'Jodie Jacobs', 'call/text the box office. Reviewer: Reno Lovison Author Jodie Jacobs Posted on May 31, 2025 Categories Guest Reviewer Reno Lovison , Reviews , Theater', 'Reno Lovison'],
  ['moby-dick-in-the-dark', 'Jodie Jacobs', 'visit theatreinthedark .. Reno Lovison For more shows visit Theatre in Chicago Author Jodie Jacobs Posted on March 13, 2021 Categories Guest Reviewer Reno Lovison , Reviews , Theater Tags Jodie Jacobs editor , Moby Dick', 'Reno Lovison'],
  ['gypsy (sign-off typo, category spelling wins)', 'Myra Temkin', 'Myra Temkin For more shows visit Theatre in Chicago Author Jodie Jacobs Posted on September 1, 2023 Categories Guest Reviewer Mira Temkin , Musicals , Reviews , Theater Tags Marriott Theatre', 'Mira Temkin'],
  ['guest credit already stored', 'Reno Lovison', 'Author Jodie Jacobs Posted on June 1, 2024 Categories Guest Reviewer Reno Lovison , Musicals , Reviews , Theater', null],
  ['Jacobs\' own review (no Guest Reviewer category)', 'Jodie Jacobs', 'Running time two hours. Author Jodie Jacobs Posted on May 2, 2024 Categories Musicals , Reviews , Theater Tags Goodman Theatre', null],
];
for (const [label, stored, text, want] of CTA_CASES) {
  test(`${CTA}: ${label}: stored "${stored}" -> ${want || 'kept'}`, () => {
    assert.equal(printedBylineOverride(CTA, text, 'https://chicagotheaterandarts.com/2023/09/11/x/', stored), want);
  });
}
