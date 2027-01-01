#!/usr/bin/env node
// secret-optional: OPENAI_API_KEY only the weekly grading sample uses it and skips the sample without it; --check-class and earliestPassForArgv never read it (BRO-8426).
/**
 * Recurrence detector (BRO-7103): notices when we keep spot-fixing the same
 * problem and turns the problem CLASS into one root-cause card.
 *
 * A class is recurring at 3+ cards in 30 days, or when one of its alert
 * conditions came back after being resolved. Each recurring class gets
 * exactly one root-cause card (P1, START-NOW, marker
 * `root-cause-class: v1:KEY` line); later runs comment the new instances
 * on it instead of filing again. Grouping logic: scripts/lib/recurrence-classes.js.
 *
 * First-pass misses (BRO-7375): reviews the first pass did not get (found
 * later by a person, ingest-urls or the aggregator-gap sweep, or found
 * without full text), from opening-grades.json firstPassMisses. The same
 * market+outlet on 3+ shows opened in 30 days is a class
 * (missed-at-first-pass:<market>:<outlet>, or text-missed-at-first-pass:...)
 * with its own root card; at most 2 of the 3 new cards per run.
 *
 * Modes:
 *   (default)                dry run: print what --apply would do (writes nothing)
 *   --apply                  file/comment root-cause cards (cap 3 new per run), write the snapshot.
 *                            CI only (GITHUB_ACTIONS=true); --force-local overrides
 *   --write                  dry run that still writes the snapshot
 *   --backtest [--days 60]   replay day by day, write data/audit/recurrence-backtest.json
 *                            + docs/recurrence-backtest.md (hit list, false positives)
 *   --check                  exit 0 when the snapshot is fresh, complete and has no
 *                            class with two root cards (BRO-7103's VERIFY)
 *   --check-class KEY|SLUG   exit 0 when the class has had no new card for its quiet days
 *                            (21; 28 for first-pass miss classes, which also need a graded
 *                            opening in their market since the last case); 3 = unknown
 *                            (snapshot stale, or no opening yet: NO-OPPORTUNITY)
 *   --sample [--force-sample] weekly: grade up to 8 Done fix cards root-cause vs spot fix
 *                            from their own diffs (gpt-5.4-mini, diff only), write
 *                            data/audit/root-cause-sample.json; self-skips if <6 days old
 *   --input FILE             read cards from a JSON file instead of Linear
 *   --grades FILE            read first-pass misses from this grade file (default
 *                            data/audit/opening-grades.json, BRO-7375)
 *   --no-write               don't write the snapshot
 *   --no-files               group by title only (skip the git files-touched pass)
 *
 * Kill switch: RECURRENCE_DETECTOR_DISABLED=1 (exits 0, writes nothing).
 */
'use strict';
require('./lib/llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const gitGuard = require('./lib/git-proc-guard.js'); // BRO-7458: network git timeouts kill orphaned helpers
const path = require('path');
const rc = require('./lib/recurrence-classes.js');
const { ledgerIsStale } = require('./lib/alert-ledger-age.js');
const { landedShas, CASES_COVERED_BRIEF } = require('./lib/root-cause-cases-covered.js');
const { CLOSE_TODAY } = require('./lib/quiet-wait.js');

const ROOT = path.join(__dirname, '..');
const SNAPSHOT = path.join(ROOT, 'data/audit/recurrence-classes.json');
const LEDGER = path.join(ROOT, 'data/audit/alert-ledger.json');
const HEALTH_SNAPSHOT = path.join(ROOT, 'data/audit/health-digest-snapshot.json');
// BRO-7375: reviews the first pass did not get (grade-openings.js keeps the history).
// Read-only inputs (grade-openings.js writes them); joined from a dir so the
// orphaned-audit-write lint does not take them for writes.
const AUDIT_INPUTS = path.join(ROOT, 'data', 'audit');
const GRADES = path.join(AUDIT_INPUTS, 'opening-grades.json');
const GRADES_BASELINE = path.join(AUDIT_INPUTS, 'opening-grades-baseline.json');
const SAMPLE_FILE = path.join(ROOT, 'data/audit/root-cause-sample.json');
const SAMPLE_EVERY_DAYS = 6;
const SAMPLE_MAX = 8;
const SAMPLE_BUDGET_MS = 360000;
// Known answers, hand-graded 2026-11-08, re-graded every week. If either flips,
// the grader (model, prompt or diff input) has drifted and the share is withheld.
const SAMPLE_ANCHORS = [{ card: 'BRO-7066', expect: 'spot-fix' }, { card: 'BRO-7098', expect: 'root-cause' }];
const BACKTEST_JSON = path.join(ROOT, 'data/audit/recurrence-backtest.json');
const BACKTEST_MD = path.join(ROOT, 'docs/recurrence-backtest.md');
const DAY = 864e5;
const WINDOW_DAYS = 30;
const QUIET_DAYS = 21;
// BRO-8797: quiet days per class (the key's prefix). A first-pass miss class only recurs when
// a show in its market opens, and openings are weeks apart, so 21 calendar days says little:
// it needs 28, AND at least one graded opening in its market after the last case. With no
// such opening the answer is "no opportunity yet" (exit 3, unverifiable), never "quiet".
const QUIET_DAYS_BY_CLASS = Object.freeze({ 'missed-at-first-pass': 28, 'text-missed-at-first-pass': 28 });
const quietDaysFor = (key) => QUIET_DAYS_BY_CLASS[String(key || '').split(':')[0]] || QUIET_DAYS;
// The same rule for a VERIFY slug (`missed-at-first-pass-off-broadway-x`), which has no colons (BRO-9301).
const quietDaysForSlug = (slug) => {
  const s = String(slug || '');
  const hit = Object.keys(QUIET_DAYS_BY_CLASS).sort((a, b) => b.length - a.length).find((p) => s === p || s.startsWith(`${p}-`) || s.startsWith(`${p}:`));
  return hit ? QUIET_DAYS_BY_CLASS[hit] : QUIET_DAYS;
};
// Graded openings kept in the snapshot so --check-class can count chances for a miss to recur.
const OPENINGS_KEEP_DAYS = 120;
const NEW_ROOT_CAP = 3;
// Miss classes file first but take at most 2 of the 3 slots, so a backlog of
// them cannot starve the card classes (BRO-7375 ship-check).
const MISS_ROOT_CAP = 2;
// Grades older than this cannot vouch that a miss class went quiet.
const GRADES_STALE_MS = 72 * 36e5;
const STALE_MS = 48 * 36e5;

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}
const has = (name) => process.argv.includes(name);

const { foldDiacritics } = require('./lib/title-match');
const slugOf = (key) => foldDiacritics(String(key).trim()).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();

function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

// BRO-8979: show names and ids, so "<Problem>: <Show>" titles class by the
// problem, not the show (recurrence-classes.js classKey). Read once per run.
// Missing shows.json: the show-id slug rule still applies.
// An empty set (no shows.json) makes main() mark the run incomplete: classes
// would split back into per-show keys, so --apply refuses and --check-class
// will not read a vanished key as quiet.
const SUBJECTS = new Map(); // file -> Set
function loadSubjects(file = require('./lib/shows-json-path.js').showsJsonPath()) {
  if (SUBJECTS.has(file)) return SUBJECTS.get(file);
  const doc = readJson(file, null);
  const shows = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.shows) ? doc.shows : []);
  if (!shows.length) console.warn(`[recurrence] ${path.relative(ROOT, file)} missing or empty; show-name titles class by show-id slug only (run marked incomplete)`);
  const set = rc.subjectKeysFromShows(shows);
  SUBJECTS.set(file, set);
  return set;
}

// ---------- Linear reads ----------

const ISSUE_FIELDS = 'id identifier title createdAt startedAt completedAt canceledAt archivedAt priority state { name type } description';

async function fetchCards(days) {
  const lc = require('./lib/linear-client.js');
  const since = new Date(Date.now() - days * DAY).toISOString();
  const q = `query($since: DateTimeOrDuration!, $after: String) {
    issues(first: 100, after: $after, includeArchived: true, filter: { team: { key: { eq: "BRO" } }, createdAt: { gte: $since } }) {
      nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`;
  const out = [];
  let after = null;
  for (let page = 0; page < 200; page++) {
    const d = await lc.graphql(q, { since, after });
    out.push(...d.issues.nodes);
    if (!d.issues.pageInfo.hasNextPage) return { cards: out, complete: true };
    after = d.issues.pageInfo.endCursor;
  }
  return { cards: out, complete: false };
}

// Root-cause cards can be older than the window; fetch them by marker, and
// the static override cards by id, so a class never gets a second one.
// No date window (BRO-7105): a closed root card nobody touched for a year
// must still be found, or its class gets a second root card.
const ROOT_LOOKUP_SINCE = '1970-01-01T00:00:00.000Z';
async function fetchRootCards(known, lc = require('./lib/linear-client.js')) {
  const byMarker = await lc.listIssuesByProvenance({ since: ROOT_LOOKUP_SINCE, descriptionMarkers: ['root-cause-class:'] });
  const ids = new Set(known.map((c) => c.identifier));
  const extra = byMarker.filter((c) => !ids.has(c.identifier));
  for (const o of rc.ROOT_CAUSE_OVERRIDES) {
    if (ids.has(o.card) || extra.some((c) => c.identifier === o.card)) continue;
    const c = await lc.getIssue(o.card);
    if (c) extra.push({ ...c, description: '' }); // description unused: overrides match by title
  }
  return extra;
}

// ---------- files touched (BRO-7105) ----------

// identifier -> code files its commits touched, from one `git log` pass. CI
// checks out depth 1, so deepen first (trees only, no blobs); any failure
// just means no files signal this run, never a failed run.
function loadFilesById(days, { cwd = ROOT, exec = null } = {}) {
  const run = exec || ((args, timeout = 60000) => gitGuard.runGitOrThrow(args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, maxBuffer: 256 * 1024 * 1024 }));
  const since = new Date(Date.now() - days * DAY).toISOString();
  try {
    if (run(['rev-parse', '--is-shallow-repository']).trim() === 'true') {
      try { run(['fetch', '-q', '--filter=blob:none', `--shallow-since=${since}`, 'origin', 'main'], 45000); } catch (e) {
        console.warn(`[recurrence] could not deepen the shallow clone (${String(e.message).split('\n')[0]}); files grouping sees only recent history`);
      }
    }
    // Carded commits only, code paths only: the full log (data commits list
    // thousands of files) took 79s here; this takes about 5s.
    return rc.filesByCardFromLog(run(['log', `--since=${since}`, '--grep=BRO-[0-9]', '--no-renames', '--format=%x00%s', '--name-only', 'HEAD',
      '--', 'scripts', 'src', '.github', '.claude', 'supabase'], 30000));
  } catch (e) {
    console.warn(`[recurrence] files-touched read failed (${e.message.split('\n')[0]}); grouping by title only`);
    return null;
  }
}

function fixCardFiles(cards, allFiles) {
  const { isFixCard } = require('./lib/root-cause-close.js');
  return new Map(cards.filter((c) => allFiles.has(c.identifier) && isFixCard(c)).map((c) => [c.identifier, allFiles.get(c.identifier)]));
}

