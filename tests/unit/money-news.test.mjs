// BRO-9171: money-news watch. Requires the real modules (no copied logic).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture: pointShowsAtFixture } = require('../../scripts/lib/shows-json-fixture');
process.on('exit', pointShowsAtFixture([]));
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests');
const mn = require('../../scripts/lib/money-news');
const { scanMoney, writeMoneyFindings } = require('../../scripts/poll-trade-press-rss');

const show = (slug, title) => ({ slug, title, venue: 'Test Theatre', openingDate: '2025-01-01' });
const BODY = (t) => `<html><body><p>${t}</p><p>${t}</p>${'filler text about the theatre season. '.repeat(20)}</body></html>`;

describe('moneyTopicsIn', () => {
  it('flags capitalization, running costs and losses, not unrelated news', () => {
    assert.ok(mn.moneyTopicsIn('The musical has a $12.2M budget and a $2M Tony campaign').includes('capitalization'));
    assert.ok(mn.moneyTopicsIn('Weekly running costs of $765,000').includes('runningCosts'));
    assert.ok(mn.moneyTopicsIn('The show is losing money every week').includes('losses'));
    assert.ok(mn.moneyTopicsIn('Extends through January 16, 2028').includes('closingsExtensions'));
    assert.deepEqual(mn.moneyTopicsIn('Star joins the cast for a holiday run'), []);
  });
});

describe('showsNamedInText', () => {
  it('matches the show in the body even when the headline never names it, and caps fan-out', () => {
    const cands = [show('a', 'Maybe Happy Ending'), show('b', 'Operation Mincemeat'), show('c', 'Cabaret')];
    const hits = mn.showsNamedInText('How Maybe Happy Ending overcame a start. Maybe Happy Ending cost a lot.', cands, { max: 2 });
    assert.deepEqual(hits.map(s => s.slug), ['a']);
    const many = mn.showsNamedInText('Maybe Happy Ending, Operation Mincemeat and Cabaret. Maybe Happy Ending, Operation Mincemeat and Cabaret.', cands, { max: 2 });
    assert.equal(many.length, 2);
    // a single sidebar mention of another show is not the story's subject
    const side = mn.showsNamedInText('Operation Mincemeat raised money. Operation Mincemeat recouped. Also see Cabaret.', cands);
    assert.deepEqual(side.map(s => s.slug), ['b']);
  });
});

describe('googleNewsFeedUrl / splitGoogleNewsTitle', () => {
  it('builds a per-show news query and splits the outlet suffix', () => {
    const u = mn.googleNewsFeedUrl(show('x', 'Operation Mincemeat'));
    assert.ok(u.startsWith('https://news.google.com/rss/search?q='));
    assert.ok(decodeURIComponent(u).includes('"Operation Mincemeat"'));
    assert.deepEqual(mn.splitGoogleNewsTitle('Hit musical loses money - Broadway Journal'), { headline: 'Hit musical loses money', outlet: 'Broadway Journal' });
  });
});

describe('classifyMoneyArticle + buildMoneyPendingRow', () => {
  const fake = (obj) => async () => JSON.stringify(obj);
  it('keeps fact claims only, drops malformed ones, builds a pending row with figures', async () => {
    const v = await mn.classifyMoneyArticle('Maybe Happy Ending', 'https://x/y', BODY('x'), {
      openaiFn: fake({ productionMatch: 'exact', confidence: 'high', articleDate: '2025-06-10', claims: [
        { topic: 'runningCosts', field: 'weeklyRunningCost', value: 765000, kind: 'fact', evidence: 'weekly running costs of $765,000' },
        { topic: 'capitalization', field: 'capitalization', value: 'lots', kind: 'fact' },
        { topic: 'recoupment', field: 'recouped', value: true, kind: 'projection' },
        { topic: 'x', field: 'nonsense', value: 1 },
      ] }),
    });
    assert.equal(v.claims.length, 2);
    const row = mn.buildMoneyPendingRow(v, { url: 'https://x/y', host: 'x', headline: 'h', now: '2026-12-11T00:00:00Z' });
    assert.equal(row.weeklyRunningCost, 765000);
    assert.equal(row.capitalization, undefined);
    assert.equal(row.detectedBy, 'money-news-watch');
    assert.equal(row.moneyClaims.length, 1);
  });
  it('returns no row for projections only, a low-confidence or wrong-production verdict', () => {
    const base = { articleDate: null, claims: [{ field: 'recouped', value: true, kind: 'projection' }] };
    assert.equal(mn.buildMoneyPendingRow({ ...base, productionMatch: 'exact', confidence: 'high' }, { now: 'n' }), null);
    const fact = [{ field: 'capitalization', value: 5e6, kind: 'fact' }];
    assert.equal(mn.buildMoneyPendingRow({ claims: fact, productionMatch: 'different-production', confidence: 'high' }, { now: 'n' }), null);
    assert.equal(mn.buildMoneyPendingRow({ claims: fact, productionMatch: 'exact', confidence: 'low' }, { now: 'n' }), null);
  });
  it('short body is unfetched, not a claim', async () => {
    const v = await mn.classifyMoneyArticle('X', 'u', '<p>hi</p>', { openaiFn: fake({}) });
    assert.deepEqual(v.claims, []);
  });
});

