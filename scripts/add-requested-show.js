#!/usr/bin/env node
/**
 * Turn a routed "missing-show" content-request action into a real shows.json
 * entry — WITHOUT a bespoke scraper and WITHOUT stubbing from memory
 * (CLAUDE.md §3: "Never add stub shows.json entries... regional feeder-venue
 * shows auto-promote off their PV/BWW roundup page").
 *
 * Flow (reuses the SAME pipeline the daily aggregator crawl uses, so the
 * acceptance bar is identical, not a looser ad hoc one):
 *   1. SERP-search for a BroadwayWorld Review Roundup for the title (the
 *      venue hint disambiguates a same-title collision).
 *   2. Fetch it via fetchPage() and classify it with the exact same
 *      classifyCandidate() the nightly crawl uses
 *      (scripts/lib/aggregator-candidate-extract.js) — same title/venue/date
 *      extraction, same rejection reasons.
 *   3. Stage the accepted candidate and promote it with
 *      promote-ob-venue-candidates.js --regional-only. Regional candidates
 *      auto-promote off the roundup page itself (CLAUDE.md §3) — this
 *      script never writes a shows.json entry directly.
 *
 * Any rejection (no roundup found, venue not a known feeder venue, title
 * mismatch, non-html fetch) exits non-zero with the reason. There is no
 * "stub it anyway" fallback.
 *
 * Origin: GH #505 / task #722 — "3 Summers of Lincoln" content request had
 * no Playbill /production/ page but does have a BWW Review Roundup, and its
 * venue (La Jolla Playhouse) is an already-configured regional feeder venue.
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
// venue-write-guard-ok: the only venue key here is a SERP query hint for findPlaybillUrl; the show row itself is written by applyAddShow, which runs sanitizeVenueForWrite (BRO-5678).
const { fetchPage } = require('./lib/scraper');
const { serpQuery } = require('./lib/url-discovery');
const { classifyCandidate, classifyTitleDelta } = require('./lib/aggregator-candidate-extract');
const { writeStagingCandidates, candidateHash, loadStaging } = require('./lib/venue-listing-discover');
const { sharesVenueWord } = require('./lib/content-request-routing');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { buildAddShowActionFromPlaybill } = require('./lib/playbill-add-show-plan');

// BRO-9400 (owner 2026-12-15: nothing in the data pipeline waits for a person): a Playbill-built add-show action is
// applied directly. The action already passed applyAddShow's trial (title match, dates, type, duplicate, retired id),
// and its row cites the Playbill page it came from. A daily cap keeps a burst of requests from flooding the catalog.
const AUTO_ADD_SOURCE = 'manual-user-request:auto-playbill'; // starts with manual-user-request: still provisional
// A soft cap: it counts rows already in shows.json, so per-title runs that start together can each pass it
// (the workflow lane is per title). The catalog guards (duplicates, validate-data) still apply to each add.
const DAILY_AUTO_ADD_CAP = 5;
// Exit 4: no source confirms the show (no Playbill page, a page that is not this show, or the wrong market).
// An expected answer for a search-scan find; exit 1 stays for crashes and fetch failures.
const EXIT_NOT_CONFIRMED = 4;
const MARKETS = ['off-broadway', 'broadway'];
function autoAddsOn(shows, day) {
  return (shows || []).filter((s) => s && s.discoverySource === AUTO_ADD_SOURCE && String(s.discoveredAt || '').slice(0, 10) === day).length;
}
function defaultApplyAdd(action) {
  const guard = require('./lib/shows-write-guard');
  const { applyAddShow } = require('./lib/add-show-action');
  const doc = guard.loadShows();
  const list = Array.isArray(doc) ? doc : doc.shows;
  const r = applyAddShow(list, action, { root: path.join(__dirname, '..') });
  if (!r.ok) return r;
  guard.saveShows(doc);
  return r;
}

const USAGE = `add-requested-show.js — Stage + promote a user-requested show via its BWW Review Roundup.

Usage:
  node scripts/add-requested-show.js --title="<title>" [--venue_hint="<venue>"]
  node scripts/add-requested-show.js --help, -h    print this usage and exit

Only promotes regional feeder-venue shows (CLAUDE.md §3 auto-promotion path).
Never stubs shows.json directly and never writes without a real roundup page.

When the roundup path cannot add the show (no roundup, or a Broadway/Off-Broadway
production), it falls back to the show's Playbill /production/ page and emits a
ready add-show action for a data/pending-fixes plan (BRO-5678), then exits 3:
  --plan-out=<file>    where to write that action (default: $RUNNER_TEMP or the OS temp dir)
  --apply              BRO-9400: add the Playbill-built row to shows.json at once (no person), up to
                       ${DAILY_AUTO_ADD_CAP} a day; the plan file is still written, and exit 3 stays the fallback
                       when the add is refused or the cap is reached. Writes the id to $ADDED_SHOW_ID_FILE when set.
  --market=<broadway|off-broadway>  only that market's Playbill page counts (the roundup path, which adds
                       regional shows, is skipped); a page for another market is refused with exit 4.
Exit codes: 0 added, 1 failed (fetch, crash), 3 add-show plan emitted (apply it, see the printed command),
4 no source confirms the show.
`;

function parseArgs(argv) {
  const out = { title: null, venueHint: null, market: null, dryRun: argv.includes('--dry-run'), planOut: null, apply: argv.includes('--apply') && !argv.includes('--dry-run') };
  for (const a of argv) {
    if (a.startsWith('--title=')) out.title = a.slice('--title='.length);
    else if (a.startsWith('--market=')) out.market = a.slice('--market='.length) || null;
    else if (a.startsWith('--plan-out=')) out.planOut = a.slice('--plan-out='.length);
    else if (a.startsWith('--venue_hint=') || a.startsWith('--venue-hint=')) out.venueHint = a.slice(a.indexOf('=') + 1);
  }
  return out;
}

const ROUNDUP_URL_RE = /broadwayworld\.com\/article\/Review-Roundup/i;
// A Playbill VERDICT article, not just any Playbill article. The SERP query
// asks for "The Verdict", but a search engine is free to return anything from
// the site — an interview, a casting notice, an obituary — and the URL filter
// is the only thing that stops it being handed to classifyCandidate() as
// `source: 'playbill-verdict'` and parsed with roundup assumptions
// (ship-check finding, 2026-08-05).
//
// The slug vocabulary is deliberately the SAME list scrape-playbill-verdict.js
// already uses to recognise a Verdict article (its verdictUrls filter), so the
// two cannot drift on what counts as one. Playbill keeps inventing phrasings
// ("what-do-critics-think", "what-did-reviews-say-about-X"); keep both lists
// in step when it does.
const PV_URL_RE =
  /playbill\.com\/article\/[^?#]*(?:review|verdict|critics|what-are|what-do|what-did|did-the|how-did)/i;

/**
 * Sources this script will accept as proof a production exists, in order.
 *
 * BWW-only was the original design and it is why GH #542's "The Outsiders at
 * La Jolla" could not be added: no BroadwayWorld Review Roundup exists for that
 * tryout, so the show was unaddable even though it plainly ran (owner:
 * "make sure we search for reviews beyond just aggregators", 2026-08-05).
 *
 * Playbill's Verdict column is a second, independent roundup source that
 * classifyCandidate() already understands (`source: 'playbill-verdict'`), so
 * adding it costs no new parser and keeps the acceptance bar identical — the
 * SAME classifier, the SAME venue allowlist, the SAME title-delta guard. What
 * changes is only how many places we look before giving up.
 *
 * Deliberately NOT added: the venue's own website. A theatre's production page
 * proves the show ran but is marketing copy, not a review roundup — it carries
 * no critic verdicts and no independent confirmation, and classifyCandidate
 * cannot parse it. Promoting off it would be closer to stubbing from memory
 * than to CLAUDE.md §3's "the roundup IS the validation".
 */
