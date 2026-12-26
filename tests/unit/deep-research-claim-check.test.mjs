import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { classifyClaim, quoteOnPage, isTrustedHost } = require('../../scripts/lib/deep-research-claim-check');

// Long enough to read as an article rather than a paywall stub.
const pad = (s) => `<html><head><title>Broadway news</title></head><body><p>${'Theater news filler sentence. '.repeat(60)}</p><p>${s}</p><p>${'More unrelated filler text. '.repeat(30)}</p></body></html>`;
const seaWall = { title: 'Sea Wall / A Life', openingDate: '2019-08-08' };
const celeb = { title: 'Celebrity Autobiography', openingDate: '2025-10-01' };
const beaches = { title: 'Beaches, A New Musical', openingDate: '2026-04-01' };
const cap = (show, value) => ({ show: show.title, field: 'capitalization', value, source_url: 'https://broadwaynews.com/x', quote: '' });

test('a figure stated next to the show title is confirmed', () => {
  const page = pad('Sea Wall/A Life, which opened in 2019, was capitalized for up to $2.8 million, according to SEC filings.');
  assert.equal(classifyClaim(cap(seaWall, 2800000), page, seaWall).verdict, 'confirmed');
});

test("another show's figure is not confirmed for this show (the Celebrity Autobiography case)", () => {
  // The Sea Wall article's $2.3M came back as Celebrity Autobiography's budget.
  const page = pad('Sea Wall/A Life, which opened in 2019, cost producers $2.3 million to mount.');
  const r = classifyClaim(cap(celeb, 2300000), page, celeb);
  assert.notEqual(r.verdict, 'confirmed');
  assert.equal(r.verdict, 'wrong-context');
});

test('a subtitle-free title still matches (Beaches, A New Musical as "Beaches")', () => {
  const page = pad('Beaches, which opens in 2026, is capitalized at $14 million.');
  assert.equal(classifyClaim(cap(beaches, 14000000), page, beaches).verdict, 'confirmed');
});

test("Just in Time's $12.5M is not confirmed as Beaches'", () => {
  const page = pad(`Just in Time, which opened in 2026, was capitalized at $12.5 million and recouped. ${'Other paragraph. '.repeat(40)} Beaches opens in 2026.`);
  assert.notEqual(classifyClaim(cap(beaches, 12500000), page, beaches).verdict, 'confirmed');
  const outcome = { show: 'Beaches', field: 'outcome for investors', value: 'recouped', source_url: 'https://x.com/a', quote: '' };
  assert.notEqual(classifyClaim(outcome, page, beaches).verdict, 'confirmed');
});

test('outcome claims need matching recoupment language next to the title', () => {
  const lost = pad('Beaches, which opened in 2026, closed without recouping its investment.');
  const claim = (value) => ({ show: 'Beaches', field: 'outcome for investors', value, source_url: 'https://x.com/a', quote: '' });
  assert.equal(classifyClaim(claim('did not recoup'), lost, beaches).verdict, 'confirmed');
  assert.notEqual(classifyClaim(claim('recouped'), lost, beaches).verdict, 'confirmed');
});

test('paywall stubs, failed fetches and missing sources are never confirmed', () => {
  assert.equal(classifyClaim(cap(seaWall, 2800000), 'Subscribe to read', seaWall).verdict, 'unreadable');
  assert.equal(classifyClaim(cap(seaWall, 2800000), null, seaWall).verdict, 'unreadable');
  assert.equal(classifyClaim({ ...cap(seaWall, 2800000), source_url: null }, pad('x'), seaWall).verdict, 'no-source');
  assert.equal(classifyClaim(cap(seaWall, 2800000), pad('x'), null).verdict, 'unmatched-show');
});

test('a figure absent from the page is not-on-page', () => {
  assert.equal(classifyClaim(cap(seaWall, 9000000), pad('Sea Wall/A Life opened in 2019.'), seaWall).verdict, 'not-on-page');
});

test('quoteOnPage accepts a re-punctuated quote and rejects an invented one', () => {
  const text = 'The production, which cost $2.8 million, announced recoupment at the end of its nine-week run.';
  assert.equal(quoteOnPage('which cost $2.8 million announced recoupment at the end of its nine week run', text), true);
  assert.equal(quoteOnPage('The production lost its entire investment after a short run on Broadway', text), false);
});

