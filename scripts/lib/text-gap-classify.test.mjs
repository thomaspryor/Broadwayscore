// classifyTextGap: one fixture per class (zero-gap plan section 1), plus the
// recency rule. Requires the real functions; no logic is copied here.
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([])); // BRO-9446: validateTerminal looks shows up by id; never the live file
const { classifyTextGap, recencyOf, GAP_CLASSES, CLOSED_CLASSES } = require('./text-gap-classify.js');
const { NON_EVIDENCE_REASONS } = require('./failed-fetch-policy.js');

const NOW = Date.parse('2026-11-08T00:00:00Z');
const BODY = 'The company sings well and the second act moves quickly, though the book sags in places and the staging never quite earns its final image. '.repeat(14).trim();

const base = (over = {}) => ({
  showId: 'x-2026', outletId: 'example', criticName: 'A Critic', url: 'https://example.com/a',
  contentTier: 'truncated', contentTierReason: 'Missing proper ending or other signals',
  fullText: BODY, fetchMethod: 'scrapingbee', textFetchedAt: '2026-10-01T00:00:00Z', ...over,
});
const ff = (failureReason, over = {}) => ({ reviewId: 'x-2026/example--a-critic.json', failureReason, failureCount: 3, ...over });
const classify = (review, entry = null, ctx = {}) => classifyTextGap(review, entry, { nowMs: NOW, ...ctx });

const seen = new Set();
function expectClass(result, gapClass, subclass) {
  seen.add(result.gapClass);
  assert.equal(result.gapClass, gapClass, JSON.stringify(result));
  if (subclass !== undefined) assert.equal(result.subclass, subclass);
}

test('EXCLUDED: duplicate, live wrongShow, wrongProduction, roundup, non-review (canonical rule names, BRO-9329)', () => {
  for (const [field, sub] of [['duplicateOf', 'duplicateOf'], ['wrongShow', 'wrongShow'], ['wrongProduction', 'wrongProduction'], ['isRoundupArticle', 'isRoundupArticle'], ['isNonReview', 'nonReview']]) {
    const r = classify(base({ [field]: field === 'duplicateOf' ? 'other.json' : true }));
    expectClass(r, 'EXCLUDED', sub);
    assert.equal(r.open, false);
    assert.equal(r.exclusionRule, sub);
  }
});

// BRO-9329: every rule name review-guards' explainExclusion can return, read from its source so a new
// rule is covered the day it lands. Early gates + body-stub reasons are returned through helpers.
function canonicalRuleNames() {
  const fs = require('fs');
  const src = fs.readFileSync(require.resolve('./review-guards.js'), 'utf8');
  const body = src.slice(src.indexOf('function explainExclusion('), src.indexOf('function isIncludableForRebuild('));
  const names = new Set([...body.matchAll(/return '([A-Za-z][\w-]*)'/g)].map((m) => m[1]));
  const early = src.slice(src.indexOf('function decideEarlyFileExclusion('), src.indexOf('function explainShowLevelExclusion('));
  for (const m of early.matchAll(/'skipped\w+', '(\w+)'/g)) names.add(m[1]);
  const stub = src.slice(src.indexOf('function getBodyStubExclusionReason('), src.indexOf('function isRegistrationWallStubExclusion('));
  for (const m of stub.matchAll(/'(errorPage|registrationWallStub)'/g)) names.add(m[1]);
  names.delete('no-data');
  return names;
}

