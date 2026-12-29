// The owner's own posts through the paid reader, until its end date (BRO-10135).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { knownThreads, normalizeOwnerPost, readOwnerPosts } = require('./owner-posts.js');
const { ownerReadDue } = require('./reddit-detection-alert.js');
const { isOwnerReaderEnabled } = require('./reddit-status.js');
const lib = require('./reddit-opening-post.js');

const record = (over = {}) => ({
  post_id: 't3_abc123', url: 'https://www.reddit.com/r/Broadway/comments/abc123/reviews_are_in/',
  user_posted: 'thomaspryor', community_name: 'Broadway', title: 'Critics&#x2019; reviews are in',
  description: 'Mostly raves', description_markdown: '\n   Mostly raves&#xA0;\n   [More here](https://broadwayscorecard.com/show/alpha)\n',
  date_posted: '2026-12-10T12:00:00.000Z', num_upvotes: 42, ...over,
});
const on = { token: 't', isEnabled: () => true };
const thread = (id, day = '2026-12-10T12:00:00Z') => ({ id, at: Date.parse(day) });

test('a read post marks its draft posted by the page link', () => {
  const post = normalizeOwnerPost(record());
  assert.deepEqual([post.subreddit, post.score, post.title], ['Broadway', 42, 'Critics\u2019 reviews are in']);
  const draft = { showTitle: 'Alpha', url: 'https://broadwayscorecard.com/show/alpha', subreddit: 'Broadway', status: 'ready', createdAt: '2026-12-10T08:00:00Z' };
  const { alpha } = lib.applyPostedDetection({ drafts: { alpha: draft } }, [post]).drafts;
  assert.equal(alpha.status, 'posted');
  assert.equal(alpha.postedUrl, 'https://www.reddit.com/r/Broadway/comments/abc123/reviews_are_in/');
  assert.deepEqual(knownThreads({ alpha }, Date.parse('2026-12-12')).map((t) => t.id), ['abc123']);
  assert.deepEqual(knownThreads({ alpha }, Date.parse('2027-02-12')), []);
});
test('only the owner\'s records count', () => {
  for (const bad of [{ user_posted: 'other' }, { error: 'x' }, { url: 'https://example.com/r/Broadway/comments/abc123/x/' }, { date_posted: 'soon' }]) {
    assert.equal(normalizeOwnerPost(record(bad)), null);
  }
});
test('off, failed, empty or without a thread we know is up: not a read', async () => {
  const calls = [];
  const runJob = (result) => async (...args) => { calls.push(args); if (result instanceof Error) throw result; return result; };
  assert.equal(await readOwnerPosts({ ...on, isEnabled: () => false, runJob: runJob([record()]) }), null);
  assert.equal(await readOwnerPosts({ ...on, token: '', runJob: runJob([record()]) }), null);
  assert.equal(calls.length, 0, 'nothing is bought while it is off');
  assert.equal(await readOwnerPosts({ ...on, runJob: runJob(new Error('x')) }), null);
  assert.equal(await readOwnerPosts({ ...on, runJob: runJob([]) }), null);
  assert.equal(await readOwnerPosts({ ...on, known: [thread('zzz999')], runJob: runJob([record()]) }), null);
  assert.equal((await readOwnerPosts({ ...on, known: [thread('zzz999'), thread('abc123')], runJob: runJob([record()]) })).length, 1);
  // A known thread older than everything returned has only scrolled off the end.
  assert.equal((await readOwnerPosts({ ...on, known: [thread('zzz999', '2026-12-01T12:00:00Z')], runJob: runJob([record()]) })).length, 1);
  assert.match(calls[0][1], /limit_per_input=14\b/);
});
test('an empty answer is asked again, a failure is not', async () => {
  const answers = [[], [{ error: 'x' }], [record()], [record()]];
  let n = 0;
  const posts = await readOwnerPosts({ ...on, runJob: async () => answers[n++] });
  assert.deepEqual([posts.length, n], [1, 3]);
  n = 0;
  assert.equal(await readOwnerPosts({ ...on, runJob: async () => { n++; return []; } }), null);
  assert.equal(n, 3);
  n = 0;
  assert.equal(await readOwnerPosts({ ...on, runJob: async () => { n++; throw new Error('x'); } }), null);
  assert.equal(n, 1);
});
test('it stops by itself after its last day, and on any broken config', (t) => {
  let cfg;
  t.mock.method(fs, 'readFileSync', () => cfg);
  const at = (ownerReader, now) => { cfg = JSON.stringify({ reddit: { ownerReader } }); return isOwnerReaderEnabled({ now: Date.parse(now) }); };
  const live = { enabled: true, endsOn: '2027-01-31' };
  assert.equal(at(live, '2027-01-31T23:59:00Z'), true);
  assert.equal(at(live, '2027-02-01T00:00:00Z'), false);
  for (const bad of [undefined, { enabled: true }, { ...live, enabled: false }, { enabled: true, endsOn: 'never' }]) assert.equal(at(bad, '2027-01-01'), false);
  cfg = '{';
  assert.equal(isOwnerReaderEnabled(), false);
});
test('a second read waits three hours, whatever the first one gave', () => {
  const now = Date.parse('2026-12-29T12:00:00Z');
  assert.equal(ownerReadDue(null, now), true);
  assert.equal(ownerReadDue('2026-12-29T09:30:00Z', now), false);
  assert.equal(ownerReadDue('2026-12-29T09:00:00Z', now), true);
});
