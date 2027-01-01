// BRO-9887 / RULE21: constrain both date backfill paths before spending the batch.
// All data is synthetic and local to each test; no live data or network reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createLiveUndatedFilter, loadLiveUndatedFilter } = require('../../scripts/lib/backfill-live-reviews');
const row = (extra = {}) => ({ showId: 'show-a', outletId: 'paper', criticName: 'A. Critic',
  url: 'https://paper.example/article?id=1', publishDate: null, ...extra });

test('only undated live reviews match, scoped to production, outlet, byline and article', () => {
  const live = createLiveUndatedFilter([row(), row({ url: 'https://paper.example/dated', publishDate: '2026-01-01' })]);
  assert.equal(live('show-a', row()), true);
  for (const changed of [
    { url: 'https://paper.example/offsite' }, { url: 'https://paper.example/dated' },
    { url: 'https://paper.example/article?id=2' }, { criticName: 'Another Critic' },
    { outletId: 'other-paper' }, { publishDate: '2026-01-01' }, { duplicateOf: 'other.json' },
    { wrongProduction: true }, { wrongShow: true }, { isRoundupArticle: true },
  ]) assert.equal(live('show-a', row(changed)), false, JSON.stringify(changed));
  assert.equal(live('other-production', row()), false);
  assert.equal(live('show-a', null), false);
  assert.equal(createLiveUndatedFilter([])('show-a', row()), false);
});

test('a parked copy beside a restored article does not hide a live review; a parked-only one stays out', () => {
  const live = createLiveUndatedFilter([row()]);
  assert.equal(live('show-a', row({ fullText: 'The article.', wrongFullText: 'The same article, parked.' })), true);
  for (const fullText of [null, '', '  ']) assert.equal(live('show-a', row({ fullText, wrongFullText: 'Parked.' })), false);
});

test('URL tracking variants and injected canonical identity normalizers match', () => {
  const live = createLiveUndatedFilter([row()], {
    normalizeOutlet: value => value === 'old-paper' ? 'paper' : value,
    normalizeCritic: value => value === 'Alias Critic' ? 'A. Critic' : value,
  });
  assert.equal(live('show-a', row({ outletId: 'old-paper', criticName: 'Alias Critic',
    url: 'https://paper.example/article/?utm_source=test&id=1#section' })), true);
});

test('null public links require a named and unambiguous outlet/byline identity', () => {
  assert.equal(createLiveUndatedFilter([row({ url: null })])('show-a', row()), true);
  assert.equal(createLiveUndatedFilter([row({ url: null, criticName: null })])('show-a', row({ criticName: null })), false);
  assert.equal(createLiveUndatedFilter([row({ url: null }), row()])('show-a', row({ url: 'https://paper.example/other' })), false);
});

test('a recovered Unknown byline matches a unique live article, never a multi-critic URL', () => {
  const unknown = row({ criticName: 'Unknown' });
  assert.equal(createLiveUndatedFilter([row()])('show-a', unknown), true);
  assert.equal(createLiveUndatedFilter([row()])('other-production', unknown), false);
  assert.equal(createLiveUndatedFilter([row()])('show-a', { ...unknown, outletId: 'other' }), false);
  assert.equal(createLiveUndatedFilter([row({ publishDate: '2026-01-01' })])('show-a', unknown), false);
  for (const publishDate of [null, '2026-01-01']) {
    const rows = [row(), row({ criticName: 'Another Critic', publishDate })];
    assert.equal(createLiveUndatedFilter(rows)('show-a', unknown), false);
  }
});

test('loading accepts both feed shapes and fails closed on missing or malformed data', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-live-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'reviews.json');
  assert.throws(() => loadLiveUndatedFilter(file), /--live-only needs valid reviews.json/);
  for (const data of ['{', '{}', '{"reviews":null}', '{"reviews":{}}']) {
    fs.writeFileSync(file, data);
    assert.throws(() => loadLiveUndatedFilter(file), /--live-only needs valid reviews.json/);
  }
  for (const data of [[row()], { reviews: [row()] }]) {
    fs.writeFileSync(file, JSON.stringify(data));
    assert.equal(loadLiveUndatedFilter(file)('show-a', row()), true);
  }
});

