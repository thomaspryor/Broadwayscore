'use strict';

// BRO-7308: a build-time reference travels with the deployment. Never compare
// today's checkout with yesterday's HTML. Only public scores/counts are emitted.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { load } = require('cheerio');

const ROOT = path.resolve(__dirname, '../..');
const SNAPSHOT_PATH = '/data/prod-data-parity.json';
const CONDITION = 'prod-data-parity:mismatch';

/**
 * The score and count the show page prints, by the page's own rule (`pq`: review minimum, previews and upcoming, coverage
 * floor). The slim file's `cs` knows the minimum only, so a score kept public below it read as a wrong page (BRO-10497:
 * An American in Paris tour, 80 on two reviews).
 */
function pageExpectation(show, reviews, registry, floorInputs, now) {
  const { buildMobileCriticScore } = require('./mobile-critic-score');
  const { coverageFloorOptsForShow } = require('./coverage-floor-inputs');
  const { shouldHideReviews } = require('./should-hide-reviews');
  const { dedupByCritic } = require('./dedup-by-critic');
  if (shouldHideReviews(show) || show.status === 'announced') return { score: null, reviewCount: 0 };
  const built = buildMobileCriticScore(show, dedupByCritic(reviews || []), registry, { ...coverageFloorOptsForShow(floorInputs, show), ...(now != null ? { now } : {}) });
  return built ? { score: built.pq ? Math.round(built.s) : null, reviewCount: built.rc } : { score: null, reviewCount: 0 };
}

function selectSample(shows, { limit = 20, now = new Date() } = {}) {
  const sorted = [...shows].sort((a, b) => a.id.localeCompare(b.id));
  const markets = [...new Set(sorted.map(s => s.category))].sort();
  const picked = new Map();
  const add = s => { if (s && picked.size < limit) picked.set(s.id, s); };
  // Each market gets a recent opening, long runner, closed show and no score.
  const strata = markets.map(category => {
    const group = sorted.filter(s => s.category === category);
    const open = group.filter(s => s.status === 'open');
    const rotation = Math.floor(now.getTime() / 86400000);
    const closed = group.filter(s => s.status === 'closed');
    const unscored = group.filter(s => s.score === null);
    return [
      [...open].sort((a, b) => (b.openingDate || '').localeCompare(a.openingDate || ''))[0] || group[0],
      unscored[rotation % unscored.length],
      closed[rotation % closed.length],
      [...open].sort((a, b) => (a.openingDate || '9999').localeCompare(b.openingDate || '9999'))[0],
    ];
  });
  // Round robin prevents alphabetically late markets (West End) being dropped.
  for (let i = 0; i < 4; i++) for (const picks of strata) add(picks[i]);
  const offset = Math.floor(now.getTime() / 86400000) % (sorted.length || 1);
  for (let i = 0; i < sorted.length && picked.size < limit; i++) add(sorted[(offset + i) % sorted.length]);
  return [...picked.values()];
}

function blobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function buildSnapshot() {
  const readData = name => fs.readFileSync(path.join(ROOT, 'data', name));
  const showsBytes = readData('shows.json');
  const reviewsBytes = readData('reviews.json');
  // Fail closed before loadReviewsWithBlog's permissive missing-file fallback.
  const shows = JSON.parse(showsBytes).shows;
  const reviews = JSON.parse(reviewsBytes).reviews;
  if (!Array.isArray(shows) || !shows.length || !Array.isArray(reviews) || !reviews.length) {
    throw new Error('Parity snapshot requires real shows.json and reviews.json');
  }
  const { loadReviewsWithBlog } = require('./load-reviews-with-blog');
  const floorInputs = require('./coverage-floor-inputs').loadCoverageFloorInputs(path.join(ROOT, 'data'));
  const registry = JSON.parse(readData('outlet-registry.json')).outlets;
  const byShow = new Map();
  for (const review of loadReviewsWithBlog()) {
    if (!byShow.has(review.showId)) byShow.set(review.showId, []);
    byShow.get(review.showId).push(review);
  }
  // The expectation goes on before sampling, so "no score" is sampled from pages that really show none.
  const candidates = shows.filter(s => s.slug && fs.existsSync(path.join(ROOT, 'public/data/shows', `${s.id}.json`)))
    .map(s => ({ id: s.id, slug: s.slug, category: s.category || 'broadway', status: s.status,
      openingDate: s.openingDate || null, ...pageExpectation(s, byShow.get(s.id), registry, floorInputs) }));
  const sample = selectSample(candidates);
  if (!sample.length) throw new Error('No generated show details; run the show-details generator first');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const snapshot = { version: 1, commit, showsBlobSha: blobSha(showsBytes), reviewsBlobSha: blobSha(reviewsBytes), sample };
  // BRO-8056 G1: a refreshed page computes with the build's instant; the probe needs it to
  // recompute that page's expectation. prebuild.sh writes the manifest before this snapshot.
  const refreshBuildInstant = readRefreshBuildInstant();
  if (refreshBuildInstant != null) snapshot.refreshBuildInstant = refreshBuildInstant;
  snapshot.id = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return snapshot;
}

