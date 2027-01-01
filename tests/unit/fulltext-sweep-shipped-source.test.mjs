// BRO-8697: the fulltext-mentions-show lifetime sweep kept re-filing its health
// row because it took "this file's URL is live" as "this flagged file is live".
// Each fixture is one real case's flag shape with made-up text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const check = require('../../scripts/lib/opening-night-checks/fulltext-mentions-show.check.js');
const roundup = require('../../scripts/lib/opening-night-checks/roundup-url-mismatch.check.js');
const { standingFlags } = require('../../scripts/lib/sweep-shipped-source.js');
const { isContaminationEvidence, classifyUnmatchedReview } = require('../../scripts/lib/opening-night-checks/fulltext-mention-triage.js');

const SHOW = { id: 'synthetic-title-2026', title: 'Synthetic Title', category: 'broadway', status: 'open', openingDate: '2026-01-10', previewsStartDate: '2026-01-01' };
process.on('exit', useShowsFixture([SHOW]));
const URL_ = 'https://example.com/reviews/an-evening-out';
// Distinct words per seed, so two seeds are confirmed different articles.
const body = (seed) => Array.from({ length: 200 }, (_, i) => `${seed}${i}`).join(' ');
const live = (extra) => ({
  showId: SHOW.id, url: URL_, outletId: 'variety', outlet: 'Variety', criticName: 'Real Critic', publishDate: '2026-01-10',
  fullText: `Synthetic Title is a triumph. ${body('throughout')}`, contentTier: 'complete', assignedScore: 80, ...extra,
});
const flagged = (extra) => ({ ...live(), criticName: 'Other Name', fullText: body('elsewhere'), wrongProduction: true, contentTier: 'invalid', ...extra });
const CV_OK = { isValid: true, confidence: 'high', articleType: 'review', wrongProduction: false, wrongArticle: false };
const CV_WRONG = { isValid: false, confidence: 'high', wrongProduction: true, verifiedBy: 'llm:x' };

function run(t, files, module = check, shows = undefined) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-8697-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, SHOW.id));
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(root, SHOW.id, name), JSON.stringify(data));
  return module.run(SHOW, { shows, reviewTextsRoot: root, reviewsDoc: { [SHOW.id]: [{ url: URL_, outletId: 'variety', criticName: 'Real Critic' }] } });
}
const evidence = (res) => ((res.details && res.details.violations) || []).filter(isContaminationEvidence).map((v) => v.filename);

test('BRO-7452 (lowcountry): a date-guarded copy next to the live review is not contamination', (t) => {
  const res = run(t, {
    'variety--real-critic.json': live(),
    'variety--unknown.json': flagged({ criticName: 'Unknown', wrongProductionNote: 'Date guard: review 2026-10-13 is 450d after close' }),
  });
  assert.equal(res.ok, true, res.message);
});

test('a wrong-show copy, and an override on the live copy, are read the same way', (t) => {
  assert.equal(run(t, {
    'variety--real-critic.json': live({ wrongProduction: true, wrongProductionOverride: true }),
    'variety--other-name.json': flagged({ wrongProduction: undefined, wrongShow: true, duplicateOf: 'variety--real-critic.json' }),
  }).ok, true);
});

test('BRO-9132 (wonderful-town): a manually cleared flag is not evidence, an uncleared one is', (t) => {
  const file = (extra) => ({ 'variety--real-critic.json': flagged({ criticName: 'Real Critic', contentVerification: CV_WRONG, ...extra }) });
  assert.deepEqual(evidence(run(t, file({}))), ['variety--real-critic.json']);
  assert.deepEqual(evidence(run(t, file({ wrongProductionManualClear: true }))), []);
  assert.deepEqual(evidence(run(t, file({ wrongProductionOverride: true }))), []);
  assert.deepEqual(evidence(run(t, file({ humanReviewedWrongProduction: false }))), []);
  // The hit itself stays in the backlog: the clear only removes the evidence.
  assert.equal(run(t, file({ wrongProductionManualClear: true })).details.violations.length, 1);
});

test('BRO-8676 (my-fair-lady): the flagged article live through an unnamed copy always alarms', (t) => {
  // Same text, different text, even a clean verification: an unnamed copy never owns the row.
  for (const copy of [{ fullText: body('elsewhere') }, { fullText: body('elsewhere'), contentVerification: CV_OK }, { contentVerification: CV_OK }]) {
    for (const criticName of ['Unknown', '', null]) {
      const res = run(t, {
        'variety--other-name.json': flagged({ contentVerification: CV_WRONG }),
        'variety--unknown.json': live({ criticName, ...copy }),
      });
      assert.ok(evidence(res).includes('variety--other-name.json'), JSON.stringify([criticName, Object.keys(copy)]));
    }
  }
});