describe('scanMoney (replayed items, headline never names the show)', () => {
  const cands = [show('maybe-happy-ending', 'Maybe Happy Ending'), show('operation-mincemeat', 'Operation Mincemeat')];
  const counters = () => ({ llmCalls: 0, perFeed: {} });
  const mk = (title, desc) => ({ title, description: desc, link: 'https://trade.example/' + encodeURIComponent(title), pubDate: new Date() });
  const run = async (item, verdictClaims) => scanMoney([item], { outletId: 'f' }, cands, counters(), new Map(), {
    fetchPage: async () => BODY(`${item.title}. Maybe Happy Ending and its investors.`),
    classify: async () => ({ claims: verdictClaims, productionMatch: 'exact', confidence: 'high', articleDate: '2026-12-10' }),
  });
  it('capitalization story', async () => {
    const out = await run(mk('Tony winner raised $14M from investors', ''), [{ topic: 'capitalization', field: 'capitalization', value: 14e6, kind: 'fact', evidence: 'e' }]);
    assert.equal(out.length, 1); assert.equal(out[0].row.capitalization, 14e6); assert.ok(out[0].topics.includes('capitalization'));
  });
  it('running costs story', async () => {
    const out = await run(mk('Inside the weekly running costs of a Broadway hit', ''), [{ topic: 'runningCosts', field: 'weeklyRunningCost', value: 765000, kind: 'fact', evidence: 'e' }]);
    assert.equal(out[0].row.weeklyRunningCost, 765000);
  });
  it('losses story', async () => {
    const out = await run(mk('Why a Tony winner is still losing money', ''), [{ topic: 'losses', field: 'netLoss', value: 2e6, kind: 'fact', evidence: 'e' }]);
    assert.equal(out[0].row.moneyClaims[0].field, 'netLoss');
  });
  it('non-money item makes no fetch and no LLM call', async () => {
    const c = counters(); let fetched = 0;
    const out = await scanMoney([mk('Star joins cast', 'new cast announced')], { outletId: 'f' }, cands, c, new Map(), { fetchPage: async () => { fetched++; return ''; }, classify: async () => { throw new Error('no'); } });
    assert.equal(out.length, 0); assert.equal(fetched, 0); assert.equal(c.llmCalls, 0);
  });
});

describe('writeMoneyFindings', () => {
  it('writes a pending row, a news-hit trigger and a ledger line; keeps an existing rss-poller row owner', (t) => {
    const dir = makeTmpDir(t, 'money-');
    const paths = { pending: path.join(dir, 'p.json'), queue: path.join(dir, 'q.json'), ledger: path.join(dir, 'l.json') };
    fs.writeFileSync(paths.pending, JSON.stringify({ shows: { s1: { detectedBy: 'rss-poller', recouped: true, confidence: 'high', sourceHost: 'variety.com' } } }));
    const row = { detectedBy: 'money-news-watch', confidence: 'medium', sourceHost: 'h.com', capitalization: 9e6, sourceDate: '2026-12-10', moneyClaims: [{ field: 'capitalization', value: 9e6, kind: 'fact' }] };
    writeMoneyFindings([{ show: { slug: 's1' }, url: 'https://h.com/a', host: 'h.com', row, topics: ['capitalization'], publishedAt: null }, { show: { slug: 's2' }, url: 'https://h.com/b', host: 'h.com', row, topics: ['capitalization'], publishedAt: null }], paths);
    const p = JSON.parse(fs.readFileSync(paths.pending));
    assert.equal(p.shows.s1.detectedBy, 'rss-poller'); assert.equal(p.shows.s1.confidence, 'high'); assert.equal(p.shows.s1.capitalization, 9e6);
    assert.equal(p.shows.s2.detectedBy, 'money-news-watch');
    const q = JSON.parse(fs.readFileSync(paths.queue));
    assert.deepEqual(q.shows.sort(), ['s1', 's2']); assert.equal(q.triggers.s1, 'news-hit');
    assert.equal(JSON.parse(fs.readFileSync(paths.ledger)).entries.length, 2);
  });
});
