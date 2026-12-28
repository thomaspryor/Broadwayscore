// Run the actual CLI with its own data directory. An archive outage must be
// visible without preventing the workflow's separate model refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));

function run(t, replies, fallback = false, flags = [], context = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waltz-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.symlinkSync(path.join(scripts, 'lib'), path.join(dir, 'scripts/lib'), 'junction');
  const cli = 'scripts/scrape-boring-waltz-costs.js';
  fs.copyFileSync(path.join(scripts, path.basename(cli)), path.join(dir, cli));
  const empty = JSON.stringify({ _meta: {}, shows: {} });
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data/commercial.json'), empty);
  fs.writeFileSync(path.join(dir, 'data/cost-anchor-seeds.json'), '{"anchors":{}}');
  fs.writeFileSync(path.join(dir, 'fixture.cjs'), `
    require('./scripts/lib/show-matching').loadShows = () => [];
    require('./scripts/lib/waltz-observations').saveHistory = (root, value) => {
      console.log('TEST history', root, value.source);
    };
    require('./scripts/lib/reddit-api').fetchWithFallback = async () => {
      console.log('TEST fallback');
      return { data: { children: [] } };
    };
    const replies = JSON.parse(process.env.REPLIES);
    global.setTimeout = fn => queueMicrotask(fn);
    global.fetch = async (url, opts) => {
      if (opts.redirect !== 'error' || !(opts.signal instanceof AbortSignal)) throw Error('missing fetch bounds');
      const reply = replies.shift();
      console.log('TEST archive');
      const message = 'private upstream detail\\n::warning::unexpected';
      if (reply === 'offline') throw new Error(message);
      if (reply === 'timeout') throw new DOMException(message, 'TimeoutError');
      const post = { id: 'a12345', title: 'Grosses Analysis', created_utc: Math.floor(Date.now() / 1000) - 10 * 86400,
        author: 'Boring_Waltz_9545', subreddit: 'Broadway', selftext: '', permalink: '/r/Broadway/comments/a12345/post/' };
      const page = Array.from({ length: 100 }, (_, n) => {
        const id = (reply === 'stuck' ? 'z2345' : 'a2345') + n;
        return { ...post, id, permalink: '/r/Broadway/comments/' + id + '/archive/', created_utc: post.created_utc - n };
      });
      const body = reply === 'bad' ? {} : reply === 'empty' ? { data: [] }
        : reply === 'partial' ? { data: [post] }
        : reply === 'data-error' ? { data: [post], error: message }
        : reply === 'data-errors' ? { data: [post], errors: [message] }
        : reply === 'range' ? { data: [post] }
        : ['full', 'stuck'].includes(reply) ? { data: page }
        : reply === 'stale' ? { data: [{ ...post, created_utc: 1670000000 }] }
        : reply === 'other' ? { data: [{ ...post, author: 'NotTheAnalyst' }] }
        : reply === 'wrong-link' ? { data: [{ ...post, permalink: '/r/Broadway/comments/abcd12/post/' }] }
        : reply === 'missing-link' ? { data: [{ ...post, permalink: null }] }
        : reply === 'external-link' ? { data: [{ ...post, permalink: null, url: 'https://other.invalid/post/' }] }
        : reply === 'url-only' ? { data: [{ ...post, permalink: null, url: 'https://www.reddit.com' + post.permalink }] }
        : reply === 'malformed' ? { data: [null] }
        : reply === 'same' ? { data: [post, post] }
        : reply === 'ok' ? { data: [post] } : { error: message };
      return new Response(JSON.stringify(body), {
        status: reply === 'partial' ? 206 : Number.isInteger(reply) ? reply : 200,
        headers: reply === 'range' ? { 'content-range': 'items 0-1/12' } : {},
      });
    };
  `);
  const { status, stdout, stderr } = spawnSync(process.execPath, ['-r', './fixture.cjs', cli, '--record-history', ...flags], {
    cwd: dir, encoding: 'utf8', timeout: 15000,
    env: { HOME: dir, REPLIES: JSON.stringify(replies), REDDIT_FORCE_ENABLED: fallback ? '1' : '0',
      WALTZ_ALERT_FILE: path.join(dir, 'data/alert'), ...context },
  });
  const log = stdout + stderr;
  assert.equal(status, 0, log);
  assert.equal((log.match(/TEST archive/g) || []).length, replies.length);
  assert.equal(log.includes('TEST fallback'), fallback);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'data')).sort(), ['commercial.json', 'cost-anchor-seeds.json']);
  assert.equal(fs.readFileSync(path.join(dir, 'data/commercial.json'), 'utf8'), empty);
  return log;
}

