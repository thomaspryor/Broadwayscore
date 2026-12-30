// A preview used paid search once per show. Keep a positive control for each provider
// so a broken fake, an expired date, or an empty show list cannot make this test pass.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { load } from 'js-yaml';

const require = createRequire(import.meta.url);
after(require('./shows-json-fixture.js').useShowsFixture([]));
const envLoader = require('./load-env');
const readKeys = envLoader.readEnvKeys;
envLoader.readEnvKeys = () => ({});
after(() => { envLoader.readEnvKeys = readKeys; });
const scraper = require('./scraper');
const discovery = require('./url-discovery');
const http = require('node:http');
const original = [scraper.fetchPage, discovery.serpQuery, http.get];
const pages = [], searches = [];
scraper.fetchPage = async url => { pages.push(url); return { content: '' }; };
discovery.serpQuery = async query => { searches.push(query); return []; };
after(() => { [scraper.fetchPage, discovery.serpQuery, http.get] = original; });
beforeEach(() => { pages.length = searches.length = 0; });
const poll = require('../outlet-listing-poller.js');
const { createPaidBudget } = require('./outlet-opening-window');
const cutoff = new Date('2026-12-01T00:00:00Z');
const now = Date.parse('2026-12-05T00:00:00Z');
const shows = [{ id: 'example', title: 'Example Play', openingDate: '2026-12-03', category: 'broadway' }];
const site = 'http://outlet.invalid/';
const id = 'new-york-notebook';
const dry = ['--dry-run'];
const paid = [...dry, '--allow-paid'];

test('per-show preview makes zero paid searches, real and explicit paid previews still search', async () => {
  for (const args of [dry, [], paid]) {
    searches.length = 0;
    await poll.fetchViaSerpPerShow(id, 'outlet.invalid', cutoff, poll.parseArgs(args), shows, undefined, now, 1);
    assert.equal(searches.length, args === dry ? 0 : 1, args.join(' '));
  }
});

// A deterministic plain web response, including the failed read that normally buys a retry.
http.get = ({ path }, respond) => {
  const wp = JSON.stringify([{ link: site + 'review', title: { rendered: 'Review' }, date: '2026-12-04' }]);
  const body = path.startsWith('/posts?') ? wp : 'blocked';
  const response = Readable.from([Buffer.from(body)]);
  response.statusCode = 200;
  response.headers = {};
  queueMicrotask(() => respond(response));
  return Object.assign(new EventEmitter(), { setTimeout() {} });
};

test('free discovery still runs, generic search and supplementary searches require paid mode', async () => {
  const opts = poll.parseArgs(dry);
  poll._setPaidBudgetForTest(poll.runPaidBudget(opts));
  const posts = await poll.fetchViaWpApi(id, { apiBase: site + 'posts', params: 'page=1' }, cutoff);
  assert.equal(posts[0].url, site + 'review');
  assert.equal(await poll.fetchXmlWithProxyRetry(site + 'feed', 'fixture', body => body === 'blocked'), 'blocked');
  const combined = await poll.fetchViaListingConfigWithSerp(id, { perShowSerp: true }, 'outlet.invalid',
    cutoff, opts, false, shows, undefined, now, async () => posts);
  assert.deepEqual(combined, posts);
  assert.deepEqual(await poll.fetchViaSerp(id, 'outlet.invalid', cutoff, opts), []);
  assert.equal(searches.length, 0);
  assert.equal(pages.length, 0);
  for (const args of [paid, []]) await poll.fetchViaSerp(id, 'outlet.invalid', cutoff, poll.parseArgs(args));
  assert.equal(searches.length, 2);
});

test('free daily and opening-window previews stop every paid page path, even after a failed read', async () => {
  const denied = { code: 'PAID_BUDGET' };
  for (const args of [dry, [...dry, '--opening-window', '--max-paid', '8'], [...paid, '--opening-window', '--max-paid', '0']]) {
    const opts = poll.parseArgs(args);
    const b = poll.runPaidBudget(opts);
    assert.equal(opts.maxPaid, 0);
    assert.equal(b.max, 0);
    poll._setPaidBudgetForTest(poll.withFeedReserve(b, [id]));
    await assert.rejects(poll.fetchXmlWithProxyRetry(site, 'fixture', () => false, { reserveKey: id }), denied);
    await assert.rejects(poll.fetchViaListingHtml(id, site, null, false), denied);
    await poll.fetchViaListingHtml(id, site, null, true, { plainFetch: async () => '', paidFallback: true });
    await assert.rejects(poll.fetchArticleHtml(site), denied);
    const census = poll.censusPageFetcher(opts);
    await assert.rejects(census.fetcher(site), denied);
    if (poll.freePreview(opts)) assert.equal(census.stats.paid, 0);
    assert.equal(pages.length, 0);
  }
});