test('parity: every explainExclusion rule is EXCLUDED unless it is on the text-dependent allow-list (BRO-9329)', () => {
  const rg = require('./review-guards.js');
  const { TEXT_DEPENDENT_EXCLUSIONS } = require('./text-gap-classify.js');
  const names = canonicalRuleNames();
  assert.ok(names.size >= 40, `expected the full rule chain, read ${names.size}: ${[...names]}`);
  // the allow-list names only real rules (a renamed rule must not silently stop matching)
  for (const k of Object.keys(TEXT_DEPENDENT_EXCLUSIONS)) assert.ok(names.has(k), `allow-list rule ${k} is not an explainExclusion rule`);
  const real = rg.explainExclusion;
  try {
    for (const rule of names) {
      rg.explainExclusion = () => rule;
      const kind = TEXT_DEPENDENT_EXCLUSIONS[rule] && TEXT_DEPENDENT_EXCLUSIONS[rule].kind;
      if (kind === 'rejection') {
        assert.equal(classify(base({ rejectionReason: 'garbage_text' })).open, true, `${rule}+garbage_text stays open`);
        expectClass(classify(base({ rejectionReason: 'not_a_review' })), 'EXCLUDED', rule);
      } else if (kind === 'text') {
        const r = classify(base());
        assert.equal(r.open, true, `${rule} is text-dependent: stays open`);
        assert.equal(r.exclusionRule, rule);
      } else {
        expectClass(classify(base()), 'EXCLUDED', rule);
      }
    }
  } finally { rg.explainExclusion = real; }
});

test('a text-dependent early rule does not hide a later semantic one (lift and re-ask, BRO-9329)', () => {
  // unverifiableWebSearchRow is an early gate: a legacy web-search row that is ALSO a not_a_review verdict closes
  const legacy = { source: 'web-search', fullText: '', contentTier: 'excerpt', bwwExcerpt: 'A fine evening.' };
  const both = classify(base({ ...legacy, rejectionReason: 'not_a_review', rejectedAt: '2026-01-01T00:00:00Z' }));
  expectClass(both, 'EXCLUDED', 'rejectionReason');
  const dup = classify(base({ ...legacy, isRoundupArticle: true }));
  assert.equal(dup.gapClass, 'EXCLUDED');
  // alone it stays open, and reports its own rule
  const alone = classify(base(legacy));
  assert.equal(alone.open, true);
  assert.equal(alone.exclusionRule, 'unverifiableWebSearchRow');
  // every lift removes its own rule's trigger, so the loop always advances
  const rg = require('./review-guards.js');
  const { TEXT_DEPENDENT_EXCLUSIONS } = require('./text-gap-classify.js');
  assert.notEqual(rg.explainExclusion(TEXT_DEPENDENT_EXCLUSIONS.unverifiableWebSearchRow.lift(base(legacy)), null), 'unverifiableWebSearchRow');
  assert.notEqual(rg.explainExclusion(TEXT_DEPENDENT_EXCLUSIONS.fabricatedEntry.lift(base({ fabricatedEntry: true })), null), 'fabricatedEntry');
  assert.notEqual(rg.explainExclusion(TEXT_DEPENDENT_EXCLUSIONS.rejectionReason.lift(base({ rejectionReason: 'garbage_text' })), null), 'rejectionReason');
  assert.notEqual(rg.explainExclusion(TEXT_DEPENDENT_EXCLUSIONS.scoreStatusToBeCalculated.lift(base({ scoreStatus: 'TO_BE_CALCULATED', fullText: '' })), null), 'scoreStatusToBeCalculated');
});

test('real rule chain: wrongAttribution and a not_a_review verdict close the row; garbage_text and no text keep it open', () => {
  expectClass(classify(base({ wrongAttribution: true })), 'EXCLUDED', 'wrongAttribution');
  expectClass(classify(base({ rejectionReason: 'not_a_review', rejectedAt: '2026-01-01T00:00:00Z', textFetchedAt: '2025-12-01T00:00:00Z' })), 'EXCLUDED', 'rejectionReason');
  const garbage = classify(base({ rejectionReason: 'garbage_text' }));
  assert.equal(garbage.open, true);
  assert.equal(garbage.exclusionRule, 'rejectionReason');
  const bare = classify(base({ fullText: '', contentTier: 'stub', url: null }));
  assert.equal(bare.open, true);
  assert.equal(bare.exclusionRule, 'noTextOrScoreSignal');
  assert.equal(classify(base()).exclusionRule, null);
});