// ---------- local --apply lock (BRO-7105) ----------

// CI serializes --apply through the data-health-check concurrency group; a
// local run is not in that group and can race it into a duplicate root card.
function applyRefusal(env = process.env, argv = process.argv) {
  if (!argv.includes('--apply')) return null;
  // Only the data-health-check workflow is in the serializing group; another
  // Actions job (a worker run) is not.
  if (String(env.GITHUB_ACTIONS || '').toLowerCase() === 'true' && /data health check/i.test(env.GITHUB_WORKFLOW || '')) return null;
  if (argv.includes('--force-local')) return null;
  return '--apply runs in CI only (data-health-check serializes it); a local run can race it into a duplicate root card. Pass --force-local if CI is paused and you mean it.';
}

// ---------- first-pass misses (BRO-7375) ----------

/** Miss rows from a grade file: its kept history plus its current grades (re-caused). */
function missesFromGrades(doc, nowMs = Date.now(), keepDays = undefined) {
  if (!doc) return [];
  const og = require('./lib/opening-grade.js');
  const grades = Array.isArray(doc.grades) ? doc.grades : [];
  return og.mergeMissHistory(doc.firstPassMisses || [], og.firstPassMisses(grades), { nowMs, keepDays, gradedShows: grades.map((g) => g.showId) });
}

const MARKET_WORDS = { '*': 'all markets', broadway: 'Broadway', 'off-broadway': 'Off-Broadway', 'west-end': 'West End', 'off-west-end': 'Off-West End' };

// ---------- snapshot ----------

function buildSnapshot({ cards, ledger, now, complete, commentsById = {}, prevKnown = [], filesById = null, misses = [], missesFresh = true, gradedOpenings = null, prevMissLastSeen = null }) {
  const classes = rc.detectClasses(cards, ledger, { now, windowDays: WINDOW_DAYS, filesById, subjects: loadSubjects() });
  const missCls = rc.missClasses(misses, cards, { now, windowDays: WINDOW_DAYS });
  const byId = new Map(cards.map((c) => [c.identifier, c]));
  const recurring = [...classes.values()].filter((c) => c.recurring);
  const instances = {};
  const lastSeenByKey = {};
  for (const cls of classes.values()) {
    // A class absorbed by files touched keeps answering --check-class under
    // its own key, or its root card's VERIFY would read a false "quiet".
    // An expected repeat (BRO-7334) is filed on purpose, so it never counts as a case coming back:
    // leaving it out makes --check-class answer "known, no case" instead of failing forever.
    if (cls.expected) continue;
    if (Date.parse(cls.lastSeen) >= now - WINDOW_DAYS * DAY) for (const k of [cls.key, ...(cls.mergedFrom || [])]) lastSeenByKey[k] = cls.lastSeen;
  }
  for (const cls of missCls.values()) if (Date.parse(cls.lastSeen) >= now - WINDOW_DAYS * DAY) lastSeenByKey[cls.key] = cls.lastSeen;
  const retiredKeys = retiredRootKeys(cards, classes);
  for (const [k, r] of Object.entries(retiredKeys)) if (r.lastSeen && !lastSeenByKey[k]) lastSeenByKey[k] = r.lastSeen;
  // BRO-8797 (ship-check): a miss class's last case outlives the 30-day window here, so a class
  // quiet past the window still has to show a graded opening since that case before it reads quiet.
  const missLastSeenByKey = {};
  for (const [k, at] of Object.entries(prevMissLastSeen || {})) missLastSeenByKey[k] = at;
  for (const cls of missCls.values()) {
    const had = missLastSeenByKey[cls.key];
    if (cls.lastSeen && (!had || Date.parse(cls.lastSeen) > Date.parse(had))) missLastSeenByKey[cls.key] = cls.lastSeen;
  }
  for (const k of Object.keys(missLastSeenByKey)) if (!(Date.parse(missLastSeenByKey[k]) >= now - OPENINGS_KEEP_DAYS * DAY)) delete missLastSeenByKey[k];
  const out = [];
  let failed = 0; let claimed = 0; let unclaimed = 0;
  for (const cls of recurring.sort((a, b) => b.inWindow - a.inWindow)) {
    const root = cls.rootCause ? byId.get(cls.rootCause) : null;
    for (const c of cls.instances) instances[c.identifier] = { rootCause: cls.rootCause, classKey: cls.key };
    const prev = rc.checkPreventionClaims(cls, commentsById);
    const f = prev.filter((p) => p.failed);
    claimed += prev.filter((p) => p.claim).length; failed += f.length; unclaimed += prev.filter((p) => !p.claim).length;
    out.push({
      key: cls.key,
      slug: slugOf(cls.key),
      ...(cls.mergedFrom && cls.mergedFrom.length ? { mergedFrom: cls.mergedFrom } : {}),
      inWindow: cls.inWindow,
      total: cls.instances.length,
      reasons: cls.reasons,
      firstSeen: cls.firstSeen,
      lastSeen: cls.lastSeen,
      rootCause: cls.rootCause,
      rootCauseState: root && root.state ? root.state.type : null,
      rootCauseStartedNow: root ? /^START-NOW:/m.test(root.description || '') : false,
      rootCauseCreatedAt: root ? root.createdAt : null,
      rootCauseStartedAt: root ? root.startedAt || null : null,
      extraRootCauses: cls.extraRootCauses,
      subtypes: cls.subtypes,
      example: cls.instances[cls.instances.length - 1].title,
      instances: cls.instances.map((c) => c.identifier),
      failedPreventions: f.map((p) => ({ card: p.card, claim: p.claim, recurredAs: p.recurredAs })),
      recurredAfterRootClosed: rc.recurredAfterRootClosed(root, cls.instances),
    });
  }
  // Miss classes: instances are shows, so they stay out of `instances`
  // (keyed by card id for the close gate and the picker). They go FIRST in
  // the filing order: a card class already has a card per case someone sees,
  // a miss has nothing else on the board.
  const missOut = [];
  // A class whose root card exists stays listed while it has any show in the
  // window, so a returning miss is commented instead of read as "first sight".
  for (const cls of [...missCls.values()].filter((c) => c.recurring || (c.rootCause && c.inWindow > 0)).sort((a, b) => b.inWindow - a.inWindow)) {
    const root = cls.rootCause ? byId.get(cls.rootCause) : null;
    missOut.push({
      key: cls.key,
      slug: slugOf(cls.key),
      kind: cls.kind,
      cause: cls.cause,
      category: cls.category,
      outletId: cls.outletId,
      windowDays: cls.windowDays,
      inWindow: cls.inWindow,
      total: cls.instances.length,
      reasons: cls.reasons,
      firstSeen: cls.firstSeen,
      lastSeen: cls.lastSeen,
      rootCause: cls.rootCause,
      rootCauseState: root && root.state ? root.state.type : null,
      rootCauseStartedNow: root ? /^START-NOW:/m.test(root.description || '') : false,
      rootCauseCreatedAt: root ? root.createdAt : null,
      rootCauseStartedAt: root ? root.startedAt || null : null,
      extraRootCauses: cls.extraRootCauses,
      subtypes: {},
      example: `${cls.outletId} (${MARKET_WORDS[cls.category] || cls.category})`,
      instances: cls.instances.map((c) => c.identifier),
      shows: cls.instances.map((c) => ({ showId: c.identifier, title: c.title, openedAt: c.createdAt, fixedAt: c.foundAt, via: c.via })),
      failedPreventions: [],
      recurredAfterRootClosed: rc.recurredAfterRootClosed(root, cls.instances),
    });
  }
  out.unshift(...missOut);
  const expected = [...classes.values()].filter((c) => c.expected && c.inWindow >= 3)
    .map((c) => ({ key: c.key, inWindow: c.inWindow, reason: c.expected }));
  const ledgerCards = new Set(Object.values((ledger && ledger.conditions) || {}).map((c) => c.linearIdentifier).filter(Boolean));
  const week = (k) => rc.rootCauseShare(cards, classes, { from: now - (k + 1) * 7 * DAY, to: now - k * 7 * DAY, ledgerCards, commentsById });
  return {
    generatedAt: new Date(now).toISOString(),
    complete,
    windowDays: WINDOW_DAYS,
    quietDays: QUIET_DAYS,
    quietDaysByClass: QUIET_DAYS_BY_CLASS,
    // Openings whose review window closed (a miss could have happened): {showId, category, at}.
    // null when the caller had no grades, so --check-class skips the opportunity test.
    gradedOpenings,
    missLastSeenByKey,
    // BRO-8979: root-card keys no class carries any more (the key function changed). Each answers
    // --check-class through the recurring classes its listed cards now sit in.
    retiredKeys,
    closeGateBlockingFrom: rc.CLOSE_GATE_BLOCKING_FROM,
    keyVersion: rc.KEY_VERSION,
    // false when git could not be read (or --no-files): classes were grouped by title only.
    filesSignal: !!filesById,
    // false when opening-grades.json was missing or stale: a miss class's
    // --check-class then answers "unknown", never "quiet" (BRO-7375).
    missesFresh,
    share: { thisWeek: week(0), lastWeek: week(1) },
    recurringCount: out.length,
    withRootCause: out.filter((c) => c.rootCause).length,
    preventions: { claimed, failed, unclaimed },
    classes: out,
    expected,
    instances,
    lastSeenByKey,
    // Every class that was ever recurring, so --check-class can tell a quiet
    // class from a mistyped slug after the class drops out of the window.
    knownKeys: [...new Set([...((prevKnown) || []), ...expected.map((e) => e.key), ...out.flatMap((c) => [c.key, ...(c.mergedFrom || [])])])].sort(),
  };
}

/**
 * BRO-8979 ship-check: a root card whose marker key no class carries any more (the key
 * function changed) would read "no case in 30 days" forever while its cards kept coming
 * back under new keys. Its successors are the RECURRING, non-expected classes its listed
 * cards now sit in; its lastSeen is theirs. No successor = nothing of it still recurs.
 * @returns {Object<string,{successors:string[],lastSeen:string|null}>}
 */
function retiredRootKeys(cards, classes) {
  const live = new Set();
  for (const cls of classes.values()) for (const k of [cls.key, ...(cls.mergedFrom || [])]) live.add(k);
  const out = {};
  for (const card of cards) {
    const marker = rc.rootCauseMarker(card.description);
    if (!marker || live.has(marker.key) || rc.isMissKey(marker.key) || marker.version !== rc.KEY_VERSION) continue;
    const listed = rc.listedIds(card.description);
    const succ = [...classes.values()].filter((c) => c.recurring && !c.expected && c.instances.some((x) => listed.has(x.identifier)));
    const lastSeen = succ.map((c) => c.lastSeen).filter(Boolean).sort().pop() || null;
    out[marker.key] = { successors: succ.map((c) => c.key).sort(), lastSeen };
  }
  return out;
}

// ---------- root-cause card text ----------

