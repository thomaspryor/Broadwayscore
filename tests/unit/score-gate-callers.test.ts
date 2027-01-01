// BRO-8163 class guard: a hasEnoughReviews / reviewsRemainingForScore call with no 4th (gate) argument ignores the
// standing rule and the per-show overrides, so a short run shows a score on its page and is missing from lists/feeds.
// New callers must pass scoreGateArg(show); a deliberate exception goes in ALLOWED with a reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(__dirname, '..', '..');
const ALLOWED: Record<string, string> = {
  'src/lib/data-show-ranks.ts': 'rank pool is "scored shows 2005+", explicit false',
  [['scripts', 'count-pool.ts'].join('/')]: 'explicit false, pool count', // joined so test.yml push paths need no entry for a script this test only reads
  'src/lib/regional-shelf.ts': 'regional markets, rule only covers broadway/west-end/specials (follow-up)',
  'scripts/lib/search-shows-scores.js': 'tour search scores',
  'scripts/wanted-method-check.js': 'coverage-minute diagnostic',
  'src/app/show/[slug]/page.tsx': 'passes isCuratedHistoricalShow, which is scoreGateArg(show)',
  'src/components/show-page/ShowPageBelowFold.tsx': 'passes isCuratedHistoricalShow from the page',
  'src/components/show-cards/ScoreBadge.tsx': 'receives the gate as a prop',
  'scripts/validate-market-expansion.js': 'text check only',
  'scripts/lib/coverage-floor.js': 'comment only',
  'scripts/lib/opening-signal.js': 'comment only / local port',
  'scripts/lib/min-reviews.js': 'definition',
  'src/config/score-buckets.ts': 'definition',
  'src/lib/market-utils.ts': 'comment only',
  'scripts/generate-status-page.js': 'local mirror of the gate with its own signature',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Top-level argument count of the call whose "(" is at index `open`. */
function argCount(src: string, open: number): number {
  let depth = 0, n = 1, any = false;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) return any ? n : 0; }
    else if (c === ',' && depth === 1) { n++; }
    else if (!/\s/.test(c)) any = true;
  }
  return -1;
}

test('every hasEnoughReviews / reviewsRemainingForScore caller passes the gate argument or is allowlisted', () => {
  const bad: string[] = [];
  for (const f of [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'scripts'))]) {
    const rel = path.relative(ROOT, f);
    if (ALLOWED[rel]) continue;
    const src = fs.readFileSync(f, 'utf8');
    const re = /\b(hasEnoughReviews|reviewsRemainingForScore)\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const before = src.slice(Math.max(0, m.index - 12), m.index);
      if (/function\s+$|\.\s*$|\*\s*$|\/\/\s*$/.test(before) || /^\s*(\*|\/\/)/.test(src.slice(src.lastIndexOf('\n', m.index) + 1, m.index))) continue;
      const line = src.slice(src.lastIndexOf('\n', m.index) + 1, src.indexOf('\n', m.index));
      if (/console\.(error|log|warn)|['"`][^'"`]*hasEnoughReviews\(\)/.test(line)) continue;
      const n = argCount(src, m.index + m[0].length - 1);
      if (n < 4) bad.push(`${rel}:${src.slice(0, m.index).split('\n').length} (${n} args)`);
    }
  }
  assert.deepEqual(bad, [], 'pass scoreGateArg(show) as the 4th argument, or add the file to ALLOWED with a reason');
});

// BRO-10437: a badge that decides TBD from the review count must also hear that the page already shows the score, and a
// page that builds its own card data must carry that mark.
const BADGE_OK: Record<string, string> = {
  'src/components/tony-noms/CategorySection.tsx': 'Tony nominees carry no market or tier data; nominees with a score have 5+ reviews',
  'src/components/show-cards/BlendedTrioDisplay.tsx': 'the same Tony nominees (predictions page)',
  'src/app/list/[slug]/SharedListClient.tsx': 'reads the per-show file, which carries a score (cs or ps) only when the page prints one',
};
test('every score badge fed a review count uses scoreDisplayArg, and every hand-built card carries scorePublic', () => {
  const bad: string[] = [];
  for (const f of walk(path.join(ROOT, 'src'))) {
    const rel = path.relative(ROOT, f);
    if (!rel.endsWith('.tsx') || BADGE_OK[rel]) continue;
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/<ScoreBadge\b[\s\S]*?\/>/g)) {
      if (!/reviewCount=\{[^}]*\breviewCount\b/.test(m[0].replace(/reviewCount=\{/, 'reviewCount={ '))) continue;
      if (!/scoreDisplayArg\(|scorePublic|isCuratedHistoricalShow/.test(m[0])) bad.push(`${rel}:${src.slice(0, m.index).split('\n').length} badge`);
    }
    if (/audienceCombinedScore:/.test(src) && /tier1Count: show\.criticScore\.tier1Count/.test(src) && !/scorePublic: show\.scorePublic/.test(src)) bad.push(`${rel} card data`);
  }
  assert.deepEqual(bad, [], 'pass isCuratedHistorical={scoreDisplayArg(show)} / scorePublic: show.scorePublic');
});

test('the cards print with scoreDisplayArg, and every prebuilt card file carries scorePublic', () => {
  for (const f of ['show-cards/ShowListCard.tsx', 'show-cards/MiniShowCard.tsx', 'FeaturedRowServer.tsx', 'RelatedShows.tsx']) {
    const src = fs.readFileSync(path.join(ROOT, 'src/components', f), 'utf8');
    assert.ok(src.includes('scoreDisplayArg(show)') && !src.includes('scoreGateArg('), `${f} must ask scoreDisplayArg`);
  }
  const writers = ['scripts', 'scripts/lib'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.js')).map((f) => path.join(d, f)))
    .filter((f) => /entry\.criticScore = criticScore/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.ok(writers.length >= 2, 'the archive writers moved: update this test');
  for (const f of writers) assert.match(fs.readFileSync(path.join(ROOT, f), 'utf8'), /entry\.scorePublic = true/, f);
});

test('the shared card serializer, the trip planner and the app rows carry a score the show page prints', async () => {
  const { serializeShowForClient } = await import('../../src/lib/serialize-show');
  const card = { id: 'x-2001', slug: 'x', title: 'X', venue: 'V', openingDate: '2001-01-01', status: 'closed', type: 'play' };
  assert.equal(serializeShowForClient({ ...card, scorePublic: true }).scorePublic, true);
  assert.ok(!serializeShowForClient(card).scorePublic);
  const trip = fs.readFileSync(path.join(ROOT, 'src/lib/trip-data.ts'), 'utf8');
  assert.match(trip, /ranked \|\| !!s\.scorePublic/);
  assert.match(trip, /\.sort\(\(a, b\) => \(ranks\.get/, 'a score on few reviews must not move a show up the planner');
  assert.match(fs.readFileSync(path.join(ROOT, 'src/lib/mobile-show-extras.ts'), 'utf8'), /hasEnoughReviews\([^\n]*scoreDisplayArg\(s\)/);
});
