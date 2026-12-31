// BRO-9409: the opening-night checklist's fulltext-mentions-show check asked the owner to look at a live review whose
// saved text never printed the show's title (One Day at the Garrick, The Stage: names the novel, cast and director,
// the headline was not saved). The settler (scripts/lib/unnamed-show-settlement.js + scripts/settle-unnamed-show-reviews.js)
// settles it by model vote. These tests run the REAL check before and after a settlement, and pin that a flag needs
// every model, that a split keeps today's site, and that a refetched body re-opens the question.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture(
  ['Hamilton', 'Hadestown', 'Come From Away', 'Dear Evan Hansen', 'The Phantom of the Opera', 'The Lion King',
    // For the long-page test only: over 8,000 characters it takes 15 titles.
    'Kinky Boots', 'Jersey Boys', 'Spring Awakening', 'Miss Saigon', 'Sweeney Todd', 'The Music Man', 'The Sound of Music',
    'Death of a Salesman', 'Death Becomes Her', 'The Pirates of Penzance', 'A Christmas Carol']
    .map((title) => ({ id: `${title.toLowerCase().replace(/ /g, '-')}-2015`, title }))));

const S = require('../../scripts/lib/unnamed-show-settlement.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const check = require('../../scripts/lib/opening-night-checks/fulltext-mentions-show.check.js');
const { explainExclusion } = require('../../scripts/lib/review-guards.js');

const NOW = Date.parse('2026-12-15T12:00:00Z');
const show = { id: 'one-day-test-west-end-2026', title: 'One Day – The Musical', openingDate: '2026-12-11', status: 'open', category: 'west-end', venue: 'Garrick Theatre' };
const URL = 'https://thestage.co.uk/reviews/one-day-the-musical-review-garrick-theatre-london';
const base = () => ({
  showId: show.id, outletId: 'thestage', outlet: 'The Stage', criticName: 'Dave Fargnoli', url: URL, publishDate: '2026-12-11',
  fullText: 'David Nicholls’ much-loved novel scores a hat trick with this beautifully affecting musical adaptation, directed by Max Webster, with Sharon Rose and Jamie Muscato. '.repeat(10),
  contentTier: 'complete', isFullReview: true, llmScore: { score: 80, confidence: 'high' }, assignedScore: 80,
  contentVerification: { isValid: true, confidence: 'high', wrongProduction: false, wrongArticle: false },
});
const unanimous = (verdict, n = 2) => ({ outcome: 'decided', verdict, counts: { [verdict]: n }, answered: n });

let checkRoots = [];
test.after(() => { for (const r of checkRoots) fs.rmSync(r, { recursive: true, force: true }); });
function runCheck(d, copies = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unnamed-show-'));
  checkRoots.push(root);
  fs.mkdirSync(path.join(root, show.id));
  fs.writeFileSync(path.join(root, show.id, 'thestage--dave-fargnoli.json'), JSON.stringify(d));
  for (const [name, c] of Object.entries(copies)) fs.writeFileSync(path.join(root, show.id, name), JSON.stringify(c));
  return check.run(show, { reviewTextsRoot: root, reviewsDoc: { [show.id]: [{ url: URL }] } });
}

test('fixture: the real check reports the review that never names the show', () => {
  const r = runCheck(base());
  assert.equal(r.severity, 'error');
  assert.equal(r.details.violations.length, 1);
});

test('a unanimous "review" vote is stamped and the real check then accepts the review', () => {
  const d = base();
  const plan = S.planRow(d, { tally: unanimous('review'), now: NOW });
  assert.equal(plan.action, 'confirmed-this-show');
  const next = S.applyPlan(JSON.parse(JSON.stringify(d)), plan, NOW);
  assert.equal(next.wrongProduction, undefined, 'nothing about the site changes');
  assert.equal(runCheck(next).severity, 'ok');
});

test('a refetched body re-opens the question (the stamp is bound to the text judged)', () => {
  const d = base();
  const next = S.applyPlan(JSON.parse(JSON.stringify(d)), S.planRow(d, { tally: unanimous('review'), now: NOW }), NOW);
  next.fullText = next.fullText + ' A different saved body.';
  assert.equal(S.liveSettlement(next, NOW), null);
  assert.equal(runCheck(next).severity, 'error');
});

test('a split keeps the review live, stops the check asking, and is final for that text', () => {
  const d = base();
  const plan = S.planRow(d, { tally: { outcome: 'split', counts: { review: 1, other_production: 1 }, answered: 2 }, now: NOW });
  assert.equal(plan.action, 'kept-live');
  const next = S.applyPlan(JSON.parse(JSON.stringify(d)), plan, NOW);
  assert.equal(next.wrongProduction, undefined);
  assert.equal(S.settledAsThisShow(next, NOW), true);
  assert.equal(next[S.STAMP].recheckAfter, undefined, 'the same models asked the same question again only bring the row back');
});

test('other_production flags only when every model that answered says so, and the flag takes it off the site', async () => {
  const d = base();
  const twoOfThree = S.planRow(d, { tally: { outcome: 'decided', verdict: 'other_production', counts: { other_production: 2, review: 1 }, answered: 3 }, now: NOW });
  assert.equal(twoOfThree.action, 'kept-live');
  const r = await S.settleRecord(d, {
    show, filePath: `/tmp/x/${show.id}/thestage--dave-fargnoli.json`, explain: explainExclusion, voterCount: 2,
    prompt: () => 'p', castVote: async () => [{ model: 'openai', verdict: 'other_production' }, { model: 'gemini', verdict: 'other_production' }], now: NOW,
  });
  assert.equal(r.action, 'flag-wrong-production');
  assert.equal(r.next.wrongProduction, true);
  assert.notEqual(explainExclusion(r.next, show, `/tmp/x/${show.id}/thestage--dave-fargnoli.json`), null);
  assert.ok(r.next.approvedFixes.some((f) => f.field === 'wrongProduction' && f.by === S.SETTLER));
});

test('no quorum counts a failure and leaves the check reporting the review', () => {
  const d = base();
  const next = S.applyPlan(JSON.parse(JSON.stringify(d)), S.planRow(d, { tally: { outcome: 'no-quorum', answered: 1 }, now: NOW }), NOW);
  assert.equal(S.failureCount(next), 1);
  assert.equal(runCheck(next).severity, 'error');
});

test('the stamp survives a stale rewrite (protected in both field lists)', () => {
  const src = fs.readFileSync(require.resolve('../../scripts/lib/review-write-guard.js'), 'utf8');
  const restore = fs.readFileSync(require.resolve('../../scripts/lib/restore-protected-fields.js'), 'utf8');
  assert.match(src, /'showMentionSettlement'/);
  assert.match(restore, /'showMentionSettlement'/);
});

test('the prompt never logs; it carries the show and the reason it is asked', () => {
  const p = S.buildPrompt(show, base(), []);
  assert.match(p, /never prints the show's title/);
  assert.match(p, /One Day/);
  assert.ok(p.indexOf('never prints') < p.indexOf('Answer with one verdict:'));
});

test('fewer than 2 voters writes nothing (a missing key must not burn the failure budget)', async () => {
  const d = base();
  const r = await S.settleRecord(d, { show, filePath: '/tmp/x', explain: explainExclusion, voterCount: 1, prompt: () => 'p', castVote: async () => { throw new Error('must not be called'); }, now: NOW });
  assert.equal(r.changed, false);
  assert.equal(S.failureCount(r.next), 0);
});

test('collectRows: a voted review, a flagged review and an excluded duplicate are never re-voted', (t) => {
  const { collectRows } = require('../../scripts/settle-unnamed-show-reviews.js');
  const dir = makeTmpDir(t, 'unnamed-rows-');
  const rt = path.join(dir, 'review-texts', show.id);
  fs.mkdirSync(rt, { recursive: true });
  const fresh = base();
  const voted = S.applyPlan({ ...base(), url: URL + '-2' }, S.planRow({ ...base(), url: URL + '-2' }, { tally: { outcome: 'split', counts: { review: 1, other_production: 1 }, answered: 2 }, now: Date.now() }), Date.now());
  const flagged = { ...base(), url: URL + '-3', wrongProduction: true, wrongProductionReason: 'x' };
  fs.writeFileSync(path.join(rt, 'a.json'), JSON.stringify(fresh));
  fs.writeFileSync(path.join(rt, 'b.json'), JSON.stringify(voted));
  fs.writeFileSync(path.join(rt, 'c.json'), JSON.stringify(flagged));
  const recent = { ...show, openingDate: new Date().toISOString().slice(0, 10) };
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([recent]));
  fs.writeFileSync(path.join(dir, 'reviews.json'), JSON.stringify({ reviews: [URL, URL + '-2', URL + '-3'].map((url) => ({ showId: show.id, url })) }));
  const { rows, checkErrors } = collectRows({ dataDir: dir });
  assert.equal(checkErrors, 0);
  assert.deepEqual(rows.map((r) => r.file), [`${show.id}/a.json`]);
});

// Dec 30 2026 (Dracula, Financial Times): one article saved twice, one copy flagged as another production, the other live.
// The all-shows sweep reported the flagged copy for days, and this job skipped flagged files and every show older than 21 days.
test('a flagged copy of a live review on an old show: the live copy is voted once, and the real sweep check then accepts it', (t) => {
  const { collectRows } = require('../../scripts/settle-unnamed-show-reviews.js');
  const { isContaminationEvidence } = require('../../scripts/lib/opening-night-checks/fulltext-mention-triage.js');
  const dir = makeTmpDir(t, 'unnamed-swept-');
  const rt = path.join(dir, 'review-texts', show.id);
  fs.mkdirSync(rt, { recursive: true });
  fs.mkdirSync(path.join(dir, 'audit'));
  const old = { ...show, openingDate: '2024-05-01' };
  const live = { ...base(), publishDate: '2024-05-02', fullText: `One Day at the Garrick. ${base().fullText}` };
  const flagged = { ...base(), criticName: 'Someone Else', fullText: base().fullText.replace('hat trick', 'treble'), wrongProduction: true, wrongProductionReason: 'one model' };
  const write = (f, d) => fs.writeFileSync(path.join(rt, f), JSON.stringify(d));
  write('live.json', live);
  write('flagged.json', flagged);
  write('other.json', { ...base(), url: URL + '-2' });
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([old]));
  const shipped = [URL, URL + '-2'].map((url) => ({ showId: show.id, url, outletId: 'thestage', criticName: 'Dave Fargnoli' }));
  fs.writeFileSync(path.join(dir, 'reviews.json'), JSON.stringify({ reviews: shipped }));
  const sweep = () => (check.run(old, { reviewTextsRoot: path.join(dir, 'review-texts'), reviewsDoc: { [show.id]: shipped } }).details || { violations: [] }).violations
    .filter(isContaminationEvidence).map((v) => `${show.id}::${v.filename}`);

  const keys = sweep();
  assert.deepEqual(keys, [`${show.id}::flagged.json`], 'the real sweep reports the flagged copy');
  assert.deepEqual(collectRows({ dataDir: dir }).rows, [], 'an old show with nothing reported is not voted');
  fs.writeFileSync(path.join(dir, 'audit', 'fulltext-mentions-show-lifetime.json'), JSON.stringify({ actionableKeys: keys }));
  assert.deepEqual(collectRows({ dataDir: dir }).rows.map((r) => [r.file, r.flaggedCopy]), [[`${show.id}/live.json`, true]], 'the vote is about the copy the site shows');

  write('live.json', S.applyPlan({ ...live }, S.planRow(live, { tally: unanimous('review') }), Date.now()));
  assert.deepEqual(sweep(), [], 'the vote answers the flag on the leftover copy');
  assert.deepEqual(collectRows({ dataDir: dir }).rows, [], 'and it is not asked again');
});

