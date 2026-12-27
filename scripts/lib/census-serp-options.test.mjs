/**
 * BRO-8829: every SERP census search must resolve Google's opaque click tokens.
 *
 * Since 2026-11-16 Scrapingdog returns ~8 in 10 organic results as
 * google.com/url?q=CAES... tokens, which url-discovery drops unless the caller
 * passes resolveOpaque (BRO-8721). The census callers never did, so the weekly
 * census recall run dropped 100-130 results per run, naive recall fell from
 * ~0.33 to 0.03-0.18 and "Coverage: SERP census recall" kept being filed
 * (BRO-7970, 8752, 8766, the 2026-12-20 return).
 *
 * Pinned here: the shared option helper, the real census arm (runArm) calling
 * serpQuery with it, and every census measurement call site going through it.
 * Run: node --test scripts/lib/census-serp-options.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const scriptsDir = path.join(here, '..');
const { censusSerpOptions } = require('./serp-review-census.js');

test('censusSerpOptions opts into opaque-token resolution and keeps the census window', () => {
  const dateRange = { dateMin: new Date('2026-12-01'), dateMax: new Date('2026-12-31') };
  const o = censusSerpOptions({ dateRange, page: 1, geo: 'gb' });
  assert.equal(o.resolveOpaque, true);
  assert.equal(o.preferSpeed, false, 'the resolver never runs on a preferSpeed flow');
  assert.equal(o.dateRange, dateRange);
  assert.equal(o.page, 1);
  assert.equal(o.geo, 'gb');
  assert.equal(o.emptyAuthoritative, undefined, 'emptyAuthoritative:false also switches the resolver off');
  const bare = censusSerpOptions();
  assert.equal(bare.resolveOpaque, true);
  assert.equal(bare.dateRange, null);
  assert.equal(bare.page, 0);
  assert.ok(!('geo' in bare));
});

test('the census recall arm (runArm) asks serpQuery to resolve opaque tokens', async () => {
  const ud = require('./url-discovery.js');
  const seen = [];
  const real = ud.serpQuery;
  ud.serpQuery = async (query, opts) => { seen.push({ query, opts }); return []; };
  try {
    const modPath = require.resolve('../audit-serp-census-recall.js');
    delete require.cache[modPath];
    const { runArm } = require(modPath);
    const out = await runArm({ id: 'x', title: 'X' }, {}, { query: '"X" review', dateRange: null, page: 1, geo: 'us' });
    assert.equal(out.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].opts.resolveOpaque, true, 'census arm dropped opaque tokens (BRO-8829)');
    assert.equal(seen[0].opts.preferSpeed, false);
    assert.equal(seen[0].opts.page, 1);
    assert.equal(seen[0].opts.geo, 'us');
  } finally {
    ud.serpQuery = real;
    // The loaded copy closed over the stub; never leave it for a later require.
    delete require.cache[require.resolve('../audit-serp-census-recall.js')];
  }
});

test('BRO-8829: runArm keeps the results whose link was hidden, and an all-hidden answer is not an outage', async () => {
  const ud = require('./url-discovery.js');
  const real = ud.serpQuery;
  const row = { title: 'X review', snippet: '', displayed_link: 'https://a.example › x' };
  let hide = true;
  ud.serpQuery = async (query, opts) => { if (hide) opts.hiddenRows.push(row); return null; };
  try {
    const modPath = require.resolve('../audit-serp-census-recall.js');
    delete require.cache[modPath];
    const { runArm } = require(modPath);
    const ask = () => runArm({ id: 'x', title: 'X' }, {}, { query: '"X" review', dateRange: null, page: 0, geo: 'us' });
    const hidden = await ask();
    assert.deepEqual([hidden.ok, hidden.raw, hidden.hidden], [true, 1, [row]]);
    hide = false;
    const down = await ask();
    assert.deepEqual([down.ok, down.error], [false, 'serp-provider-unavailable']);
  } finally {
    ud.serpQuery = real;
    delete require.cache[require.resolve('../audit-serp-census-recall.js')];
  }
});

/** Text of each `serpQuery(...)` call (balanced parentheses) in a source file. */
function serpCalls(src) {
  const calls = [];
  const re = /\bserpQuery\(/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 0; let i = m.index + 'serpQuery'.length;
    for (; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')' && --depth === 0) break;
    }
    calls.push(src.slice(m.index, i + 1));
  }
  return calls;
}

// Census measurement call sites: every serpQuery call in these files is a census arm.
// audit-show-review-gap.js's hourly census is deliberately not listed (see censusSerpOptions).
const CENSUS_SITES = [
  { file: 'audit-serp-census-recall.js', all: true },
  { file: 'coverage-adversarial-probe.js', all: true },
];

for (const site of CENSUS_SITES) {
  test(`${site.file}: every census serpQuery call goes through censusSerpOptions`, () => {
    const src = fs.readFileSync(path.join(scriptsDir, site.file), 'utf8')
      .replace(/^\s*(\/\/.*|\/?\*\s.*|\*\/)$/gm, ''); // comments may name serpQuery
    const calls = serpCalls(src).filter((c) => !/^serpQuery\(query, options = \{\}\)/.test(c));
    const census = site.all ? calls : calls.filter(site.match);
    assert.ok(census.length >= 1, `no census serpQuery call found in ${site.file}; update CENSUS_SITES`);
    for (const c of census) {
      assert.match(c, /censusSerpOptions\(/, `${site.file}: census search without censusSerpOptions drops opaque Google tokens:\n${c}`);
    }
  });
}