for (const failure of [500, 530, 'offline', 'timeout', 'bad', 'page two']) {
  test('archive outage is advisory and discards partial results: ' + failure, t => {
    const replies = failure === 'page two' ? ['full', 500, 500, 500] : Array(3).fill(failure);
    const log = run(t, replies);
    assert.match(log, /Relevant posts .*: 0\b/);
    assert.match(log, /::warning::Weekly model fit not written: archive unavailable/);
    assert.match(log, /::warning::Weekly analyst archive unavailable/);
    assert.doesNotMatch(log, /No relevant posts found/);
    assert.doesNotMatch(log, /private upstream detail|unexpected|trying Reddit/i);
    if (typeof failure === 'number') assert.ok(log.includes('HTTP ' + failure + '; attempts exhausted'));
  });
}
test('a successful empty archive warns that no fit was written', t => {
  assert.match(run(t, ['empty']), /::warning::Weekly model fit not written: no relevant posts/);
});
test('a data array cannot hide partial responses or errors on a later page', t => {
  for (const kind of ['partial', 'data-error', 'data-errors', 'range']) {
    const log = run(t, ['full', kind, kind, kind]);
    assert.match(log, /::warning::Weekly analyst archive unavailable/);
    assert.match(log, /Relevant posts .*: 0\b/);
    assert.doesNotMatch(log, /private upstream detail|unexpected|Updated:|Model fit:/);
  }
  assert.match(run(t, ['partial', 'ok']), /::warning::Weekly model fit not written: no usable rows/);
});
test('bad data, repeated posts or a stalled cursor invalidate all earlier pages', t => {
  for (const replies of [['malformed'], ['other'], ['same'], ['wrong-link'], ['missing-link'], ['external-link'], ['full', 'stuck'], ['full', 'full']]) {
    const log = run(t, replies);
    assert.match(log, /::warning::Weekly analyst archive unavailable/);
    assert.doesNotMatch(log, /Updated:|Model fit:|No relevant posts found/);
  }
});
test('stale posts and a dry run during an outage are different from a clean empty retrieval', t => {
  const stale = run(t, ['stale']);
  assert.match(stale, /::warning::Weekly analyst archive is stale/);
  assert.match(stale, /Relevant posts .*: 1\b/);
  assert.match(run(t, [500, 500, 500], false, ['--dry-run']), /::warning::Weekly analyst archive unavailable/);
});
test('valid post on the first try or after a transient error', t => {
  for (const replies of [['ok'], ['url-only'], [500, 'ok']]) {
    const log = run(t, replies);
    assert.match(log, /Relevant posts .*: 1\b/);
    assert.match(log, /::warning::Weekly model fit not written: no usable rows/);
    assert.doesNotMatch(log, /private upstream detail/);
  }
});
test('explicitly enabled fallback still runs when the archive fails or is empty', t => {
  assert.match(run(t, [500, 500, 500], true), /::warning::Weekly model fit not written: no relevant posts/);
  assert.match(run(t, ['empty'], true), /::warning::Weekly model fit not written: no relevant posts/);
});
test('only the weekly workflow records private archive results in the full checkout', t => {
  const live = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'thomaspryor/Broadwayscore',
    GITHUB_WORKFLOW: 'Scrape Waltz Weekly Costs' };
  const write = 'TEST history /tmp/core-data-checkout ';
  assert.ok(run(t, ['ok'], false, [], live).includes(write + 'archive'));
  assert.ok(run(t, [500, 500, 500], false, [], live).includes(write + 'unavailable'));
  assert.ok(run(t, ['empty'], false, [], live).includes(write + 'empty'));
  assert.doesNotMatch(run(t, ['ok'], false, ['--dry-run'], live), /TEST history/);
  assert.doesNotMatch(run(t, ['empty'], true, [], live), /TEST history/);
  for (const patch of [{ GITHUB_WORKFLOW: 'Other' }, { GITHUB_REPOSITORY: 'other/repo' }, { GITHUB_ACTIONS: 'false' }]) {
    assert.doesNotMatch(run(t, ['ok'], false, [], { ...live, ...patch }), /TEST history/);
  }
});