test('held-out queue never re-asks a flag this settler placed', () => {
  const src = fs.readFileSync(require.resolve('../../scripts/lib/held-out-queue.js'), 'utf8');
  assert.match(src, /unnamed-show-settlement'\)\.liveSettlement/);
});

test('held-out queueCandidate returns null for a flag this settler placed (real function)', async () => {
  const { queueCandidate } = require('../../scripts/lib/held-out-queue.js');
  const d = base();
  const r = await S.settleRecord(d, { show, filePath: '/tmp/x/a.json', explain: explainExclusion, voterCount: 2, prompt: () => 'p',
    castVote: async () => [{ model: 'openai', verdict: 'other_production' }, { model: 'gemini', verdict: 'other_production' }], now: NOW });
  const always = () => ({ strong: true });
  const opts = { today: new Date(NOW), explain: () => 'wrongProduction', ownShowEvidence: always, minSignals: 0 };
  assert.equal(queueCandidate(r.next, show, '/tmp/x/a.json', opts), null);
  const unsettled = { ...r.next }; delete unsettled[S.STAMP];
  assert.notEqual(queueCandidate(unsettled, show, '/tmp/x/a.json', opts), null, 'without the stamp the same record would be re-asked');
});

// BRO-9768: The King's Ransom / FT. The vote stamped the byline file; its unbylined duplicateOf copy, whose scrape was
// 6 characters shorter, kept the alert open for a week.
test('a duplicateOf copy of the settled review asks nothing new; an unlinked or flagged copy still does', () => {
  const d = base();
  const settled = S.applyPlan(JSON.parse(JSON.stringify(d)), S.planRow(d, { tally: unanimous('review'), now: NOW }), NOW);
  const copy = { ...base(), criticName: 'unknown', fullText: base().fullText.slice(0, -6), duplicateOf: 'thestage--dave-fargnoli.json' };
  const names = (r) => ((r.details && r.details.violations) || []).map((v) => v.filename);
  const other = 'thestage--unknown.json';
  assert.equal(runCheck(settled, { [other]: copy }).severity, 'ok');
  assert.deepEqual(names(runCheck(settled, { [other]: { ...copy, duplicateOf: undefined } })), [other]);
  assert.deepEqual(names(runCheck(settled, { [other]: { ...copy, contentVerification: { wrongArticle: true } } })), [other]);
  const swapped = { ...copy, fullText: 'Completely unrelated words about gardening, tulips, compost heaps, greenhouse maintenance and seasonal pruning schedules for beginners. '.repeat(12) };
  assert.deepEqual(names(runCheck(settled, { [other]: swapped })), [other], 'a refetch put another article in the copy');
  assert.ok(names(runCheck({ ...settled, wrongShow: true }, { [other]: copy })).includes(other), 'the original was excluded since: the copy is judged again');
  assert.equal(names(runCheck(base(), { [other]: copy })).length, 2, 'original never settled: both still reported');
});

// Dec 31 2026: 157 full reviews (The Stage, Guardian, Times) were not hidden, carried showNotMentioned, and the scorer
// skipped them for good. A unanimous vote lifts the mark; nothing else does.
const unscoredBase = () => { const { llmScore, assignedScore, ...d } = base(); return { ...d, showNotMentioned: true }; };
const vote = (...v) => async () => v.map((verdict, i) => ({ model: ['openai', 'gemini', 'claude'][i], verdict }));

test('an unscored review stuck on the show-not-named mark is asked about on any show, and only while that mark is the one block', (t) => {
  const { collectRows } = require('../../scripts/settle-unnamed-show-reviews.js');
  const dir = makeTmpDir(t, 'unnamed-unscored-');
  const rt = path.join(dir, 'review-texts', show.id);
  fs.mkdirSync(rt, { recursive: true });
  const write = (f, d) => fs.writeFileSync(path.join(rt, f), JSON.stringify(d, null, 2));
  write('stuck.json', unscoredBase());
  write('hidden.json', { ...unscoredBase(), url: URL + '-2', wrongProduction: true });
  write('scored.json', { ...base(), url: URL + '-3', showNotMentioned: true });
  write('unmarked.json', { ...unscoredBase(), url: URL + '-4', showNotMentioned: false });
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([{ ...show, openingDate: '2026-12-11', status: 'closed' }]));
  fs.writeFileSync(path.join(dir, 'reviews.json'), JSON.stringify({ reviews: [] }));
  const rows = () => collectRows({ dataDir: dir, now: Date.parse('2028-01-01') }).rows;
  assert.deepEqual(rows().map((r) => [r.file, r.unscored]), [[`${show.id}/stuck.json`, true]]);
  write('stuck.json', S.applyPlan(unscoredBase(), S.planRow(unscoredBase(), { tally: { outcome: 'split', counts: { review: 1, not_review: 1 }, answered: 2 }, unscored: true })));
  assert.deepEqual(rows(), [], 'a settled answer is not asked again');
  // A rebase put the mark back beside a "review" stamp for the same text: lifted again, no new vote.
  const lifted = S.applyPlan(unscoredBase(), S.planRow(unscoredBase(), { tally: unanimous('review'), unscored: true }));
  write('stuck.json', { ...lifted, showNotMentioned: true });
  assert.deepEqual(rows().map((r) => r.relift), [true]);
  // Kept unscored, then an aggregator star put it on the site: the checklist question is open again and gets its vote.
  const kept = S.applyPlan(unscoredBase(), S.planRow(unscoredBase(), { tally: { outcome: 'split', counts: { review: 1, not_review: 1 }, answered: 2 }, unscored: true }));
  write('stuck.json', { ...kept, assignedScore: 80, llmScore: { score: 80, confidence: 'high' } });
  fs.writeFileSync(path.join(dir, 'reviews.json'), JSON.stringify({ reviews: [{ showId: show.id, url: URL }] }));
  const now = collectRows({ dataDir: dir, now: NOW }).rows;
  assert.deepEqual(now.map((r) => [r.file, r.unscored]), [[`${show.id}/stuck.json`, undefined]]);
});