test('a flagged file whose only same-URL sibling is excluded too still alarms', (t) => {
  const res = run(t, {
    'variety--other-name.json': flagged(),
    'variety--real-critic.json': live({ isRoundupArticle: true }),
  });
  assert.ok(evidence(res).includes('variety--other-name.json'));
});

// One flagged file next to a named, included sibling; returns whether the finding was kept.
const kept = (t, file, sibling) => evidence(run(t, {
  'variety--a.json': flagged(file), 'variety--z-sibling.json': live(sibling),
})).includes('variety--a.json');

test('the byline must point at the sibling and away from the flagged file', (t) => {
  assert.equal(kept(t, {}, {}), false);
  assert.equal(kept(t, {}, { criticName: 'Real Critik' }), false); // typo of the live byline
  assert.equal(kept(t, {}, { criticName: 'Somebody Else' }), true);
  // Same URL, same byline, different text: the flagged file may itself be the live row.
  assert.equal(kept(t, { criticName: 'Real Critic' }, {}), true);
  assert.equal(kept(t, { criticName: 'Real Critic' }, { contentVerification: CV_OK }), true);
});

test('the sibling must hold real text of a different article, whatever raised the flag', (t) => {
  const flags = [{}, { wrongProduction: undefined, wrongShow: true }, { contentVerification: CV_WRONG }];
  for (const flag of flags) {
    const label = JSON.stringify(flag);
    const same = { fullText: body('elsewhere'), contentVerification: CV_OK };
    assert.equal(kept(t, flag, same), true, label);
    // A slightly different scrape is still the same article.
    assert.equal(kept(t, flag, { ...same, fullText: `Subscribe now. ${body('elsewhere')} More from this critic.` }), true, label);
    assert.equal(kept(t, { ...flag, fullText: body('third'), wrongFullText: body('elsewhere') }, same), true, label);
    assert.equal(kept(t, flag, { fullText: 'Synthetic Title is good.', contentVerification: CV_OK }), true, label);
    assert.equal(kept(t, flag, { fullText: null, bwwExcerpt: 'Synthetic Title is good. '.repeat(5), contentVerification: CV_OK }), true, label);
    assert.equal(kept(t, flag, { contentVerification: CV_OK }), false, label);
  }
  // No text on the flagged copy: nothing to compare, so the finding stays.
  assert.equal(kept(t, { fullText: null, bwwExcerpt: body('elsewhere') }, { contentVerification: CV_OK }), true);
});

test('a weak verification on the sibling never suppresses; an unverified one only for a non-content flag', (t) => {
  for (const weak of [{ confidence: 'low' }, { confidence: 'medium' }, { confidence: undefined }, { isValid: undefined }, { articleType: 'preview' }, { articleType: undefined }]) {
    assert.equal(kept(t, {}, { contentVerification: { ...CV_OK, ...weak } }), true, JSON.stringify(weak));
  }
  assert.equal(kept(t, { contentVerification: CV_WRONG }, {}), true);
  assert.equal(kept(t, {}, {}), false);
});

test('an explicit clear vouches for the sibling, wrongShow clears included, but not for the same article', (t) => {
  const file = { contentVerification: CV_WRONG };
  for (const clear of [{ wrongProductionManualClear: true }, { wrongShow: true, wrongShowManualClear: true }, { wrongShow: true, wrongShowOverride: true }]) {
    assert.equal(kept(t, file, clear), false, JSON.stringify(clear));
    assert.equal(kept(t, file, { ...clear, fullText: body('elsewhere') }), true, JSON.stringify(clear));
  }
  // A wrongShow clear says nothing about a standing wrong-production verdict.
  assert.equal(kept(t, file, { wrongShowManualClear: true, contentVerification: CV_WRONG }), true);
});

test('standingFlags never throws without a filePath', () => {
  const data = { ...live(), wrongProduction: true };
  for (const extra of [{}, { duplicateOf: 'x.json' }, { duplicateOf: 'x.json', duplicateTextOf: 'y.json' }, { duplicateOf: 7 },
    { isSyndicatedDuplicate: true, syndicatedPrimaryFile: 'x.json' }, { crossOutletDuplicate: true, crossOutletPrimary: 'x.json' }]) {
    assert.deepEqual(standingFlags({ data: { ...data, ...extra } }, SHOW), ['wrongProduction'], JSON.stringify(extra));
    // Past the flag gates, so the filePath-dependent rules run.
    assert.deepEqual(standingFlags({ data: { ...data, ...extra, wrongProductionManualClear: true } }, SHOW), [], JSON.stringify(extra));
  }
  assert.equal(classifyUnmatchedReview({ wrongProduction: true, duplicateOf: 'x.json' }, 500).bucket, 'wrong-production');
});

