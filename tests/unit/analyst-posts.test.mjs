// The second way to read the weekly analyst's posts (BRO-10135). Invented
// figures in the dataset's real markup: entities, no bold, varied dashes.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const reader = require('../../scripts/lib/analyst-posts.js');
const { extractCostsFromPost, extractWeeklyFinancialsFromPost } = require('../../scripts/lib/reddit-grosses.js');
const { isAnalystReaderEnabled } = require('../../scripts/lib/reddit-status.js');

const show = (heading) => `      &#x27A1;${heading} $1.2 million gross, 90% capacity, $120 atp (Up ~$30k from last week).
      
      Gross Less-Fees: $1.05 million; Estimated Weekly Operating Cost: $800k/week; Estimated Profit (Loss): $0-($100k)
      
      Don&apos;t read into it - $5 more a seat.
      
      Estimated percentage recouped: 10%-30%
      
`;
const TEXT = show('&#xA0;  Alpha  &#xA0;-&#xA0;') + show('  Beta Club-  &#xA0;') + show('  Gamma: A True Show  -&#xA0;') +
  '      &#x27A1; Play Roundup :\n      \n       Delta - Back up again.\n';
const record = (over = {}) => ({
  post_id: 't3_1abc23', url: 'https://www.reddit.com/r/Broadway/comments/1abc23/grosses_analysis/', user_posted: 'Boring_Waltz_9545',
  community_name: 'Broadway', title: 'GROSSES ANALYSIS- Week Ending December 20', date_posted: '2026-12-23T02:30:10.911Z', description_markdown: TEXT, ...over,
});
const NOW = Date.parse('2026-12-29T00:00:00Z');

describe('normalizeCollectedPost', () => {
  test('the existing parsers read every show, cost and range', () => {
    const post = reader.normalizeCollectedPost(record(), NOW);
    assert.deepEqual(extractCostsFromPost(post.selftext), ['Alpha', 'Beta Club', 'Gamma: A True Show'].map((showName) => ({ showName, cost: 800000 })));
    const rows = extractWeeklyFinancialsFromPost(post.selftext);
    assert.deepEqual(rows.map((r) => [r.showName, r.gross, r.recoupedLow, r.recoupedHigh]), ['Alpha', 'Beta Club', 'Gamma: A True Show'].map((n) => [n, 1.2e6, 10, 30]));
    assert.deepEqual(extractCostsFromPost(TEXT), [], 'the raw text parses to nothing, which is why it is normalized');
    assert.equal(post.id, '1abc23');
    assert.equal(post.created_utc, Math.floor(Date.parse('2026-12-23T02:30:10.911Z') / 1000));
    assert.equal(post.permalink, '/r/Broadway/comments/1abc23/grosses_analysis/');
  });
  test('a heading in another form never leaves its figures with the show above', () => {
    for (const heading of ['Play B - \\~$700k gross', 'Play B - $*1.0 million gross*', 'Play B - gross N/A', 'Play B']) {
      const text = `&#x27A1; Alpha - $1.2 million gross\n\nno cost this week\n\n&#x27A1; ${heading}\n\nEstimated Weekly Operating Cost: $500k/week`;
      assert.deepEqual(extractCostsFromPost(reader.normalizeCollectedText(text)), [{ showName: 'Play B', cost: 500000 }], heading);
    }
  });
  test('refuses another author, subreddit, post id, host or a future date', () => {
    for (const over of [{ user_posted: 'someone' }, { community_name: 'AMA' }, { post_id: 't3_9zzz99' }, { error: 'dead page' },
      { url: 'https://example.com/r/Broadway/comments/1abc23/x/' }, { date_posted: '2027-03-01T00:00:00Z' }, { date_posted: null }]) {
      assert.equal(reader.normalizeCollectedPost(record(over), NOW), null, JSON.stringify(over));
    }
  });
});