test('a unanimous "review" makes the stuck review scoreable and no setter marks it again; a split or not_review leaves it', async () => {
  const { isScoreable } = require('../../scripts/lib/is-scoreable.js');
  const { evaluateShowMentionGuard } = require('../../scripts/lib/review-guards.js');
  const file = `/tmp/x/${show.id}/thestage--dave-fargnoli.json`;
  const settle = (castVote) => S.settleRecord(unscoredBase(), { show, filePath: file, explain: explainExclusion, voterCount: 2, prompt: () => 'p', castVote, now: NOW, unscored: true });
  assert.equal(isScoreable(unscoredBase(), show, file), false);
  const yes = await settle(vote('review', 'review'));
  assert.equal(yes.action, 'mark-lifted');
  assert.equal(isScoreable(yes.next, show, file), true);
  assert.ok(yes.next.approvedFixes.every((f) => !/different production/.test(f.reason)));
  assert.equal(evaluateShowMentionGuard(yes.next, yes.next.fullText, 300, { valid: false, confidence: 'high' }, show).action, 'skip');
  const other = { ...yes.next, fullText: 'A different article about gardening and tulips in spring. '.repeat(40) };
  assert.equal(evaluateShowMentionGuard(other, other.fullText, 300, { valid: false, confidence: 'high' }, show).action, 'null-text', 'the vote never vouches for another text');
  for (const v of [['review', 'other_production'], ['not_review', 'not_review'], ['review', 'not_review', 'review']]) {
    const r = await settle(vote(...v));
    assert.equal(r.action, 'mark-kept', v.join());
    assert.equal(r.next.showNotMentioned, true);
    assert.equal(isScoreable(r.next, show, file), false);
  }
  assert.equal((await settle(vote('other_production', 'other_production'))).action, 'flag-wrong-production');
});