const ROUNDUP_SOURCES = [
  {
    source: 'bww-roundup',
    label: 'BroadwayWorld Review Roundup',
    urlRe: ROUNDUP_URL_RE,
    queries: (title, venueHint) => [
      venueHint ? `site:broadwayworld.com/article/Review-Roundup "${title}" "${venueHint}"` : null,
      `site:broadwayworld.com/article/Review-Roundup "${title}"`,
    ].filter(Boolean),
  },
  {
    source: 'playbill-verdict',
    label: 'Playbill Verdict',
    urlRe: PV_URL_RE,
    queries: (title, venueHint) => [
      venueHint ? `site:playbill.com/article "The Verdict" "${title}" "${venueHint}"` : null,
      `site:playbill.com/article "The Verdict" "${title}"`,
    ].filter(Boolean),
  },
];

/**
 * Best-effort roundup URL for a title, or null. Walks ROUNDUP_SOURCES in order,
 * trying a venue-scoped query first (disambiguates same-title collisions) then
 * a bare title query. Never throws — a SERP failure just yields null so the
 * caller reports "no roundup found" instead of crashing.
 *
 * @returns {{url: string, source: string, label: string}|null}
 */
async function findRoundupUrl(title, venueHint, log) {
  for (const src of ROUNDUP_SOURCES) {
    for (const q of src.queries(title, venueHint)) {
      let results = null;
      try {
        results = await serpQuery(q, { nbResults: 5 });
      } catch (err) {
        log(`  SERP query failed (${q}): ${err.message}`);
        continue;
      }
      if (!Array.isArray(results)) continue;
      const hit = results.find((r) => src.urlRe.test(r.url || ''));
      if (hit) return { url: hit.url, source: src.source, label: src.label };
    }
    log(`  No ${src.label} found for "${title}" — trying the next source.`);
  }
  return null;
}

