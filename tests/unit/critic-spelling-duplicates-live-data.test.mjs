// structural gate (no NEW split pairs vs data/audit baseline) over reviews.json criticName; pins no facts.
// BRO-5729 (BRO-3425 pattern): Part 2 of scripts/lib/critic-spelling-duplicates.test.mjs, split out. It asserts a
// zero-new-pairs ceiling over data/review-texts, which bots rewrite, so in a code-test batch it turns main red with no
// code change. Runs in check-corpus-drift.yml's "Live-data assertions" step (data-health, which checks out
// review-texts), excluded from the unit batches in scripts/lib/unit-test-collection.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { scanReviewTextsForCriticDuplicates } = require('../../scripts/lib/critic-spelling-duplicates.js');

// ------------------------------------------------------- Part 2: live corpus scan

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = path.join(__dirname, '..', '..');
const REVIEW_TEXTS_DIR = process.env.REVIEW_TEXTS_DIR || path.join(REPO_ROOT, 'data', 'review-texts');
const REQUIRE_CORPUS = process.env.REQUIRE_REVIEW_CORPUS === '1';

// Pre-existing corpus-wide backlog (82 pairs), measured 2026-09-25 while
// working BRO-4156. Each pair needs per-file verification (same URL/fullText
// fingerprint? genuinely the same critic?) before a safe merge — tracked as
// its own follow-up card, not fixed inline here. Do NOT add a new pair to
// this list to make a fresh failure pass; either fix it (like Markoski/
// Markosky) or file it as a new backlog item with its own justification.
const KNOWN_BACKLOG = [
  ['1536-west-end-2026', 'timeout-london', 'Andrjez Lukowski', 'Andrzej Lukowski'],
  ['1984-2017', 'ew', 'Isabella Biedenahrn', 'Isabella Biedenharn'],
  ['a-beautiful-noise-the-neil-diamond-musical-2022', 'nytimes', 'Elisabeth Vincentelli', 'Elizabeth Vincentelli'],
  ['a-strange-loop-2022', 'ew', 'Dave Quinn', 'David Quinn'],
  ['aint-too-proud-2019', 'ew', 'Leah Greenblat', 'Leah Greenblatt'],
  ['allegiance-2015', 'san-diego-union-tribune', 'James Hebert', 'James Herbert'],
  ['anastasia-2017', 'nbcny', 'Dave Quinn', 'David Quinn'],
  ['beautiful-little-fool-off-west-end-2026', 'broadwayworld', 'Aliya Al-Hassan', 'Aliya Al-Hussain'],
  ['betrayal-2019', 'ew', 'Alison Adato', 'Allison Adato'],
  ['casa-valentina-2014', 'ew', 'Adam Markovitz', 'Adam Markowitz'],
  ['city-of-angels-1989', 'daily-mail', 'Quentin Letts', 'Quentln Letts'],
  ['come-fly-away-2010', 'hollywood-reporter', 'Franck Scheck', 'Frank Scheck'],
  ['constellations-2015', 'nbcny', 'Robert Kahn', 'Roberth Kahn'],
  ['dear-england-new-wimbledon-theatre-west-end-2026', 'independent', 'Jessie Thompson', 'Jessie Thomspon'],
  ['dear-evan-hansen-2016', 'dailybeast', 'Tim Teeman', 'Tom Teeman'],
  ['equus-west-end-2026', 'broadwayworld', 'Aliya Al-Hassan', 'Aliyah Al-Hassan'],
  ['evening-all-afternoon-west-end-2026', 'standard', 'Nick Curits', 'Nick Curtis'],
  ['falsettos-2016', 'amny', 'Matt Windham', 'Matt Windman'],
  ['first-date-2013', 'ew', 'Thom Geier', 'Tom Geier'],
  ['grace-pervades-west-end-2026', 'broadwayworld', 'Aliya Al-Hassan', 'Aliya Al-Hussain'],
  ['groundhog-day-2017', 'ew', 'Chris Nashawaty', 'Chris Nashawty'],
  ['hamilton-west-end-2021', 'timeout-london', 'Andrzej Lukowski', 'Andrzej Lukowsksi'],
  ['hands-on-a-hardbody-2013', 'ew', 'Clark Collins', 'Clark Collis'],
  ['harry-potter-2021', 'telegraph', 'Diana Snyder', 'Diane Snyder'],
  // Not a double count: amny--unknown.json is the 2014 original-production
  // review (Playbill Verdict row, publishDate 2014-03-31, contentTier invalid,
  // so the rebuild already excludes it) mis-filed under the 2025 revival on
  // 2026-09-30; amny--matt-windman.json is the real 2025 review.
  ['heathers-the-musical-off-broadway-2025', 'amny', 'Matt Windman', 'Matt Windam'],
  ['heisenberg-2016', 'amny', 'Matt Windham', 'Matt Windman'],
  ['heisenberg-2016', 'wnyc', 'Jennifer Vanasco', 'Jennifer Vavasco'],
  ['hells-kitchen-2024', 'nytimes', 'Elisabeth Vincentelli', 'Elizabeth Vincentelli'],
  ['hercules-west-end-2025', 'timeout-london', 'Andrzej Lukowksi', 'Andrzej Lukowski'],
  ['high-noon-west-end-2025', 'independent', 'Alice Saville', 'Alive Saville'],
  ['high-noon-west-end-2025', 'timeout-london', 'Andrjez Lukowski', 'Andrzej Lukowski'],
  ['in-transit-2016', 'thewrap', 'Robert Hoffler', 'Robert Hofler'],
  ['left-on-tenth-2024', 'nysr', 'Frank Scheck', 'Frank Sheck'],
  ['leopoldstadt-2022', 'variety', 'Marilyn Stasio', 'Marylin Stasio'],
  ['les-liaisons-dangereuses-2016', 'chicagotribune', 'Chris Jone', 'Chris Jones'],
  ['love-letters-2014', 'ew', 'Thom Geier', 'Thom Geir'],
  ['m-butterfly-2017', 'vulture', 'Sara Holdren', 'Sarah Holdren'],
  ['magicbird-2012', 'timeout', 'David Cote', 'Davide Cote'],
  ['mamma-mia-2025', 'nytimes', 'Elisabeth Vincentelli', 'Elizabeth Vincentelli'],
  ['mike-birbiglia-the-old-man-and-the-pool-2022', 'nytimes', 'Elisabeth Vincentelli', 'Elizabeth Vincentelli'],
  ['misery-2015', 'huffpost', 'Michael Giltz', 'Michael Glitz'],
  ['mj-2022', 'hollywood-reporter', 'Love Gyarkye', 'Lovia Gyarkye'],
  ['mj-2022', 'hollywood-reporter', 'Lovia Gayarkye', 'Lovia Gyarkye'],
  ['moulin-rouge-2019', 'vulture', 'Sara Holdren', 'Sarah Holdren'],
  ['oedipus-2025', 'cititour', 'Brian Scott Lipon', 'Brian Scott Lipton'],
  ['on-the-twentieth-century-2015', 'thewrap', 'Robert Hofler', 'Robert Holfer'],
  ['once-on-this-island-2017', 'newsday', 'Barbara Schuler', 'Barbra Schuler'],
  ['other-desert-cities-2011', 'usatoday', 'Elysa Garder', 'Elysa Gardner'],
  ['paddington-the-musical-west-end-2025', 'musical-theatre-review', 'Lisa Martland', 'Lisa Martland<br>'],
  ['present-laughter-2017', 'guardian', 'Alex Soloski', 'Alexis Soloski'],
  ['purpose-2025', 'hollywood-reporter', 'Lovia Gayarkye', 'Lovia Gyarkye'],
  ['real-women-have-curves-2025', 'new-york-sun', 'Elysa Gardner', 'Elyssa Garner'],
  ['red-2010', 'hollywood-reporter', 'Franck Scheck', 'Frank Scheck'],
  ['redwood-2025', 'lighting-and-sound-america', 'Davd Barbour', 'David Barbour'],
  ['saint-joan-2018', 'hollywood-reporter', 'Frank Scheck', 'Frank Sheck'],
  ['school-of-rock-the-musical-2015', 'guardian', 'Alexis Soloski', 'Alexsis Soloski'],
  ['sea-wall-a-life-2019', 'ew', 'Kerenssa Cadenas', 'Kerensa Cardenas'],
  ['shadowlands-west-end-2026', 'broadwayworld', 'Aliya Al-Hassan', 'Aliya Al-Hussan'],
  ['smash-2025', 'cititour', 'Brian Scot Lipton', 'Brian Scott Lipton'],
  ['soul-doctor-2013', 'staten-island-advance', 'Micael J. Fressola', 'Michael J. Fressola'],
  ['spamalot-off-broadway-2026', 'the-moderate-voice', 'Doug Bursch', 'Dough Bursch'],
  ['spongebob-squarepants-2017', 'guardian', 'Alex Soloski', 'Alexis Soloski'],
  ['sweat-2017', 'nydailynews', 'Jeo Dziemianowicz', 'Joe Dziemianowicz'],
  ['sylvia-2015', 'huffpost', 'Rob Taub', 'Ron Taub'],
  ['the-collaboration-2022', 'variety', 'Marilyn Stasio', 'Marylin Stasio'],
  ['the-comedy-about-spies-west-end-2026', 'london-theatre', 'Aliya Al-Hassan', 'Aliya Al-Hussan'],
  ['the-cottage-2023', 'theatermania', 'Pete Hempstead', 'Peter Hempstead'],
  ['the-country-house-2014', 'nbcny', 'Dave Quinn', 'David Quinn'],
  ['the-heidi-chronicles-2015', 'njcom', 'Ronni Reich', 'Ronnie Reich'],
  ['the-kite-runner-2022', 'variety', 'Marilyn Stasio', 'Marylin Stasio'],
  ['the-lifespan-of-a-fact-2018', 'thewrap', 'Robert Hoffler', 'Robert Hofler'],
  ['the-lifespan-of-a-fact-2018', 'vulture', 'Sara Holden', 'Sara Holdren'],
  ['the-lifespan-of-a-fact-2018', 'vulture', 'Sara Holden', 'Sarah Holdren'],
  ['the-lifespan-of-a-fact-2018', 'vulture', 'Sara Holdren', 'Sarah Holdren'],
  ['the-oresteia-off-west-end-2026', 'everything-theatre', 'Raffaella Sero', 'Raffaello Sero'],
  ['the-parisian-woman-2017', 'vulture', 'Sara Holdren', 'Sarah Holdren'],
  ['the-play-that-goes-wrong-west-end-2021', 'timeout-london', 'Anya Ryan', 'Anna Ryan'],
  ['the-realistic-joneses-2014', 'vulture', 'Jesse Green', 'Jessie Green'],
  ['the-terms-of-my-surrender-2017', 'latimes', 'Chales McNulty', 'Charles McNulty'],
  ['the-terms-of-my-surrender-2017', 'thestage', 'Mark Shenton', 'Mark Sheton'],
  ['the-thanksgiving-play-2023', 'theatermania', 'Haley Levitt', 'Hayley Levitt'],
  ['thoughts-of-a-colored-man-2021', 'broadwaynews', 'Charles Isherwood', 'Charles Ishwerwood'],
  ['thoughts-of-a-colored-man-2021', 'hollywood-reporter', 'Lovia Gayarkye', 'Lovia Gyarkye'],
];