test('an earlier production\'s recoupment is wrong-production, and "lost the Tony" is not a loss', () => {
  const revival = { title: 'Example', openingDate: '2025-04-01' };
  const old = { show: 'Example', field: 'outcome for investors', value: 'recouped 2013-02', source_url: 'https://broadwaynews.com/a', quote: '' };
  assert.equal(classifyClaim(old, pad('Example, the 2012 production, recouped its investment in 2013.'), revival).verdict, 'wrong-production');
  const loss = { show: 'Example', field: 'outcome for investors', value: 'did not recoup', source_url: 'https://broadwaynews.com/a', quote: '' };
  assert.notEqual(classifyClaim(loss, pad('Example, which opened in 2025, lost the Tony for best musical.'), revival).verdict, 'confirmed');
  assert.equal(classifyClaim(loss, pad('Example, which opened in 2025, lost its entire investment.'), revival).verdict, 'confirmed');
});

test('trusted host mirrors the apply path: SEC and trade hosts yes, blogs no', () => {
  assert.equal(isTrustedHost('https://www.sec.gov/Archives/edgar/data/1/x.xml'), true);
  assert.equal(isTrustedHost('https://variety.com/x'), true);
  assert.equal(isTrustedHost('https://broadwaynews.com/x'), false);
  assert.equal(isTrustedHost('https://someblog.example.com/x'), false);
  assert.equal(isTrustedHost('http://broadwaynews.com/x'), false);
});

test('loose field names and hedged values are normalized before checking', () => {
  const { normalizeClaim, parseMoney } = require('../../scripts/lib/deep-research-claim-check');
  assert.equal(parseMoney('up to 18000000'), 18000000);
  assert.equal(parseMoney('nearly $4.75 million'), 4750000);
  assert.equal(parseMoney('12000000-15000000'), null);
  assert.equal(parseMoney('>500000'), null);
  assert.equal(parseMoney('just under 600000'), null);
  const c = normalizeClaim({ show: 'X', field: 'weekly_running_cost', value: 'about 625000', source_url: ['https://a.com/x', 'https://b.com/y'] });
  assert.deepEqual([c.field, c.value, c.source_url], ['weekly running cost', 625000, 'https://a.com/x']);
  assert.equal(normalizeClaim({ field: 'outcome', value: 'did not recoup' }).field, 'outcome for investors');
  assert.equal(normalizeClaim({ field: 'sec_offering_amount', value: 7000000 }).field, 'capitalization');
  const page = pad('Sea Wall/A Life, which opened in 2019, was capitalized at $2.8 million.');
  assert.equal(classifyClaim({ ...cap(seaWall, 'up to 2800000') }, page, seaWall).verdict, 'confirmed');
  assert.equal(classifyClaim({ ...cap(seaWall, '2000000-3000000') }, page, seaWall).verdict, 'not-checkable');
});

test('a Form D figure is held for an issuer match, never confirmed on its own', () => {
  const blueberries = { title: 'Here There Are Blueberries', openingDate: '2026-04-01' };
  const form = `<html><body>Name of Issuer Blueberries Broadway Ltd Liability Co Jurisdiction of Incorporation NEW YORK Year 2026. The maximum capitalization is $7,000,000. The minimum capitalization is $5,000,000.</body></html>`;
  const claim = { show: blueberries.title, field: 'sec_offering_amount', value: 7000000, source_url: 'https://www.sec.gov/Archives/edgar/data/1/x.xml', quote: '' };
  // A figure only in the filing's free-text clarification is not its offering amount: no link page can rescue it.
  assert.equal(classifyClaim(claim, form, blueberries).verdict, 'wrong-context');
  // The filing's own offering amount by a code-named company is held until a cited page links the company (BRO-9171).
  const coded = form.replace('Blueberries Broadway Ltd Liability Co', 'Sweet Fruit Ltd Liability Co')
    .replace('Year 2026.', 'CIK (Filer ID Number) 0002000001 Total Offering Amount $ 7,000,000 USD Total Amount Sold $ 0 USD Name of Signer Title Date Sweet Fruit 2025-11-02');
  const r = classifyClaim(claim, coded, blueberries);
  assert.equal(r.verdict, 'sec-issuer');
  assert.equal(r.issuer, 'Sweet Fruit Ltd Liability Co');
});

