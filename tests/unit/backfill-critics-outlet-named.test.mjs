/**
 * BRO-10093: 557 review files carried the outlet's own name as the critic ("All That Dazzles"). The
 * site publishes those as unnamed, but the critic-name job looked only for Unknown and junk bylines,
 * so it never read their pages, and it read one page at a time against ~3,000 waiting.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'a-show-west-end-2019', title: 'A Show' }]));
const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10093-reg-'));
process.env.BSC_CRITIC_REGISTRY_PATH = path.join(registryDir, 'critic-registry.json');
fs.writeFileSync(process.env.BSC_CRITIC_REGISTRY_PATH, JSON.stringify({ critics: {} }));
process.on('exit', () => fs.rmSync(registryDir, { recursive: true, force: true }));
require('../../scripts/lib/critic-display-name.js')._useCriticRegistry({ critics: {} });
const { scanReviewFiles, runCriticPool } = require('../../scripts/backfill-unknown-critics');
const { applyPageByline } = require('../../scripts/lib/review-file-writer');

test('files named after their outlet are candidates; real names and one-person sites are not', () => {
  const home = process.cwd();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10093-'));
  const dir = path.join(root, 'data', 'review-texts', 'a-show-west-end-2019');
  fs.mkdirSync(dir, { recursive: true });
  const put = (file, outletId, outlet, criticName) => fs.writeFileSync(path.join(dir, file), JSON.stringify({ outletId, outlet, criticName, url: `https://example.com/${file}` }));
  put('all-that-dazzles-uk--all-that-dazzles.json', 'all-that-dazzles-uk', 'All That Dazzles', 'All That Dazzles');
  put('all-that-dazzles-uk--unknown.json', 'all-that-dazzles-uk', 'All That Dazzles', 'Unknown');
  put('all-that-dazzles-uk--daz-gale.json', 'all-that-dazzles-uk', 'All That Dazzles', 'Daz Gale');
  put('carole-di-tosti--carole-di-tosti.json', 'carole-di-tosti', 'Carole Di Tosti', 'Carole Di Tosti');
  put('thereviewshub--london.json', 'thereviewshub', 'The Reviews Hub', 'The Reviews Hub - London');
  put('the-interested-bystander--ib.json', 'the-interested-bystander', 'The Interested Bystander', 'The Interested Bystander'); // rebuild fills Cary Wong
  put('keith-gow--keith-gow.json', 'keith-gow', 'Keith Gow', 'Keith Gow'); // published by name, no defaultCritic
  try {
    process.chdir(root);
    const found = scanReviewFiles().unknownCritics.map((u) => [u.file, u.placeholderNamed === true]).sort();
    assert.deepEqual(found, [
      ['all-that-dazzles-uk--all-that-dazzles.json', true],
      ['all-that-dazzles-uk--unknown.json', false],
      ['thereviewshub--london.json', true],
    ]);
  } finally { process.chdir(home); }
  // The flag is what lets the guarded writer replace the outlet's name.
  const fp = path.join(dir, 'all-that-dazzles-uk--all-that-dazzles.json');
  const data = { ...JSON.parse(fs.readFileSync(fp, 'utf8')), url: 'https://www.allthatdazzles.co.uk/post/review-a-show' };
  const name = (placeholderNamed) => applyPageByline(fp, data, { showId: 'a-show', criticName: 'Harry Bower', source: 'http-fetch', dryRun: true, placeholderNamed });
  assert.equal(name(false).reason, 'not-unknown-file');
  assert.equal(name(true).applied, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the pool runs sites side by side, one page per site, and starts nothing after a stop', async () => {
  const sites = ['a', 'a', 'a', 'b', 'c', 'd', 'e', 'a', 'b', 'c', 'd', 'e'];
  const run = async (opts) => {
    const seen = []; const live = []; let max = 0; let clash = false;
    await runCriticPool({ total: sites.length, workers: 4, keyOf: (i) => sites[i], shouldStop: () => false, ...opts, task: async (i) => {
      clash = clash || live.includes(sites[i]);
      live.push(sites[i]); seen.push(i); max = Math.max(max, live.length);
      await new Promise((r) => setTimeout(r, 2));
      live.splice(live.indexOf(sites[i]), 1);
      return opts.failAt !== i;
    } });
    return { seen, max, clash };
  };
  const all = await run({});
  assert.deepEqual([...all.seen].sort((x, y) => x - y), [...sites.keys()], 'every item runs once');
  assert.deepEqual(all.seen.slice(0, 4), [0, 3, 4, 5], 'a busy site waits instead of holding a worker');
  assert.equal(all.max, 4);
  assert.equal(all.clash, false, 'one page per site at a time');
  assert.equal((await run({ shouldStop: (started) => started >= 5 })).seen.length, 5);
  assert.deepEqual((await run({ failAt: 0 })).seen.includes(1), false, 'a scraper-down result stops waiting pages of that site too');
  await assert.rejects(runCriticPool({ total: 1, workers: 1, keyOf: () => 'a', shouldStop: () => false, task: () => { throw new Error('boom'); } }), /boom/);
});

// Phase B end to end on a stored credit (no fetch): the flag must reach the writer.
test('a stored credit replaces the outlet name through the real job', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10093-run-'));
  const dir = path.join(root, 'data', 'review-texts', 'a-show-west-end-2019');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'all-that-dazzles-uk--all-that-dazzles.json'), JSON.stringify({
    outletId: 'all-that-dazzles-uk', outlet: 'All That Dazzles', criticName: 'All That Dazzles', extractedByline: 'All That Dazzles',
    url: 'https://www.allthatdazzles.co.uk/post/review-a-show', fullText: 'Review by Daz Gale \u2B50\u2B50\u2B50\u2B50 A lovely opening night. '.repeat(3),
  }));
  execFileSync(process.execPath, [path.resolve('scripts/backfill-unknown-critics.js'), '--critics-only', '--skip-http'], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.json')), ['all-that-dazzles-uk--daz-gale.json']);
  fs.rmSync(root, { recursive: true, force: true });
});
