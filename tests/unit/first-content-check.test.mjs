// BRO-10082: live reviews no model ever checked against their page counted reviews of other theatres' stagings
// (A Christmas Carol at the Bridge, 2022: Shakespeare North, the Rose, Jack Studio), and the vote that settles doubted
// reviews skipped shows older than 90 days. These pin: which records get a first check, that a doubt never takes a
// review down by itself, that the write really lands, and that an old show's doubted review reaches the vote.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const F = require('../../scripts/lib/first-content-check.js');
const S = require('../../scripts/lib/live-wrong-production-settlement.js');
const { collectRows, collectUnchecked, runFirstChecks } = require('../../scripts/settle-live-wrong-production.js');
const { hasStrongDifferentShowSignal } = require('../../scripts/lib/review-guards.js');
const { cvWrongProductionPromotion } = require('../../scripts/lib/cv-wrongproduction-promotion.js');

const NOW = Date.parse('2026-12-27T12:00:00Z');
const show = { id: 'carol-test-off-west-end-2022', title: 'A Christmas Carol', venue: 'Bridge Theatre', category: 'off-west-end', openingDate: '2022-12-01', closingDate: '2023-01-14', status: 'closed' };
const review = (extra = {}) => ({
  showId: show.id, outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Critic One',
  url: 'https://www.whatsonstage.com/news/a-christmas-carol-at-shakespeare-north-playhouse-review_57940/', publishDate: '2022-12-03',
  fullText: 'A Christmas Carol at Shakespeare North Playhouse is a warm evening with a fine Scrooge and lively songs. '.repeat(30),
  contentTier: 'complete', isFullReview: true, llmScore: { score: 80, confidence: 'high' }, assignedScore: 80,
  textFetchedAt: '2026-12-27T08:00:00Z', ...extra,
});
const doubt = { isValid: false, confidence: 'high', wrongArticle: false, wrongProduction: true, isFilmTv: false, articleType: 'review', articleTypeConfidence: 'high', issues: ['staged at Shakespeare North Playhouse'], reasoning: 'another venue', verifiedBy: 'llm:gemini' };
const clean = { ...doubt, isValid: true, wrongProduction: false, issues: [], reasoning: '' };

function corpus(files) {
  const root = makeTmpDir({ after }, 'first-check-');
  const reviewDir = path.join(root, 'rt');
  fs.mkdirSync(path.join(reviewDir, show.id), { recursive: true });
  for (const [name, d] of Object.entries(files)) fs.writeFileSync(path.join(reviewDir, show.id, name), JSON.stringify(d));
  const showsPath = path.join(root, 'shows.json');
  fs.writeFileSync(showsPath, JSON.stringify({ shows: [show] }));
  return { reviewDir, showsPath };
}
const write = (p, d) => { fs.writeFileSync(p, JSON.stringify(d)); return { wrote: true }; };
const verifyAs = (r) => async () => r;

test('a live review with text and no verdict needs a first check; a judged, flagged or hand-settled one does not', () => {
  assert.equal(F.needsFirstCheck(review()), true);
  for (const extra of [
    { contentVerification: clean }, { verifiedBy: 'llm:gemini' }, { wrongProduction: true }, { wrongShow: true }, { isNonReview: true },
    { duplicateOf: 'x.json' }, { _locked: true }, { wrongProductionManualClear: true }, { humanReviewedWrongProduction: false }, { fullText: 'short' },
  ]) assert.equal(F.needsFirstCheck(review(extra)), false, JSON.stringify(extra));
});

test('newest text first, capped at the limit', () => {
  const c = corpus({
    'a--old.json': review({ textFetchedAt: '2026-10-01T00:00:00Z' }),
    'b--new.json': review({ url: 'https://example.org/new', criticName: 'Two' }),
    'c--checked.json': review({ contentVerification: clean }),
  });
  const r = collectUnchecked({ ...c, limit: 1 });
  assert.deepEqual(r.rows.map((x) => x.file), [`${show.id}/b--new.json`]);
  assert.equal(r.waiting, 2);
});