function buildAllowSet() {
  const allow = new Set();
  for (const [showId, outletId, a, b] of KNOWN_BACKLOG) {
    allow.add(`${showId}::${outletId}::${a}::${b}`);
    allow.add(`${showId}::${outletId}::${b}::${a}`);
  }
  return allow;
}

test('live corpus scan: no NEW same-show/same-outlet critic-name near-duplicate beyond the known backlog', (t) => {
  if (!fs.existsSync(REVIEW_TEXTS_DIR)) {
    assert.ok(
      !REQUIRE_CORPUS,
      `REQUIRE_REVIEW_CORPUS=1 but no corpus at ${REVIEW_TEXTS_DIR} — the review-texts checkout did not land, so this scan would have silently skipped. Fix the checkout rather than unsetting the flag.`,
    );
    t.skip(`no corpus at ${REVIEW_TEXTS_DIR} (run ./scripts/setup-local-data.sh, or set REVIEW_TEXTS_DIR)`);
    return;
  }

  const { findings, scanned } = scanReviewTextsForCriticDuplicates(REVIEW_TEXTS_DIR, { allow: buildAllowSet() });

  if (scanned < 100) {
    assert.ok(
      !REQUIRE_CORPUS,
      `REQUIRE_REVIEW_CORPUS=1 but only ${scanned} review files found at ${REVIEW_TEXTS_DIR} — the checkout looks empty or truncated, so this scan would have been vacuous. Fix the checkout rather than unsetting the flag.`,
    );
    t.skip(`only ${scanned} review files found at ${REVIEW_TEXTS_DIR} — checkout looks empty/truncated`);
    return;
  }

  assert.deepEqual(
    findings.map((f) => [f.showId, f.outletId, f.nameA, f.nameB]),
    [],
    'new same-show/same-outlet critic-name near-duplicate(s) found — this is the Markoski/Markosky double-count shape (BRO-4156). '
    + 'Either merge the duplicate files (keep the richer/real-URL record, dedupe criticName to the outlet\'s own byline spelling), '
    + 'or if this is a genuine two-different-critics collision, add it to KNOWN_BACKLOG/allow-list with a note why.',
  );
});

