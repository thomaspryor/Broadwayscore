// BRO-10449: one sentence stood under two critics on 93 shows (Jan 1 2027). Three things stop that: the lines of other
// reviews a page prints under its own are neither quoted nor scored, each quote is compared with the show's other reviews
// before publishing, and a refused line is never picked again for that critic while it stays on its author's review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([])); // never the live show list
const C = require('../../scripts/lib/pull-quote-show-check.js');
const { otherCriticsBlockStart, stripOtherCriticsBlock } = require('../../scripts/lib/other-critics-block.js');
const { borrowedRows } = require('../../scripts/lib/borrowed-quotes.js');
const { findBorrowed, settleRows } = require('../../scripts/settle-pull-quote-shows.js');
const { pullQuoteSourceText, hasUsableLlmQuote } = require('../../scripts/lib/pull-quote-guards.js');
const { getBestTextForScoring } = require('../../scripts/lib/text-quality.js');
const { isOtherCriticsScore, OTHER_CRITICS_RESCORE_REASON, OTHER_CRITICS_FIX_AT } = require('../../scripts/lib/rescore-flagging.js');

// Two reviews share no run of seven words unless a test puts one there.
const filler = (who) => Array.from({ length: 12 }, (_, i) => `${who} on moment ${who.length}${i} of the ${['set', 'cast', 'score', 'lighting'][i % 4]}, ${who} says.`).join(' ');
const MINE = 'The leading lady finds a bruised tenderness that nobody else on this stage can match.';
const THEIRS = 'A fresh and delicious musical with an excellent ratio of sweet to tart throughout the evening.';
const STRIP = `"${THEIRS}"David Cote for Time Out New York "The pie is stale, and the songs are staler still."Marilyn Stasio for Variety "Warm, funny and wise."Mark Kennedy for Associated Press`;
const PAGE = `${filler('Miller')} ${MINE} (Photo by Joan Marcus) ${STRIP}`;
const SHOW = { id: 'pie-show-2016', title: 'Pie Show' };
const rec = (outletId, criticName, fullText, more = {}) => ({ showId: SHOW.id, outletId, criticName, fullText, url: `https://example.com/${outletId}/${criticName.replace(/\W+/g, '-')}`, ...more });
const row = (d, pullQuote) => ({ showId: SHOW.id, outletId: d.outletId, criticName: d.criticName, url: d.url, pullQuote, assignedScore: 80 });
const files = (...ds) => ds.map((data, i) => ({ name: `${data.outletId}--${i}.json`, path: `/x/${i}.json`, data }));
const verdicts = (rows, ds, title = SHOW.title) => { const m = borrowedRows(rows, files(...ds), title); return rows.map((r) => (m.get(r) ? `${m.get(r).verdict}:${m.get(r).rule}` : 'own')); };