test('outcome titles match whole words with the same folding as the title forms', () => {
  const rent = { title: 'Rent', openingDate: '1996-04-29' };
  const outcome = (show, value) => ({ show: show.title, field: 'outcome for investors', value, source_url: 'https://variety.com/a', quote: '' });
  // "Rent" inside "current" is not the show.
  assert.notEqual(classifyClaim(outcome(rent, 'recouped'), pad('The current production has recouped its investment.'), rent).verdict, 'confirmed');
  const tommy = { title: "The Who's Tommy", openingDate: '2024-03-28' };
  assert.equal(classifyClaim(outcome(tommy, 'did not recoup'), pad('The Who’s Tommy, which opened in 2024, closed without recouping.'), tommy).verdict, 'confirmed');
  const juliet = { title: '& Juliet', openingDate: '2022-11-17' };
  assert.equal(classifyClaim(outcome(juliet, 'did not recoup'), pad('& Juliet, which opened in 2022, closed without recouping its investment.'), juliet).verdict, 'confirmed');
});

test('a running show that has not yet recouped is not a loss, and "Recouped (noted ...)" is not a loss claim', () => {
  const { claimsLoss } = require('../../scripts/lib/deep-research-claim-check');
  const show = { title: 'Example', openingDate: '2025-04-01' };
  const loss = { show: 'Example', field: 'outcome for investors', value: 'did not recoup', source_url: 'https://variety.com/a', quote: '' };
  assert.notEqual(classifyClaim(loss, pad('Example, which opened in 2025, has not yet recouped.'), show).verdict, 'confirmed');
  assert.equal(claimsLoss('Recouped (noted by Variety)'), false);
  assert.equal(claimsLoss('did not recoup'), true);
  assert.equal(claimsLoss("didn't recoup"), true);
});

test("another show's loss two sentences on is not this show's (the Variety CATS / Sunset Blvd. case)", () => {
  const cats = { title: 'CATS: The Jellicle Ball', openingDate: '2026-04-07' };
  const loss = { show: cats.title, field: 'outcome for investors', value: 'did not recoup', source_url: 'https://variety.com/a', quote: '' };
  const page = pad('Sales fell after “The Jellicle Ball” lost the best revival Tony to “Ragtime.” Lloyd Webber’s “Sunset Blvd.” was remounted in 2024 and won a Tony. However, the show failed to recoup its investment.');
  assert.notEqual(classifyClaim(loss, page, cats).verdict, 'confirmed');
  // The sentence right after the title still counts.
  assert.equal(classifyClaim(loss, pad('CATS: The Jellicle Ball, which opened in 2026, will close on Aug. 8. The show did not recoup its investment.'), cats).verdict, 'confirmed');
});

test('the live record is found by slug, as commercial.json is keyed', () => {
  const { recordFor, recordStatus } = require('../../scripts/verify-deep-research-claims.js');
  const commercial = { 'stranger-things': { capitalization: 29000000 }, 'old-id-2001': { capitalization: 1 } };
  assert.equal(recordFor(commercial, { id: 'stranger-things-2024', slug: 'stranger-things' }).capitalization, 29000000);
  assert.equal(recordFor(commercial, { id: 'old-id-2001', slug: 'old-id' }).capitalization, 1);
  assert.equal(recordFor(commercial, { id: 'x-2020', slug: 'x' }), null);
  assert.equal(recordStatus({ field: 'capitalization', value: 29000000 }, recordFor(commercial, { id: 'stranger-things-2024', slug: 'stranger-things' })), 'same');
});

test('a next sentence about another show, a separate list item or a far-off phrase does not confirm a loss', () => {
  const cats = { title: 'CATS: The Jellicle Ball', openingDate: '2026-04-07' };
  const loss = { show: cats.title, field: 'outcome for investors', value: 'did not recoup', source_url: 'https://variety.com/a', quote: '' };
  // The next sentence names another show instead of referring back.
  assert.notEqual(classifyClaim(loss, pad('CATS: The Jellicle Ball, which opened in 2026, closes Aug. 8. Sunset Blvd. never recouped its investment.'), cats).verdict, 'confirmed');
  // List items without full stops are separate sentences.
  assert.notEqual(classifyClaim(loss, pad('</p><ul><li>CATS: The Jellicle Ball opened in 2026</li><li>Hell’s Kitchen did not recoup</li></ul><p>'), cats).verdict, 'confirmed');
  // One long unpunctuated block: the loss phrase is far from the title.
  assert.notEqual(classifyClaim(loss, pad(`CATS: The Jellicle Ball opened in 2026 ${'and the season went on '.repeat(20)} another show did not recoup`), cats).verdict, 'confirmed');
  // "It" refers back.
  assert.equal(classifyClaim(loss, pad('CATS: The Jellicle Ball, which opened in 2026, closes Aug. 8. It did not recoup its investment.'), cats).verdict, 'confirmed');
});