test('a confident doubt is stored at low confidence, so only the vote can take the review down', () => {
  const rec = F.firstCheckRecord(doubt, NOW);
  assert.equal(rec.wrongProduction, true);
  assert.equal(rec.confidence, 'low');
  assert.equal(rec.firstCheck.modelConfidence, 'high');
  const p = S.rebuildEffectivePromotion(review({ contentVerification: rec }), cvWrongProductionPromotion(review({ contentVerification: rec }), show, {}), false);
  assert.equal(p.promote, false);
  // The rebuild acts on a low verdict too when its words say "different show": they must not be where it looks.
  const strong = { ...doubt, issues: ['The review is about a completely different show'], reasoning: 'This is a review of a different production, not the expected show.' };
  assert.equal(hasStrongDifferentShowSignal(strong.issues, strong.reasoning), true, 'fixture');
  const sr = F.firstCheckRecord(strong, NOW);
  assert.equal(hasStrongDifferentShowSignal(sr.issues, sr.reasoning), false);
  assert.deepEqual(sr.firstCheck.issues, strong.issues);
  for (const other of [{ ...clean, wrongArticle: true }, { ...clean, isFilmTv: true }, { ...clean, articleType: 'feature' }]) {
    const o = F.firstCheckRecord(other, NOW);
    assert.equal(o.confidence, 'low');
    assert.equal(o.articleTypeConfidence, 'low');
  }
  assert.equal(F.firstCheckRecord(clean, NOW).confidence, 'high');
  assert.equal(F.firstCheckRecord({ ...clean, verifiedBy: 'heuristic' }, NOW), null, 'no model answered: stays unchecked');
});

test('a doubted review of a 2022 show is written and then reaches the vote', async () => {
  const c = corpus({ 'whatsonstage--critic-one.json': review() });
  const showsById = { [show.id]: show };
  const { rows } = collectUnchecked(c);
  const out = await runFirstChecks({ rows, showsById, apply: true, verify: verifyAs(doubt), write, reviewDir: c.reviewDir });
  assert.deepEqual(out, { checked: 1, doubted: 1, unanswered: 0, refused: 0, refusals: [] });
  const votes = collectRows({ ...c, now: NOW });
  assert.deepEqual(votes.rows.map((r) => r.file), [`${show.id}/whatsonstage--critic-one.json`]);
  assert.equal(collectUnchecked(c).rows.length, 0, 'not asked again');
});

test('a verdict from this week is voted on before the back catalogue, whatever the opening dates', () => {
  const at = (iso) => review({ url: `https://example.org/carol-seen-in-${iso.slice(5, 7)}`, contentVerification: { ...F.firstCheckRecord(doubt, Date.parse(iso)) } });
  const c = corpus({ 'a--old-verdict.json': at('2026-03-01T00:00:00Z'), 'b--fresh.json': at('2026-12-27T06:00:00Z') });
  assert.deepEqual(collectRows({ ...c, now: NOW }).rows.map((r) => path.basename(r.file)), ['b--fresh.json', 'a--old-verdict.json']);
});

test('a check that approves a review but names another house sends it to the vote; a renamed house or a declared earlier run does not', () => {
  const at = (reviewedVenue, extra = {}) => review({ contentVerification: { ...F.firstCheckRecord({ ...clean, reviewedVenue }, NOW) }, ...extra });
  const c = corpus({ 'a--jack.json': at('The Jack Studio') });
  const { rows } = collectRows({ ...c, now: NOW });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].venueInText, 'The Jack Studio');
  assert.match(S.buildPrompt(show, at('The Jack Studio'), [], { venueMismatch: 'The Jack Studio', venueInText: true }), /content check read a different venue in the text \(The Jack Studio\)/);
  assert.equal(S.namesAnotherVenue(at('Bridge Theatre, London'), show), false);
  assert.equal(S.namesAnotherVenue(at(null), show), false);
  assert.equal(S.namesAnotherVenue(at('The Jack Studio'), { ...show, priorRuns: [{ venue: 'Jack Studio', openingDate: '2022-11-20', closingDate: '2022-12-10' }] }), false);
  assert.equal(S.namesAnotherVenue(at('The Jack Studio'), { ...show, priorRuns: [{ venue: 'Jack Studio', openingDate: '2022-11-20', closingDate: '2022-12-10', inheritReviews: false }] }), true, 'that run has its own page');
});