// The class in words: the latest title minus its per-case parts (quoted
// show names, counts, parentheticals), so the root card names the family.
function readableName(cls) {
  // BRO-8979: a subject-keyed class names its problem, not one show ("...: galileo-2026").
  const problem = rc.problemPart(cls.example, loadSubjects());
  return (problem != null ? problem : rc.stripFilerPrefixes(cls.example))
    .replace(/["“”][^"“”]{1,120}["“”]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b\d+\b/g, ' ')
    .replace(/\s+([:,.])/g, '$1')
    .replace(/[\s—:-]+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 90).trim();
}

function missCardTitle(cls) {
  const market = MARKET_WORDS[cls.category] || cls.category;
  return cls.cause === 'text-gap'
    ? `Root cause: first pass keeps getting no full text from ${cls.outletId} (${market}, ${cls.inWindow} shows in ${cls.windowDays || WINDOW_DAYS} days)`
    : `Root cause: first pass keeps missing ${cls.outletId} reviews (${market}, ${cls.inWindow} shows in ${cls.windowDays || WINDOW_DAYS} days)`;
}

// BRO-8695: onceaweektheatre, reviewsgate, redbuslondinium, theatreandtonic and londonlivinglarge
// were all filed here while the outlet-listing-poller had no strategy for them (SERP-only, so the
// opening-window runs skipped them). Say so on the card, so the worker starts from the likely cause.
function firstPassCoverageLine(outletId, poller) {
  let p = poller;
  if (!p) { try { p = require('./outlet-listing-poller.js'); } catch { return null; } }
  const id = String(outletId || '');
  if (!p || !p.OUTLET_STRATEGY_CONFIG || !p.WP_API_CONFIG) return null;
  if ((p.WINDOW_SKIP_OUTLETS || p.SKIP_OUTLETS || new Set()).has(id)) return `First-pass coverage: outlet-listing-poller.js skips \`${id}\` on purpose (SKIP_OUTLETS); another first-pass script must own it.`;
  if (p.WP_API_CONFIG[id]) return `First-pass coverage: outlet-listing-poller.js reads \`${id}\` through the WordPress API (${p.WP_API_CONFIG[id].apiBase || 'WP_API_CONFIG'}); check why that read missed these shows.`;
  if (p.PER_SHOW_SERP_OUTLETS && p.PER_SHOW_SERP_OUTLETS.has(id)) return `First-pass coverage: outlet-listing-poller.js searches \`${id}\` once per show (PER_SHOW_SERP_OUTLETS); check whether the per-show SERP ran for these shows and what it returned.`;
  const sc = p.OUTLET_STRATEGY_CONFIG[id];
  if (sc) return `First-pass coverage: outlet-listing-poller.js reads \`${id}\` by ${sc.strategy} (${sc.url || 'configured'}); check why that read missed these shows (filters, page confirm, feed depth).`;
  return `First-pass coverage: outlet-listing-poller.js has NO feed/listing/WP strategy for \`${id}\`, so it is SERP-only and the opening-window runs skip it. Likely fix: find its feed (\`node scripts/probe-outlet-feeds.js --outlets ${id}\`) and add an OUTLET_STRATEGY_CONFIG entry.`;
}

// No card ids anywhere in this text: rootCards() reads every id in a root
// card's description as one of its cases (BRO-7375 plan review).
function missCardDescription(cls, opts = {}) {
  let coverage = null;
  const market = MARKET_WORDS[cls.category] || cls.category;
  const text = cls.cause === 'text-gap';
  const shows = (cls.shows || []).slice(-25).map((s) => `- ${s.title} (\`${s.showId}\`, opened ${String(s.openedAt).slice(0, 10)}): fixed ${s.fixedAt ? String(s.fixedAt).slice(0, 16).replace('T', ' ') + ' UTC' : 'later'} by ${s.via || 'a later path'}`).join('\n');
  const question = text
    ? `The first pass found ${cls.outletId}'s review each time but did not get its full text, so the text came later by hand or by the nightly sweep. Why did the first fetch (fetchPage fallback chain, cookie auth, paywall handling, the extractor for this outlet) not get the text on opening night?`
    : `Each time ${cls.outletId}'s review was found later by another path, not by the first pass. Why did the first pass (opening-night-poller.js, gather-reviews.js, collect-outlet-reviews.js, outlet-listing-poller.js) not find it?`;
  return [
    `START-NOW: recurring first-pass miss found by the recurrence detector. Any worker may take it.`,
    '',
    `${market}: ${cls.outletId} was ${text ? 'without full text after' : 'missed by'} the first pass on ${cls.inWindow} shows that opened in the last ${cls.windowDays || WINDOW_DAYS} days. ` +
      'Each one was fixed afterwards and nothing was filed, so the same gap stays open for the next opening.',
    '',
    `Class: \`${cls.key}\`. Outlet: \`${cls.outletId}\`. Market: ${MARKET_WORDS[cls.category] || cls.category}.`,
    '',
    ...((!text && (coverage = firstPassCoverageLine(cls.outletId, opts.poller))) ? [coverage, ''] : []),
    'Shows (the "by" part is the commit that fixed it, i.e. the path a later find came in by):',
    shows,
    '',
    '## What to do',
    `1. ${question}`,
    '2. Land a change that makes the first pass get it, plus a test or check that fails on one of the shows above with the fix reverted.',
    `3. ${CASES_COVERED_BRIEF}`,
    '4. Comment the Outcome with `ROOT-CAUSE:`, `CLASS-GUARD:` (path of the guard), `RED-THEN-GREEN:`, `COUSINS:` (other outlets with the same gap, see data/audit/opening-grades.json firstPassMisses), or `NO-ROOT-CAUSE: <reason>`, plus `EFFECT:` or `NO-EFFECT-CHECK: <reason>`.',
    `5. Replay it on the shows above. ${CLOSE_TODAY} The check below counts quiet days in the background; it does not have to pass first.`,
    '',
    'New shows with the same miss are commented here by the detector each day.',
    '',
    '## Acceptance criteria',
    `VERIFY: node scripts/recurrence-detector.js --check-class ${cls.slug} --quiet`,
    '',
    rc.markerLine(cls.key),
  ].join('\n');
}

function rootCardTitle(cls) {
  if (cls.kind === 'first-pass-miss') return missCardTitle(cls);
  return `Root cause: "${readableName(cls)}" keeps coming back (${cls.inWindow} cards in ${WINDOW_DAYS} days)`;
}

function rootCardDescription(cls) {
  if (cls.kind === 'first-pass-miss') return missCardDescription(cls);
  const list = cls.instances.slice(-25).map((id) => `- ${id}`).join('\n');
  const subtypes = Object.entries(cls.subtypes || {}).map(([k, n]) => `${k} (${n})`).join(', ');
  return [
    `START-NOW: recurring problem class found by the recurrence detector (BRO-7103). Any worker may take it.`,
    '',
    `The same problem has been filed and closed again and again: ${cls.reasons.join('; ')}. ` +
      `Each card fixed one case. This card is for the cause, so it stops being filed.`,
    '',
    `Class: \`${cls.key}\`${subtypes ? `. Subtypes: ${subtypes}` : ''}.`,
    '',
    'Recent cases:',
    list,
    '',
    '## What to do',
    '1. Read the recent cases above and find what they have in common (the code path, the data source, the job).',
    '2. Land a change that stops the class at the source, plus a test, guard or check that would have caught it.',
    `3. ${CASES_COVERED_BRIEF}`,
    '4. Comment the Outcome with these lines (the close check reads them, BRO-7132): `ROOT-CAUSE:` why the class kept happening, `CLASS-GUARD:` the path of the guard in your diff, `RED-THEN-GREEN:` it failed with the fix reverted and passed with it, `COUSINS:` where else you looked. Or `NO-ROOT-CAUSE: <reason>`. Plus `EFFECT:` the case count on real data before and after the land (BRO-7138), or `NO-EFFECT-CHECK: <reason>`.',
    // BRO-10359: this step used to say "pause for 21 days", and about 100 finished cards sat open for it.
    `5. ${CLOSE_TODAY} The check below counts quiet days in the background; it does not have to pass first.`,
    '',
    'New cases of this class are commented here by the detector each day, and their close shows a warning until they link this card.',
    '',
    '## Acceptance criteria',
    `VERIFY: node scripts/recurrence-detector.js --check-class ${cls.slug} --quiet`,
    '',
    rc.markerLine(cls.key),
  ].join('\n');
}

// First line lists the cases, so the next run can skip ones already named
// even if the snapshot commit was lost (one comment per root card per run).
function statusComment(newIds, closed, kind = null) {
  const head = `${rc.STATUS_COMMENT_MARKER} ${newIds.join(', ')}`;
  // BRO-9728: cards filed before the brief changed only ever see it here.
  const next = `\nNext fix: first say why the earlier one, if any, missed ${newIds.length === 1 ? 'this case' : 'these cases'}. ${CASES_COVERED_BRIEF}`;
  const say = (text) => `${head}\n${text}${next}`;
  if (kind === 'first-pass-miss') {
    return say(closed
      ? `Recurrence detector: this card is closed, but ${newIds.length} more show(s) opened with the same first-pass miss: ${newIds.join(', ')}. The fix did not hold. Reopen this card.`
      : `Recurrence detector: ${newIds.length} more show(s) opened with the same first-pass miss: ${newIds.join(', ')}. The first pass still does not get it.`);
  }
  return say(closed
    ? `Recurrence detector: this card is closed, but ${newIds.length} new case(s) of its problem came in: ${newIds.join(', ')}. ` +
      'The fix did not hold. Reopen this card or link the card that now owns the cause (BRO-7103).'
    : `Recurrence detector: ${newIds.length} new case(s) of this problem since the last note: ${newIds.join(', ')}. ` +
      'The problem is still coming back, so the prevention is not in place yet (BRO-7103).');
}

/**
 * PURE. The ids of a class that are real new cases: not in the previous
 * snapshot's instance list AND (for card ids) filed after the root card was.
 * A card can join a class without being new: the files-touched merge
 * (mergeByFiles) or a key change can absorb an older card. Reporting that as
 * "still coming back" re-dispatched BRO-7116 for BRO-6733, a 10-31 card
 * absorbed on 11-15. The cutoff is the root card's creation, not the last run:
 * the files merge only joins a card once its fix lands (days after filing), so
 * a run-time cutoff would hide a real repeat for good (ship-check).
 * Ids with no known createdAt (miss-class show ids) keep the old rule.
 */
function freshCaseIds(instances, prevInstances, createdAtById, rootCreatedAt) {
  const seen = new Set(prevInstances || []);
  const cutoff = Date.parse(rootCreatedAt || '');
  return (instances || []).filter((id) => {
    if (seen.has(id)) return false;
    const at = Date.parse((createdAtById && createdAtById.get(id)) || '');
    return !(Number.isFinite(cutoff) && Number.isFinite(at) && at < cutoff);
  });
}

/** PURE. Card ids already named on a root card by earlier detector comments. */
function alreadyNoted(comments) {
  const seen = new Set();
  for (const c of comments || []) {
    const first = String((c && c.body) || '').split('\n')[0];
    if (!first.startsWith(rc.STATUS_COMMENT_MARKER)) continue;
    for (const id of first.match(/\bBRO-\d+\b/g) || []) seen.add(id);
    // Miss classes list show ids (BRO-7375): read the whole comma list too.
    for (const id of first.slice(rc.STATUS_COMMENT_MARKER.length).split(',').map((x) => x.trim()).filter(Boolean)) seen.add(id);
  }
  return seen;
}

// ---------- apply ----------

/**
 * PURE (BRO-8426). The copy written BEFORE apply(): fresh stamp and classes, but each
 * class keeps the PREVIOUS run's `instances`. The next run diffs against those to
 * decide which "this class recurred" comments to post; advancing them before the
 * comments go out would lose the comments if apply() is killed mid-way.
 */
function earlySnapshot(snap, prev) {
  const prevById = new Map(((prev && prev.classes) || []).map((c) => [c.key, c]));
  return { ...snap, classes: snap.classes.map((c) => { const p = prevById.get(c.key); return p && p.instances ? { ...c, instances: p.instances } : c; }) };
}

/**
 * PURE (BRO-10187). One ticket per problem. 47 morning-digest tickets were filed while a root-cause ticket for the
 * same problem was open, so a fix landed on one while the other waited out its own date.
 *  - hold: a class with no root card whose digest ticket is open. That ticket owns the problem; no root card is filed.
 *  - covers: open root cards that do not yet name the digest rows they answer for (`covers-digest-row:`, the line
 *    digest-autofix.js already reads), so the digest files no second ticket while the root card is open.
 */
function oneTicketPlan(classes, cards, openIssues, subjects = loadSubjects()) {
  const digest = (c) => c && /^BSC Daily: /.test(c.title || '') && !rc.rootCauseMarker(c.description);
  const titleOf = new Map((cards || []).map((c) => [c.identifier, c.title]));
  const openById = new Map((openIssues || []).map((c) => [c.identifier, c]));
  const openDigest = new Map();
  // A digest ticket held for an owner answer or by a person's park cannot own the problem: nobody is working it.
  const { NO_PROGRESS_LINE_RE, unescapeMd } = require('./lib/dead-end-card-handler.js');
  const held = (c) => require('./lib/recheck-past-date.js').isHeldForHandoff(unescapeMd(c.description).replace(NO_PROGRESS_LINE_RE, ''));
  for (const c of (openIssues || []).filter((x) => digest(x) && !held(x))) openDigest.set(rc.cardClassKey(c, { subjects }), c.identifier);
  const { numberFreeTitle } = require('./lib/card-dedupe.js');
  const { coveredRowTitles } = require('./lib/card-dedupe.js');
  const hold = new Map();
  const covers = [];
  for (const cls of classes || []) {
    const keys = [cls.key, ...(cls.mergedFrom || [])];
    const owner = keys.map((k) => openDigest.get(k)).find(Boolean);
    if (!cls.rootCause) { if (owner) hold.set(cls.key, owner); continue; }
    const root = openById.get(cls.rootCause);
    if (!root || !rc.rootCauseMarker(root.description)) continue;
    const have = coveredRowTitles([root]);
    const rows = new Map();
    for (const id of cls.instances || []) {
      const m = /^BSC Daily: (.+)$/.exec(titleOf.get(id) || '');
      // Only the root's own rows: a class can hold cards of another title that joined it by files touched.
      if (m && keys.includes(rc.cardClassKey({ title: `BSC Daily: ${m[1]}` }, { subjects })) && !have.has(numberFreeTitle(m[1]))) rows.set(numberFreeTitle(m[1]), m[1]);
    }
    if (rows.size) covers.push({ id: root.id, identifier: root.identifier, lines: [...rows.values()].map((r) => `covers-digest-row: ${r}`) });
  }
  return { hold, covers };
}

const COVERS_PER_RUN = 10; // each is a read and a write inside the CI step's time limit
async function writeCovers(list, lc = require('./lib/linear-client.js')) {
  const done = [];
  const { numberFreeTitle } = require('./lib/card-dedupe.js');
  const { coveredRowTitles } = require('./lib/card-dedupe.js');
  for (const c of list.slice(0, COVERS_PER_RUN)) {
    try {
      const fresh = await lc.getIssue(c.identifier);
      // Compared the way digest-autofix.js reads them: Linear escapes * _ [ ] in stored text.
      const have = coveredRowTitles([fresh]);
      const missing = c.lines.filter((l) => !have.has(numberFreeTitle(l.replace('covers-digest-row: ', ''))));
      if (missing.length) await lc.updateIssue(fresh.id, { description: `${String(fresh.description || '').trimEnd()}\n\n${missing.join('\n')}` });
      done.push(c.identifier);
    } catch (e) { console.warn(`[recurrence] could not add covers line to ${c.identifier}: ${String(e.message).slice(0, 120)}`); }
  }
  return done;
}

async function apply(snapshot, prevSnapshot, cards = [], hold = new Map()) {
  const lc = require('./lib/linear-client.js');
  const { createLinearIssue } = require('./lib/linear-issue-create.js');
  const prevById = new Map(((prevSnapshot && prevSnapshot.classes) || []).map((c) => [c.key, c]));
  const createdAtById = new Map((cards || []).map((c) => [c.identifier, c.createdAt]));
  const filed = [];
  const commented = [];
  const byRoot = new Map(); // root card -> new cases from every class it owns
  let pending = 0;
  for (const cls of snapshot.classes) {
    if (cls.extraRootCauses && cls.extraRootCauses.length) {
      console.warn(`[recurrence] class "${cls.key}" has ${cls.extraRootCauses.length + 1} root cards (${[cls.rootCause, ...cls.extraRootCauses].join(', ')}); not filing`);
      continue;
    }
    if (!cls.rootCause) {
      if (hold.has(cls.key)) { cls.digestCard = hold.get(cls.key); continue; } // BRO-10187: one ticket per problem
      if (filed.length >= NEW_ROOT_CAP) { pending++; continue; }
      if (cls.kind === 'first-pass-miss' && filed.filter((f) => f.miss).length >= MISS_ROOT_CAP) { pending++; continue; }
      const { issue } = await createLinearIssue({
        title: rootCardTitle(cls),
        description: rootCardDescription(cls),
        dispatch: true,
        priority: 2,
        dedupeOptOut: 'recurrence-detector',
        source: 'recurrence-detector',
      });
      // Read the card back: the marker line is how later runs find it, so a
      // card whose marker did not survive must stop the run, not repeat daily.
      // A card that lost it would be invisible tomorrow and filed again, so
      // write the description back once; if it still has no marker, cancel the
      // card before stopping (BRO-7103 review: throwing alone left it behind).
      let back = await lc.getIssue(issue.identifier);
      let mk = back && rc.rootCauseMarker(back.description);
      if (!mk || mk.key !== cls.key) {
        try { await lc.updateIssue(back ? back.id : issue.identifier, { description: rootCardDescription(cls) }); } catch { /* checked below */ }
        back = await lc.getIssue(issue.identifier);
        mk = back && rc.rootCauseMarker(back.description);
      }
      if (!mk || mk.key !== cls.key) {
        try {
          const r = require('./lib/linear-state-resolve.js').resolveState('Canceled', (await lc.getTeam()).states);
          if (r.ok) await lc.updateIssue(back ? back.id : issue.identifier, { stateId: r.state.id });
        } catch { /* reported below */ }
        throw new Error(`root card ${issue.identifier} lost its marker line (canceled it); not filing more`);
      }
      cls.rootCause = issue.identifier;
      cls.rootCauseState = 'unstarted';
      cls.rootCauseStartedNow = true;
      cls.rootCauseCreatedAt = new Date().toISOString();
      if (cls.kind !== 'first-pass-miss') for (const id of cls.instances) snapshot.instances[id] = { rootCause: issue.identifier, classKey: cls.key };
      filed.push({ key: cls.key, card: issue.identifier, miss: cls.kind === 'first-pass-miss' });
      continue;
    }
    const prev = prevById.get(cls.key);
    if (!prev || prev.rootCause !== cls.rootCause) continue; // first sight of this root: its own text lists the cases
    const fresh = freshCaseIds(cls.instances, prev.instances, createdAtById, cls.rootCauseCreatedAt || prev.rootCauseCreatedAt);
    if (!fresh.length) continue;
    const g = byRoot.get(cls.rootCause) || { fresh: new Set(), closed: false, kind: cls.kind || null };
    fresh.forEach((id) => g.fresh.add(id));
    // A closed root card whose class keeps coming back is a fix that did not
    // hold: say so on that card instead of going quiet (ship-check, BRO-7103).
    g.closed = g.closed || ['completed', 'canceled', 'duplicate'].includes(cls.rootCauseState);
    byRoot.set(cls.rootCause, g);
  }
  for (const [rootId, g] of byRoot) {
    const root = await lc.getIssue(rootId);
    if (!root || !root.id) continue;
    // getIssue holds only the first 50 comments; a busy root (BRO-3425) has more.
    const all = await lc.listIssueComments([rootId], undefined, { includeArchived: true });
    const noted = alreadyNoted(all.get(rootId) || []);
    const fresh = [...g.fresh].filter((id) => !noted.has(id));
    if (!fresh.length) continue;
    await lc.createComment(root.id, statusComment(fresh, g.closed, g.kind));
    commented.push({ card: rootId, fresh });
  }
  snapshot.withRootCause = snapshot.classes.filter((c) => c.rootCause).length;
  snapshot.pendingRootCards = pending;
  return { filed, commented, pending };
}

// ---------- weekly independent sample (item 9) ----------

function gradeDiff(diff) {
  const https = require('https');
  const rcc = require('./lib/root-cause-close.js');
  const body = JSON.stringify({
    model: 'gpt-5.4-mini', temperature: 0, response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: rcc.GRADER_SYSTEM }, { role: 'user', content: diff }],
  });
  return new Promise((resolve, reject) => {
    const req = https.request('https://api.openai.com/v1/chat/completions', {
      method: 'POST', timeout: 30000,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`OpenAI ${res.statusCode}: ${data.slice(0, 200)}`));
        try { resolve(JSON.parse(data).choices[0].message.content); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('OpenAI timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Grade up to 8 of the week's Done fix cards root-cause vs spot fix from
 * their own diffs (never the card text). Self-skips when the last sample is
 * under 6 days old, so the daily step runs it once a week.
 */
/** Grade one diff GRADE_VOTES times and take the majority; a failed call is an "unclear" vote. */
async function voteGrade(grade, diff) {
  const rcc = require('./lib/root-cause-close.js');
  const votes = [];
  let failures = 0;
  let lastErr = null;
  for (let i = 0; i < rcc.GRADE_VOTES; i++) {
    try { votes.push(rcc.parseGrade(await grade(diff))); } catch (e) { failures++; lastErr = e; votes.push(rcc.parseGrade('')); }
  }
  if (failures === rcc.GRADE_VOTES) throw lastErr;
  return rcc.majorityGrade(votes);
}

async function sample(cards, now, { grade = gradeDiff, diffFor, file = SAMPLE_FILE, landingsText } = {}) {
  const rcc = require('./lib/root-cause-close.js');
  const prev = readJson(file);
  if (prev && prev.generatedAt && now - Date.parse(prev.generatedAt) < SAMPLE_EVERY_DAYS * DAY && !has('--force-sample')) {
    console.log(`sample: skipped, last one ${prev.generatedAt.slice(0, 10)} (every ${SAMPLE_EVERY_DAYS} days)`);
    return null;
  }
  if (grade === gradeDiff && !process.env.OPENAI_API_KEY) { console.warn('[recurrence] sample: OPENAI_API_KEY not set; no sample this week'); return null; }
  const week = cards.filter((c) => rc.isDone(c) && c.completedAt && now - Date.parse(c.completedAt) <= 7 * DAY
    && rcc.isFixCard({ title: c.title }) && !rc.isSelfTestCard(c) && !rc.expectedRepeatReason(c.title, c.description));
  const order = rcc.seededPick(week.map((c) => c.identifier), week.length, new Date(now).toISOString().slice(0, 10));
  const items = [];
  let noDiff = 0;
  // Stop starting new cards well inside the workflow step's 600s budget, so
  // a slow API still writes what was graded instead of losing the week.
  const started = Date.now();
  for (const id of order) {
    if (items.length >= SAMPLE_MAX) break;
    if (Date.now() - started > SAMPLE_BUDGET_MS) { console.warn('[recurrence] sample: time budget reached, writing what was graded'); break; }
    const d = diffFor ? diffFor(id) : rcc.cardDiff(id, { cwd: ROOT });
    if (!d || !d.diff.trim()) { noDiff++; continue; }
    let g;
    try { g = await voteGrade(grade, d.diff); } catch (e) { console.warn(`[recurrence] sample: ${id} not graded (${e.message})`); continue; }
    const diffHash = require('crypto').createHash('sha256').update(d.diff).digest('hex').slice(0, 12);
    items.push({ card: id, ...g, diffHash, truncated: d.truncated, files: d.files.slice(0, 20) });
  }
  const calibration = [];
  for (const a of SAMPLE_ANCHORS) {
    const d = diffFor ? diffFor(a.card) : rcc.cardDiff(a.card, { cwd: ROOT });
    if (!d || !d.diff.trim()) continue; // history too shallow to find it: no verdict either way
    let got = 'unclear';
    try { got = (await voteGrade(grade, d.diff)).grade; } catch { /* counted as a miss below */ }
    calibration.push({ card: a.card, expect: a.expect, got });
  }
  // No anchor found (history too shallow) means nothing was checked: withhold.
  const calibrationOk = calibration.length > 0 && calibration.every((c) => c.got === c.expect);
  if (!calibrationOk) console.warn(`[recurrence] sample: grader drifted on known cards (${calibration.filter((c) => c.got !== c.expect).map((c) => `${c.card} ${c.got}, expected ${c.expect}`).join('; ')}); share withheld from the digest`);
  let landingsWithoutId = 0;
  try {
    const rows = require('./lib/stuck-card-closer.js').parseLandingRows(landingsText != null ? landingsText : fs.readFileSync(path.join(ROOT, 'data/audit/landings.jsonl'), 'utf8'));
    landingsWithoutId = rows.filter((r) => now - Date.parse(r.ts) <= 7 * DAY && !/bro-\d+/i.test(r.branch)).length;
  } catch { /* ledger missing: count unknown */ }
  const out = {
    generatedAt: new Date(now).toISOString(),
    grader: 'gpt-5.4-mini (diff only, majority of 3)',
    poolSize: week.length,
    noDiff,
    landingsWithoutId,
    ...rcc.summarizeSample(items),
    calibrationOk,
    calibration,
    items,
  };
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
  console.log(`sample: graded ${out.graded} of ${out.poolSize} fix cards closed this week: ${out.rootCause} root-cause, ${out.spot} spot fix, ${out.unclear} unclear` +
    ` (share ${out.share == null ? 'n/a' : `${out.share}%`}); ${noDiff} had no findable diff, ${landingsWithoutId} landings this week named no card`);
  return out;
}

// ---------- backtest ----------

function backtest(cards, ledger, days, misses = []) {
  const end = Date.now();
  const start = end - days * DAY;
  const firstFlag = new Map(); // key -> {at, inWindow, reasons, expected}
  const expectedFlag = new Map();
  for (let t = start + DAY; t <= end + 1; t += DAY) {
    // Ledger reopens use only the CURRENT incident, so replaying them into the
    // past would invent history; they count on the final day only.
    const L = t + DAY > end ? ledger : null;
    const classes = rc.detectClasses(cards.filter((c) => Date.parse(c.createdAt) <= t), L, { now: t, windowDays: WINDOW_DAYS, subjects: loadSubjects() });
    for (const cls of rc.missClasses(misses, [], { now: t, windowDays: WINDOW_DAYS }).values()) {
      if (cls.recurring && !firstFlag.has(cls.key)) firstFlag.set(cls.key, { at: new Date(Math.min(t, end)).toISOString().slice(0, 10), inWindow: cls.inWindow, reasons: cls.reasons, miss: true });
    }
    for (const cls of classes.values()) {
      if (!cls.reasons.length) continue;
      const target = cls.expected ? expectedFlag : firstFlag;
      if (!target.has(cls.key)) target.set(cls.key, { at: new Date(Math.min(t, end)).toISOString().slice(0, 10), inWindow: cls.inWindow, reasons: cls.reasons, expected: cls.expected });
    }
  }
  const final = rc.detectClasses(cards, ledger, { now: end, windowDays: WINDOW_DAYS, subjects: loadSubjects() });
  const finalMiss = rc.missClasses(misses, cards, { now: end, windowDays: WINDOW_DAYS });
  const hits = [...firstFlag.entries()].map(([key, f]) => {
    const cls = f.miss ? finalMiss.get(key) : final.get(key);
    if (f.miss) {
      return {
        key, kind: 'first-pass-miss', firstFlagged: f.at, flaggedBecause: f.reasons, total: cls.instances.length,
        filedAfterFlag: cls.instances.filter((c) => c.createdAt.slice(0, 10) > f.at).length, done: 0, rootCause: cls.rootCause,
        example: missCardTitle(cls), ids: cls.instances.map((c) => c.identifier), suspect: null,
      };
    }
    const after = cls.instances.filter((c) => c.createdAt.slice(0, 10) > f.at);
    const done = cls.instances.filter(rc.isDone).length;
    return {
      key, firstFlagged: f.at, flaggedBecause: f.reasons, total: cls.instances.length, filedAfterFlag: after.length,
      done, rootCause: cls.rootCause, example: cls.instances[cls.instances.length - 1].title.slice(0, 120),
      ids: cls.instances.map((c) => c.identifier),
      // Likely false positive, not filed live (recurrence-classes.js suspectReason).
      suspect: cls.suspect,
    };
  }).sort((a, b) => b.total - a.total);
  const expected = [...expectedFlag.entries()].map(([key, f]) => ({ key, firstFlagged: f.at, reason: f.expected, total: final.get(key).instances.length }))
    .sort((a, b) => b.total - a.total);
  // Miss classes seen but under the bar, so the report shows one-offs did not fire.
  const missBelow = [...finalMiss.values()].filter((c) => c.category !== rc.ALL_MARKETS && !firstFlag.has(c.key)).map((c) => ({ key: c.key, shows: c.instances.length })).sort((a, b) => b.shows - a.shows || (a.key < b.key ? -1 : 1));
  return { generatedAt: new Date(end).toISOString(), days, cards: cards.length, misses: misses.length, windowDays: WINDOW_DAYS, hits, expected, missBelow };
}

function backtestMarkdown(bt) {
  const lines = [
    '# Recurrence detector backtest (BRO-7103)',
    '',
    `Generated ${bt.generatedAt.slice(0, 10)} over the last ${bt.days} days (${bt.cards} cards), replayed one day at a time with the ${bt.windowDays}-day window. ` +
      'A class is flagged at 3+ cards in the window, or when one of its alerts came back after being resolved.',
    '',
    `Flagged: ${bt.hits.length} classes. Likely false positives: ${bt.hits.filter((h) => h.suspect).length} (shown with a note; the live detector does not file these). Expected repeats excluded: ${bt.expected.length}.`,
    '',
    '## Hit list',
    '',
    '| Class | First flagged | Cards | Filed after flag | Root card | Note |',
    '|---|---|---|---|---|---|',
    ...bt.hits.map((h) => `| ${h.key.replace(/\|/g, '/')} | ${h.firstFlagged} | ${h.total} | ${h.filedAfterFlag} | ${h.rootCause || ''} | ${h.suspect || ''} |`),
    '',
    `Cards filed after the first flag (${bt.hits.reduce((n, h) => n + h.filedAfterFlag, 0)} in all) are the ones a root-cause fix on the flag date could have prevented.`,
    '',
    '## First-pass misses under the bar (BRO-7375)',
    '',
    `${(bt.missBelow || []).length} outlet classes had a first-pass miss but on fewer than 3 shows in any 30-day window, so nothing was filed:`,
    '',
    ...(bt.missBelow || []).map((m) => `- ${m.key} (${m.shows} show${m.shows === 1 ? '' : 's'})`),
    '',
    '## Expected repeats (excluded)',
    '',
    '| Class | Cards | Why it is expected |',
    '|---|---|---|',
    ...bt.expected.map((e) => `| ${e.key.replace(/\|/g, '/')} | ${e.total} | ${e.reason} |`),
    '',
  ];
  return lines.join('\n');
}

// ---------- checks ----------

function loadFreshSnapshot() {
  const snap = readJson(SNAPSHOT);
  if (!snap || !snap.generatedAt) return { snap: null, why: 'no snapshot' };
  if (Date.now() - Date.parse(snap.generatedAt) > STALE_MS) return { snap, why: `snapshot is stale (${snap.generatedAt})` };
  return { snap, why: null };
}

function checkAll() {
  const { snap, why } = loadFreshSnapshot();
  if (why) { console.log(`FAIL: ${why}`); return 3; }
  if (!snap.complete) { console.log('FAIL: last run read Linear only partly (complete:false)'); return 1; }
  const dup = snap.classes.filter((c) => c.extraRootCauses && c.extraRootCauses.length);
  if (dup.length) { console.log(`FAIL: ${dup.length} class(es) with more than one root card: ${dup.map((c) => `${c.key} (${c.rootCause}, ${c.extraRootCauses.join(', ')})`).join('; ')}`); return 1; }
  console.log(`OK: ${snap.recurringCount} recurring classes, ${snap.withRootCause} with a root-cause card, ${snap.pendingRootCards || 0} waiting behind the per-run cap; root-cause share this week ${snap.share.thisWeek.share}%${snap.filesSignal === false ? ' (last run grouped by title only: git history was not readable)' : ''}`);
  return 0;
}

/**
 * BRO-8881: when an alert of this class last fired (ISO), or null. PURE.
 * Classes are counted from filed cards, but the alert router often sends a repeat
 * to the digest with no card: "audit outlet registry gaps" read "quiet for 23 days"
 * while its alert had fired in 5 episodes. Matches the condition key from any colon on:
 * test-yml:data-validation-red:audit-outlet-registry-gaps, health-check:Sync: baseline drift.
 */
function lastAlertAt(want, ledger) {
  let best = null;
  for (const [k, c] of Object.entries((ledger && ledger.conditions) || {})) {
    const parts = k.split(':');
    if (!parts.some((_, i) => slugOf(parts.slice(i).join(' ')) === slugOf(want))) continue;
    const at = c && (c.lastSeen || c.incidentOpenedAt);
    if (Number.isFinite(Date.parse(at)) && (!best || Date.parse(at) > Date.parse(best))) best = at;
  }
  return best;
}

function checkClass(want, quiet, given = null, ledger = given ? null : readJson(LEDGER)) {
  const { snap, why } = given ? { snap: given, why: null } : loadFreshSnapshot();
  if (!given && !(ledger && ledger.conditions)) { console.log('FAIL: alert-ledger.json is missing or unreadable; cannot tell if this class is quiet'); return 3; }
  if (!given && ledgerIsStale([{ path: LEDGER, conditions: ledger.conditions }], Date.now())) { console.log('FAIL: alert-ledger.json has had no recent activity; cannot tell if this class is quiet'); return 3; }
  if (why) { console.log(`FAIL: ${why}`); return 3; }
  const keys = Object.keys(snap.lastSeenByKey || {});
  const key = keys.find((k) => k === want || slugOf(k) === slugOf(want));
  // No fresh grades = no idea whether a miss class had a new show (BRO-7375).
  if (snap.missesFresh === false && ((key && rc.MISS_KEY_RE.test(key)) || /missed-at-first-pass/.test(slugOf(want)))) {
    console.log('FAIL: opening-grades.json was missing or stale at the last run; cannot tell if this miss class is quiet');
    return 3;
  }
  if (!key) {
    // A slug no run has ever seen is a typo in a VERIFY line, not a quiet class.
    const known = (snap.knownKeys || []).some((k) => slugOf(k) === slugOf(want));
    if (!known) { console.log(`FAIL: "${want}" is not a class the detector has ever reported`); return 1; }
    if (alertStillFiring(want, ledger, quietDaysFor(want))) return 1;
    const missKey = Object.keys(snap.missLastSeenByKey || {}).find((k) => slugOf(k) === slugOf(want));
    if (missKey && openingsSince(snap, missKey, snap.missLastSeenByKey[missKey]) === 0) {
      console.log(`NO-OPPORTUNITY: no case of "${missKey}" in the last ${snap.windowDays} days, but no ${marketOfMissKey(missKey)} opening has been graded since its last case (${snap.missLastSeenByKey[missKey].slice(0, 10)}), so the fix has not been tested yet`);
      return 3;
    }
    console.log(`OK: no case of "${want}" in the last ${snap.windowDays} days`);
    return snap.complete ? 0 : 1;
  }
  const last = snap.lastSeenByKey[key];
  const need = quietDaysFor(key);
  const quietFor = Math.floor((Date.now() - Date.parse(last)) / DAY);
  if (quietFor >= need) {
    if (alertStillFiring(want, ledger, need)) return 1;
    const chances = openingsSince(snap, key, last);
    if (chances === 0) {
      console.log(`NO-OPPORTUNITY: "${key}" quiet for ${quietFor} days, but no ${marketOfMissKey(key)} opening has been graded since its last case (${last.slice(0, 10)}), so the fix has not been tested yet`);
      return 3;
    }
    console.log(`OK: "${key}" quiet for ${quietFor} days (last case ${last.slice(0, 10)})${chances != null ? `, ${chances} graded opening(s) since` : ''}`);
    return 0;
  }
  if (!quiet) console.log(`FAIL: "${key}" had a new case ${quietFor} day(s) ago (${last.slice(0, 10)}); needs ${need} quiet days (newest ${new Date(last).toISOString()})`);
  else console.log(`FAIL: last case ${quietFor}d ago, needs ${need} (newest ${new Date(last).toISOString()})`);
  return 1;
}

function alertStillFiring(want, ledger, need) {
  const at = lastAlertAt(want, ledger);
  const ago = at ? Math.floor((Date.now() - Date.parse(at)) / DAY) : Infinity;
  if (ago >= need) return false;
  console.log(`FAIL: last case ${ago}d ago, needs ${need} (its alert fired ${at.slice(0, 10)} without a new card)`);
  return true;
}

const marketOfMissKey = (key) => { const c = String(key).split(':')[1] || '*'; return c === '*' ? 'any-market' : c; };

/**
 * BRO-8797: graded openings (review window closed) in a miss class's market after its last
 * case. null = not a miss class, or the snapshot predates gradedOpenings (no answer).
 */
function openingsSince(snap, key, lastIso) {
  if (!rc.MISS_KEY_RE.test(key) || !Array.isArray(snap.gradedOpenings)) return null;
  const cat = String(key).split(':')[1] || '*';
  const lastMs = Date.parse(lastIso);
  return snap.gradedOpenings.filter((o) => (cat === '*' || o.category === cat) && Date.parse(o.at) > lastMs).length;
}

/**
 * BRO-9301: do root-cause fixes hold? PURE. Counted per fix ATTEMPT, not per
 * card: a card whose first fix failed and got a second one has two attempts.
 * An attempt is a COMMIT the card's comments name as landed (a comment with
 * "landed" or PR-EVIDENCE: and a hash), dated at the hash's first mention.
 * Re-check notes repeat an old hash and hand-offs name none, so neither is a
 * new attempt. A card with no hash falls back to its first RECHECK-AFTER stamp,
 * else its close. An attempt CAME BACK when a case of its class was filed more
 * than a day after it landed and before the next attempt; it HELD when its
 * class's quiet days passed with no such case (a miss class also needs a graded
 * opening since, else it is untested). Otherwise it is too early to say.
 * Measured from the LAND, not the card's filing: freshCaseIds counts from
 * filing on purpose (absorbed cases), which is the wrong clock here.
 * caseTimesByKey: class key -> case times (ms); the class's last-seen time is
 * always added. Canceled and duplicate root cards are left out.
 */
const FIX_CLAIM_RE = /\blanded\b|PR-EVIDENCE:|\/commit\//i;
/** PURE. Landing times (ms, ascending) of a root card's fix attempts. */
function fixAttemptTimes(card) {
  const nodes = ((card.comments && card.comments.nodes) || card.comments || []).filter((n) => n && Number.isFinite(Date.parse(n.createdAt)));
  const firstMention = new Map();
  for (const n of nodes) {
    const body = String(n.body || '');
    if (!FIX_CLAIM_RE.test(body)) continue;
    const t = Date.parse(n.createdAt);
    for (const h of landedShas(body)) {
      const k = h.slice(0, 7);
      if (!firstMention.has(k) || t < firstMention.get(k)) firstMention.set(k, t);
    }
  }
  let times = [...firstMention.values()];
  if (!times.length) {
    const stamps = nodes.filter((n) => /RECHECK-AFTER/i.test(String(n.body || ''))).map((n) => Date.parse(n.createdAt));
    if (stamps.length) times = [Math.min(...stamps)];
    else if (card.state && card.state.type === 'completed' && Number.isFinite(Date.parse(card.completedAt))) times = [Date.parse(card.completedAt)];
  }
  // Commits a session lands within a day of each other are one attempt.
  const out = [];
  for (const t of times.sort((a, b) => a - b)) if (!out.length || t - out[out.length - 1] > DAY) out.push(t);
  return out;
}

// BRO-9728: only fixes landed at least their class's quiet days ago are judged. The first version
// judged a young fix the moment it failed but never a young one that was still quiet, so the
// "held" share read far too low (26 of 76 on 2026-12-21; same day, judged fairly, about half).
// Young failures are counted apart as cameBackEarly. Points of another method are not comparable.
const FIX_OUTCOMES_METHOD = 2;
function fixOutcomes(rootCards, snap, nowMs = Date.now(), caseTimesByKey = {}) {
  const out = { method: FIX_OUTCOMES_METHOD, judged: 0, held: 0, cameBack: 0, cameBackEarly: 0, untested: 0, tooEarly: 0, superseded: 0, noFix: 0, cameBackIds: [] };
  const lastSeen = { ...((snap && snap.missLastSeenByKey) || {}), ...((snap && snap.lastSeenByKey) || {}) };
  for (const c of rootCards || []) {
    const type = c && c.state && c.state.type;
    if (!c || type === 'canceled' || type === 'duplicate') continue;
    const marker = rc.rootCauseMarker(c.description);
    if (!marker) continue;
    const key = marker.key.trim();
    const attempts = fixAttemptTimes(c);
    if (!attempts.length) { out.noFix++; continue; }
    const cases = [...(caseTimesByKey[key] || []), Date.parse(lastSeen[key])].filter(Number.isFinite);
    attempts.forEach((t, i) => {
      const until = i + 1 < attempts.length ? attempts[i + 1] : nowMs;
      const mature = nowMs - t >= quietDaysFor(key) * DAY;
      if (cases.some((x) => x > t + DAY && x <= until)) {
        if (!mature) { out.cameBackEarly++; return; }
        out.cameBack++; out.judged++;
        if (!out.cameBackIds.includes(c.identifier)) out.cameBackIds.push(c.identifier);
      } else if (until - t < quietDaysFor(key) * DAY) {
        // Replaced by a newer fix before it could prove itself: never judgeable, not "too new".
        if (i + 1 < attempts.length) out.superseded++; else out.tooEarly++;
      }
      else if (openingsSince(snap, key, new Date(t).toISOString()) === 0) out.untested++;
      else { out.held++; out.judged++; }
    });
  }
  return out;
}

/**
 * PURE (BRO-9728). Paused root cards, and since BRO-10359 Done ones, whose newest fix has already failed (a case filed more than a day
 * after it landed) and that no worker has been handed since. They used to wait out the fix's whole 3 to 4
 * week quiet period before the nightly recheck gave them back: 27 sat like that on 2026-12-21, some for
 * two weeks after the problem returned. One hand-back per landed fix, so a worker who re-pauses the card
 * without a new fix is not sent round again. Longest wait first. -> [{ id, why, caseAt }]
 */
function failedFixHandbacks(rootCards, snap, caseTimesByKey = {}) {
  const { RECHECK_REOPEN_MARKER } = require('./lib/recheck-reopen.js');
  const { HANDOFF_STATE_NAMES } = require('./lib/recheck-handoff.js');
  const { isHeldForHandoff } = require('./lib/recheck-past-date.js');
  const { RECHECK_HANDOFF_MARKER } = require('./lib/recheck-stamp.js');
  const lastSeen = { ...((snap && snap.missLastSeenByKey) || {}), ...((snap && snap.lastSeenByKey) || {}) };
  const classes = (snap && snap.classes) || [];
  // A class merged into another reports the other's cases; those belong to the other class's root card.
  const ownedElsewhere = (id, key) => {
    const own = classes.find((k) => k.key === key);
    if (own) return !!own.rootCause && own.rootCause !== id;
    return classes.some((k) => k.rootCause && k.rootCause !== id && k.lastSeen && k.lastSeen === lastSeen[key]);
  };
  const openKeys = new Set((rootCards || []).filter((c) => c && c.state && !['completed', 'canceled', 'duplicate'].includes(c.state.type)).map((c) => (rc.rootCauseMarker(c.description) || {}).key).filter(Boolean).map((k) => k.trim()));
  const out = [];
  for (const c of rootCards || []) {
    const isDoneCard = !!c && !!c.state && c.state.type === 'completed';
    const marker = c && c.state && (isDoneCard || HANDOFF_STATE_NAMES.includes(c.state.name)) && rc.rootCauseMarker(c.description);
    if (!marker || (!isDoneCard && isHeldForHandoff(c.description))) continue;
    const fixedAt = fixAttemptTimes(c).pop();
    if (!fixedAt) continue;
    const key = marker.key.trim();
    if (isDoneCard && openKeys.has(key)) continue; // an open card already has this problem
    const nodes = (c.comments && c.comments.nodes) || c.comments || [];
    // A Done card answers only for cases after it was closed (and after the last time it was reopened): each reopening
    // needs a new case, so a card nobody can fix returns as often as the problem does and never by itself.
    const reopened = nodes.filter((n) => String(n.body || '').trimStart().startsWith(RECHECK_REOPEN_MARKER)).map((n) => Date.parse(n.createdAt)).filter(Number.isFinite);
    const since = isDoneCard ? Math.max(fixedAt + GOING_LIVE, Date.parse(c.completedAt) || 0, ...reopened) : fixedAt + DAY;
    const after = [...(caseTimesByKey[key] || []), Date.parse(lastSeen[key])].filter((x) => x > since).sort((a, b) => a - b);
    if (!after.length || ownedElsewhere(c.identifier, key)) continue;
    if (!isDoneCard && nodes.some((n) => Date.parse(n.createdAt) > fixedAt && String(n.body || '').trimStart().startsWith(RECHECK_HANDOFF_MARKER))) continue;
    const day = (t) => new Date(t).toISOString().slice(0, 10);
    out.push({ id: c.identifier, caseAt: after[0], done: isDoneCard, why: `The problem came back: the last fix landed ${day(fixedAt)} and a new case arrived ${day(after[0])}.${isDoneCard ? ' This card was closed, so it is open again.' : ' No point waiting for the RECHECK-AFTER date.'}` });
  }
  return out.sort((a, b) => a.caseAt - b.caseAt);
}

// A closed card: a case this soon after the landing can come from a run that still had the old code. Paused cards keep a full day.
const GOING_LIVE = DAY / 4;
// Bounded by count and time: the CI step kills --apply at 240s (BRO-8426). The rest go the next day.
const HANDBACKS_PER_RUN = 12;
const REOPENS_PER_RUN = 5; // Done cards; the same number the nightly recheck may reopen
const HANDBACK_DEADLINE_S = 170; // seconds since the process started; one hand-off can take 30s
async function handBackFailedFixes(list, { handoffCard = require('./lib/recheck-handoff.js').handoffCard, reopenCard = require('./lib/recheck-reopen.js').reopenCard, uptime = process.uptime } = {}) {
  const { RECHECK_REOPEN_MARKER } = require('./lib/recheck-reopen.js');
  if (process.env.FAILED_FIX_HANDBACK_DISABLED === '1') return [];
  const done = [];
  let reopens = 0;
  // Each kind has its own limit, so closed cards that cannot be reopened never keep a paused one waiting.
  const batch = [...list.filter((h) => !h.done).slice(0, HANDBACKS_PER_RUN), ...list.filter((h) => h.done).slice(0, HANDBACKS_PER_RUN)];
  for (const h of batch) {
    if (uptime() > HANDBACK_DEADLINE_S) break;
    const ask = `Worker: the earlier fix did not stop it. First say why it missed the new case. ${CASES_COVERED_BRIEF}`;
    if (h.done) {
      if (reopens >= REOPENS_PER_RUN) break;
      const o = await reopenCard({ identifier: h.id, comment: `${RECHECK_REOPEN_MARKER}\nReopened by the recurrence detector (BRO-10359). ${h.why}\n${ask}` });
      if (o.moved) { reopens++; done.push(h.id); } else console.warn(`[recurrence] could not reopen ${h.id}: ${o.error}`);
      continue;
    }
    const r = await handoffCard({ identifier: h.id, by: 'the recurrence detector (BRO-9728)', why: h.why, ask });
    if (r.handedOff) done.push(h.id); else console.warn(`[recurrence] could not hand back ${h.id}: ${r.error}`);
  }
  return done;
}

/** PURE. class key -> case times (ms) from the snapshot's card -> class map. */
function caseTimesFrom(cards, snap) {
  const created = new Map((cards || []).map((c) => [c.identifier, Date.parse(c.createdAt)]));
  const byKey = {};
  for (const [id, v] of Object.entries((snap && snap.instances) || {})) {
    const t = created.get(id);
    if (v && v.classKey && Number.isFinite(t)) (byKey[v.classKey] = byKey[v.classKey] || []).push(t);
  }
  return byKey;
}

/**
 * BRO-9840. A health row's card now stays open while the row has to stay gone, so a return files no new
 * card and the class would look quiet and its fix "held". Each return that no card marks is dated here.
 * Only case times and last-seen dates are touched: never the card lists, so nothing here can become a
 * root card, a Linear id or part of a recurring count. Only classes the detector already knows. PURE.
 * @returns {number} returns added
 */
function addRowReturns(snap, caseTimesByKey, cards, history, nowMs = Date.now(), subjects = loadSubjects()) {
  const { quietRuleApplies } = require('./lib/health-row-history.js');
  snap.lastSeenByKey = snap.lastSeenByKey || {};
  const known = new Set([...(snap.knownKeys || []), ...Object.keys(snap.lastSeenByKey || {}), ...Object.keys(caseTimesByKey)]);
  const filed = {};
  const keyOf = (title, description) => rc.cardClassKey({ title, description }, { subjects });
  for (const c of cards || []) { if (!c || !c.title) continue; const k = keyOf(c.title, c.description); if (k) (filed[k] = filed[k] || []).push(Date.parse(c.createdAt)); }
  let added = 0;
  for (const v of Object.values(history || {})) {
    if (!v || !v.name || !Array.isArray(v.ep) || !quietRuleApplies(v.name)) continue;
    const key = keyOf(`BSC Daily: ${v.name}`);
    if (!known.has(key)) continue;
    for (const [from, to] of v.ep.slice(1)) {
      const t = Date.parse(from);
      // A warning gets its card up to 3 days after it appears; allow the length of the appearance plus that.
      if (nowMs - t > WINDOW_DAYS * DAY || (filed[key] || []).some((x) => x >= t - DAY && x <= Date.parse(to) + 4 * DAY)) continue;
      const owner = (snap.classes || []).find((c) => c.key === key || (c.mergedFrom || []).includes(key));
      for (const k of new Set([key, owner && owner.key].filter(Boolean))) {
        (caseTimesByKey[k] = caseTimesByKey[k] || []).push(t);
        if (!(Date.parse(snap.lastSeenByKey[k]) >= t)) snap.lastSeenByKey[k] = from;
      }
      added++;
    }
  }
  return added;
}

/** BRO-9301: keep one fixOutcomes point per week (Monday, UTC), the newest 8. PURE. */
function withFixOutcomesHistory(prevHistory, outcomes, nowMs = Date.now()) {
  const d = new Date(nowMs);
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7))).toISOString().slice(0, 10);
  const point = { method: FIX_OUTCOMES_METHOD, week: monday, judged: outcomes.judged, held: outcomes.held, cameBack: outcomes.cameBack };
  const rest = (Array.isArray(prevHistory) ? prevHistory : []).filter((p) => p && p.week !== monday && p.method === FIX_OUTCOMES_METHOD);
  return [...rest, point].sort((a, b) => a.week.localeCompare(b.week)).slice(-8);
}

/** Root-cause cards with their newest 50 comments (Linear pages comments newest first, BRO-5287). */
async function fetchRootCardsWithComments(lc = require('./lib/linear-client.js'), days = 180) {
  const since = new Date(Date.now() - days * DAY).toISOString();
  const q = `query($since: DateTimeOrDuration!, $after: String) {
    issues(first: 50, after: $after, includeArchived: true, filter: { team: { key: { eq: "BRO" } }, createdAt: { gte: $since }, description: { contains: "root-cause-class:" } }) {
      nodes { identifier description completedAt state { name type } comments(first: 50, orderBy: createdAt) { nodes { body createdAt } } }
      pageInfo { hasNextPage endCursor } } }`;
  const out = [];
  let after = null;
  for (let page = 0; page < 20; page++) {
    const d = await lc.graphql(q, { since, after }, { maxAttempts: 2, timeoutMs: 20000 });
    out.push(...d.issues.nodes);
    if (!d.issues.pageInfo.hasNextPage) return out;
    after = d.issues.pageInfo.endCursor;
  }
  throw new Error('root-cause card read did not finish in 20 pages');
}

/** BRO-8797: closed-window openings from a grades doc, merged with the previous snapshot's. */
function gradedOpeningsFrom(gradesDoc, prevOpenings, nowMs) {
  if (!gradesDoc || !Array.isArray(gradesDoc.grades)) return Array.isArray(prevOpenings) ? prevOpenings : null;
  const byId = new Map();
  for (const o of (Array.isArray(prevOpenings) ? prevOpenings : [])) byId.set(o.showId, o);
  for (const g of gradesDoc.grades) {
    if (!g || !g.windowClosed || !g.showId || !g.openingDate) continue;
    byId.set(g.showId, { showId: g.showId, category: g.category || null, at: String(g.openingDate) });
  }
  return [...byId.values()].filter((o) => Date.parse(o.at) >= nowMs - OPENINGS_KEEP_DAYS * DAY)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.showId).localeCompare(String(b.showId)));
}