/** shows.json rows from data/ or the local core-data clone, or null. */
function loadShows() {
  // Fall back to the local core-data clone (~/broadway-scorecard-data) the
  // way extract-aggregator-candidates.js's loadExistingShows() does — a
  // worktree session without the private data repo checked out under data/
  // otherwise can't run this script at all (found while verifying #1246).
  const showsPathCandidates = [
    path.join(__dirname, '..', 'data', 'shows.json'),
    process.env.HOME ? path.join(process.env.HOME, 'broadway-scorecard-data', 'shows.json') : null,
  ].filter(Boolean);
  for (const p of showsPathCandidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      return raw.shows || raw;
    } catch { /* try next */ }
  }
  return null;
}

/**
 * BRO-5678: the roundup path refused this request. Try the show's Playbill
 * /production/ page and, when it reads cleanly, write a ready add-show action
 * for a data/pending-fixes plan. Returns the exit code: 3 when a plan action
 * was emitted, 1 when nothing usable was found.
 *
 * Deps are injectable for tests; the defaults are the real resolver
 * (validate-show-venue.js findPlaybillUrl) and fetchPage().
 */
async function playbillFallback({ title, venueHint, market = null, shows, planOut, apply = false, today = new Date().toISOString().slice(0, 10), log = console.log, deps = {} }) {
  const findUrl = deps.findPlaybillUrl || require('./validate-show-venue').findPlaybillUrl;
  const fetchPlaybill = deps.fetchPage || fetchPage;
  const writeFile = deps.writeFile || ((f, body) => fs.writeFileSync(f, body));
  const appendSummary = deps.appendSummary || ((md) => {
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  });
  log(`Falling back to Playbill /production/ for "${title}" (BRO-5678)...`);
  let found = null;
  // Market word steers the SERP query; Off-Broadway first (the common case for an older run
  // missing from the catalog), then Broadway. serp-cache dedupes any repeated query string.
  for (const category of market ? [market] : MARKETS) {
    const r = await findUrl({ id: 'requested-show', title, category, venue: venueHint || '' }, log);
    if (r && r.url) { found = r.url; break; }
  }
  if (!found) {
    log(`No Playbill /production/ page found for "${title}" either — nothing to add. (Never stub shows.json from memory, CLAUDE.md §3.)`);
    return EXIT_NOT_CONFIRMED;
  }
  log(`Found Playbill page: ${found}`);
  let page;
  try { page = await fetchPlaybill(found); } catch (err) { log(`Playbill fetch failed: ${err.message}`); return 1; }
  if (!page || page.format !== 'html' || !page.content) {
    log(`Playbill fetch returned ${page ? `'${page.format}'` : 'nothing'}, not html.`);
    return 1;
  }
  const built = buildAddShowActionFromPlaybill({ requestTitle: title, url: found, html: page.content, shows: shows || [], today, isRetired: deps.isRetired });
  if (!built.ok) {
    // Only an exact id hit means this production is live. A duplicate-detector hit
    // (duplicateOf) can be a different production of the same title, and a slug
    // collision is not proof either: both stay red for a person to look at.
    if (/^add-show: id "[^"]+" already exists$/.test(built.reason)) {
      log(`Already live on the site, nothing to add: ${built.reason}`);
      return 0;
    }
    log(`Playbill page could not be turned into an add-show plan: ${built.reason}`);
    return EXIT_NOT_CONFIRMED;
  }
  const { action } = built;
  if (market && action.show.category !== market) {
    log(`Playbill page is a ${action.show.category} production, not the ${market} show readers searched for; nothing added.`);
    return EXIT_NOT_CONFIRMED;
  }
  const file = planOut || path.join(process.env.RUNNER_TEMP || require('os').tmpdir(), `requested-show-${action.show.id}.actions.json`);
  const body = JSON.stringify([action], null, 2) + '\n';
  writeFile(file, body);
  const cmd = `node scripts/new-fix-plan.js --id=bro-N --summary=${JSON.stringify(`Add ${action.show.title} (${action.show.category}, ${action.show.openingDate || action.show.previewsStartDate}) requested through feedback`)} --actions=${file}`;
  if (apply) {
    const added = autoAddsOn(shows, today);
    if (added >= DAILY_AUTO_ADD_CAP) {
      log(`Daily automatic add cap reached (${added}/${DAILY_AUTO_ADD_CAP}); leaving this one as a plan.`);
    } else {
      const auto = { ...action, show: { ...action.show, discoverySource: AUTO_ADD_SOURCE, discoveredAt: new Date().toISOString() } };
      let r;
      try { r = (deps.applyAdd || defaultApplyAdd)(auto); } catch (e) { r = { ok: false, reason: e.message }; }
      if (r && r.ok) {
        log(`ADD-SHOW APPLIED: ${r.msg || auto.show.id}`);
        // The workflow publishes the id only after validate-data passes (ADDED_SHOW_ID_FILE).
        const recordAdded = deps.recordAdded || ((id) => { if (process.env.ADDED_SHOW_ID_FILE) fs.writeFileSync(process.env.ADDED_SHOW_ID_FILE, `${id}\n`); });
        recordAdded(auto.show.id);
        appendSummary(`## Show added (BRO-9400)\n\n${action.description}\n`);
        return 0;
      }
      log(`Automatic add refused: ${(r && r.reason) || 'unknown'}; leaving it as a plan.`);
    }
  }
  log(`ADD-SHOW PLAN READY: ${action.description}`);
  log(`Action written to ${file}. Apply it with:\n  ${cmd}\nthen land the plan and dispatch execute-approved-fix.yml (CLOUD.md § approved-fix plans).`);
  log(body);
  appendSummary(`## Add-show plan ready (BRO-5678)\n\n${action.description}\n\nApply with \`${cmd}\` using this action:\n\n\`\`\`json\n${body}\`\`\`\n`);
  return 3;
}