test('live collection and explicit paid previews still fetch pages and respect the window cap', async () => {
  for (const args of [[], paid]) {
    pages.length = 0;
    const opts = poll.parseArgs(args);
    poll._setPaidBudgetForTest(poll.runPaidBudget(opts));
    await poll.fetchViaListingHtml(id, site, null, false);
    await poll.fetchViaListingHtml(id, site, null, true, { plainFetch: async () => '', paidFallback: true });
    await poll.fetchArticleHtml(site);
    assert.equal(pages.length, 3);
    const window = poll.parseArgs([...args, '--opening-window', '--max-paid', '1']);
    poll._setPaidBudgetForTest(poll.runPaidBudget(window));
    await poll.fetchArticleHtml(site);
    await assert.rejects(poll.fetchArticleHtml(site), { code: 'PAID_BUDGET' });
    // The separate census allowance cannot reopen the exhausted shared budget.
    await assert.rejects(poll.censusPageFetcher(window).fetcher(site), { code: 'PAID_BUDGET' });
    assert.equal(pages.length, 4);
  }
});

test('an empty shared budget cannot be bypassed by even a preselected feed reservation', () => {
  const b = poll.withFeedReserve(createPaidBudget(0), [id]);
  assert.equal(b.attempt(id), false);
  assert.deepEqual(b.reserved, []);
});

test('a missing value cannot swallow preview or opt-in flags, and duplicates fail closed', () => {
  for (const args of [
    ['--outlets', '--dry-run'], ['--market', '--allow-paid'], ['--dryrun'], ['--allow-paid'],
    ['--dry-run', '--allow-paid=true'], ['--dry-run', '--dry-run'], [...paid, '--allow-paid'],
    ['--max-paid', '0'], ['--opening-window', '--opening-window'], ['--market', 'all', '--market', 'all'],
  ]) assert.throws(() => poll.parseArgs(args), undefined, args.join(' '));
  for (const flag of ['--lookback-days', '--min-show-count', '--max-paid']) {
    for (const tail of [[], ['-1'], ['1.2'], ['3x'], [''], ['9007199254740992'], ['0', flag, '1']]) {
      assert.throws(() => poll.parseArgs(['--opening-window', flag, ...tail]), undefined, [flag, ...tail].join(' '));
    }
  }
});

const root = fileURLToPath(new URL('../../', import.meta.url));
function source(suffix) {
  return readFileSync(new URL('../../.github/workflows/outlet-listing-poller' + suffix + '.yml', import.meta.url), 'utf8');
}
function workflow(suffix) {
  return load(source(suffix)).jobs.poll.steps;
}
const daily = workflow('');
const windowSteps = workflow('-window');

