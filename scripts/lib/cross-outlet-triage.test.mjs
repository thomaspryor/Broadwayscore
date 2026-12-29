// BRO-7391 CLASS-GUARD (cross-outlet attribution drift; cards BRO-6860, BRO-6976,
// BRO-7038, BRO-8038). Pure fixtures shaped like the real cases, so the guard runs
// in test.yml's blocking lib batch without the private corpus.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isTriagedOut, hasApprovedCriticName } = require('./cross-outlet-triage.js');
const { buildEvidencedDefaultHomes } = require('./default-critic-home.js');
const { approvedFixBinding } = require('./approved-fix-flag.js');

const noExclusion = () => null;

test('BRO-8038 wicked shape: an approved criticName plan counts as verified triage', () => {
  const d = { criticName: 'Peter Filichia', outletId: 'theatermania', url: 'https://x/a', fullText: 'body',
    approvedFixes: [{ fixId: 'fc2f07f3', field: 'criticName', newValue: 'Peter Filichia' }] };
  assert.equal(hasApprovedCriticName(d), true);
  assert.equal(isTriagedOut(d, noExclusion), true);
});

test('an approved plan for a DIFFERENT criticName (byline rewritten since) is not evidence', () => {
  const d = { criticName: 'Someone Else', approvedFixes: [{ field: 'criticName', newValue: 'Peter Filichia' }] };
  assert.equal(isTriagedOut(d, noExclusion), false);
});

test('a bound approved plan stops counting once the judged article changes', () => {
  const judged = { criticName: 'Peter Filichia', url: 'https://x/a', fullText: 'original body' };
  const fix = { field: 'criticName', newValue: 'Peter Filichia', boundTo: approvedFixBinding(judged) };
  assert.equal(hasApprovedCriticName({ ...judged, approvedFixes: [fix] }), true);
  assert.equal(hasApprovedCriticName({ ...judged, fullText: 'a different article', approvedFixes: [fix] }), false);
});

test('non-criticName approved fixes are not attribution evidence', () => {
  const d = { criticName: 'Ann', approvedFixes: [{ field: 'wrongShow', newValue: true }] };
  assert.equal(isTriagedOut(d, noExclusion), false);
});

const reg = {
  _aliasIndex: { 'herald-alias': 'boston-herald' },
  outlets: {
    'boston-herald': { defaultCritic: 'Marilyn Stasio' }, // BRO-8038: she publishes at Variety, never here
    'news-tribune': { defaultCritic: 'Mark Kennedy' },   // BRO-7038: he is AP
    operawire: { defaultCritic: 'David Salazar' },        // evidenced home (Carmen case stays caught)
    variety: {},
  },
};
const reviews = [
  { outletId: 'variety', criticName: 'Marilyn Stasio' },
  { outletId: 'chicagotribune', criticName: 'Marilyn Stasio' },
  { outletId: 'ap', criticName: 'Mark Kennedy' },
  { outletId: 'operawire', criticName: 'David Salazar' },
  { outletId: 'parterre-box', criticName: 'David Salazar' },
];

test('homeless registry defaults are not homes (BRO-7038 + BRO-8038 shapes mint no suspect)', () => {
  const homes = buildEvidencedDefaultHomes(reg, reviews);
  assert.equal(homes.has('Marilyn Stasio'), false);
  assert.equal(homes.has('Mark Kennedy'), false);
  assert.deepStrictEqual(homes.get('David Salazar'), ['operawire']);
});

test('a home reached through a registry alias counts as evidence', () => {
  const homes = buildEvidencedDefaultHomes(reg, [...reviews, { outletId: 'herald-alias', criticName: 'Marilyn Stasio' }]);
  assert.deepStrictEqual(homes.get('Marilyn Stasio'), ['boston-herald']);
});

test('refuses an empty corpus instead of silently dropping every home', () => {
  assert.throws(() => buildEvidencedDefaultHomes(reg, []), /non-empty reviews/);
});

test('BRO-9811: a roundup page excluded from scoring is not an attribution suspect', () => {
  const d = { criticName: 'Jonathan Mandell', outletId: 'broadwayworld', isRoundupArticle: true, fullText: 'roundup body' };
  assert.equal(isTriagedOut(d, () => 'isRoundupArticle'), true);
  // a roundup flag that was cleared (explainExclusion null) is scored, so it is still audited
  assert.equal(isTriagedOut(d, () => null), false);
});