test('another show in the same sentence, or a hedged recoupment, is not confirmed', () => {
  const cats = { title: 'CATS: The Jellicle Ball', openingDate: '2026-04-07' };
  const claim = (value) => ({ show: cats.title, field: 'outcome for investors', value, source_url: 'https://variety.com/a', quote: '' });
  assert.notEqual(classifyClaim(claim('did not recoup'), pad('CATS: The Jellicle Ball, which opened in 2026, closes Sunday, while Sunset Blvd. failed to recoup.'), cats).verdict, 'confirmed');
  assert.notEqual(classifyClaim(claim('did not recoup'), pad('CATS: The Jellicle Ball opened in 2026; Sunset Blvd. failed to recoup.'), cats).verdict, 'confirmed');
  for (const text of [
    'CATS: The Jellicle Ball, which opened in 2026, has not yet recouped.',
    'CATS: The Jellicle Ball, which opened in 2026, is expected to recoup by spring.',
    'CATS: The Jellicle Ball, which opened in 2026, sold well, unlike Hamilton, which recouped in 2016.',
  ]) assert.notEqual(classifyClaim(claim('recouped'), pad(text), cats).verdict, 'confirmed', text);
  const ok = classifyClaim(claim('recouped'), pad('CATS: The Jellicle Ball, which opened in 2026, recouped its investment in September.'), cats);
  assert.equal(ok.verdict, 'confirmed');
  assert.match(ok.quote, /recouped its investment/);
});

test('a year in brackets picks that production, and a year no production has matches nothing (the Proof 2000 case)', () => {
  const { showForClaim } = require('../../scripts/verify-deep-research-claims.js');
  const shows = [
    { id: 'proof-2026', slug: 'proof', title: 'Proof', openingDate: '2026-04-16', status: 'closed' },
    { id: 'proof-2000', slug: 'proof-2000', title: 'Proof', openingDate: '2000-10-24', status: 'closed' },
    { id: '1984-2017', slug: '1984', title: '1984', openingDate: '2017-06-22', status: 'closed' },
  ];
  assert.equal(showForClaim('Proof (2000 Broadway production)', shows).slug, 'proof-2000');
  assert.equal(showForClaim('Proof', shows).slug, 'proof');
  assert.equal(showForClaim('Proof (1991 production)', shows), null);
  assert.equal(showForClaim('1984', shows).slug, '1984');
});

// BRO-10004: the report's wording and the cited page must each support
// a result. An announcement can be missing even when investors were paid.
const revival = { title: 'Ragtime', openingDate: '2025-10-16', category: 'broadway' };
const report = value => ({ show: revival.title, field: 'outcome for investors', value, source_url: 'https://variety.com/article' });
const check = (value, phrase, extra) => classifyClaim({ ...report(value), ...extra }, pad('Ragtime ' + phrase), revival);
const inconclusive = [
  'has not announced recoupment on Broadway',
  'hasn’t publicly announced that it recouped',
  'never disclosed whether it recouped',
  'did not report recoupment',
  'has not yet recouped',
  'is losing money this week',
  'lost money last week',
  'did not recoup its costs this week',
  'has not disclosed whether the show failed to recoup',
  'might have lost its original investment',
  'may have recouped',
  'has recouped half its original investment',
  'has recouped only part of its investment',
  'recouped less than 100 percent',
  'has recouped most of its initial investment',
  'was almost fully recouped',
  'has recouped two thirds of the investment',
  'has recouped only $4 million of its $10 million capitalization',
  'recouped $6.4m out of $10m',
  'has recouped in London',
  'is expected to recoup',
  'could have recouped',
  'has recouped 45% so far',
  'is 99.5% recouped',
  'is 99 point 5 percent recouped',
  'recouped only 50 percent',
  'has recouped nearly 100%',
  'has partially recouped its investment',
  'has recouped on tour',
  'did not recoup on tour',
  'lost its investment in London',
  'recouped through licensing',
];