test('copies excluded as roundup, invalid tier, placeholder or non-review are not shipped, and never own the row', (t) => {
  for (const extra of [{ isRoundupArticle: true }, { contentTier: 'invalid' }, { isPreviewPlaceholder: true }, { isNonReview: true }]) {
    const label = JSON.stringify(extra);
    const copy = live({ criticName: 'Other Name', fullText: body('elsewhere'), ...extra });
    assert.equal(run(t, { 'variety--real-critic.json': live(), 'variety--other-name.json': copy }).ok, true, label);
    const asOwner = run(t, { 'variety--real-critic.json': live(extra), 'variety--other-name.json': flagged() });
    assert.deepEqual(evidence(asOwner), ['variety--other-name.json'], label);
  }
});

test('auto-cleared and vetoed flags are not evidence; a masked flag still is', () => {
  const at = { show: SHOW, filePath: '/nowhere/variety--real-critic.json' };
  const base = { ...live(), fullText: body('throughout'), wrongProduction: true };
  const bucket = (extra) => classifyUnmatchedReview({ ...base, ...extra }, 500, at).bucket;
  assert.equal(bucket({}), 'wrong-production');
  assert.equal(bucket({ wrongProductionAutoCleared: 'rebuild: in window', wrongProductionAutoClearedAt: new Date().toISOString() }), 'unresolved');
  assert.equal(bucket({ wrongProductionAutoCleared: 'rebuild: in window', wrongProductionAutoClearedAt: '2020-01-01' }), 'wrong-production');
  // In-window veto: classifier flag, URL names the show, current verdict no longer agrees.
  const vetoed = { url: 'https://example.com/reviews/synthetic-title-review', wrongProductionReason: 'CV-promoted: other run', contentVerification: { wrongProduction: false, confidence: 'high' } };
  assert.equal(bucket(vetoed), 'unresolved');
  assert.equal(bucket({ ...vetoed, publishDate: '2019-01-10' }), 'wrong-production');
  assert.equal(bucket({ isPreviewPlaceholder: true }), 'wrong-production');
});

test('wrongShow clears are honored without masking a standing wrongProduction', () => {
  const bucket = (r) => classifyUnmatchedReview({ contentTier: 'excerpt', ...r }, 500);
  assert.equal(bucket({ wrongShow: true }).bucket, 'wrong-production');
  assert.equal(bucket({ wrongShow: true, wrongShowManualClear: true }).bucket, 'excerpt');
  assert.deepEqual(bucket({ wrongShow: true, wrongShowOverride: true, wrongProduction: true }).evidence, ['wrongProduction=true']);
});

test('roundup-url-mismatch: a flagged copy is not reported as SHIPPED, the live file is', (t) => {
  const other = 'https://www.broadwayworld.com/article/Review-Roundup-ANOTHER-PLAY-Opens-20260110';
  const only = run(t, { 'variety--real-critic.json': live(), 'variety--unknown.json': flagged({ bwwRoundupUrl: other }) }, roundup);
  assert.equal(only.severity, 'warning');
  const real = run(t, { 'variety--real-critic.json': live({ bwwRoundupUrl: other }) }, roundup);
  assert.equal(real.severity, 'error');
});

test('BRO-10241 (dracula): a leftover flagged copy of the article the model vote put back does not alarm', (t) => {
  const { approvedFixBinding } = require('../../scripts/lib/approved-fix-flag.js');
  const text = `Synthetic Title is a triumph. ${body('same')}`;
  const pair = (liveOver = {}, copyOver = {}, vote = {}) => {
    const main = live({ fullText: text, contentVerification: CV_OK, wrongProduction: false, wrongProductionManualClear: true, ...liveOver });
    main.approvedFixes = [{ field: 'wrongProduction', newValue: false, by: 'held-out-settler', votes: { openai: 'review', gemini: 'review' }, boundTo: approvedFixBinding(main), ...vote }];
    return {
      'variety--real-critic.json': main,
      'variety--reel-critic.json': flagged({ criticName: 'Real Critic', fullText: null, wrongFullText: text, bwwExcerpt: body('quote'), duplicateOf: 'variety--real-critic.json', contentVerification: CV_WRONG, ...copyOver }),
    };
  };
  assert.deepEqual(evidence(run(t, pair())), []);
  const copy = ['variety--reel-critic.json'];
  assert.deepEqual(evidence(run(t, pair({}, {}, { boundTo: { url: 'x', contentHash: 'y' } }))), copy, 'the vote read another text');
  assert.deepEqual(evidence(run(t, pair({}, {}, { by: 'someone' }))), copy, 'a clear is not a vote');
  assert.deepEqual(evidence(run(t, pair({ contentVerification: CV_WRONG }))), copy, 'its own check disagrees');
  assert.deepEqual(evidence(run(t, pair({}, { duplicateOf: undefined }))), copy, 'not known to be a copy of the live file');
  assert.deepEqual(evidence(run(t, pair({}, { wrongFullText: `Another article. ${body('other')}` }))), copy, 'its own words differ: maybe another article at that address');
});