function readRefreshBuildInstant() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'show-refresh-manifest.json'), 'utf8'));
    return Number.isFinite(m?.buildInstant) ? m.buildInstant : null;
  } catch { return null; }
}

function validateSnapshot(snapshot) {
  if (snapshot?.version !== 1 || !/^[a-f0-9]{40}$/.test(snapshot.commit || '')
      || !/^[a-f0-9]{40}$/.test(snapshot.showsBlobSha || '') || !/^[a-f0-9]{40}$/.test(snapshot.reviewsBlobSha || '')
      || !/^[a-f0-9]{64}$/.test(snapshot.id || '') || !Array.isArray(snapshot.sample)
      || !snapshot.sample.length || snapshot.sample.length > 20) throw new Error('Invalid deployed parity snapshot');
  if (snapshot.refreshBuildInstant !== undefined && !Number.isFinite(snapshot.refreshBuildInstant)) throw new Error('Invalid parity refresh build instant');
  const ids = new Set();
  for (const s of snapshot.sample) {
    if (!s.id || ids.has(s.id) || !/^[a-z0-9-]+$/.test(s.slug || '')
        || !(s.score === null || (Number.isInteger(s.score) && s.score >= 0 && s.score <= 100))
        || !Number.isInteger(s.reviewCount) || s.reviewCount < 0) throw new Error('Invalid parity sample row');
    ids.add(s.id);
  }
  return snapshot;
}

function readPage(html) {
  const $ = load(html);
  $('script, style, template').remove();
  const heading = $('main h1').first();
  if (!heading.length) throw new Error('Missing show heading (error or bot checkpoint page)');
  // The redesigned hero deliberately omits the badge below the score gate.
  // Require its explicit empty-state marker, not merely absence of a number.
  const awaiting = $('main [data-testid="awaiting-reviews"], main [data-testid="no-reviews-expected"], main [data-testid="reviews-syncing"]');
  if (awaiting.length) {
    const text = awaiting.parent().text().replace(/\s+/g, ' ');
    const count = text.match(/(\d+)\s*reviews? collected/i)
      || $('#critic-reviews').text().match(/Critic Scorecard\s*(\d+)\s*reviews?/i);
    return { score: null, reviewCount: count ? Number(count[1]) : 0 };
  }
  // The hero contains the heading and both responsive badges, but excludes
  // recommendation cards and individual review scores further down the page.
  let hero = heading.closest('[data-testid="show-hero-redesign"]');
  if (!hero.length) {
    hero = heading.parent();
    while (hero.length && !hero.find('.score-badge').length && !hero.is('main, body')) hero = hero.parent();
  }
  if (hero.is('main, body') || !hero.length) throw new Error('Missing hero critic badge');
  const badges = hero.find('.score-badge').map((i, el) => $(el).text().trim()).get();
  if (!badges.length) throw new Error('Missing hero critic badge');
  const scores = badges.map(value => {
    if (/^\d{1,3}$/.test(value) && Number(value) <= 100) return Number(value);
    if (['TBD', '–', '-'].includes(value)) return null;
    throw new Error('Unrecognized critic badge');
  });
  if (new Set(scores).size !== 1) throw new Error('Responsive critic badges disagree');
  // Critic Score row only (BRO-8227): the Critics' Take and synopsis in the same hero can say "Based on 12 reviews".
  const criticRow = hero.find('[data-testid="hero-critic-row"]').first();
  const countDom = (criticRow.length ? criticRow : hero).clone();
  countDom.find('.score-badge').remove();
  countDom.find('p, a, div').append(' ');
  const text = countDom.text().replace(/\s+/g, ' ');
  // BRO-8227: a hero date ("Closes Feb 28, 2027") sits directly before the empty-state
  // "Critic reviews after opening night", so a bare \d+ read the YEAR as a count of 2027.
  // Blank out dates first, then read whole numbers (thousands commas allowed).
  const dateless = text.replace(/\b[A-Z][a-z]{2,8}\.?\s+\d{1,2},?\s+\d{4}\b/g, ' ').replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
  const counts = [...dateless.matchAll(/(?<![\d,.])(\d{1,3}(?:,\d{3})+|\d+)\s*Critic\s*Reviews?\b(?!\s+after\b)/gi)].map(m => Number(m[1].replace(/,/g, '')));
  // BRO-8227 (recurrence 2026-12-15): the redesigned hero (owner 2026-12-11) prints "Based on 31 reviews", with no
  // "Critic" word, so the line above found nothing and every scored show read "Missing critic review count". Accept
  // that shape too. "Based on N ratings" (audience) never matches because it says ratings.
  for (const m of dateless.matchAll(/(?<![\d,.])(\d{1,3}(?:,\d{3})+|\d+)\s*reviews?\s+so far\b/gi)) counts.push(Number(m[1].replace(/,/g, ''))); // arrival window line (review-arrival.ts arrivalText)
  for (const m of dateless.matchAll(/Based on\s*(\d{1,3}(?:,\d{3})+|\d+)\s*reviews?\b/gi)) counts.push(Number(m[1].replace(/,/g, '')));
  const partial = dateless.match(/(?<![\d,.])(\d{1,3})(?!\d)\s*reviews?\s*[·•]\s*\d+\s*more for a CriticScore/i);
  if (partial) counts.push(Number(partial[1]));
  if (new Set(counts).size > 1) throw new Error('Responsive critic review counts disagree');
  // An absent count on a scored page is a rendering defect, never a zero.
  if (!counts.length && scores[0] !== null) throw new Error('Missing critic review count');
  return { score: scores[0], reviewCount: counts[0] || 0 };
}