test('silence, progress and other markets do not confirm either outcome', () => {
  for (const phrase of inconclusive) {
    for (const claim of ['did not recoup', 'recouped']) {
      assert.notEqual(check(claim, phrase + '.').verdict, 'confirmed', claim + ' / ' + phrase);
    }
  }
});

test('ambiguous report values carry no binary comparison, even next to a clear article', () => {
  const { recordStatus } = require('../../scripts/verify-deep-research-claims');
  for (const value of [...inconclusive, 'NOT FOUND (Broadway), Recouped (Tour)', 'recouped or did not recoup']) {
    const row = report(value);
    assert.equal(check(value, 'recouped.').verdict, 'not-checkable', value);
    for (const recouped of [true, false, null]) assert.equal(recordStatus(row, { recouped }), 'n/a', value);
  }
});

test('both sides retain direct statements, full percentages, dates and later tour prospects', () => {
  const { recordStatus } = require('../../scripts/verify-deep-research-claims');
  for (const [ok, cases] of [
    [true, ['announced recoupment', 'recouped in 100 performances', 'recouped 100% of its investment',
      'recouped in March 2026', 'recouped on Broadway, and will tour next year',
      'announced in May that it had recouped', 'recouped in under 100 performances',
      'recouped less than a year after opening', 'recouped in almost exactly 12 months',
      'recouped 100.0% of its investment', 'recouped on Broadway and will open in London']],
    [false, ['did not recoup', 'didn’t recoup', 'failed to recoup', 'never recouped',
      'closed without recouping', 'lost its original investment', 'closed at a total loss',
      'did not fully recoup', 'failed to fully recoup its investment', 'did not recoup all of its investment']],
  ]) {
    for (const value of cases) {
      assert.equal(check(value, value + '.').verdict, 'confirmed', value);
      assert.equal(recordStatus(report(value), { recouped: ok }), 'same', value);
      assert.match(recordStatus(report(value), { recouped: !ok }), /^differs/, value);
    }
  }
});

test('a loss needs the correct production, like a successful recoupment', () => {
  assert.equal(check('did not recoup', 'did not recoup on Broadway, and will tour next year.',
    { source_date: '2026-04-08' }).verdict, 'confirmed');
  for (const extra of [{ source_date: '2009-11-20' }, { source_url: 'https://variety.com/ragtime-national-tour' }]) {
    assert.equal(check('did not recoup', 'did not recoup.', extra).verdict, 'wrong-production');
  }
  assert.equal(check('recouped', 'had not announced recoupment. The production later recouped.').verdict, 'confirmed');
  assert.notEqual(check('did not recoup', 'has not announced recoupment, while Paper Moon closed at a loss.').verdict, 'confirmed');
});

test('a publisher name is not a Broadway production marker', () => {
  const row = { ...report('did not recoup'), source_url: 'https://broadwaynews.com/ragtime-national-tour' };
  for (const label of ['Ragtime | Broadway News', 'Broadway News – Ragtime', 'Broadway News |',
    'Ragtime &mdash; Broadway  News', 'Broadway News &ndash; Ragtime']) {
    const page = pad('Ragtime did not recoup.').replace('Broadway news', label);
    assert.equal(classifyClaim(row, page, revival).verdict, 'wrong-production', label);
  }
});

test('do not borrow a later tour result or resolve contradictory reports by word order', () => {
  const { recordStatus } = require('../../scripts/verify-deep-research-claims');
  for (const [broadway, later] of [['did not recoup', 'recouped'], ['recouped', 'did not recoup']]) {
    const page = broadway + ' on Broadway; its tour later ' + later + '.';
    assert.equal(check(broadway, page).verdict, 'confirmed');
    assert.notEqual(check(later, page).verdict, 'confirmed');
  }
  for (const mixed of ['did not recoup; later, it announced recoupment',
    'recouped and then failed to recoup', 'did not recoup. It subsequently announced recoupment']) {
    for (const value of ['did not recoup', 'recouped']) {
      assert.notEqual(check(value, mixed + '.').verdict, 'confirmed', mixed);
    }
    assert.equal(recordStatus(report(mixed), { recouped: true }), 'n/a');
  }
  for (const phrase of ['did not recoup, but investors received distributions',
    'lost its investment; most investors expected a recovery']) {
    assert.equal(check('did not recoup', phrase + '.').verdict, 'confirmed');
  }
});