test('a scored live page an ordinary check is sure is a preview or another article goes to the vote too (BRO-10370)', () => {
  const at = (cv, extra = {}) => review({ url: 'https://example.org/stage/carol-first-look', assignedScore: 70, contentVerification: { ...clean, ...cv }, ...extra });
  const picked = (d) => collectRows({ ...corpus({ 'a--b.json': d }), now: NOW }).rows.map((r) => r.articleDoubt);
  assert.deepEqual(picked(at({ confidence: 'high', articleType: 'preview' })), [true]);
  assert.deepEqual(picked(at({ confidence: 'high', wrongArticle: true, articleType: 'feature' })), [true], 'the rebuild publishes a scored one, whatever explainExclusion says');
  assert.deepEqual(picked(at({ confidence: 'low', articleType: 'preview' })), [], 'an unsure ordinary check is not a doubt');
  assert.deepEqual(picked(at({ confidence: 'high', articleType: 'review' })), []);
  const { explainExclusion } = require('../../scripts/lib/review-guards.js');
  const wrong = { confidence: 'high', wrongArticle: true, articleType: 'feature' };
  const live = (d) => F.isLiveForVote(d, show, '/tmp/x/a--b.json', explainExclusion);
  assert.equal(live(at(wrong)), true);
  assert.equal(live(at(wrong, { assignedScore: null })), false, 'an unscored one is not on the site');
  assert.equal(live(at(wrong, { rejectionReason: 'not_a_review' })), false, 'another rule hides it');
  assert.equal(live(at(wrong, { isNonReview: true })), false, 'a flag takes it down');
  assert.deepEqual(picked(at(wrong, { wrongArticleManualClear: true })), [], 'a person said it is a review');
  assert.deepEqual(picked(at(wrong, { humanReviewedWrongArticle: false })), []);
});

test('the live vote is told the earlier runs the page declares as the same production (BRO-10370)', () => {
  const run = { venue: 'West End Theatre', previewsStartDate: '2026-04-19', openingDate: '2026-05-03', closingDate: '2026-05-31' };
  const asked = (priorRuns) => S.buildPrompt({ ...show, priorRuns }, review({}), []);
  assert.match(asked([run]), /Earlier runs of this same production[^\n]*\n- West End Theatre, 2026-04-19 to 2026-05-31/);
  assert.doesNotMatch(asked([{ ...run, inheritReviews: false }]), /Earlier runs/, 'that run has its own page');
  assert.doesNotMatch(asked(undefined), /Earlier runs/);
});

test('the vote is told that an article on several shows still reviews this one (BRO-10370)', () => {
  // NYT 2026-05-06 reviews the BAM Hamlet, then Bedlam's Othello; both models called it another production.
  const forms = [{}, { venueMismatch: 'BAM' }, { urlPlace: 'BAM' }, { otherRun: { theater: 'BAM' } }];
  for (const form of forms) {
    const p = S.buildPrompt(show, review({}), [], form);
    const at = p.indexOf('one article may review several shows');
    assert.ok(at > 0 && at < p.indexOf('Answer with one verdict:'), JSON.stringify(form));
  }
});

test('a first check that doubts it is a review at all goes to the vote, and only a unanimous "not a review" takes it down', async () => {
  const d = review({ url: 'https://example.org/news/carol-casting', contentVerification: F.firstCheckRecord({ ...clean, wrongArticle: true, articleType: 'news' }, NOW) });
  const c = corpus({ 'a--news.json': d });
  const [row] = collectRows({ ...c, now: NOW }).rows;
  assert.equal(row.articleDoubt, true);
  const { explainExclusion } = require('../../scripts/lib/review-guards.js');
  const run = (verdicts, articleDoubt = true) => S.settleRecord(d, { show, filePath: `/tmp/x/${show.id}/a--news.json`, explain: explainExclusion, castVote: async () => verdicts.map((verdict, i) => ({ model: `m${i}`, verdict })), prompt: () => '', voterCount: 3, articleDoubt, now: NOW });
  const flagged = await run(['not_review', 'not_review', 'not_review']);
  assert.equal(flagged.action, 'flag-not-a-review');
  assert.equal(flagged.next.isNonReview, true);
  assert.notEqual((await run(['not_review', 'not_review', 'review'])).next.isNonReview, true);
  assert.notEqual((await run(['not_review', 'not_review', 'not_review'], false)).next.isNonReview, true, 'other rows keep the old rule');
});