test('the Markoski/Markosky pair itself is gone from the live corpus (directed regression check)', (t) => {
  if (!fs.existsSync(REVIEW_TEXTS_DIR)) {
    t.skip(`no corpus at ${REVIEW_TEXTS_DIR}`);
    return;
  }
  const showDir = path.join(REVIEW_TEXTS_DIR, 'how-the-other-half-loves-west-end-2026');
  if (!fs.existsSync(showDir)) {
    t.skip(`show dir not present at ${showDir}`);
    return;
  }
  const files = fs.readdirSync(showDir);
  assert.ok(!files.includes('london-theatre--cheryl-markoski.json'), 'the misspelled duplicate file must be deleted, not just re-merged alongside the correct one');
  assert.ok(files.includes('london-theatre--cheryl-markosky.json'), 'the correctly-spelled file must exist');
  const data = JSON.parse(fs.readFileSync(path.join(showDir, 'london-theatre--cheryl-markosky.json'), 'utf8'));
  assert.equal(data.criticName, 'Cheryl Markosky');
});

// BRO-6928: critic PAGES (reviews.json, the site's grouping) split by a spelling
// variant. A 'merge' pair that is not held in data/audit/critic-splits-baseline.json and that no
// alias resolves fails here. A 'review' pair belongs to the daily model vote (settle-critic-splits.js), so it
// fails only when unvoted pairs pile up, i.e. the vote stopped running (BRO-9034). Fix: add the alias (node scripts/audit-critic-splits.js --apply
// for 'merge' pairs), or record different people in data/audit/critic-distinct-people.json.
test('reviews.json: no NEW critic page split by a byline spelling variant', (t) => {
  const reviewsPath = path.join(REPO_ROOT, 'data', 'reviews.json');
  if (!fs.existsSync(reviewsPath)) {
    assert.ok(!REQUIRE_CORPUS, 'REQUIRE_REVIEW_CORPUS=1 but data/reviews.json is missing: the core-data checkout did not land.');
    t.skip('no data/reviews.json (run ./scripts/setup-local-data.sh)');
    return;
  }
  const { buildPages, findSplitPairs, loadDistinct, loadBaseline, loadVotes, loadLastRunAt, triageSplitPairs } = require('../../scripts/audit-critic-splits.js');
  const reviews = JSON.parse(fs.readFileSync(reviewsPath, 'utf8')).reviews || [];
  const { failing, voted, pending } = triageSplitPairs(findSplitPairs(buildPages(reviews), { distinct: loadDistinct() }), loadBaseline(), loadVotes(), { lastRunAt: loadLastRunAt() });
  for (const [label, list] of [['voted, both pages kept for now', voted], ['waiting for the daily model vote', pending]]) {
    for (const p of list) t.diagnostic(`${label}: ${p.variant.name} -> ${p.canonical.name}`);
  }
  assert.deepEqual(failing.map((p) => `${p.verdict}: ${p.variant.name} (${p.variant.count}) -> ${p.canonical.name} (${p.canonical.count}) [${p.reason}]`), []);
});