test('a human-cleared wrongProduction is not an exclusion (ship-check finding)', () => {
  for (const f of ['wrongProductionManualClear', 'wrongProductionOverride']) {
    const r = classify(base({ wrongProduction: true, [f]: true }));
    assert.notEqual(r.gapClass, 'EXCLUDED', f);
    assert.equal(r.open, true);
  }
  assert.notEqual(classify(base({ wrongProduction: true, humanReviewedWrongProduction: false })).gapClass, 'EXCLUDED');
  expectClass(classify(base({ wrongProduction: true })), 'EXCLUDED', 'wrongProduction');
});

test('COMPLETE with a leftover failed-fetches row is closed but flagged', () => {
  const r = classify(base({ contentTier: 'complete' }), ff('url_content_mismatch'));
  assert.equal(r.gapClass, 'COMPLETE');
  assert.equal(r.subclass, 'with_failed_fetch_row');
  assert.equal(r.open, false);
});

test('COMPLETE is not a gap', () => {
  const r = classify(base({ contentTier: 'complete' }));
  expectClass(r, 'COMPLETE');
  assert.equal(r.open, false);
});

test('TERMINAL needs a record that gap-terminal.validateTerminal accepts (Stage 4)', () => {
  const { buildTerminalRecord } = require('./gap-terminal.js');
  const rec = buildTerminalRecord({ review: base(), reason: 'URL_DEAD_NO_ARCHIVE', decidedBy: 'owner', approvedBy: 'owner: approve all', evidence: ['run1:a1'], nowIso: '2026-11-01T00:00:00Z' });
  const settled = { show: { status: 'closed', openingDate: '2012-03-01', closingDate: '2012-09-01' } };
  expectClass(classify(base({ textUnrecoverable: rec }), null, settled), 'TERMINAL', 'URL_DEAD_NO_ARCHIVE');
  // BRO-9446: unknown dates, an old show still running, and a show closed under 90 days are never terminal
  assert.notEqual(classify(base({ textUnrecoverable: rec })).gapClass, 'TERMINAL', 'no show / unknown dates');
  assert.notEqual(classify(base({ textUnrecoverable: rec }), null, { show: { status: 'open', openingDate: '2012-03-01' } }).gapClass, 'TERMINAL', 'running since 2012');
  const r = classify(base({ textUnrecoverable: rec }), null, { show: { status: 'open', openingDate: '2012-03-01' } });
  assert.equal(r.recency, 'historic', 'recency still means age'); assert.equal(r.runPhase, 'running');
  // the pre-Stage-4 shape and an unapproved owner reason are not terminal
  assert.notEqual(classify(base({ textUnrecoverable: { reason: 'ARTICLE_GONE', decidedAt: '2026-11-01', evidence: ['run1:a1'] } }), null, settled).gapClass, 'TERMINAL');
  assert.notEqual(classify(base({ textUnrecoverable: { ...rec, approvedBy: undefined } }), null, settled).gapClass, 'TERMINAL');
  // a recent show is never terminal
  assert.notEqual(classify(base({ textUnrecoverable: rec }), null, { show: { openingDate: '2026-03-01' } }).gapClass, 'TERMINAL');
  assert.ok(CLOSED_CLASSES.includes('TERMINAL'));
});

test('FALSE_TRUNCATION_SUSPECT: Guardian listing trailer on a whole review', () => {
  const r = classify(base({
    outletId: 'guardian', truncationSignals: ['no_ending_punctuation'],
    fullText: BODY + ' • At the Almeida, London, until 7 June',
  }));
  expectClass(r, 'FALSE_TRUNCATION_SUSPECT');
  assert.equal(r.open, true);
});

test('FALSE_TRUNCATION_SUSPECT is not claimed for a mid-sentence cut before a trailer', () => {
  const r = classify(base({
    outletId: 'guardian', truncationSignals: ['no_ending_punctuation'],
    fullText: BODY.slice(0, -40) + ' • At the Almeida, London, until 7 June',
  }));
  expectClass(r, 'TRUNCATED_OTHER', 'truncated');
});

test('FALSE_TRUNCATION_SUSPECT is not claimed when a paywall signal is present', () => {
  const r = classify(base({
    outletId: 'guardian', truncationSignals: ['no_ending_punctuation', 'paywall_or_login_prompt'],
    fullText: BODY + ' • At the Almeida, London, until 7 June',
  }));
  assert.notEqual(r.gapClass, 'FALSE_TRUNCATION_SUSPECT');
});