/**
 * BRO-8426: the earliest moment `--check-class <want>` can pass: QUIET_DAYS
 * after the class's last case (checkClass passes once floor(quiet) >= QUIET_DAYS).
 * A lower bound: a new case pushes it out. BRO-7437 was stamped RECHECK-AFTER
 * 2026-11-28 with its last case on 11-23, so 12-14 at the earliest.
 * @returns {null | { atMs: number, why: string }} null = no future window known.
 */
function earliestClassPass(want, given = null, nowMs = Date.now(), ledger = given ? null : readJson(LEDGER)) {
  const { snap, why } = given ? { snap: given, why: null } : loadFreshSnapshot();
  if (why || !snap) return null;
  const key = Object.keys(snap.lastSeenByKey || {}).find((k) => k === want || slugOf(k) === slugOf(want));
  const alertAt = Date.parse(lastAlertAt(want, ledger) || '');
  if (!key && !Number.isFinite(alertAt)) return null;
  const cardAt = key ? Date.parse(snap.lastSeenByKey[key]) : NaN;
  const last = Math.max(...[cardAt, alertAt].filter(Number.isFinite));
  if (!Number.isFinite(last)) return null;
  const need = quietDaysFor(key || want);
  const atMs = last + need * DAY;
  if (atMs <= nowMs) return null;
  return { atMs, why: `"${key || want}" last had a case ${new Date(last).toISOString().slice(0, 10)} and needs ${need} quiet days` };
}