// A settled page keeps proving its byline (bandstand-2017 artsfuse--iris-fanger, BRO-10098).
{
  const { setAsidePageConfirmsByline } = require('./cross-outlet-triage.js');
  const { textHash } = require('./junk-page-settlement.js');
  const registry = { outlets: {
    artsfuse: { displayName: 'The Arts Fuse', domain: 'artsfuse.org' },
    'edge-boston': { displayName: 'EDGE Boston', domain: 'edgemedianetwork.com', defaultCritic: 'Iris Fanger' },
  } };
  const page = 'Theater Review: New York stage round-up.\nBy Iris Fanger\nA trip to New York City in late April.';
  const settledWith = (text, extra = {}) => ({ criticName: 'Iris Fanger', outletId: 'artsfuse', source: 'show-score',
    url: 'http://artsfuse.org/158886/round-up/', fullText: null, wrongFullText: text,
    junkPageSetAside: { by: 'junk-page-settler', textHash: textHash(text) }, ...extra });
  const confirms = (d) => setAsidePageConfirmsByline(d, registry);

  test('a set-aside page on the outlet site that opens with the byline confirms the pairing', () => {
    assert.equal(confirms(settledWith(page)), true);
  });
  test('a set-aside page without that byline confirms nothing', () => {
    assert.equal(confirms(settledWith(page, { criticName: 'Diandra Rivera' })), false);
    assert.equal(confirms(settledWith(page, { criticName: null })), false);
  });
  test('a name deep in a teaser list, or only mentioned near the top, is not the byline', () => {
    const filler = 'word '.repeat(200);
    assert.equal(confirms(settledWith(`Home. ${filler} Bandstand, reviewed by Iris Fanger`)), false);
    assert.equal(confirms(settledWith(`Home. ${filler} \u2014 Iris Fanger`)), false);
    assert.equal(confirms(settledWith('Latest: Bandstand, reviewed by Iris Fanger')), false);
    assert.equal(confirms(settledWith('By Someone Else. As Iris Fanger has written, the show drags.')), false);
  });
  test('a page on another outlet site is not proof, it is the misattribution this audit looks for', () => {
    assert.equal(confirms(settledWith(page, { url: 'https://boston.edgemedianetwork.com/x' })), false);
  });
  test('text from another page is not proof: swapped url, other text, or never set aside', () => {
    assert.equal(confirms(settledWith(page, { junkUrl: 'https://elsewhere.com/x' })), false);
    assert.equal(confirms({ ...settledWith(page), wrongFullText: 'By Iris Fanger. Another page entirely.' }), false);
    assert.equal(confirms(settledWith(page, { junkPageSetAside: undefined })), false);
  });

  test('the audit command drops the proven row and still reports the unproven one', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-outlet-'));
    try {
      const write = (rel, doc) => {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), JSON.stringify(doc));
      };
      write('data/outlet-registry.json', registry);
      write('data/shows.json', { shows: [] });
      write('data/reviews.json', { reviews: [{ showId: 'x', outletId: 'edge-boston', criticName: 'Iris Fanger' }] });
      write('data/review-texts/proven-2017/artsfuse--iris-fanger.json', settledWith(page));
      write('data/review-texts/unproven-2017/artsfuse--iris-fanger.json', settledWith('A page with no byline at all.'));
      const run = spawnSync(process.execPath, [fileURLToPath(new URL('../audit-cross-outlet-attributions.js', import.meta.url)), '--json'],
        { cwd: root, encoding: 'utf8' });
      assert.deepEqual(JSON.parse(run.stdout).suspects.map((s) => s.file), ['unproven-2017/artsfuse--iris-fanger.json'], run.stderr);
      assert.equal(run.status, 1);
      // BRO-9811: one live review of another show at the same outlet vouches for a file that is not published yet.
      write('data/reviews.json', { reviews: [{ showId: 'x', outletId: 'edge-boston', criticName: 'Iris Fanger' }, { showId: 'y', outletId: 'artsfuse', criticName: 'Iris Fanger' }] });
      const vouched = spawnSync(process.execPath, [fileURLToPath(new URL('../audit-cross-outlet-attributions.js', import.meta.url)), '--json'],
        { cwd: root, encoding: 'utf8' });
      assert.equal(JSON.parse(vouched.stdout).count, 0, vouched.stderr);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('BRO-9811: a review waiting for a score is vouched for by the critic\'s one other review at that outlet', () => {
  const { buildRepeatAppearances } = require('./cross-outlet-triage.js');
  const row = (showId, outletId, criticName = 'Diandra Rivera') => ({ showId, outletId, criticName });
  const canon = (id) => (id === 'new-york-theatre-guide' ? 'nytg' : id);
  const writes = (rows, showId) => buildRepeatAppearances(rows, canon)('nytg', 'Diandra Rivera', showId);
  // The judged file is not published yet; the one row is another show.
  assert.equal(writes([row('smart-people', 'new-york-theatre-guide')], 'these-paper-bullets'), true);
  // The one row IS the judged file: no evidence (Carmen, parterre-box--david-salazar).
  assert.equal(writes([row('these-paper-bullets', 'nytg')], 'these-paper-bullets'), false);
  assert.equal(writes([row('these-paper-bullets', 'nytg'), row('smart-people', 'nytg')], 'these-paper-bullets'), true);
  // Two rows for the judged show (an outlet alias not yet folded) are still only that show.
  assert.equal(writes([row('these-paper-bullets', 'nytg'), row('these-paper-bullets', 'new-york-theatre-guide')], 'these-paper-bullets'), false);
  // Reviews at another outlet, or by another critic, prove nothing.
  assert.equal(writes([row('smart-people', 'diandra-reviews-it-all'), row('smart-people', 'nytg', 'Someone Else')], 'these-paper-bullets'), false);
});

test('BRO-10147: a byline the enricher read off the outlet\'s own page confirms the pairing, off-site or unread does not', () => {
  const { enrichedPageConfirmsByline } = require('./cross-outlet-triage.js');
  const registry = { outlets: { newsday: { displayName: 'Newsday', domain: 'newsday.com' } } };
  const d = { criticName: 'Pat Example', outletId: 'newsday', url: 'https://www.newsday.com/entertainment/theater/x', criticEnrichedFrom: 'page-byline:http-fetch' };
  assert.equal(enrichedPageConfirmsByline(d, registry), true);
  assert.equal(enrichedPageConfirmsByline({ ...d, url: 'https://www.nydailynews.com/x' }, registry), false);
  assert.equal(enrichedPageConfirmsByline({ ...d, criticEnrichedFrom: 'show-score' }, registry), false);
  assert.equal(enrichedPageConfirmsByline({ ...d, criticEnrichedFrom: undefined }, registry), false);
});