test('SHORT_UNVERIFIED: tier reason "Short text"', () => {
  expectClass(classify(base({ contentTierReason: 'Short text (80 words)', fullText: 'Short capsule.' })), 'SHORT_UNVERIFIED');
});

test('PAYWALL_TRUNCATED: partial text on a known paywall domain', () => {
  expectClass(classify(base({ url: 'https://www.wsj.com/articles/x', outletId: 'wsj' })), 'PAYWALL_TRUNCATED', 'paywall');
});

test('TRUNCATED_OTHER: partial text, no paywall, no failed fetch', () => {
  expectClass(classify(base({ fullText: BODY.slice(0, -40) })), 'TRUNCATED_OTHER', 'truncated');
});

test('NO_URL with subclasses: defunct outlet, aggregator reference, bare', () => {
  const none = base({ url: null, fullText: '', contentTier: 'stub' });
  expectClass(classify(none, null, { outletInfo: { accessModel: 'defunct' } }), 'NO_URL', 'PRINT_OR_DEFUNCT');
  expectClass(classify({ ...none, bwwExcerpt: 'A line from the roundup.' }), 'NO_URL', 'AGG_REF');
  expectClass(classify(none), 'NO_URL', 'BARE');
});

test('URL_DEAD: failed fetch says 404', () => {
  expectClass(classify(base({ fullText: '', contentTier: 'stub' }), ff('url_dead_404')), 'URL_DEAD', 'url_dead_404');
});

// BRO-7171 weak-outlet audit: a 404/410 the outlet gave for the stored url
// (rediscover-review-urls Phase 2, or the engine's logged-in browser) routes
// to URL_DEAD, whatever the text tier says; with no url it stays NO_URL.
test('URL_DEAD: stored httpStatus 404/410 on the current url', () => {
  // Real shapes: washpost web-search row (182 chars, GARBAGE_PAGE before) and
  // a newyorker excerpt row (PAYWALL_TRUNCATED before).
  expectClass(classify(base({ httpStatus: 404, fullText: 'x'.repeat(182) }), ff('garbage_content')), 'URL_DEAD', 'http_404');
  expectClass(classify(base({ httpStatus: 410, fullText: '', contentTier: 'excerpt' })), 'URL_DEAD', 'http_410');
  expectClass(classify(base({ httpStatus: 404 })), 'URL_DEAD', 'http_404');
  assert.equal(classify(base({ httpStatus: 404, url: null, fullText: '', contentTier: 'stub' })).gapClass, 'NO_URL');
  assert.equal(classify(base({ httpStatus: 200 })).gapClass, 'TRUNCATED_OTHER');
  assert.equal(classify(base({ httpStatus: 404, contentTier: 'complete' })).gapClass, 'COMPLETE');
});

test('fabricatedEntry rows (invented url): NO_URL/INVENTED_URL routed to URL_FIND; verified or full-text ones EXCLUDED', () => {
  // BRO-7171: the review (critic + outlet) is plausible, only the url was
  // invented, so the real link is looked for, not the invented url fetched.
  const r = classify(base({ fabricatedEntry: true, source: 'web-search', httpStatus: 404, fullText: '', contentTier: 'excerpt' }));
  expectClass(r, 'NO_URL', 'INVENTED_URL');
  assert.equal(r.open, true);
  const { selectStrategy } = require('./gap-strategy-table');
  assert.equal(selectStrategy({ gapClass: r.gapClass, hasUrl: true, hasAdapter: true }).strategy, 'URL_FIND');
  const verified = classify(base({ fabricatedEntry: true, fabricatedReason: "User-verified: no New Yorker review of Hell's Kitchen exists.", fullText: '', contentTier: 'excerpt' }));
  expectClass(verified, 'EXCLUDED', 'fabricated');
  expectClass(classify(base({ fabricatedEntry: true, contentTier: 'complete' })), 'EXCLUDED', 'fabricated');
  // A cleared flag (false) is an ordinary row.
  assert.notEqual(classify(base({ fabricatedEntry: false, httpStatus: 404 })).subclass, 'INVENTED_URL');
});