// BRO-8056 G1: the page's show-refresh marker (src/lib/show-refresh-core.ts SHOW_REFRESH_REV_META).
// Absent (reader off), 'base' or 'base-error' => the page used the build's data.
const REFRESH_META = 'show-refresh-rev';
function readRefreshMarker(html) {
  const value = load(html)(`meta[name="${REFRESH_META}"]`).first().attr('content');
  if (value === undefined || value === 'base' || value === 'base-error') return { kind: 'base', value: value ?? null };
  if (/^[0-9a-f]{16}$/.test(value)) return { kind: 'hash', value };
  return { kind: 'invalid', value };
}

/**
 * The parity row a page rendered from published slice show/<id>/<hash>.json must show:
 * read the slice with the reader's anon key, check its hash, recompute it the way the
 * page does (scripts/lib/show-refresh/expected-parity-row.ts). Throws when it cannot,
 * and the probe counts that page as unavailable, never mismatched.
 */
async function defaultRefreshExpectation(id, hash, snapshot) {
  if (!Number.isFinite(snapshot.refreshBuildInstant)) throw new Error('snapshot has no refresh build instant');
  const store = require('./show-refresh/store');
  const { sliceHash } = require('./show-refresh/slice');
  const read = await store.readJsonObject(store.readerStoreFromEnv(process.env), store.showObjectPath(id, hash));
  if (read.state !== 'ok') throw new Error(`refresh slice ${read.state === 'error' ? read.error : 'missing'}`);
  if (sliceHash(read.value) !== hash) throw new Error('refresh slice hash mismatch');
  const { expectedParityRow } = require('tsx/cjs/api').require('./show-refresh/expected-parity-row.ts', __filename);
  return expectedParityRow(read.value, { buildInstant: snapshot.refreshBuildInstant });
}

function comparePage(expected, actual) {
  return ['score', 'reviewCount'].filter(key => expected[key] !== actual[key])
    .map(field => ({ field, expected: expected[field], actual: actual[field] }));
}

