// BRO-10401: 430 live pull quotes were about a different show (Dec 31 2026). Three things stop that: the picker is told
// which show it is quoting for, a publish-time check asks about every new quote, and a refused quote is never picked again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([])); // never the live show list
const C = require('../../scripts/lib/pull-quote-show-check.js');
const { dropMovedRefusals, settleRows, judgeItems, findRecord, scoredOnRefusedQuote } = require('../../scripts/settle-pull-quote-shows.js');
const { buildUserPrompt } = require('../../scripts/extract-pull-quotes.js');
const { hasUsableLlmQuote } = require('../../scripts/lib/pull-quote-guards.js');

const OTHER = 'The second play of the evening is a dreary slog that never finds its feet at all.';
const GOOD = 'The first play is a thrilling piece of theater with a magnificent lead performance.';
const THIRD = 'A film festival line that has nothing to do with the stage whatsoever, sadly for us.';
const SHOW = { id: 'first-play-2020', title: 'First Play' };

// A model that judges by the words of the quote under each "#n".
const model = (bad, answer = 'other') => async (prompt) => JSON.stringify([...prompt.matchAll(/^#(\d+)[\s\S]*?^QUOTE: (.*)$/gm)]
  .map((m) => (bad.some((b) => m[2] === b) ? { n: Number(m[1]), answer, about: 'Second Play' } : { n: Number(m[1]), answer: 'this' })));
const down = async () => { throw new Error('503'); };

function world({ quotes = [OTHER, GOOD], data = {}, models, ledger = new Map(), rows, limit = 50 } = {}) {
  const file = { name: 'paper--critic.json', path: '/x/paper--critic.json', data: { outletId: 'paper', criticName: 'A Critic', candidates: quotes, showId: SHOW.id, ...data } };
  const disk = new Map([[file.path, structuredClone(file.data)]]);
  const pick = (d) => d.pullQuote || (d.candidates || []).find((q) => !C.isRefusedQuote(q, d)) || null;
  const row = { showId: SHOW.id, outletId: 'paper', criticName: 'A Critic', pullQuote: pick(file.data), assignedScore: 80 };
  const o = {
    rows: rows || [row], showsById: { [SHOW.id]: SHOW }, ledger, limit, stop: () => false,
    each: async (items, fn) => { for (const it of items) await fn(it); },
    readShow: () => [file], reread: (f) => structuredClone(disk.get(f.path)),
    write: (p, d) => { disk.set(p, structuredClone(d)); return true; },
    pick, repick: async () => {},
    models: models || { screens: [model([OTHER]), model([OTHER])], judge: model([OTHER]) },
  };
  return { o, row, saved: () => disk.get(file.path) };
}

test('a quote about another show is taken down, the next one is checked, and the refusal is stored on the review', async () => {
  const { o, row, saved } = world();
  const stat = await settleRows(o);
  assert.equal(row.pullQuote, GOOD);
  assert.deepEqual(saved().pullQuoteOtherShow, [C.refusalKey(OTHER, SHOW.id)]);
  assert.deepEqual([stat.refused, stat.replaced, stat.blank, stat.unanswered], [1, 1, 0, 0]);
  assert.equal(o.ledger.get(C.ledgerKey(SHOW.id, GOOD)), 'ok');
  assert.equal(o.ledger.get(C.ledgerKey(SHOW.id, OTHER)), 'refused');
});

test('a refusal stays with the show it was made for: moved to its own show, the review may use the quote', async () => {
  const { o, saved } = world();
  await settleRows(o);
  assert.equal(C.isRefusedQuote(OTHER, saved()), true);
  assert.equal(C.isRefusedQuote(OTHER, { ...saved(), showId: 'second-play-2020' }), false);
  assert.equal(C.isRefusedQuote(OTHER, { showId: SHOW.id, pullQuoteOtherShow: [C.quoteHash(OTHER)] }), true, 'the first entries carry no show');
});

test('a review moved with a refusal of its old show is freed of it; refusals made for this show stay', () => {
  const ledger = new Map([[C.ledgerKey('second-play-2020', OTHER), 'refused'], [C.ledgerKey(SHOW.id, THIRD), 'refused'], [C.ledgerKey(SHOW.id, GOOD), 'refused']]);
  const list = [C.quoteHash(OTHER), C.quoteHash(THIRD), C.refusalKey(GOOD, SHOW.id)];
  const { o, saved } = world({ data: { pullQuoteOtherShow: list, candidates: [] }, ledger });
  assert.equal(dropMovedRefusals(o), 1);
  assert.deepEqual(saved().pullQuoteOtherShow, list.slice(1));
  assert.equal(dropMovedRefusals(o), 0);
  const odd = world({ data: { showId: 'old-id-2020', pullQuoteOtherShow: [C.refusalKey(OTHER, 'old-id-2020')], candidates: [] }, ledger });
  assert.equal(dropMovedRefusals(odd.o), 0, 'a file whose own id differs from its folder keeps its refusals');
});

test('a wrong replacement is refused too; with nothing left the review shows no quote', async () => {
  const bad = [OTHER, THIRD];
  const { o, row, saved } = world({ quotes: bad, models: { screens: [model(bad), model(bad)], judge: model(bad) } });
  const stat = await settleRows(o);
  assert.equal(row.pullQuote, null);
  assert.equal(saved().pullQuoteOtherShow.length, 2);
  assert.equal(stat.blank, 1);
});

test('the models are shown the text around the quote, which is how a column that moved on to another show is spotted', async () => {
  const seen = [];
  const screen = async (p) => { seen.push(p); return model([])(p); };
  const { o } = world({ data: { fullText: `First Play closes Sunday. Now to the double bill next door. ${OTHER} It runs an hour.` }, models: { screens: [screen, screen], judge: down } });
  await settleRows(o);
  assert.match(seen[0], /TEXT JUST BEFORE THE QUOTE: .*double bill next door/);
});

test('one cheap model alone never takes a quote down', async () => {
  const { o, row } = world({ models: { screens: [model([OTHER]), model([])], judge: model([]) } });
  await settleRows(o);
  assert.equal(row.pullQuote, OTHER);
});

test('models down: the site keeps its quote, nothing is recorded, and the next run asks again', async () => {
  for (const models of [{ screens: [down, down], judge: down }, { screens: [model([OTHER]), down], judge: down }, { screens: [model([]), down], judge: down }]) {
    const { o, row, saved } = world({ models });
    const stat = await settleRows(o);
    assert.equal(row.pullQuote, OTHER);
    assert.equal(stat.unanswered, 1);
    assert.equal(stat.ledger.length, 0);
    assert.equal(saved().pullQuoteOtherShow, undefined);
  }
});

test('a known answer is not asked again, and a known-refused quote is corrected without asking', async () => {
  const none = { screens: [async () => assert.fail('asked')], judge: async () => assert.fail('asked') };
  const ok = world({ models: none, ledger: new Map([[C.ledgerKey(SHOW.id, OTHER), 'ok']]) });
  assert.equal((await settleRows(ok.o)).asked, 0);
  const seeded = world({ models: none, ledger: new Map([[C.ledgerKey(SHOW.id, OTHER), 'refused'], [C.ledgerKey(SHOW.id, GOOD), 'ok']]) });
  await settleRows(seeded.o);
  assert.equal(seeded.row.pullQuote, GOOD);
});

// BRO-10449: scans of old London papers hold two columns read straight across.
test('a scrambled quote is refused although it is about the right show, and only when the stronger model agrees', async () => {
  const garbled = 'Damian Lewis is an expert at The play sprang out of playing characters who put up close observation.';
  const says = model([garbled], 'garbled');
  const { o, row, saved } = world({ quotes: [garbled, GOOD], models: { screens: [says, model([])], judge: says } });
  await settleRows(o);
  assert.equal(row.pullQuote, GOOD);
  assert.equal(C.isRefusedQuote(garbled, saved()), true);
  const kept = world({ quotes: [garbled], models: { screens: [says, says], judge: model([]) } });
  await settleRows(kept.o);
  assert.equal(kept.row.pullQuote, garbled);
  assert.match(C.buildPrompt([{ showId: SHOW.id, show: SHOW, quote: garbled }]), /"garbled": .*two newspaper columns/);
});

// The judge let a third mixed line through as the replacement of a refused one (five shows, Jan 1 2027).
test('one model is enough to call the replacement of a refused quote scrambled, in this run and in a later one', async () => {
  const garbled = 'Damian Lewis is an expert at The play sprang out of playing characters who put up close observation.';
  const mixed = 'If all this sounds a little Ah, actresses. Or should I say, daunting, take heart: lady players.';
  const first = model([garbled], 'garbled');
  const models = () => ({ screens: [model([garbled, mixed], 'garbled'), model([])], judge: first });
  const { o, row, saved } = world({ quotes: [garbled, mixed, GOOD], models: models() });
  await settleRows(o);
  assert.equal(row.pullQuote, GOOD);
  assert.equal(C.isRefusedQuote(mixed, saved()), true);
  const later = world({ quotes: [mixed, GOOD], data: { pullQuoteOtherShow: [C.refusalKey(garbled, SHOW.id)] }, models: models() });
  await settleRows(later.o);
  assert.equal(later.row.pullQuote, GOOD);
  const clean = world({ quotes: [mixed, GOOD], models: models() });
  await settleRows(clean.o);
  assert.equal(clean.row.pullQuote, mixed, 'a review with no refusal keeps the judge as referee');
  // Only for scrambled text: a lone 'another show' vote on a replacement still goes to the judge.
  const ok = { answer: 'this' };
  assert.equal(C.settle([{ answer: 'other', about: 'Second Play' }, ok], undefined, 'First Play', true), 'judge');
  assert.equal(C.settle([{ answer: 'other', about: 'Second Play' }, ok], ok, 'First Play', true), 'ok');
});

test('a quote a person typed is never taken down', async () => {
  const { o, row } = world({ data: { pullQuote: OTHER } });
  await settleRows(o);
  assert.equal(row.pullQuote, OTHER);
  // Typed back after a refusal: the person's choice stands.
  const again = world({ data: { pullQuote: OTHER, pullQuoteOtherShow: [C.quoteHash(OTHER)] }, ledger: new Map([[C.ledgerKey(SHOW.id, OTHER), 'refused']]) });
  await settleRows(again.o);
  assert.equal(again.row.pullQuote, OTHER);
});

test('a replacement nobody had time to check is not published', async () => {
  let n = 0;
  const { o, row } = world();
  o.stop = () => ++n > 1; // time is up after the first refusal
  await settleRows(o);
  assert.equal(row.pullQuote, null);
});

test('late in the run the extractor is skipped, and the next source is still checked and shown', async () => {
  const { o, row } = world();
  o.stop = (share = 1) => share < 1;
  o.repick = async () => assert.fail('no time to re-pick');
  await settleRows(o);
  assert.equal(row.pullQuote, GOOD);
});

test('a replacement the models never answered for is not published', async () => {
  let calls = 0;
  const once = async (p) => { if (++calls > 1) throw new Error('503'); return model([OTHER])(p); };
  const { o, row } = world({ models: { screens: [once], judge: model([OTHER]) } });
  const stat = await settleRows(o);
  assert.equal(row.pullQuote, null);
  assert.equal(stat.unanswered, 1);
});

test('the score is queued again only when a model scored it on the refused line and may score it again', async () => {
  const d = { showId: SHOW.id, outletId: 'paper', fullText: `First Play is here. ${OTHER} `.repeat(30), contentTier: 'complete', assignedScore: 30, scoreSource: 'llm-v6', llmScore: { keyPhrases: [{ quote: OTHER }] } };
  const asks = (over, q = OTHER) => scoredOnRefusedQuote(q, { ...d, ...over }, SHOW, '/x/paper--critic.json');
  assert.equal(asks({}), true);
  assert.equal(asks({}, GOOD), false);
  for (const scoreSource of [undefined, null, 'sentiment-strong-positive', 'manual-cleared-haiku-fallback']) assert.equal(asks({ scoreSource }), true, `${scoreSource}`);
  for (const over of [{ originalScore: '4/5 stars' }, { humanReviewScore: 70 }, { _locked: true }, { scoreSource: 'letter-grade' }, { wrongShow: true }]) assert.equal(asks(over), false, JSON.stringify(over));
  const { o, saved } = world({ data: d });
  assert.equal((await settleRows(o)).rescore, 1);
  assert.equal(saved().needsRescore, true);
});

test('answers keep their place across batches, and naming the show itself is not another show', async () => {
  const items = Array.from({ length: 23 }, (_, i) => ({ showId: SHOW.id, show: SHOW, quote: i === 17 ? OTHER : `${GOOD} ${i}` }));
  const v = await judgeItems(items, { screens: [model([OTHER]), model([OTHER])], judge: model([OTHER]) });
  assert.deepEqual(v.map((x, i) => (x === 'refuse' ? i : -1)).filter((i) => i >= 0), [17]);
  assert.equal(C.settle([{ answer: 'other', about: 'The First Play' }, { answer: 'this' }], undefined, 'First Play'), 'ok');
  assert.equal(C.settle([{ answer: 'other' }], undefined, 'First Play'), 'ok', 'no name given is no evidence');
});

test('the review file is matched by the quote it yields before the critic name', () => {
  const files = [{ name: 'paper--a.json', data: { outletId: 'paper', criticName: 'A', q: GOOD } }, { name: 'paper--b.json', data: { outletId: 'paper', criticName: 'B', q: OTHER } }];
  assert.equal(findRecord({ outletId: 'paper', criticName: 'A', pullQuote: OTHER }, files, (d) => d.q).name, 'paper--b.json');
});

test('hash and ledger: display changes do not change the id, and a refusal survives a merge of two runs', () => {
  assert.equal(C.quoteHash('“It&rsquo;s a hit,” he said.'), C.quoteHash('"It\'s a hit" he said'));
  const k = C.ledgerKey(SHOW.id, OTHER);
  assert.equal(C.parseLedger(`${k} x\n${k}\n`).get(k), 'refused');
  assert.equal(C.parseLedger(`${k}\n<<<<<<<\n${k} x\n`).get(k), 'refused');
});

test('the picker is told which show it is quoting for and sees the middle of a long column', () => {
  const column = `${'Another play entirely. '.repeat(200)} First Play is superb. ${'Another film entirely. '.repeat(200)}`;
  const p = buildUserPrompt(column, 80, '', 'First Play');
  assert.match(p, /The show: "First Play"/);
  assert.ok(p.includes('First Play is superb.'), 'the part about the show must reach the model');
  const huge = `${'x '.repeat(40000)}First Play is superb. ${'y '.repeat(40000)}`;
  assert.ok(buildUserPrompt(huge, 80, '', 'The First Play').includes('First Play is superb.'));
});

for (const showTitle of [undefined, 'Passion Play']) test(`the picker is told the show the review is filed under (file says ${showTitle}; one in five says nothing)`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-quote-title-'));
  const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
  const { setKnownShowTitlesForTest } = require('../../scripts/lib/known-show-titles.js');
  const extractor = require('../../scripts/extract-pull-quotes.js');
  const restore = useShowsFixture([{ id: SHOW.id, title: SHOW.title }]);
  setKnownShowTitlesForTest(null);
  try {
    const filePath = path.join(root, SHOW.id, 'paper--critic.json');
    fs.mkdirSync(path.dirname(filePath));
    const data = { showId: SHOW.id, showTitle, outletId: 'paper', fullText: `${'A line about the evening. '.repeat(30)}${GOOD}` };
    fs.writeFileSync(filePath, JSON.stringify(data));
    const seen = [];
    extractor._setLLMForTest(async (_system, user) => { seen.push(user); return 'NONE'; });
    await extractor.processReview({ filePath, data, score: 80 });
    assert.match(seen[0], /The show: "First Play"/);
  } finally {
    extractor._setLLMForTest(null);
    restore();
    setKnownShowTitlesForTest(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a stored quote that was refused is no longer usable, so the extractor looks again', () => {
  const data = { llmPullQuote: GOOD, fullText: `Intro line here for the piece. ${GOOD} And more.`, llmPullQuoteContextCheckedAt: '2026-12-01' };
  assert.equal(hasUsableLlmQuote(data), true);
  assert.equal(hasUsableLlmQuote({ ...data, pullQuoteOtherShow: [C.quoteHash(GOOD)] }), false);
});

test('the ledger does not cost a data commit its push fallback, and is saved after every round', async () => {
  const { disqualifyingPath } = require('../../scripts/lib/api-fallback-disqualifier-core.js');
  assert.ok(!disqualifyingPath(['data/audit/pull-quote-show-checked.txt'], require('../../scripts/lib/reconcile-merged-json.js')));
  const { o } = world();
  const rounds = [];
  o.save = (lines) => rounds.push(lines);
  await settleRows(o);
  assert.deepEqual(rounds, [[`${C.ledgerKey(SHOW.id, OTHER)} x`], [C.ledgerKey(SHOW.id, GOOD)]]);
});

for (const job of ['rebuild-fast', 'rebuild-reviews']) test(`the check runs in ${job}, after the staleness guard and before the public files are written`, () => {
  const yml = fs.readFileSync(new URL(`../../.github/workflows/${job}.yml`, import.meta.url), 'utf8');
  const at = (s) => { const i = yml.indexOf(s); assert.ok(i > 0, `missing: ${s}`); return i; };
  const step = at('node scripts/settle-pull-quote-shows.js --apply');
  assert.ok(at('id: staleness') < step && step < at('bash scripts/generate-mobile-artifacts.sh') && step < at('name: Push review-texts to private repo'));
  const attrs = fs.readFileSync(new URL('../../.gitattributes', import.meta.url), 'utf8');
  assert.match(attrs, /^data\/audit\/pull-quote-show-checked\.txt merge=union$/m);
});