// BRO-10359: The Ritz's Times review (address .../12ritz.html) carried The Break of Noon's roundup link and was reported as a
// review on the wrong show, though its text names The Ritz 10 times. All 3 reviews doubted that day were right.
test('roundup-url-mismatch: a review whose text is about this show is not doubted, one about the roundup\'s show is', (t) => {
  const OTHER = { id: 'lost-lanterns-2026', title: 'The Lost Lanterns', category: 'broadway', status: 'open', openingDate: '2026-01-12' };
  const doubted = (fullText, link = 'Review-Roundup-THE-LOST-LANTERNS-Arrives-on-Broadway-20260112', shows = [SHOW, OTHER]) => {
    const r = run(t, { 'variety--real-critic.json': live({ bwwRoundupUrl: `https://www.broadwayworld.com/article/${link}`, fullText }) }, roundup, shows);
    assert.equal(r.details.mismatches.length, 1, 'the stale link itself is still recorded');
    return roundup.isMisfiledEvidence(r.details.mismatches[0]);
  };
  const own = `Synthetic Title opens. ${body('a')} Synthetic Title is a triumph.`;
  const theirs = `The Lost Lanterns opens. Lost Lanterns glows. The Lost Lanterns beats Synthetic Title and Synthetic Title again. ${body('b')}`;
  assert.equal(doubted(own), false);
  // Every headline shape BroadwayWorld uses: the verb, the order and the words around the title must not matter. This show is
  // named more often here, so only reading the other one off the link keeps the doubt.
  const both = `${theirs} ${'Synthetic Title. '.repeat(6)}`;
  for (const link of [undefined, 'Review-Roundup-Jane-Doe-Stars-in-THE-LOST-LANTERNS-20260112', 'Broadway-Blog-THE-LOST-LANTERNS-Review-Roundup-20260112',
    'Review-Roundup-What-Did-Critics-Think-of-THE-LOST-LANTERNS-20260112?utm_source=x']) assert.equal(doubted(both, link), true, link);
  assert.equal(doubted(`One mention of Synthetic Title. ${body('c')}`), true, 'one passing mention proves nothing');
  assert.equal(doubted(''), true, 'no text, no proof');
  // Cat on a Hot Tin Roof: named twice, tied with an everyday word that is also a title; the roundup's show is never named.
  const SUMMER = { id: 'summer-2018', title: 'Summer' };
  const tied = `${own} That summer, every summer, last summer, in summer.`;
  assert.equal(doubted(tied, undefined, [SHOW, OTHER, SUMMER]), false);
  assert.equal(doubted(`${tied} The Lost Lanterns.`, undefined, [SHOW, OTHER, SUMMER]), true);
  // A roundup show we do not list: the text must name this show more often than any show we do.
  const unlisted = 'Review-Roundup-AN-UNKNOWN-PIECE-20260112';
  assert.equal(doubted(own, unlisted), false);
  assert.equal(doubted(theirs, unlisted), true);
  // A one-word title we do list, named in the text, keeps the doubt even when this show is named more.
  const SIX = { id: 'six-2021', title: 'Six' };
  const six = 'Review-Roundup-SIX-on-Broadway-20260112';
  assert.equal(doubted(`${own} Synthetic Title. Six rocks.`, six, [SHOW, SIX]), true);
  assert.equal(doubted(own, six, [SHOW, SIX]), false);
  assert.equal(doubted(own, undefined, []), true, 'no show list to compare with: stays doubted');
});

test('roundup-url-mismatch: the sweep hands the check the show list it compares with', () => {
  assert.match(fs.readFileSync(new URL('../../scripts/audit-roundup-url-mismatch-lifetime.js', import.meta.url), 'utf8'), /needsShows: true/);
});