async function probe({ base = 'https://broadwayscorecard.com', fetchImpl = fetch, refreshExpectation = defaultRefreshExpectation } = {}) {
  // Own-site uptime/numeric monitoring, not third-party scraping. No paid proxy.
  async function get(url, json = false) {
    const response = await fetchImpl(url, { cache: 'no-store', headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${new URL(url).pathname}`);
    return json ? response.json() : response.text();
  }
  const result = { matched: 0, mismatched: 0, unavailable: 0, rows: [], exitCode: 2 };
  try {
    const snapshot = validateSnapshot(await get(new URL(SNAPSHOT_PATH, base), true));
    result.commit = snapshot.commit;
    // Four concurrent requests, each bounded at 20s. A daily 20-show sample
    // costs 22 free CDN GETs, including the deployment-race check below.
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < snapshot.sample.length) {
        const row = snapshot.sample[next++];
        try {
          const html = await get(new URL(`/show/${row.slug}`, base));
          let expected = row;
          const marker = readRefreshMarker(html);
          if (marker.kind === 'invalid') {
            result.mismatched++;
            result.rows.push({ id: row.id, differences: [{ field: 'refresh marker', expected: 'base or a slice hash', actual: marker.value }] });
            continue;
          }
          if (marker.kind === 'hash') {
            try {
              const overlay = await refreshExpectation(row.id, marker.value, snapshot);
              expected = { ...row, score: overlay.score, reviewCount: overlay.reviewCount, refreshHash: marker.value };
            } catch (err) {
              result.unavailable++;
              result.rows.push({ id: row.id, error: `refreshed page ${marker.value}: ${err.message}` });
              continue;
            }
          }
          let actual;
          try { actual = readPage(html); }
          catch (err) {
            result.mismatched++;
            result.rows.push({ id: expected.id, differences: [{ field: 'rendered critic data', expected, actual: err.message }] });
            continue;
          }
          const differences = comparePage(expected, actual);
          result.rows.push({ id: expected.id, expected, actual, differences });
          if (differences.length) result.mismatched++; else result.matched++;
        } catch (err) {
          result.unavailable++;
          result.rows.push({ id: row.id, error: err.message });
        }
      }
    }));
    const after = validateSnapshot(await get(new URL(SNAPSHOT_PATH, base), true));
    if (after.id !== snapshot.id) {
      result.error = 'Deployment changed during probe; retry against a stable deployment';
      result.matched = 0;
      result.mismatched = 0;
      result.unavailable = snapshot.sample.length;
      result.rows = [];
    } else result.exitCode = result.mismatched ? 1 : result.unavailable ? 2 : 0;
  } catch (err) {
    // No alert based on partial readings if the final deployment check failed.
    result.error = err.message;
    result.unavailable = result.rows.length || 1;
    result.matched = 0;
    result.mismatched = 0;
    result.rows = [];
  }
  return result;
}

async function runProbe({ alert = false, log = console.log, router, ...options } = {}) {
  const result = await probe(options);
  log(`Prod data parity: matched=${result.matched} mismatched=${result.mismatched} unavailable=${result.unavailable}${result.error ? ` (${result.error})` : ''}`);
  for (const row of result.rows.filter(r => r.error || r.differences?.length)) log(JSON.stringify(row));
  if (alert) {
    const { routeAlert, resolveCondition } = router || require('./owner-alert-router');
    if (result.mismatched) {
      const routed = await routeAlert({
        conditionKey: CONDITION, title: 'Production show pages disagree with deployed critic data',
        description: `Deployed commit: ${result.commit}\n${result.mismatched} of ${result.rows.length} show pages differ.\n`
          + result.rows.filter(r => r.differences?.length).map(r => `${r.id}: ${JSON.stringify(r.differences)}`).join('\n'),
        // No VERIFY: the router's ledger check is used. The probe needs the network, which the Done gate refuses (BRO-9661).
        severity: 'error', disposition: 'auto', cooldownHours: 24,
      });
      log(`Prod data parity alert: ${routed.action}`);
    } else if (result.exitCode === 0) resolveCondition(CONDITION, { reason: 'All sampled production pages match their deployed data' });
    // An unavailable/racing deployment never resolves an existing mismatch.
  }
  return result;
}

async function main(args = process.argv.slice(2)) {
  if (args.includes('--help')) {
    console.log('node scripts/lib/prod-data-parity.js [--snapshot | --alert] [--base=URL]\nDefault: read-only live comparison; exits 0 matched, 1 mismatched, 2 unavailable.');
    return 0;
  }
  if (args.includes('--snapshot')) {
    const snapshot = buildSnapshot();
    fs.writeFileSync(path.join(ROOT, 'public', SNAPSHOT_PATH), JSON.stringify(snapshot) + '\n');
    console.log(`Prod data parity reference: ${snapshot.sample.length} shows at ${snapshot.commit}`);
    return 0;
  }
  const base = args.find(a => a.startsWith('--base='))?.slice(7);
  const result = await runProbe({ alert: args.includes('--alert'), ...(base ? { base } : {}) });
  return result.exitCode;
}

if (require.main === module) main().then(code => { process.exitCode = code; }).catch(err => { console.error(err.message); process.exitCode = 2; });
module.exports = { selectSample, pageExpectation, buildSnapshot, validateSnapshot, readPage, readRefreshMarker, comparePage, probe, runProbe, main, defaultRefreshExpectation };