describe('readNewPosts', () => {
  const serp = (...urls) => async () => urls.map((url) => ({ url }));
  const jobs = (search, collect) => {
    const calls = [];
    return { calls, runJob: async (_token, query, inputs) => { calls.push({ query, inputs }); const r = query ? search : collect; if (r instanceof Error) throw r; return r; } };
  };
  const base = { token: 't', enabled: true };

  test('no token or a switched-off reader makes no call', async () => {
    const j = jobs([record()], []);
    for (const off of [{ token: '' }, { enabled: false }]) {
      assert.deepEqual(await reader.readNewPosts({ ...base, ...off, runJob: j.runJob, serpQuery: () => assert.fail('searched') }), { ok: false, posts: [] });
    }
    assert.equal(j.calls.length, 0);
  });
  test('finds the post by web search when the Reddit search fails', async () => {
    const j = jobs(new Error('down'), [record()]);
    const r = await reader.readNewPosts({ ...base, runJob: j.runJob, serpQuery: serp('https://www.google.com/url?x=1', record().url) });
    assert.equal(r.ok, true);
    assert.deepEqual(r.posts.map((p) => p.id), ['1abc23']);
    assert.deepEqual(j.calls.find((c) => !c.query).inputs, [{ url: record().url }]);
  });
  test('collects known posts we hold no copy of, never one we do', async () => {
    const j = jobs([], []);
    await reader.readNewPosts({ ...base, runJob: j.runJob, haveIds: ['held11'], wantIds: ['held11', 'want22'] });
    assert.deepEqual(j.calls.find((c) => !c.query).inputs, [{ url: 'https://www.reddit.com/r/Broadway/comments/want22/' }]);
  });
  test('a post whose layout our parser cannot read is not returned as data', async () => {
    const j = jobs([record({ description_markdown: 'a new layout' })], null);
    assert.deepEqual((await reader.readNewPosts({ ...base, runJob: j.runJob })).posts, []);
  });
  test('an answer with no readable post is a failure, not an empty success', async () => {
    const twice = 'Estimated Weekly Operating Cost: $500k/week\n';
    for (const bad of [[], [{ error: 'blocked' }], [record({ description_markdown: 'a new layout' })], [record({ description_markdown: `&#x27A1; Alpha - $1m\n${twice}${twice}` })]]) {
      assert.equal((await reader.readNewPosts({ ...base, runJob: jobs(bad, null).runJob })).ok, false);
    }
  });
  test('an emptied copy never replaces one with figures', () => {
    const good = reader.normalizeCollectedPost(record(), NOW);
    assert.deepEqual(reader.mergePosts([good], [{ ...good, selftext: '[removed]' }]), [good]);
  });
  test('everything down is not ok and does not throw', async () => {
    const j = jobs(new Error('x'), new Error('y'));
    assert.deepEqual(await reader.readNewPosts({ ...base, runJob: j.runJob, wantIds: ['want22'], serpQuery: async () => { throw new Error('z'); } }), { ok: false, posts: [] });
  });
});

// Files in memory: nothing is written, so there is nothing to clean up.
function memoryFiles(t) {
  const files = new Map();
  t.mock.method(fs, 'readFileSync', (file) => {
    if (!files.has(file)) throw new Error('ENOENT');
    return files.get(file);
  });
  t.mock.method(fs, 'writeFileSync', (file, data) => { files.set(file, data); });
  t.mock.method(fs, 'mkdirSync', () => {});
  t.mock.method(fs, 'renameSync', (from, to) => { files.set(to, files.get(from)); files.delete(from); });
  return files;
}

test('the reader is off unless the config says on', (t) => {
  const files = memoryFiles(t);
  const file = '/config.json';
  assert.equal(isAnalystReaderEnabled({ file }), false);
  for (const [cfg, on] of [[{ reddit: {} }, false], [{ reddit: { analystReader: { enabled: false } } }, false], [{ reddit: { analystReader: { enabled: true } } }, true]]) {
    files.set(file, JSON.stringify(cfg));
    assert.equal(isAnalystReaderEnabled({ file }), on);
  }
});

test('the private copy survives a round trip, drops old posts and keeps the newest read of each', (t) => {
  const files = memoryFiles(t);
  const root = '/checkout';
  assert.throws(() => reader.savePosts(os.tmpdir(), [], NOW), 'only our private data repository may hold it');
  assert.equal(files.size, 0);
  assert.deepEqual(reader.loadPosts(root), []);
  const post = reader.normalizeCollectedPost(record(), NOW);
  const old = { ...post, id: 'old111', created_utc: post.created_utc - 300 * 86400 };
  const edited = { ...post, selftext: post.selftext.replaceAll('$800k/week', '$850k/week') };
  assert.equal(reader.savePosts(root, reader.mergePosts([post, old], [edited]), NOW, () => {}), 1);
  const [kept, ...rest] = reader.loadPosts(root);
  assert.equal(rest.length, 0);
  assert.deepEqual(extractWeeklyFinancialsFromPost(kept.selftext), extractWeeklyFinancialsFromPost(edited.selftext));
  assert.deepEqual(extractCostsFromPost(kept.selftext).map((c) => c.cost), [850000, 850000, 850000]);
  // One file, in its place: the staged copy is gone.
  assert.deepEqual([...files.keys()], ['/checkout/analytics/weekly-analyst-posts.json']);
  assert.doesNotMatch([...files.values()][0], /read into it|Back up again/, 'no commentary is stored');
});