// Execute only the argument-building step. Fake one earlier paid pass for a redispatch,
// run the real mode selector, and capture argv instead of starting the collector.
function dispatch(steps, overrides = {}) {
  const { run: shell, env } = steps.find(step => step.id === 'poll');
  assert.equal(env.INPUT_DRY_RUN, "${{ github.event.inputs.dry_run || 'false' }}");
  assert.doesNotMatch(shell, /\$\{\{/);
  const harness = `
    gh() { echo 1; }
    node() {
      if [ "$1" = -e ]; then command node "$@"; return; fi
      [ "$1" = scripts/outlet-listing-poller.js ] || exit 2
      shift
      if [ "$#" -gt 0 ]; then printf 'argv=%s\\n' "$@"; fi
    }
  `;
  const run = spawnSync('bash', ['-e', '-c', harness + shell], {
    encoding: 'utf8', cwd: root, timeout: 8000,
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: '/dev/null', GITHUB_RUN_ID: '2', INPUT_DRY_RUN: 'false', ...overrides },
  });
  if (run.status !== 0) throw new Error('dispatch failed: ' + (run.error || run.stderr || run.stdout));
  return run.stdout.split('\n').filter(s => s.startsWith('argv=')).map(s => s.slice(5));
}

test('window redispatch preserves the preview and outlet filter, even in a free slot', () => {
  const args = dispatch(windowSteps, { INPUT_DRY_RUN: 'true', REDISPATCHED: 'true', INPUT_OUTLETS: id });
  const opts = poll.parseArgs(args);
  assert.equal(opts.dryRun, true);
  assert.deepEqual(opts.outlets, [id]);
  assert.equal(args[args.indexOf('--max-paid') + 1], '0');
  const full = dispatch(windowSteps, { INPUT_DRY_RUN: 'true' });
  assert.equal(poll.parseArgs(full).maxPaid, 0);
  assert.equal(poll.parseArgs(full).dryRun, true);
  assert.equal(poll.parseArgs(dispatch(windowSteps)).maxPaid, 8);
  assert.deepEqual(dispatch(windowSteps, { INPUT_LOOKBACK_DAYS: '9' }), dispatch(windowSteps));
  assert.equal(poll.parseArgs(dispatch(windowSteps, { EVENT_SCHEDULE: '47 * * * *' })).maxPaid, 0);
});

test('a full preview cannot claim the paid coverage marker or trigger writes', () => {
  const marker = windowSteps.find(step => step.name === 'Full paid pass');
  assert.equal(marker.if, "success() && steps.poll.outputs.mode == 'full' && github.event.inputs.dry_run != 'true'");
  for (const steps of [daily, windowSteps]) {
    for (const step of steps.filter(s => /^(Push review|Commit scraper|Collect and score|Trigger rebuild|Read Mail)/.test(s.name))) {
      assert.match(step.if, /github.event.inputs.dry_run != 'true'/);
    }
  }
});

test('arguments in daily or window workflow inputs cannot opt a preview into paid mode', () => {
  assert.deepEqual(dispatch(daily), []);
  const opts = poll.parseArgs(dispatch(daily, { INPUT_DRY_RUN: 'true', INPUT_OUTLETS: 'a,b', INPUT_LOOKBACK_DAYS: '3', INPUT_MARKET: 'west-end' }));
  assert.deepEqual([opts.dryRun, opts.lookbackDays, opts.outlets, opts.market], [true, 3, ['a', 'b'], 'west-end']);
  for (const steps of [daily, windowSteps]) {
    assert.throws(() => dispatch(steps, { INPUT_DRY_RUN: 'invalid' }), /dispatch failed/);
    for (const bad of ['a --allow-paid', '--allow-paid']) {
      assert.throws(() => dispatch(steps, { INPUT_DRY_RUN: 'true', INPUT_OUTLETS: bad }), /dispatch failed/);
    }
  }
  assert.throws(() => dispatch(daily, { INPUT_LOOKBACK_DAYS: '7 --allow-paid' }), /dispatch failed/);
  assert.throws(() => dispatch(daily, { INPUT_MARKET: 'all --allow-paid' }), /dispatch failed/);
  assert.throws(() => dispatch(windowSteps, { INPUT_MAX_PAID: '8 --allow-paid' }), /dispatch failed/);
});

// Enter through the real CLI, without _setPaidBudgetForTest. A missing budget
// assignment in main would otherwise leave daily previews uncapped.
function preview(args, env = {}) {
  const script = `
    const fs = require('node:fs'), path = require('node:path');
    const read = fs.readFileSync;
    const files = new Map([
      ['shows', { shows: [{ id: 'play', title: 'Example Play', category: 'broadway', status: 'open',
        openingDate: new Date(Date.now() - 86400000).toISOString().slice(0, 10) }] }],
      ['reviews', { reviews: [] }],
      ['outlet-registry', { outlets: { financialtimes: { domain: 'ft.com' }, sample: { domain: 'sample.invalid' } } }],
    ].map(([name, value]) => [path.resolve('data', name + '.json'), JSON.stringify(value)]));
    fs.readFileSync = (file, ...rest) => files.get(file) ?? read(file, ...rest);
    require('node:http').get = require('node:https').get = () => { throw new Error('blocked feed'); };
    require('./scripts/lib/load-env').readEnvKeys = () => ({});
    require('./scripts/lib/scraper').fetchPage = async () => { console.log('BOUGHT_PAGE'); return { content: '' }; };
    require('./scripts/lib/url-discovery').serpQuery = async () => { console.log('BOUGHT_SEARCH'); return []; };
    require('node:module').runMain();
  `;
  const result = spawnSync(process.execPath, ['-e', script, require.resolve('../outlet-listing-poller.js'),
    '--dry-run', '--outlets', 'financialtimes,sample', ...args], {
    cwd: root, timeout: 15000, encoding: 'utf8', env: { CENSUS_LISTING_DISABLED: '1', ...env },
  });
  assert.equal(result.status, 0, String(result.error || result.stderr));
  return result.stdout + result.stderr;
}

test('the command itself blocks paid fallbacks after a failed feed, unless explicitly opted in', () => {
  const help = preview(['--help', '--allow-paid']);
  assert.match(help, /--dry-run/);
  assert.doesNotMatch(help, /BOUGHT_|Active shows:/);
  const free = preview([]);
  assert.match(free, /incomplete coverage/);
  assert.doesNotMatch(free, /BOUGHT_|falling back to SERP/);
  // Daily opt-in deliberately exercises both paid page reads and paid search.
  const optIn = preview(['--allow-paid']);
  assert.match(optIn, /BOUGHT_PAGE/);
  assert.match(optIn, /BOUGHT_SEARCH/);
  const window = preview(['--opening-window', '--max-paid', '8']);
  assert.match(window, /OPENING_WINDOW_STATS .*paid=0/);
  assert.doesNotMatch(window, /BOUGHT_/);
  const zero = preview(['--opening-window', '--max-paid', '0', '--allow-paid']);
  assert.doesNotMatch(zero, /BOUGHT_|paid providers enabled/);
  const off = preview(['--opening-window', '--allow-paid'], { OPENING_WINDOW_DISABLED: '1' });
  assert.match(off, /kill switch/);
  assert.doesNotMatch(off, /BOUGHT_/);
});


test('preview titles flag partial results and their queues cannot replace real runs', () => {
  const groups = new Set();
  for (const suffix of ['', '-window']) {
    const wf = load(source(suffix));
    const real = suffix ? 'Outlet Listing Poller (Opening Window)' : 'Outlet Listing Poller';
    const group = 'outlet-listing-poller' + suffix;
    assert.equal(wf.name, real);
    assert.equal(wf.concurrency['cancel-in-progress'], false);
    assert.equal(wf['run-name'], real + "${{ github.event.inputs.dry_run == 'true' && ' (partial drill)' || '' }}");
    assert.equal(wf.concurrency.group, group + "${{ github.event.inputs.dry_run == 'true' && '-preview' || '' }}");
    groups.add(group);
    groups.add(group + '-preview');
  }
  assert.equal(groups.size, 4);
});

test('a preview five minutes ago cannot mask a missed hourly poll 90 minutes ago', () => {
  const rd = require('./re-dispatcher.js');
  const wf = 'outlet-listing-poller-window.yml';
  const yaml = source('-window');
  const title = rd.redispatchRunTitle(yaml);
  assert.equal(title, 'Outlet Listing Poller (Opening Window)');
  const now = Date.parse('2026-12-05T12:00:00Z');
  const run = (minutes, label) => ({ display_title: label, created_at: new Date(now - minutes * 60000).toISOString() });
  const preview = run(5, title + ' (partial drill)');
  const real = run(90, title);
  const due = runs => rd.decideRedispatches({
    entries: [{ workflow: wf, maxHours: 12, name: title }],
    lastRuns: { [wf]: { lastCreatedAt: rd.lastRunCreatedAt(runs, title) } },
    workflowYaml: { [wf]: yaml }, states: { [wf]: 'active' }, now,
  }).dispatch.map(entry => entry.workflow);
  assert.deepEqual(due([preview, real]), [wf]);
  assert.deepEqual(due([run(5, title), real]), []);
  // No real title on the fetched page: retain the scheduler's anti-loop fallback.
  assert.deepEqual(due([preview]), []);
});