test('a "not a review" vote on a garbled or cut-off copy never hides a page that says it is a review', async () => {
  const { explainExclusion } = require('../../scripts/lib/review-guards.js');
  const vote = async (over, articleType = 'feature', verdict = 'not_review', wrongProduction = false) => {
    const d = review({ contentVerification: F.firstCheckRecord({ ...clean, wrongArticle: true, wrongProduction, articleType }, NOW), ...over });
    return S.settleRecord(d, { show, filePath: `/tmp/x/${show.id}/a--b.json`, explain: explainExclusion, castVote: async () => [0, 1, 2].map((i) => ({ model: `m${i}`, verdict })), prompt: () => '', voterCount: 3, articleDoubt: true, now: NOW });
  };
  // Real links the rule hid (Culture Sauce, Lou Reviews, London Theatre) and a print scan with no link.
  for (const url of ['https://culturesauce.com/water-for-elephants-broadway-review/', 'https://loureviews.blog/2024/03/22/theatre-review-sister-act-dominion-theatre/', 'https://www.londontheatre.co.uk/reviews/raya-at-hampstead-theatre']) {
    const r = await vote({ url });
    assert.equal(r.action, 'kept-live', url);
    assert.notEqual(r.next.isNonReview, true, url);
    const both = await vote({ url }, 'feature', 'not_review', true);
    assert.equal(both.action, 'kept-live', `${url}, production doubted too`);
    assert.notEqual(both.next.wrongProduction, true, url);
  }
  assert.equal((await vote({ url: 'https://culturesauce.com/new-york-new-york-kander-ebb-broadway/', fullText: `Theater 'New York, New York' (Review) Date: April 26 ${review().fullText}` })).action, 'kept-live');
  assert.equal((await vote({ url: null }, 'review')).action, 'kept-live');
  // A news story, a ticket page and a preview still go.
  for (const url of ['https://variety.com/2026/theater/news/hamilton-china-tour-dates-canceled/', 'https://example.org/events/carol-review-tickets', 'https://example.org/carol-preview', 'https://www.independent.co.uk/bulletin/culture/carol-broadway-reviews-b2949783.html']) {
    assert.equal((await vote({ url })).action, 'flag-not-a-review', url);
  }
  // And a review of another staging is still taken down, whatever its link says.
  assert.equal((await vote({ url: 'https://example.org/carol-review' }, 'feature', 'other_production')).action, 'flag-wrong-production');
});

test("a duplicate copy's doubt is not hidden by a first check of the kept copy", () => {
  const c = corpus({ 'a--kept.json': review(), 'b--copy.json': review({ duplicateOf: 'a--kept.json', contentVerification: doubt }) });
  assert.equal(collectUnchecked(c).rows.length, 0);
  assert.deepEqual(collectRows({ ...c, now: NOW }).rows.map((r) => path.basename(r.file)), ['a--kept.json']);
});

test('the stored hash is of the stored text, and the daily sweep leaves a first check the vote split on alone', () => {
  const { contentHash } = require('../../scripts/lib/content-verifier.js');
  const { handledReason } = require('../../scripts/lib/opening-night-checks/cv-wrongproduction-unhandled.check.js');
  const d = review({ contentVerification: F.firstCheckRecord({ ...doubt, contentHash: 'trimmed' }, NOW, review().fullText) });
  assert.equal(d.contentVerification.contentHash, contentHash(d.fullText));
  const fp = `/tmp/x/${show.id}/a--b.json`;
  const plan = S.planRow(d, { tally: { outcome: 'split', counts: { review: 1, other_production: 1 }, answered: 2 }, round: 2, now: NOW });
  assert.equal(handledReason(S.applyPlan(structuredClone(d), plan, NOW), show, fp, { now: NOW }), 'live-vote-kept');
  // The vote took it down: if it still ships, the flag did not work, and that must alarm.
  const none = S.planRow({ ...d, url: 'https://www.whatsonstage.com/news/a-christmas-carol-57940/' }, { tally: { outcome: 'decided', verdict: 'not_review', counts: { not_review: 3 }, answered: 3 }, now: NOW });
  assert.equal(none.action, 'flag-wrong-production');
  assert.notEqual(handledReason(S.applyPlan(structuredClone(d), none, NOW), show, fp, { now: NOW, exactShipped: true }), 'first-check-voted');
  assert.equal(handledReason(d, show, fp, { now: NOW + 10 * 864e5 }), null, 'a doubt no vote ruled on still alarms');
});

test('an opening-night lane review is never voted on for an article doubt', () => {
  const d = review({ contentVerification: F.firstCheckRecord({ ...clean, wrongArticle: true }, NOW) });
  assert.equal(S.whyNotRow(d, { live: true, promotion: { promote: false, reason: null }, articleDoubt: true, laneHolds: true, now: NOW }), 'carve-out:lane');
  assert.equal(S.whyNotRow(d, { live: true, promotion: { promote: false, reason: null }, articleDoubt: true, now: NOW }), null);
});