// Execute the actual CLI, with only I/O and date extraction replaced. This catches
// a removed/misplaced filter, especially the unbounded stored-text dateline pass.
async function runFixture(t, args, feed = { reviews: [row(), row({ url: 'https://paper.example/printed' })] }, { shows = [], files = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'data', 'review-texts', 'show-a');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'reviews.json'), JSON.stringify(feed));
  fs.writeFileSync(path.join(root, 'data', 'shows.json'), JSON.stringify({ shows }));
  for (const [file, data] of Object.entries({
    'a-offsite.json': row({ url: 'https://paper.example/offsite' }),
    'b-live.json': row(),
    'c-printed-offsite.json': row({ url: 'https://paper.example/printed-offsite', printed: true }),
    'd-printed-live.json': row({ url: 'https://paper.example/printed', printed: true }),
    'e-attempted.json': row({ dateBackfillFreeAttempted: new Date().toISOString() }),
    ...files,
  })) fs.writeFileSync(path.join(dir, file), JSON.stringify({ ...data, fullText: 'Fixture text. '.repeat(10) }));
  const output = [];
  const unexpected = () => { throw new Error('Unexpected network call or write'); };
  const stubs = {
    fs, path, axios: {},
    './lib/refuse-bare-show-flag': { refuseBareShowFlag() {} },
    './lib/load-env': { loadEnv() {} },
    './lib/scraper': { fetchPage: unexpected },
    './lib/review-write-guard': { safeWriteReview: unexpected },
    './lib/publish-date-backfill-triage': { runPublishDateBackfillTriage() {} },
    './lib/list-show-dirs': { listShowDirs: () => ['show-a'] },
    './lib/backfill-live-reviews': { loadLiveUndatedFilter },
    './lib/backfill-opened-year': require('../../scripts/lib/backfill-opened-year'),
    './lib/cli-help.js': { hasHelpFlag: argv => argv.includes('--help') },
    './lib/publish-date-provenance': {},
    './lib/date-backfill-skip-domains': { SKIP_DOMAINS: new Set() },
    './lib/html-publish-date': {},
    './lib/wp-rest-publish-date': {},
    './lib/review-normalization': {}, // use the helper's data-free defaults
    './lib/gap-acceptance': { storedTextDateline: (data, options) =>
      data.printed || options.readDate ? { date: '2026-01-01', method: 'fixture' } : null },
  };
  const module = {};
  const fixtureRequire = name => {
    assert.ok(Object.hasOwn(stubs, name), `unmocked dependency: ${name}`);
    return stubs[name];
  };
  fixtureRequire.main = module;
  let exitCode;
  const source = fs.readFileSync(new URL('../../scripts/backfill-review-dates.js', import.meta.url), 'utf8');
  await vm.runInNewContext(source, {
    require: fixtureRequire, module, URL, __dirname: path.join(root, 'scripts'),
    process: { argv: ['node', 'backfill', '--dry-run', '--free-only', '--limit=1', ...args], exit: code => { exitCode = code; } },
    console: { log: line => output.push(String(line)), error: error => output.push(String(error)) },
  });
  return { output: output.join('\n'), exitCode };
}

test('CLI filters before batching and the printed-dateline pass; default stays unchanged', async t => {
  const before = await runFixture(t, []);
  assert.equal(before.exitCode, 0);
  assert.match(before.output, /Found 2 undated reviews/);
  assert.match(before.output, /\[1\/1\] show-a\/a-offsite.json/);
  assert.match(before.output, /dateline: 2 of 2/);
  const after = await runFixture(t, ['--live-only']);
  assert.equal(after.exitCode, 0);
  assert.match(after.output, /Found 1 undated reviews/);
  assert.match(after.output, /\[1\/1\] show-a\/b-live.json/);
  assert.match(after.output, /dateline: 1 of 1/);
  assert.doesNotMatch(after.output, /a-offsite.json|c-printed-offsite.json/);
  assert.match(after.output, /Skipped 1 reviews already attempted/);
});

test('CLI composes live-only with offset, show, domain and retry filters', async t => {
  for (const flag of ['--offset=1', '--show=other', '--domains=other.example', '--opened-year=1999']) {
    const result = await runFixture(t, ['--live-only', flag]);
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /Processing batch of 0/);
  }
  const retry = await runFixture(t, ['--live-only', '--retry-failed']);
  assert.equal(retry.exitCode, 0);
  assert.match(retry.output, /Found 2 undated reviews/);
});

test('CLI rejects incompatible rechecking and invalid live feed before processing', async t => {
  const recheck = await runFixture(t, ['--live-only', '--recheck-dates']);
  assert.equal(recheck.exitCode, 1);
  assert.match(recheck.output, /cannot be combined/);
  const invalid = await runFixture(t, ['--live-only'], {});
  assert.equal(invalid.exitCode, 1);
  assert.match(invalid.output, /needs valid reviews.json/);
  assert.doesNotMatch(invalid.output, /Processing batch/);
  const empty = await runFixture(t, ['--live-only'], { reviews: [] });
  assert.equal(empty.exitCode, 0);
  assert.match(empty.output, /Found 0 undated reviews/);
});

test('a run over recent shows reads live reviews first, overruled flags and old free-only markers included (BRO-9312)', async t => {
  const shows = [{ id: 'show-a', openingDate: '2026-03-01' }];
  const first = await runFixture(t, ['--opened-year=2026'], undefined, { shows });
  assert.match(first.output, /Found 2 undated reviews/);
  assert.match(first.output, /\[1\/1\] show-a\/b-live.json/); // a-offsite.json sorts first by name
  const urls = ['overruled', 'flagged', 'buried'].map(u => `https://paper.example/${u}`);
  const files = {
    'f-overruled.json': row({ url: urls[0], wrongProduction: true, wrongProductionOverride: true }),
    'g-flagged.json': row({ url: urls[1], wrongProduction: true }),
    'h-buried.json': row({ url: urls[2], dateBackfillAttempted: '2026-08-19T17:25:01Z', dateBackfillAttemptReason: 'no-free-source' }),
  };
  const feed = { reviews: urls.map(url => row({ url })) };
  const live = await runFixture(t, ['--live-only'], feed, { files });
  assert.match(live.output, /Found 2 undated reviews/);
  assert.match(live.output, /\[1\/1\] show-a\/f-overruled.json/);
  const next = await runFixture(t, ['--live-only', '--offset=1'], feed, { files });
  assert.match(next.output, /\[1\/1\] show-a\/h-buried.json/);
});