async function main() {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log(USAGE);
    process.exit(0);
  }
  const { title, venueHint, market, dryRun, planOut, apply } = parseArgs(process.argv.slice(2));
  if (market && market !== 'regional' && !MARKETS.includes(market)) {
    console.error(`--market must be one of ${MARKETS.join(', ')}, regional`);
    process.exit(1);
  }
  if (!title) {
    console.error('--title is required');
    console.error(USAGE);
    process.exit(1);
  }

  const shows = loadShows();
  if (!shows) {
    console.log('shows.json not found locally (checked data/shows.json and ~/broadway-scorecard-data/shows.json).');
    process.exit(1);
  }
  // Every refusal of the roundup path below ends here: try Playbill before giving up (BRO-5678).
  const refuse = async (msg) => {
    console.log(msg);
    if (dryRun) {
      // --dry-run is the workflow's resolve-only smoke test: no Playbill SERP spend, no plan file.
      console.log('--dry-run: Playbill fallback skipped.');
      process.exit(1);
    }
    // Playbill's pages here are New York productions, never the regional run the reader asked for.
    if (market === 'regional') process.exit(EXIT_NOT_CONFIRMED);
    process.exit(await playbillFallback({ title, venueHint, market, shows, planOut, apply }));
  };
  // A market-scoped request (the weekly search scan) wants that market's production: the roundup path below
  // promotes regional feeder-venue shows only, so a same-title regional show would be the wrong production.
  if (market && market !== 'regional') return refuse(`--market=${market}: skipping the regional roundup path.`);

  console.log(`Looking for a review roundup for "${title}"${venueHint ? ` (venue hint: "${venueHint}")` : ''} across ${ROUNDUP_SOURCES.length} source(s)...`);
  const found = await findRoundupUrl(title, venueHint, console.log);
  if (!found) {
    return refuse(
      `No roundup found via SERP on any of: ${ROUNDUP_SOURCES.map((s) => s.label).join(', ')} — not staging. ` +
      '(Never stub shows.json from memory, CLAUDE.md §3.)'
    );
  }
  const { url: roundupUrl, source: roundupSource, label: roundupLabel } = found;
  console.log(`Found candidate roundup (${roundupLabel}): ${roundupUrl}`);

  let fetched;
  try {
    fetched = await fetchPage(roundupUrl);
  } catch (err) {
    return refuse(`Fetch failed: ${err.message}`);
  }
  if (!fetched || !fetched.content) {
    return refuse('Fetch returned no content.');
  }
  if (fetched.format !== 'html') {
    return refuse(`Fetch returned '${fetched.format}', not 'html' — classifier needs real markup to parse title/venue/date.`);
  }

  const slug = roundupUrl.split('/').filter(Boolean).pop() || '';
  const classification = classifyCandidate({
    source: roundupSource,
    record: { url: roundupUrl, slug, firstSeen: new Date().toISOString() },
    html: fetched.content,
    shows,
  });

  if (classification.status === 'reject') {
    return refuse(`Rejected: ${classification.reason}${classification.detail ? ` (${classification.detail})` : ''}`);
  }

  const { candidate } = classification;
  console.log(`Accepted candidate: title="${candidate.title}" venue="${candidate.venue}" category="${candidate.category}" date=${candidate.articlePublishedAt}`);

  // The SERP query is a best-effort search, not proof — it can return a
  // same-title-collision or an unrelated roundup that merely mentions the
  // request's keywords. classifyCandidate() only checked the page against
  // ITS OWN slug, never against what the user actually asked for. Verify
  // the extracted title against `title` (the original request) before
  // trusting this page enough to promote off it (ship-check adversarial
  // review, task #722).
  const requestDelta = classifyTitleDelta(title, candidate.title);
  if (requestDelta === 'mismatch') {
    return refuse(
      `Rejected: extracted title "${candidate.title}" does not match the requested title "${title}" ` +
      `(delta=${requestDelta}) — likely a same-query SERP collision, not the requested show.`
    );
  }

  if (candidate.category !== 'regional') {
    return refuse(
      `Candidate classifies as "${candidate.category}", not "regional" — this script only promotes the ` +
      `regional feeder-venue auto-promotion path (CLAUDE.md §3). Trying the Playbill /production/ add-show plan instead.`
    );
  }

  // A reader who picked "Regional" named the theater: the same title at another one is not their show (BRO-10282).
  if (market === 'regional' && venueHint && !sharesVenueWord(venueHint, candidate.venue)) {
    return refuse(`Rejected: the roundup is for "${candidate.venue}", not the requested "${venueHint}".`);
  }

  if (dryRun) {
    console.log('--dry-run: staging + promotion skipped.');
    return;
  }

  writeStagingCandidates([candidate]);
  // Scope the promoter run to exactly this candidate — without --only-hash
  // it would promote EVERY staged regional candidate, including ones staged
  // by the unrelated nightly crawl in the window between this staging write
  // and the promoter running (ship-check adversarial review, task #722).
  const hash = candidateHash({ title: candidate.title, venue: candidate.venue });
  console.log(`Staged (hash=${hash}). Promoting via promote-ob-venue-candidates.js --regional-only --only-hash=${hash}...`);
  execFileSync(
    'node',
    [path.join(__dirname, 'promote-ob-venue-candidates.js'), '--regional-only', `--only-hash=${hash}`],
    {
      stdio: 'inherit',
      cwd: path.join(__dirname, '..'),
    }
  );

  // The promoter exits 0 whether it promoted our candidate, promoted nothing,
  // or (bug) silently no-op'd on a hash mismatch — a green run here does NOT
  // mean the show was added (ship-check second-opinion review, task #722).
  // Regional candidates auto-confirm deterministically (CLAUDE.md §3 — "the
  // roundup IS the validation"), so the ONLY legitimate outcome for a
  // regional candidate is promoted-and-removed-from-staging. If our hash is
  // still in the staging file after the promoter ran, nothing was actually
  // added — fail loudly instead of reporting success.
  const stillStaged = loadStaging().some((c) => c.candidateHash === hash);
  if (stillStaged) {
    console.log(
      `Promotion did not remove candidate hash=${hash} from staging — the show was NOT added despite the promoter exiting 0. ` +
      `Check the promoter's log above for the real reason.`
    );
    process.exit(1);
  }
  console.log('Confirmed: candidate left staging (promoted or already-present dedupe).');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('add-requested-show.js failed:', err.message);
    process.exit(1);
  });
}

module.exports = { playbillFallback, parseArgs, autoAddsOn, AUTO_ADD_SOURCE, DAILY_AUTO_ADD_CAP, EXIT_NOT_CONFIRMED };