test('a dry run, a failed call and a spent time budget write nothing', async () => {
  const c = corpus({ 'x--one.json': review() });
  const { rows } = collectUnchecked(c);
  const common = { rows, showsById: { [show.id]: show }, write: () => assert.fail('must not write'), reviewDir: c.reviewDir };
  assert.equal((await runFirstChecks({ ...common, apply: false, verify: verifyAs(clean) })).checked, 1);
  assert.equal((await runFirstChecks({ ...common, apply: true, verify: async () => { throw new Error('down'); } })).unanswered, 1);
  assert.equal((await runFirstChecks({ ...common, apply: true, verify: verifyAs(clean), stop: 0 })).checked, 0);
  assert.equal((await runFirstChecks({ ...common, apply: true, verify: () => new Promise(() => {}), callMs: 5 })).unanswered, 1, 'a hung call ends');
  const refused = await runFirstChecks({ ...common, apply: true, verify: verifyAs(clean), write: () => ({ wrote: false, skipped: 'locked' }) });
  assert.deepEqual([refused.checked, refused.refused, refused.refusals], [0, 1, [`${show.id}/x--one.json (locked)`]]);
});

test("an old show's kept review is not asked about again; a new show's is", async () => {
  const d = review({ contentVerification: F.firstCheckRecord(doubt, NOW) });
  const run = (s) => S.settleRecord(d, { show: s, filePath: `/tmp/x/${show.id}/a--b.json`, explain: () => null, castVote: async () => ['a', 'b', 'c'].map((model) => ({ model, verdict: 'review' })), prompt: () => '', voterCount: 3, now: NOW });
  const old = await run(show);
  assert.equal(old.action, 'kept-live');
  assert.equal(old.next[S.STAMP].recheckAfter, undefined);
  assert.ok((await run({ ...show, openingDate: '2026-12-20' })).next[S.STAMP].recheckAfter);
});