test('the strip of other reviews under a page is found, and the critic keeps everything above it', () => {
  const at = otherCriticsBlockStart(PAGE, 'nytg');
  assert.equal(PAGE.slice(at), STRIP);
  assert.ok(stripOtherCriticsBlock(PAGE, 'nytg').endsWith('(Photo by Joan Marcus)'));
  const headed = `${filler('Wexler')} Here's what the other critics had to say… A good-natured show. New York Times`;
  assert.match(headed.slice(otherCriticsBlockStart(headed, 'broadway-blog')).trim(), /^Here's what the other critics/);
  const caps = `${filler('Bird')} NICHOLAS DE JONGH of the EVENING STANDARD says, "Thank you for the music." BENEDICT NIGHTINGALE for THE TIMES says, "I left happy."`;
  assert.match(caps.slice(otherCriticsBlockStart(caps, 'london-theatre')), /^NICHOLAS DE JONGH/);
});

test('a heading marks the start even when the critic quotes a line of the play further up', () => {
  const t = `${filler('Harms')} "The rich are criminals," he sings. ${filler('Harms again')} WHAT THE OTHER CRITICS SAID ${STRIP}`;
  assert.match(t.slice(otherCriticsBlockStart(t, 'nytg')).trim(), /^WHAT THE OTHER CRITICS SAID/);
});

test('a review that quotes the play, a title or one colleague in passing is not cut', () => {
  const quoting = `${filler('Green')} "I want to be happy," she says. Ben Brantley, The New York Times, once called it "a pie in the face." ${filler('Green again')}`;
  assert.equal(otherCriticsBlockStart(quoting, 'nytimes'), -1);
  const linked = `${filler('Green')} "A pie in the face," Ben Brantley, The New York Times, once wrote of it. ${MINE} ${filler('Green again')} ${STRIP} External links to full reviews`;
  assert.ok(stripOtherCriticsBlock(linked, 'nytg').includes(MINE), 'a links line at the foot does not turn an earlier mention into the strip');
  const passing = `${filler('Green')} "A pie in the face," Ben Brantley, The New York Times. "She sings well," he adds. ${MINE} ${filler('Green again').repeat(3)} ${STRIP}`;
  assert.ok(stripOtherCriticsBlock(passing, 'nytg').includes(MINE) && !stripOtherCriticsBlock(passing, 'nytg').includes('staler still'));
  const capsInside = `${filler('Green')} JOHN SIMON for BLOOMBERG and BEN BRANTLEY of THE NEW YORK TIMES disagreed. ${filler('Green again').repeat(3)}`;
  assert.equal(otherCriticsBlockStart(capsInside, 'nytg'), -1);
  const prose = `${filler('Green')} She sings well. What other critics said about act two is wrong. ${filler('Green again')}`;
  assert.equal(otherCriticsBlockStart(prose, 'variety'), -1);
  // The first cutting lost its opening mark: the critic's own line further up is not taken for it.
  const torn = `${filler('Green')} At the end she shouts: "We are home!" The second act collapses all the same. ${filler('Greene').repeat(3)} a ruined evening"Ben Brantley for New York Times ${STRIP}`;
  assert.ok(stripOtherCriticsBlock(torn, 'nytg').includes('The second act collapses all the same.'));
  assert.equal(otherCriticsBlockStart(`${STRIP} ${filler('Roundup')}`, 'nytg'), -1, 'a page that opens with cuttings is not a review with a strip under it');
});

test('a line from the strip is never this critic\'s quote: not stored, not picked, not offered to the extractor', () => {
  const d = rec('nytg', 'Marc Miller', PAGE, { llmPullQuote: THEIRS });
  assert.equal(C.isRefusedQuote(THEIRS, d), true);
  assert.equal(C.isRefusedQuote(MINE, d), false);
  assert.equal(hasUsableLlmQuote(d), false);
  assert.equal(hasUsableLlmQuote({ ...d, llmPullQuote: MINE.replace('bruised tenderness that', 'bruised tenderness … that') }), true, 'the critic\'s own line with a repaired detail stays');
  assert.ok(!pullQuoteSourceText(d, SHOW.title).includes('ratio of sweet'));
  assert.ok(pullQuoteSourceText(d, SHOW.title).includes(MINE));
});

test('the scorer reads the critic\'s own part only, and a score made with the strip is queued once', () => {
  const d = rec('nytg', 'Marc Miller', PAGE, { contentTier: 'complete' });
  const { text, type } = getBestTextForScoring(d);
  assert.equal(type, 'fullText');
  assert.ok(text.includes(MINE) && !text.includes('staler still') && !text.includes('Warm, funny'));
  const scored = { ...d, assignedScore: 70, llmMetadata: { scoredAt: '2026-10-01T00:00:00Z', textSource: { type: 'fullText' } } };
  assert.equal(isOtherCriticsScore(scored), true);
  assert.equal(isOtherCriticsScore({ ...scored, fullText: `${filler('Miller')} ${MINE}` }), false);
  const short = { ...scored, fullText: `${filler('M').slice(0, 320)} ${STRIP}`, bwwExcerpt: `${MINE} It is a triumph and highly recommended.` };
  assert.equal(isOtherCriticsScore(short), true, 'queued also when an excerpt outranks what is left of the page');
  assert.equal(isOtherCriticsScore({ ...scored, humanReviewScore: 66 }), false, 'a score set by hand is never replaced');
  assert.equal(isOtherCriticsScore({ ...scored, scoreSource: 'explicit-rating' }), false);
  assert.equal(isOtherCriticsScore({ ...scored, rescoreReason: OTHER_CRITICS_RESCORE_REASON }), false);
  assert.equal(isOtherCriticsScore({ ...scored, llmMetadata: { ...scored.llmMetadata, scoredAt: OTHER_CRITICS_FIX_AT } }), false);
});

test('a quote that stands only in a colleague\'s text is the colleague\'s, shown twice or not', () => {
  const a = rec('nysr', 'Ann Able', `${filler('Able')} ${MINE}`);
  const b = rec('nysr', 'Bob Baker', `${filler('Baker')} ${THEIRS}`);
  assert.deepEqual(verdicts([row(a, THEIRS), row(b, THEIRS)], [a, b]), ['borrowed:only-in-theirs', 'own']);
  assert.deepEqual(verdicts([row(a, THEIRS), row(b, null)], [a, b]), ['borrowed:only-in-theirs', 'own']);
  assert.deepEqual(verdicts([row(a, MINE), row(b, THEIRS)], [a, b]), ['own', 'own']);
  const bare = rec('paper', 'Cy Cole', '');
  assert.deepEqual(verdicts([row(bare, THEIRS), row(b, THEIRS)], [bare, b]), ['borrowed:theirs-no-own-text', 'own']);
});

test('the colleague is not the author when they quote this critic, run a roundup, or have no name', () => {
  const a = rec('paper', 'Ann Able', '');
  const quoting = rec('blog', 'Bob Baker', `${filler('Baker')} As Ann Able wrote, "${THEIRS}" ${filler('more')}`);
  assert.deepEqual(verdicts([row(a, THEIRS), row(quoting, null)], [a, quoting]), ['own', 'own']);
  const others = ['Cy Cole', 'Di Dunn', 'Ed Eads'].map((n) => rec(`o-${n.slice(0, 2)}`, n, `${filler(n)}`));
  const roundup = rec('site', 'Bob Baker', `Cy Cole: dull. Di Dunn: fine. Ed Eads: great. ${filler('Baker')} ${THEIRS}`);
  const all = [a, roundup, ...others];
  assert.equal(verdicts(all.map((d, i) => row(d, i ? null : THEIRS)), all)[0], 'own');
  const wire = rec('site2', 'Unknown', `${filler('wire')} ${THEIRS}`);
  assert.deepEqual(verdicts([row(a, THEIRS), row(wire, null)], [a, wire]), ['own', 'own']);
});

test('both texts hold the line: a credit to the colleague or a scanned page without a link decides', () => {
  const b = rec('guardian', 'Bob Baker', `${filler('Baker')} ${THEIRS}`);
  const week = rec('theweek', 'Ann Able', `${filler('Able')} "${THEIRS}" said Bob Baker in The Guardian. ${filler('tail')}`);
  assert.deepEqual(verdicts([row(week, THEIRS), row(b, THEIRS)], [week, b]), ['borrowed:credited-to-them', 'own']);
  const nameless = { ...week, criticName: 'Unknown' };
  assert.deepEqual(verdicts([row(nameless, THEIRS), row(b, THEIRS)], [nameless, b]), ['own', 'own'], 'the name near the line may be the missing byline');
  const scan = rec('mail', 'Cy Cole', `${filler('Cole')} ${THEIRS}`, { url: null });
  assert.deepEqual(verdicts([row(scan, THEIRS), row(b, THEIRS)], [scan, b]), ['borrowed:print-scan', 'own']);
  const scan2 = rec('times', 'Di Dunn', `${filler('Dunn')} ${THEIRS}`, { url: null });
  assert.deepEqual(verdicts([row(scan, THEIRS), row(scan2, THEIRS)], [scan, scan2]), ['unclear:in-both', 'unclear:in-both']);
  const stock = rec('blog', 'Ed Eads', `${filler('Eads')} ${THEIRS}`);
  assert.deepEqual(verdicts([row(stock, THEIRS), row(b, THEIRS)], [stock, b]), ['own', 'own'], 'each wrote the same stock line at their own link');
});

test('one article filed under two credits is a double count, not a borrowed quote; a shared long title is neither', () => {
  const text = `${filler('Same')} ${THEIRS}`;
  const a = rec('paper', 'Ann Able', text);
  const b = rec('blog', 'Bob Baker', `${text} Reprinted.`);
  assert.deepEqual(verdicts([row(a, THEIRS), row(b, THEIRS)], [a, b]), ['own', 'own']);
  const title = 'For Everyone Who Has Ever Waited In The Rain For A Ticket That Never Came';
  const c = rec('p1', 'Cy Cole', `${filler('Cole')}`, { url: null });
  const d = rec('p2', 'Di Dunn', `${filler('Dunn')} ${title} is a mess of an evening with little to say.`);
  assert.deepEqual(verdicts([row(c, `${title} is a joy from the first note to the very last one.`), row(d, null)], [c, d], title), ['own', 'own']);
  const bare = [rec('p3', 'Ed Eads', ''), rec('p4', 'Fi Ford', '')];
  assert.deepEqual(verdicts([row(bare[0], `${title} is a joy from the first note to the very last one.`), row(bare[1], `${title} is a slog that no amount of good will can rescue.`)], bare, title), ['own', 'own'], 'two different lines that open with the title');
});

test('a review is matched by its link when the row has no byline or another spelling', () => {
  const a = rec('blog', 'Unknown', filler('Able'));
  const b = rec('paper', 'Bob Baker', `${filler('Baker')} ${THEIRS}`);
  assert.deepEqual(verdicts([{ ...row(a, THEIRS), criticName: null }, row(b, THEIRS)], [a, b]), ['borrowed:only-in-theirs', 'own']);
  assert.deepEqual(verdicts([{ ...row(a, THEIRS), criticName: 'Anne  Able' }, row(b, THEIRS)], [a, b]), ['borrowed:only-in-theirs', 'own']);
});

test('no text holds a line shown on two critics: it is shown on neither', () => {
  const a = rec('paper', 'Ann Able', filler('Able'));
  const b = rec('blog', 'Bob Baker', filler('Baker'));
  assert.deepEqual(verdicts([row(a, THEIRS), row(b, THEIRS)], [a, b]), ['unclear:in-neither', 'unclear:in-neither']);
});

for (const first of ['borrower', 'author']) test(`before publishing, the line is taken off the wrong critic, replaced and checked, and stays on its author (${first} first on disk)`, async () => {
  const a = rec('nysr', 'Ann Able', `${filler('Able')} ${MINE}`, { candidates: [THEIRS, MINE] });
  const b = rec('nysr', 'Bob Baker', `${filler('Baker')} ${THEIRS}`, { candidates: [THEIRS] });
  const fs = first === 'author' ? files(b, a) : files(a, b);
  const pathOf = (d) => fs.find((f) => f.data.criticName === d.criticName).path;
  const disk = new Map(fs.map((f) => [f.path, structuredClone(f.data)]));
  const rows = [row(a, THEIRS), row(b, THEIRS)];
  const ledger = new Map([[C.ledgerKey(SHOW.id, THEIRS), 'ok']]); // the show check passed it: it is about the right show
  const ok = async (p) => JSON.stringify([...p.matchAll(/^#(\d+)/gm)].map((m) => ({ n: Number(m[1]), answer: 'this' })));
  const o = {
    rows, showsById: { [SHOW.id]: SHOW }, ledger, limit: 50, stop: () => false,
    each: async (items, fn) => { for (const it of items) await fn(it); },
    readShow: () => fs, reread: (f) => structuredClone(disk.get(f.path)),
    write: (p, d) => { disk.set(p, structuredClone(d)); return true; },
    pick: (d) => d.pullQuote || (d.candidates || []).find((q) => !C.isRefusedQuote(q, d)) || null,
    repick: async () => {}, models: { screens: [ok, ok], judge: ok },
  };
  o.borrowed = findBorrowed(o);
  const stat = await settleRows(o);
  assert.deepEqual(rows.map((r) => r.pullQuote), [MINE, THEIRS]);
  assert.deepEqual([stat.refused, stat.borrowed, stat.replaced], [1, 1, 1]);
  assert.deepEqual(disk.get(pathOf(a)).pullQuoteOtherCritic, [C.refusalKey(THEIRS, SHOW.id) + C.WHILE_ABSENT]);
  const mended = { ...disk.get(pathOf(a)), fullText: `${filler('Able')} ${THEIRS}` };
  assert.equal(C.isRefusedQuote(THEIRS, disk.get(pathOf(a))), true);
  assert.equal(C.isRefusedQuote(THEIRS, mended), false, 'the right text arrived later and holds the line');
  assert.equal(disk.get(pathOf(a)).pullQuoteOtherShow, undefined);
  assert.equal(disk.get(pathOf(b)).pullQuoteOtherCritic, undefined, 'the author keeps the line on the next rebuild too');
  assert.equal(ledger.get(C.ledgerKey(SHOW.id, THEIRS)), 'ok', 'the ledger is per show: a refusal there would take the line off its author too');
  assert.equal(findBorrowed(o).size, 0);
});

test('the line picked in place of a wrong-show quote is compared with the other reviews in the same run', async () => {
  const WRONG = 'The second play of the evening is a dreary slog that never finds its feet at all.';
  const a = rec('nysr', 'Ann Able', `${filler('Able')} ${MINE}`, { candidates: [WRONG, THEIRS, MINE] });
  const b = rec('nysr', 'Bob Baker', `${filler('Baker')} ${THEIRS}`, { candidates: [THEIRS] });
  const fs = files(b, a);
  const disk = new Map(fs.map((f) => [f.path, structuredClone(f.data)]));
  const rows = [row(a, WRONG), row(b, THEIRS)];
  const ask = async (p) => JSON.stringify([...p.matchAll(/^#(\d+)[\s\S]*?^QUOTE: (.*)$/gm)].map((m) => ({ n: Number(m[1]), ...(m[2] === WRONG ? { answer: 'other', about: 'Second Play' } : { answer: 'this' }) })));
  const o = {
    rows, showsById: { [SHOW.id]: SHOW }, ledger: new Map(), limit: 50, stop: () => false,
    each: async (items, fn) => { await Promise.all(items.map(fn)); },
    readShow: () => fs, reread: (f) => structuredClone(disk.get(f.path)),
    write: (p, d) => { disk.set(p, structuredClone(d)); return true; },
    pick: (d) => (d.candidates || []).find((q) => !C.isRefusedQuote(q, d)) || null,
    repick: async () => {}, models: { screens: [ask, ask], judge: ask },
  };
  o.borrowed = findBorrowed(o);
  await settleRows(o);
  assert.deepEqual(rows.map((r) => r.pullQuote), [MINE, THEIRS]);
});

// One critic's review is filed in the earlier run and copied to the later one, where colleagues reviewed too.
function carriedOver(candidates, colleagues) {
  const LATER = { id: 'pie-show-2017', title: 'Pie Show' };
  const own = rec('nysr', 'Ann Able', `${filler('Able')} ${MINE}`, { candidates });
  const stray = { ...own, showId: LATER.id, wrongProduction: true }; // a second, unused file of the same review in the later run's folder
  const others = colleagues.map(([name, line]) => ({ ...rec(name.split(' ')[1].toLowerCase(), name, `${filler(name.split(' ')[1])} ${line}`, { candidates: [line] }), showId: LATER.id }));
  const at = (show, data) => ({ name: `${data.outletId}--x.json`, path: `/${show}/${data.outletId}--x.json`, data });
  const folders = { [SHOW.id]: [at(SHOW.id, own)], [LATER.id]: [stray, ...others].map((d) => at(LATER.id, d)) };
  const disk = new Map(Object.values(folders).flat().map((f) => [f.path, structuredClone(f.data)]));
  const source = row(own, candidates[0]);
  const copy = { ...source, showId: LATER.id, inheritedFromShowId: SHOW.id };
  const rows = [source, copy, ...others.map((d) => ({ ...row(d, d.candidates[0]), showId: LATER.id }))];
  const ok = async (p) => JSON.stringify([...p.matchAll(/^#(\d+)/gm)].map((m) => ({ n: Number(m[1]), answer: 'this' })));
  const o = {
    rows, showsById: { [SHOW.id]: SHOW, [LATER.id]: LATER }, ledger: new Map(), limit: 50, stop: () => false,
    each: async (items, fn) => { for (const it of items) await fn(it); },
    readShow: (id) => folders[id], reread: (f) => structuredClone(disk.get(f.path)),
    write: (p, d) => { disk.set(p, structuredClone(d)); return true; },
    pick: (d) => (d.candidates || []).find((q) => !C.isRefusedQuote(q, d)) || null,
    repick: async () => {}, models: { screens: [ok, ok], judge: ok },
  };
  o.borrowed = findBorrowed(o);
  return { o, rows, refusedOn: (show) => (disk.get(`/${show}/nysr--x.json`).pullQuoteOtherCritic || []).length, LATER };
}

test('a review carried over from an earlier run is corrected where it was copied from, so the next rebuild copies the right line', async () => {
  const { o, rows, refusedOn, LATER } = carriedOver([THEIRS, MINE], [['Bob Baker', THEIRS]]);
  await settleRows(o);
  assert.deepEqual(rows.map((r) => r.pullQuote), [MINE, MINE, THEIRS]);
  assert.deepEqual([refusedOn(SHOW.id), refusedOn(LATER.id)], [1, 0]);
});

test('the next pick for a carried-over review is compared with the critics of the later run too', async () => {
  const CALS = 'A third helping of pastry jokes lands harder than any of the ballads in the second act.';
  const { o, rows } = carriedOver([THEIRS, CALS, MINE], [['Bob Baker', THEIRS], ['Cal Cook', CALS]]);
  await settleRows(o);
  assert.deepEqual(rows.map((r) => r.pullQuote), [MINE, MINE, THEIRS, CALS]);
});

test('a copy whose source row is gone is still corrected in the folder it was copied from', async () => {
  const { o, rows, refusedOn, LATER } = carriedOver([THEIRS, MINE], [['Bob Baker', THEIRS]]);
  o.rows.splice(0, 1);
  o.borrowed = findBorrowed(o);
  await settleRows(o);
  assert.deepEqual(rows.map((r) => r.pullQuote), [MINE, THEIRS]);
  assert.deepEqual([refusedOn(SHOW.id), refusedOn(LATER.id)], [1, 0]);
});