// Dec 31 2026: 24 of the 69 reviews the first round voted in (Six, Hex, Oak, Fen) still got no score. The text check that
// spots junk pages also wants the title, and refused each one for the other shows its critic compares it with.
test('a voted review that compares the show with others is handed to the scorer; an unvoted or replaced text is not', async () => {
  const { selectScorableText } = require('../../scripts/lib/scorable-text.js');
  const { assessTextQuality, qualityOptsFor } = require('../../scripts/lib/content-quality.js');
  const opts = { showTitle: show.title };
  const comparing = `${unscoredBase().fullText}Critics will think of Hamilton, The Lion King, Hadestown, Come From Away, Dear Evan Hansen and The Phantom of the Opera. The staging has closer cousins at home.`;
  const stuck = { ...unscoredBase(), url: 'https://thestage.co.uk/reviews/garrick-theatre-london', fullText: comparing }; // the link does not name it either
  assert.equal(selectScorableText(stuck, opts), null, 'the junk-page check refuses it before the vote');
  const file = `/tmp/x/${show.id}/thestage--dave-fargnoli.json`;
  const { next } = await S.settleRecord(stuck, { show, filePath: file, explain: explainExclusion, voterCount: 2, prompt: () => 'p', castVote: vote('review', 'review'), now: NOW, unscored: true });
  assert.equal(selectScorableText(next, opts).text, comparing);
  // Mid-run the scorer swaps in a trimmed copy and keeps the saved body beside it.
  const trimmed = comparing.slice(0, comparing.indexOf(' The staging'));
  assert.notEqual(assessTextQuality(trimmed, show.id, show.title, qualityOptsFor({ ...next, fullText: trimmed, __preTrimFullText: comparing })).quality, 'garbage');
  // The same review with no mark on it is found by the settler too, and is off its list once voted.
  const unmarked = { ...stuck, showNotMentioned: undefined };
  assert.equal(S.isUnscoredForMark(unmarked, show, file), true);
  assert.equal(S.isUnscoredForMark(next, show, file), false);
  // Never for a text the models did not read, in the record or fetched later.
  assert.equal(selectScorableText({ ...next, fullText: comparing.replace('cousins', 'relatives') }, opts), null);
  assert.equal(assessTextQuality(comparing.replace('cousins', 'relatives'), show.id, show.title, qualityOptsFor(next)).quality, 'garbage');
  // Nor for the end of a page too long for the vote: only its first 24,000 characters were read.
  const long = S.applyPlan({ ...stuck, fullText: comparing + ' x'.repeat(12000) + ' Hamilton. The Lion King. Hadestown. Come From Away.' }, { stamp: null });
  long.showMentionSettlement = { ...next.showMentionSettlement, boundTo: S.binding(long) };
  assert.equal(S.votedThisShow(long), true);
  assert.notEqual(qualityOptsFor(long).votedText, long.fullText);
  assert.ok(comparing && qualityOptsFor(long).votedText.startsWith(comparing));
  const split = await S.settleRecord(stuck, { show, filePath: file, explain: explainExclusion, voterCount: 2, prompt: () => 'p', castVote: vote('review', 'other_production'), now: NOW, unscored: true });
  assert.equal(selectScorableText(split.next, opts), null);
});