/** earliestClassPass for this script's own argv (scripts/lib/recheck-earliest-pass.js). */
function earliestPassForArgv(argv, nowMs = Date.now()) {
  const at = argv.indexOf('--check-class');
  if (at === -1 || !argv[at + 1] || argv[at + 1].startsWith('--')) return null;
  return earliestClassPass(argv[at + 1], null, nowMs);
}

// ---------- main ----------

async function main() {
  if (['1', 'true'].includes(String(process.env.RECURRENCE_DETECTOR_DISABLED || '').toLowerCase())) { console.log('recurrence detector disabled (RECURRENCE_DETECTOR_DISABLED=1)'); return 0; }
  if (has('--check')) return checkAll();
  if (has('--check-class')) return checkClass(arg('--check-class', ''), has('--quiet'));

  const refusal = applyRefusal();
  if (refusal) { console.error(`[recurrence] refusing: ${refusal}`); return 2; }

  const ledger = readJson(LEDGER, { conditions: {} });
  const input = arg('--input');
  const days = Number(arg('--days', has('--backtest') ? 60 : WINDOW_DAYS));
  let cards; let complete = true;
  if (input) {
    cards = readJson(input, []);
  } else {
    // Backtest needs a window of history before its first day.
    ({ cards, complete } = await fetchCards(has('--backtest') ? days + WINDOW_DAYS : WINDOW_DAYS + 7));
    cards = cards.concat(await fetchRootCards(cards));
  }

  if (has('--sample')) { await sample(cards, Date.now()); return 0; }

  if (has('--backtest')) {
    const nowB = Date.now();
    const og = require('./lib/opening-grade.js');
    // The baseline grade file adds history older than the live one keeps.
    const keepDays = days + WINDOW_DAYS;
    const cur = readJson(arg('--grades', GRADES));
    const misses = og.mergeMissHistory(missesFromGrades(readJson(GRADES_BASELINE), nowB, keepDays), missesFromGrades(cur, nowB, keepDays),
      { nowMs: nowB, keepDays, gradedShows: [...((cur && cur.grades) || []).map((g) => g.showId), ...((cur && cur.firstPassMisses) || []).map((r) => r.showId)] });
    const bt = backtest(cards, ledger, days, misses);
    fs.writeFileSync(BACKTEST_JSON, JSON.stringify(bt, null, 2) + '\n');
    fs.writeFileSync(BACKTEST_MD, backtestMarkdown(bt));
    console.log(`backtest: ${bt.hits.length} classes flagged (${bt.hits.filter((h) => h.suspect).length} suspect), ${bt.expected.length} expected repeats excluded -> ${path.relative(ROOT, BACKTEST_MD)}`);
    return 0;
  }

  const now = Date.now();
  // Read before the comment pre-read so classes that only recur after a
  // files join get their Outcome comments read too.
  // Only fix cards' commits join classes (measured 2026-11-08 on 2,604 live
  // cards: all cards turned 31 classes into 45, mostly feature work sharing
  // files; fix cards only gave 33, every join a real repeat).
  const allFiles = input || has('--no-files') ? null : loadFilesById(WINDOW_DAYS + 7);
  const filesById = allFiles && fixCardFiles(cards, allFiles);
  // Prevention claims live in Outcome comments of finished instances.
  let commentsById = {};
  if (!input) {
    const pre = rc.detectClasses(cards, ledger, { now, windowDays: WINDOW_DAYS, filesById, subjects: loadSubjects() });
    const doneIds = [...pre.values()].filter((c) => c.recurring).flatMap((c) => c.instances.filter(rc.isDone).map((x) => x.identifier));
    // Plus every card closed in the two share weeks: their close comments
    // carry the ROOT-CAUSE / NO-ROOT-CAUSE answer the share counts (item 8).
    for (const c of cards) if (rc.isDone(c) && Date.parse(c.completedAt) >= now - 14 * DAY) doneIds.push(c.identifier);
    try {
      const m = await require('./lib/linear-client.js').listIssueComments([...new Set(doneIds)], undefined, { includeArchived: true });
      for (const [id, nodes] of m) commentsById[id] = rc.commentBodiesOldestFirst(nodes);
    } catch (e) {
      console.warn(`[recurrence] comment read failed (${e.message}); prevention stats are partial`);
      complete = false;
      commentsById = {};
    }
  }
  if (!loadSubjects().size) complete = false;
  const prev = readJson(SNAPSHOT);
  const gradesDoc = readJson(arg('--grades', GRADES));
  const misses = missesFromGrades(gradesDoc, now);
  const missesFresh = !!(gradesDoc && now - Date.parse(gradesDoc.generatedAt) <= GRADES_STALE_MS);
  if (!missesFresh) console.warn('[recurrence] opening-grades.json missing or stale; first-pass miss classes may be incomplete');
  const gradedOpenings = gradedOpeningsFrom(gradesDoc, prev && prev.gradedOpenings, now);
  const snap = buildSnapshot({ cards, ledger, now, complete, commentsById, filesById, misses, missesFresh, gradedOpenings, prevMissLastSeen: prev && prev.missLastSeenByKey, prevKnown: (prev && prev.knownKeys) || (prev && prev.classes || []).map((c) => c.key) });
  snap.pendingRootCards = snap.classes.filter((c) => !c.rootCause).length;
  // The weekly independent sample rides along so the digest line has it.
  const smp = readJson(SAMPLE_FILE);
  if (smp && smp.generatedAt) snap.sample = { generatedAt: smp.generatedAt, graded: smp.graded, rootCause: smp.rootCause, spot: smp.spot, share: smp.share, calibrationOk: smp.calibrationOk !== false };
  let handbacks = [];
  const caseTimes = caseTimesFrom(cards, snap);
  if (!input) {
    try {
      const n = addRowReturns(snap, caseTimes, cards, require('./lib/health-row-history.js').historyOf(readJson(HEALTH_SNAPSHOT)), now);
      console.log(`row returns with no new card: ${n} counted as cases`);
    } catch (e) { console.warn(`[recurrence] row history not read (${e.message}); returns on open cards are not counted this run`); }
  }
  // BRO-9301: did the fixes hold? Fail-soft: a failed read keeps last run's numbers, marked stale.
  if (!input) {
    try {
      // A hard deadline: --apply has 240s in CI and timed out before (BRO-8426).
      const roots = await Promise.race([fetchRootCardsWithComments(),
        new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('took over 45s')), 45000); t.unref(); })]);
      const fo = fixOutcomes(roots, snap, now, caseTimes);
      handbacks = failedFixHandbacks(roots, snap, caseTimes);
      snap.fixOutcomes = { ...fo, at: new Date(now).toISOString() };
      snap.fixOutcomesHistory = withFixOutcomesHistory(prev && prev.fixOutcomesHistory, fo, now);
    } catch (e) {
      console.warn(`[recurrence] fix-outcome read failed (${e.message}); keeping the last numbers`);
      if (prev && prev.fixOutcomes) { snap.fixOutcomes = { ...prev.fixOutcomes, stale: true }; snap.fixOutcomesHistory = prev.fixOutcomesHistory; }
    }
  }

  if (has('--apply')) {
    if (!complete) { console.error('[recurrence] Linear read was partial; refusing to file (would risk a duplicate root card)'); process.exitCode = 1; }
    else {
      // BRO-8426: write the snapshot BEFORE the slow Linear filing/commenting. CI gives
      // --apply 240s and it timed out (exit 124) on 11-27/11-28, so the end-of-run write
      // never happened and every recurrence check read a stale snapshot. The final write
      // below still overwrites this one when apply finishes.
      if (!has('--no-write')) fs.writeFileSync(SNAPSHOT, JSON.stringify(earlySnapshot(snap, prev), null, 2) + '\n');
      // Fail-soft: without the open tickets the detector files as before.
      let one = { hold: new Map(), covers: [] };
      try { one = oneTicketPlan(snap.classes, cards, await require('./lib/linear-client.js').listOpenIssuesWithDescriptions()); }
      catch (e) { console.warn(`[recurrence] open tickets not read (${String(e.message).slice(0, 120)}); one-ticket rule skipped this run`); }
      const r = await apply(snap, prev, cards, one.hold);
      const covered = await writeCovers(one.covers);
      console.log(`one ticket per problem: ${one.hold.size} class(es) left to their open digest ticket, ${covered.length} of ${one.covers.length} root card(s) now name their digest row`);
      console.log(`apply: filed ${r.filed.length} root-cause card(s)${r.filed.length ? ` (${r.filed.map((f) => f.card).join(', ')})` : ''}, commented on ${r.commented.length}, ${r.pending} waiting behind the cap`);
      const back = await handBackFailedFixes(handbacks);
      console.log(`failed fixes: ${handbacks.length} waiting, handed back ${back.length}${back.length ? ` (${back.join(', ')})` : ''}`);
    }
  } else {
    if (handbacks.length) console.log(`dry run: --apply would hand back ${handbacks.length} card(s) whose fix already failed: ${handbacks.map((h) => h.id).join(', ')}`);
    const todo = snap.classes.filter((c) => !c.rootCause);
    console.log(`dry run: ${snap.recurringCount} recurring classes, ${snap.withRootCause} with a root card; --apply would file ${Math.min(NEW_ROOT_CAP, todo.length)} now (${todo.length} without one):`);
    for (const c of todo.slice(0, NEW_ROOT_CAP)) console.log(`  + ${rootCardTitle(c)}`);
  }
  console.log(`root-cause share: this week ${snap.share.thisWeek.share}% of ${snap.share.thisWeek.total} done, last week ${snap.share.lastWeek.share}% of ${snap.share.lastWeek.total}; preventions claimed ${snap.preventions.claimed}, failed ${snap.preventions.failed}, closed without one ${snap.preventions.unclaimed}`);
  // Only the daily --apply run (or an explicit --write) owns the snapshot, so
  // a worker's dry run never becomes a second writer of a CI-owned file.
  if ((has('--apply') || has('--write')) && !has('--no-write')) fs.writeFileSync(SNAPSHOT, JSON.stringify(snap, null, 2) + '\n');
  return process.exitCode || 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => { console.error(`[recurrence] ${e.stack || e.message}`); process.exit(1); });
}

module.exports = {
  oneTicketPlan, writeCovers,
  fixOutcomes, failedFixHandbacks, handBackFailedFixes, fixAttemptTimes, caseTimesFrom, addRowReturns, quietDaysForSlug, withFixOutcomesHistory, fetchRootCardsWithComments,
  earlySnapshot, applyRefusal, fetchCards, fetchRootCards, loadFilesById, fixCardFiles, ROOT_LOOKUP_SINCE,
  sample, alreadyNoted, freshCaseIds, loadSubjects, retiredRootKeys, readableName, statusComment, buildSnapshot, missesFromGrades, missCardTitle, missCardDescription, firstPassCoverageLine, backtest, rootCardTitle, rootCardDescription, slugOf, checkClass, lastAlertAt, checkAll, earliestClassPass, earliestPassForArgv, QUIET_DAYS_BY_CLASS, quietDaysFor, openingsSince, gradedOpeningsFrom };