test('URL_DEAD/saved_error_page: the stored text is the outlet not-found page (BRO-7171, USA Today / Newsday)', () => {
  const usat = "Page Not Found (404) | USA TODAY America's birthday Discover PLAY U.S. Politics Sports Entertainment Life Money Travel Opinion Crossword";
  expectClass(classify(base({ fullText: usat, contentTier: 'invalid' })), 'URL_DEAD', 'saved_error_page');
  expectClass(classify(base({ fullText: 'The page you requested is not available. The page you are looking for might have been removed.', contentTier: 'truncated' })), 'URL_DEAD', 'saved_error_page');
  assert.equal(classify(base({ fullText: usat, url: null, contentTier: 'invalid' })).gapClass, 'NO_URL');
});

test('URL_WRONG_PAGE: url_content_mismatch', () => {
  expectClass(classify(base({ fullText: '', contentTier: 'stub' }), ff('url_content_mismatch')), 'URL_WRONG_PAGE');
});

test('PAYWALL_PAGE vs GARBAGE_PAGE from garbage_content', () => {
  const stub = base({ fullText: '', contentTier: 'stub' });
  expectClass(classify(stub, ff('garbage_content', { garbageReason: 'Subscribe to continue reading' })), 'PAYWALL_PAGE');
  expectClass(classify(stub, ff('garbage_content', { garbageReason: 'Error page' })), 'GARBAGE_PAGE', 'garbage_content');
  expectClass(classify(base({ contentTier: 'invalid' })), 'GARBAGE_PAGE', 'invalid_tier');
});

test('BLOCKED: every tier failed', () => {
  const stub = base({ fullText: '', contentTier: 'stub' });
  expectClass(classify(stub, ff('all_tiers_failed')), 'BLOCKED', 'all_tiers_failed');
  expectClass(classify(stub, ff('all_tiers_timeout')), 'BLOCKED', 'all_tiers_timeout');
});

test('DEFERRED: every NON_EVIDENCE reason, soft_404 included (failed-fetch-policy agrees)', () => {
  assert.ok(NON_EVIDENCE_REASONS.includes('soft_404'));
  const stub = base({ fullText: '', contentTier: 'stub' });
  for (const reason of NON_EVIDENCE_REASONS) {
    expectClass(classify(stub, ff(reason)), 'DEFERRED', reason);
  }
});

test('NEVER_FETCHED: URL, no body, no failure row', () => {
  const never = base({ fullText: '', contentTier: 'excerpt', fetchMethod: undefined, textFetchedAt: undefined });
  expectClass(classify(never), 'NEVER_FETCHED', 'never_scraped');
  expectClass(classify(base({ fullText: '', contentTier: 'excerpt' })), 'NEVER_FETCHED', 'no_text_after_fetch');
});

test('UNCLASSIFIED: nothing matches, surfaced rather than hidden', () => {
  expectClass(classify(base({ contentTier: 'none', fullText: '' })), 'UNCLASSIFIED');
});

test('every declared class has a fixture above', () => {
  assert.deepEqual([...seen].sort(), [...GAP_CLASSES].sort());
});

test('recency: opened within 730 days is recent, older is historic, undated counts as recent', () => {
  assert.equal(recencyOf({ openingDate: '2025-03-01' }, NOW).recency, 'recent');
  assert.equal(recencyOf({ openingDate: '2024-11-09' }, NOW).recency, 'recent');
  assert.equal(recencyOf({ openingDate: '2024-11-07' }, NOW).recency, 'historic');
  assert.equal(recencyOf({ openingDate: '2027-01-01' }, NOW).recency, 'recent');
  assert.equal(recencyOf({ previewsStartDate: '2019-05-01' }, NOW).recency, 'historic');
  const undated = recencyOf({}, NOW);
  assert.deepEqual(undated, { recency: 'recent', dateKnown: false });
  assert.equal(classify(base({ contentTier: 'complete' }), null, { show: { openingDate: '2019-01-01' } }).recency, 'historic');
});