// BRO-10445: two reviews of Slave Play's 2019 run (John Golden) scored its 2021 return (August Wilson). Neither had a date,
// so the date guard never ran, and the content check called them the right show.
test('an undated review of another run is found by the theater it names or by an archive copy older than the run', () => {
  const ret = { id: 'slave-play-2021', title: 'Slave Play', venue: 'August Wilson Theatre', category: 'broadway', openingDate: '2021-12-02', closingDate: '2022-01-23' };
  const first = { id: 'slave-play-2019', title: 'Slave Play', venue: 'John Golden Theatre', category: 'broadway', openingDate: '2019-10-06', closingDate: '2020-01-19' };
  const at = (words, extra = {}) => ({ publishDate: null, fullText: `A bravely audacious play, ${words}, is exquisitely acted. ${'It goes on to win over the house. '.repeat(20)}`, ...extra });
  const ask = (d, show = ret) => S.undatedOtherRun(d, show, [ret, first]);
  assert.equal(ask(at('now at the Golden Theatre'))?.theater, 'John Golden Theatre');
  assert.equal(ask(at('back at the August Wilson after its run at the Golden Theatre')), null, 'names this run\'s house');
  assert.equal(ask(at('a golden theatre of cruelty'), first), null, 'the first run\'s own page');
  assert.equal(ask(at('now at the Golden Theatre', { publishDate: '2021-12-05' })), null, 'a date settles it elsewhere');
  assert.deepEqual(ask(at('fresh from downtown', { archiveOrgTimestamp: '20191204084355' })), { theater: '', openingDate: '', savedOn: '2019-12-04' });
  assert.equal(ask(at('fresh from downtown', { archiveOrgTimestamp: '20211210000000' })), null);
  assert.equal(ask(at('now at the Golden Theatre'), { ...ret, id: 'slave-play-tour-2021' }), null, 'a tour plays many houses');

  const counts = { ...ret, priorRuns: [{ venue: 'John Golden Theatre', openingDate: '2019-10-06', closingDate: '2020-01-19' }] };
  assert.equal(ask(at('now at the Golden Theatre'), counts), null, 'a page that counts that run keeps its reviews');
  assert.equal(ask(at('fresh from downtown', { archiveOrgTimestamp: '20191204084355' }), counts), null);

  // Dates in words are dates: 29 dated reviews were called undated by a bare Date.parse.
  assert.equal(ask(at('now at the Golden Theatre', { publishDate: 'December 5th, 2021' })), null);

  // The page's own house under another spelling is this house, and a run still to open has no reviews yet.
  const run = (venue, openingDate, id) => ({ id, title: 'X', venue, category: 'regional', openingDate });
  const pair = (own, other, words, now) => S.undatedOtherRun(at(words), own, [own, other], now);
  const mercury = run('Mercury Theater, Chicago, IL', '2023-05-01', 'x-2023');
  const golden = run('John Golden Theatre', '2019-10-06', 'x-2019');
  assert.equal(pair(mercury, golden, 'at the Mercury Theater, once at the Golden Theatre'), null, 'the city after the comma is not in the text');
  assert.equal(pair(run('Barbican Centre', '2026-07-01', 'x-2026'), run('Barbican Theatre', '2025-07-01', 'x-2025'), 'at the Barbican Theatre until September'), null, 'one house, two spellings');
  assert.equal(pair(mercury, golden, 'now at the Golden Theatre', Date.parse('2019-01-01')), null, 'not open yet');
  // Ordinary prose is not a house: "on stage" must not stand for Second Stage.
  assert.equal(pair(run('Second Stage', '2023-05-01', 'x-2023'), golden, 'alive on stage at the Golden Theatre')?.theater, 'John Golden Theatre');
  assert.equal(pair(run('Lyric Theatre', '2023-05-01', 'x-2023'), run('Theatre Royal Haymarket', '2019-10-06', 'x-2019'), 'at the Theatre Royal Haymarket')?.theater, 'Theatre Royal Haymarket');

  assert.equal(pair(run('Royal Court', '2023-05-01', 'x-2023'), golden, 'a court case for the royal family, now at the Golden Theatre')?.theater, 'John Golden Theatre', 'prose words of our own house');
  for (const house of ['Circle in the Square Theatre', 'Manhattan Theatre Club']) {
    assert.equal(pair(run(house, '2023-05-01', 'x-2023'), golden, `at ${house}, first seen at the Golden Theatre`), null, house);
  }
  for (const stamp of [undefined, '', 'junk', '2019']) assert.equal(ask(at('fresh from downtown', { archiveOrgTimestamp: stamp })), null, 'no usable archive date');
  assert.equal(pair(run('Drury Lane- Oakbrook, Oakbrook Terrace, IL', '2024-05-01', 'x-2024'), golden, 'at Drury Lane Theatre; it debuted at the Golden Theatre'), null, 'a suffix on our house');
  const signature = 'The Pershing Square Signature Center/Romulus Linney Courtyard Theatre';
  assert.equal(pair(run(signature, '2025-02-25', 'x-2025'), run('Pershing Square Signature Center', '2019-05-13', 'x-2019'), 'a revival at the Pershing Square Signature Center'), null, 'one building, two runs');
  assert.equal(pair(mercury, { ...golden, openingDate: null, status: 'closed' }, 'now at the Golden Theatre')?.theater, 'John Golden Theatre', 'a past run with no opening date on file');
  // Both kinds of evidence reach the vote, and a copy saved after a counted run closed can still be a review of it.
  assert.equal(ask(at('now at the Golden Theatre', { archiveOrgTimestamp: '20191204084355' })).savedOn, '2019-12-04');
  assert.equal(ask(at('fresh from downtown', { archiveOrgTimestamp: '20200601000000' }), counts), null);

  // Same staging on both pages, so the vote is asked which run the critic saw, not whether the company is the same.
  const named = S.buildPrompt(ret, at('now at the Golden Theatre'), [first], S.promptContext({ otherRun: ask(at('now at the Golden Theatre')) }));
  assert.match(named, /also ran at John Golden Theatre, opening 2019-10-06, and that run has its own page/);
  assert.match(named, /even when the staging and company are the same/);
  assert.match(named, /Naming the other theater is not enough/, 'a transfer review that recalls the first run stays');
  assert.match(S.buildPrompt(ret, at('x'), [first], { otherRun: { theater: '', openingDate: '', savedOn: '2019-12-04' } }), /saved this page on 2019-12-04, before the run above began \(2021-12-02\)[\s\S]*older than the run above, so answer "other_production"/);
});

test('an undated review saved before the run opened reaches the vote from the settler\'s own queue', () => {
  const old = review({ publishDate: null, url: 'https://example.org/carol', contentVerification: clean, archiveOrgTimestamp: '20191204084355', fullText: 'A warm evening with a fine Scrooge at the Bridge Theatre. '.repeat(30) });
  const rows = collectRows({ ...corpus({ 'a--old.json': old, 'b--dated.json': { ...old, criticName: 'Two', url: 'https://example.org/two', publishDate: '2022-12-03' } }), now: NOW }).rows;
  assert.deepEqual(rows.map((r) => [r.file, r.otherRun && r.otherRun.savedOn]), [[`${show.id}/a--old.json`, '2019-12-04']]);
});