// SIX on tour, Dec 31 2026: a 17,000-character review ending in the site's listings, voted when models were shown 14,000.
test('a voted review longer than the models were shown is asked again with the whole text, then scored', async (t) => {
  const { collectRows } = require('../../scripts/settle-unnamed-show-reviews.js');
  const { selectScorableText } = require('../../scripts/lib/scorable-text.js');
  const opts = { showTitle: show.title };
  const footer = ' Hamilton. The Lion King. Hadestown. Come From Away. Dear Evan Hansen. The Phantom of the Opera. Kinky Boots. Jersey Boys. Spring Awakening. Mamma Mia! Miss Saigon. Sweeney Todd. The Music Man. The Sound of Music. Death of a Salesman. Death Becomes Her. The Pirates of Penzance. A Christmas Carol.';
  const body = `${unscoredBase().fullText}${' The staging keeps its nerve and the cast never drops the pace.'.repeat(250)}${footer}`;
  assert.ok(body.length > 14000 && body.length < 24000);
  const d = { ...unscoredBase(), url: 'https://thestage.co.uk/reviews/garrick-theatre-london', fullText: body, showNotMentioned: false };
  d.showMentionSettlement = { verdict: 'review', boundTo: S.binding(d) };
  assert.equal(selectScorableText(d, opts), null, 'the old vote does not speak for the end of the page');
  const dir = makeTmpDir(t, 'unnamed-long-');
  const rt = path.join(dir, 'review-texts', show.id);
  fs.mkdirSync(rt, { recursive: true });
  const file = path.join(rt, 'thestage--dave-fargnoli.json');
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([{ ...show, openingDate: '2026-12-11', status: 'closed' }]));
  fs.writeFileSync(path.join(dir, 'reviews.json'), JSON.stringify({ reviews: [] }));
  const rows = () => collectRows({ dataDir: dir, now: Date.parse('2028-01-01') }).rows.map((r) => [r.unscored, r.relift]);
  assert.deepEqual(rows(), [[true, undefined]], 'asked again, not waved through');
  const { next } = await S.settleRecord(d, { show, filePath: file, explain: explainExclusion, voterCount: 2, prompt: () => 'p', castVote: vote('review', 'review'), now: NOW, unscored: true });
  assert.equal(selectScorableText(next, opts).isExcerpt, false);
  fs.writeFileSync(file, JSON.stringify(next, null, 2));
  assert.deepEqual(rows(), [], 'and only once');
});