// BRO-9446 R7: short reviews that end with the outlet's closing line are whole (audit 2026-12-16).
test('short review ending with run dates / running time / stars / ticket line is probably complete, not SHORT_UNVERIFIED', () => {
  const { shortCompleteMarker } = require('./text-gap-classify.js');
  const short = (ending) => base({ contentTierReason: 'Short text (230 words)', fullText: `${BODY.split(' ').slice(0, 200).join(' ')}. ${ending}` });
  const cases = [
    ['To April 11, mynightwithreg.co.uk', 'run_dates'],
    ['Until Aug 3, Duke Of York’s Theatre. www.passionplaylondon.com', 'run_dates'],
    ['Meteor Shower ***1/2 Nov. 29—Jan. 21, 2018.', 'run_dates'],
    ['Run time: 2 hrs and 30 minutes, with one 15-minute intermission.', 'running_time'],
    ['The show receives a total of three out of five stars.', 'stars'],
    ['A– (Tickets: Telecharge.com or 800-432-7250)', 'tickets'],
  ];
  for (const [ending, marker] of cases) {
    assert.equal(shortCompleteMarker(short(ending)), marker, ending);
    expectClass(classify(short(ending)), 'FALSE_TRUNCATION_SUSPECT', `short_end_marker:${marker}`);
  }
});

test('short-complete marker needs a short-text tier, 150+ words and the marker in the last lines', () => {
  const { shortCompleteMarker } = require('./text-gap-classify.js');
  const words = (n) => BODY.split(' ').concat(BODY.split(' ')).slice(0, n).join(' ');
  // no marker: stays SHORT_UNVERIFIED
  expectClass(classify(base({ contentTierReason: 'Short text (200 words)', fullText: `${words(200)}.` })), 'SHORT_UNVERIFIED');
  // under 150 words: an excerpt that happens to carry run dates
  assert.equal(shortCompleteMarker(base({ contentTierReason: 'Short text (90 words)', fullText: `${words(90)}. Until May 9.` })), null);
  // marker early, then 300+ more characters of text: not an ending
  assert.equal(shortCompleteMarker(base({ contentTierReason: 'Short text (220 words)', fullText: `Running time: 2 hours. ${words(220)}` })), null);
  // not a short-text tier: the existing truncation logic decides
  assert.equal(shortCompleteMarker(base({ fullText: `${words(220)}. Until May 9.` })), null);
  assert.equal(shortCompleteMarker(base({ contentTier: 'excerpt', contentTierReason: 'Short text (220 words)', fullText: `${words(220)}. Until May 9.` })), null);
});

test('short-complete marker refuses prose mentions and mid-sentence cuts (ship-check)', () => {
  const { shortCompleteMarker } = require('./text-gap-classify.js');
  const lead = BODY.split(' ').slice(0, 200).join(' ');
  const t = (tail) => shortCompleteMarker(base({ contentTierReason: 'Short text (230 words)', fullText: `${lead}. ${tail}` }));
  assert.equal(t('The show’s running time keeps it brisk, and the cast'), null); // cut mid-sentence
  assert.equal(t('The running time keeps it brisk.'), null); // prose, not a listing line
  assert.equal(t('I would give it two stars at most.'), null); // not "out of five", not a rating line
  assert.equal(t('Its producers went on to May 3 rehearsals and then the'), null); // cut mid-sentence
  assert.equal(t('UNTIL SEPTEMBER 30 0844 412 4660'), 'run_dates'); // listing ending with a phone number
  assert.equal(t('Until May 9 nationaltheatre.org.uk/'), 'run_dates'); // listing ending with a url
  assert.equal(t('The running time feels excessive, especially when the second act begins to'), null); // Codex fixture
  assert.equal(t('The revival opened to mark 10 years.'), null); // Gemini: 'mark' is not March
  assert.equal(t('It plays through Sept. 14.'), 'run_dates');
  // a real truncation signal wins over any marker
  assert.equal(shortCompleteMarker(base({ contentTierReason: 'Short text (230 words)', truncationSignals: ['paywall_or_login_prompt'], fullText: `${lead}. To April 11, example.co.uk` })), null);
});
