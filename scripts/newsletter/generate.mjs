// Newsletter generator — Direction A (card stack), site-canonical
// Usage: node gen-newsletter.mjs YYYY-MM-DD (week-start Monday)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { minReviews } from './min-reviews-for-show.mjs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { implausibleAudienceEntry, unexplainedAudienceSwing } from './audience-mover-guard.mjs';
import { rankBadgeImg, awardBadgeImg } from './badge-render.mjs';
import { beyondNycBlock, BEYOND_NYC_CSS } from './beyond-nyc-band.mjs';
import { compactEmailHtml } from './compact-html.mjs';
// Broadway edition: Out of Town, Tours, London and non-NYC opera list at most
// this many shows each, extras behind a See all link (owner, 2026-12-14,
// BRO-9314: a 41-card London week alone was 142 KB, past Gmail's clip).
const BEYOND_NYC_MAX = 5;
import { pickAudienceSnapshot } from './audience-snapshot-pick.mjs';
import { hasFreshRunReview, freshCutoffFor } from './fresh-run-reviews.mjs';
import { pillRow } from './pill-row.mjs';
import { loadOverrides, loadReopened, activeOverrides, waivesFreshRunGate, displayTitleFor, movedNote, stripVenueSuffix, applyReopened } from './editorial-overrides.mjs';
import { createCompositeScoreLoader, createReviewScoresLoader, createPublishedReviewsLoader } from './composite-score.mjs';

// Path setup: `repo` resolves to the repo root via __dirname so the generator
// runs identically on macOS local dev, Linux CI, and from a git worktree.
// `scriptDir` is for sibling lookups (dump-tony-predictions.ts).
//
// Output directory defaults to ~/Documents/claude-outputs/newsletter-mocks
// for local runs (matches the prior macOS behavior + the user's iCloud sync
// path). CI overrides via NEWSLETTER_OUT_DIR — a Linux runner doesn't have
// that path, but it does have $GITHUB_WORKSPACE/data/newsletter-drafts.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptDir = __dirname;
const repo = path.resolve(__dirname, '..', '..');

// Bridge to the canonical CJS email-templates lib. Imports use repo-relative
// paths now (was hardcoded /Users/tompryor/... — broke on CI).
const cjsRequire = createRequire(import.meta.url);
const emailComponents = cjsRequire('../lib/email-components.js');
const _sentEdits = cjsRequire('../lib/newsletter-sent-edits.js'); // owner's draft-vs-sent edits (BRO-8561)
const _ownerWordingLib = cjsRequire('../lib/newsletter-owner-wording.js'); // owner's wording for an unsent draft (BRO-9699)
const AUDIENCE_GRADE_CONFIG = cjsRequire('../../src/config/audience-grade.json');
const { grossesWeekLabel } = cjsRequire('../lib/grosses-week-label.js');
const { weekTotal, priorYearWeekKey } = cjsRequire('../lib/grosses-aggregate.js'); // shared with the money email (BRO-9015)
// Shared show-format labels (mirror of src/lib/show-format.ts) so newsletter
// pills agree with the site and the digest emails — `special` is EVENT, not
// a raw uppercased type string.
const { resolveShowFormatForShow } = cjsRequire('../lib/show-format.js');
const { isSetupSentence } = cjsRequire('../lib/pull-quote-guards.js'); // BRO-9684
// Tier thresholds + display labels (market-aware Gold) shared with the site's score-buckets.ts.
const { getScoreTierId, SCORE_TIER_LABELS } = cjsRequire('../lib/score-tiers.js');
const { buildUnsubscribeUrl, resolveNewsletterEdition, buildAccountCtaHtml, buildPreferenceLinksHtml } = cjsRequire(path.join(repo, 'scripts/lib/email-templates'));
const { buildAppStoreBadgeHtml } = cjsRequire(path.join(repo, 'scripts/lib/app-store-email'));
const { reconcileClosure, reconcileClosureDateWithClosingDate } = cjsRequire(path.join(repo, 'scripts/lib/cast-changes-filters'));
const { closingLine, closingLineHtml, hasFinalClosingDate, CLOSING_COLOR } = cjsRequire(path.join(repo, 'scripts/lib/closing-line'));
const { compareOpeningStories } = cjsRequire(path.join(repo, 'scripts/lib/opening-story-order'));
// Same predicate pre-send-check uses to flag a featured quote (BRO-9685).
const { quoteProblems } = cjsRequire(path.join(repo, 'scripts/lib/newsletter-editorial-checks'));
const { toPlainProse } = cjsRequire(path.join(repo, 'scripts/lib/strip-inline-markdown'));
const { showCardHtml, cardTitleFontSize, cardVenueFontSize, criticsTakeHtml, POSTER_W, POSTER_H, SCORE_COL_W, SCORE_BADGE } = cjsRequire(path.join(repo, 'scripts/lib/newsletter-show-card'));
const { announcedShowIds, loadSentShows, isNotableRevival } = cjsRequire(path.join(repo, 'scripts/lib/newsletter-announced'));
const { upcomingLinks } = cjsRequire(path.join(repo, 'scripts/lib/newsletter-upcoming-links'));
const { selectComingUp } = cjsRequire(path.join(repo, 'scripts/lib/coming-up-select'));
const { inOpeningWindow } = cjsRequire(path.join(repo, 'scripts/lib/mover-baseline'));
const { classifyOpeningEvent } = cjsRequire(path.join(repo, 'scripts/lib/opening-events-for-week'));
const { isBroadwayCategory, isOffBroadwayCategory } = cjsRequire(path.join(repo, 'scripts/lib/venue-classification'));
const { classifyEntry } = await import('./section-credential-guard.mjs');
const { pluralize, pluralNoun } = cjsRequire(path.join(repo, 'scripts/lib/pluralize'));
const { isFreshRecoupmentNews } = cjsRequire(path.join(repo, 'scripts/lib/recoupment-news'));
const { recoupClockStart, isConvertedToCommercial } = cjsRequire(path.join(repo, 'scripts/lib/commercial-conversion'));
const { newsletterWeeksToRecoup } = cjsRequire(path.join(repo, 'scripts/lib/recoup-reported-after-closing'));
const { isEstimatedCapitalization, isMaximumCapitalization } = cjsRequire(path.join(repo, 'scripts/lib/public-source-text'));
const { isUkRegionalVenue, getRegionalCountry } = cjsRequire(path.join(repo, 'scripts/lib/market-label'));
const { getSeasonForDate, getSeasonDates, isEligibleForSeasonStanding } = cjsRequire(path.join(repo, 'scripts/lib/broadway-seasons'));
// NEWSLETTER_TEST_REVIEWS_PATH / NEWSLETTER_TEST_SHOWS_PATH /
// NEWSLETTER_TEST_COMPOSITES_DIR: TEST-ONLY overrides
// (mirrors NEWSLETTER_STATE_PATH below) so a regression test can run the real
// composer against a small fixture corpus instead of the live, ever-growing
// data/ — see bw-quiet-week-fallback.test.mjs's header comment for why a
// "dead week" premise can't be pinned to a real historical week. Named with a
// TEST_ prefix (not e.g. NEWSLETTER_SHOWS_PATH) and logged loudly when set so
// a stray exported shell var can never silently swap a real cron/CLI run onto
// fixture data without a visible trace (Codex adversarial review, BRO-3042).
const _testShowsPath = process.env.NEWSLETTER_TEST_SHOWS_PATH;
const _testReviewsPath = process.env.NEWSLETTER_TEST_REVIEWS_PATH;
const _testCompositesDir = process.env.NEWSLETTER_TEST_COMPOSITES_DIR;
if (_testCompositesDir) {
  console.error('[generate.mjs] TEST OVERRIDE ACTIVE: reading published scores from a test fixture.');
}
if (_testShowsPath || _testReviewsPath) {
  console.error(`[generate.mjs] TEST OVERRIDE ACTIVE — reading ${_testShowsPath ? 'shows' : ''}${_testShowsPath && _testReviewsPath ? '/' : ''}${_testReviewsPath ? 'reviews' : ''} from a test fixture, not data/. This must only ever be set by a test.`);
}
const { reviews } = JSON.parse(fs.readFileSync(_testReviewsPath || path.join(repo, 'data/reviews.json'), 'utf8'));
const { shows } = JSON.parse(fs.readFileSync(_testShowsPath || path.join(repo, 'data/shows.json'), 'utf8'));
const castData = JSON.parse(fs.readFileSync(path.join(repo, 'data/cast-changes.json'), 'utf8'));
const buzzRaw = JSON.parse(fs.readFileSync(path.join(repo, 'data/audience-buzz.json'), 'utf8'));
const audienceBuzz = buzzRaw.shows;

const argDate = process.argv[2]; // YYYY-MM-DD (Monday)
if (!argDate) { console.error('Usage: node gen-newsletter.mjs YYYY-MM-DD'); process.exit(1); }
// String-compare dates to avoid TZ issues — openingDate is 'YYYY-MM-DD'
const weekStartStr = argDate;
const weekEndDate = new Date(argDate + 'T12:00:00'); weekEndDate.setDate(weekEndDate.getDate() + 6);
const weekEndStr = weekEndDate.toISOString().slice(0, 10);
// Openings the data has not dated yet (BRO-9727): in memory only.
const { isReturnRun } = cjsRequire(path.join(repo, 'scripts/lib/return-run'));
const { currentRunSlugs } = cjsRequire(path.join(repo, 'scripts/lib/current-run'));
const { classifyGenre, isEventShow } = cjsRequire(path.join(repo, 'scripts/lib/genre-classification'));
for (const s of shows) if (s.status !== 'closed' && !s.genre && (s.category === 'west-end' || s.category === 'off-west-end') && classifyGenre(s) === 'dance') s.genre = 'dance'; // so a ballet is not tagged PLAY
const { fillOpeningDatesFromReviews } = await import('./opening-gaps.mjs');
for (const f of fillOpeningDatesFromReviews(shows, reviews, weekEndStr)) console.error(`[newsletter] ${f.id}: no openingDate on file, using ${f.date} from ${f.outlets} same-day reviews`);
const horizon7Date = new Date(weekEndDate); horizon7Date.setDate(horizon7Date.getDate() + 7);
const horizon7Str = horizon7Date.toISOString().slice(0, 10);

// ── Edition (market) ─────────────────────────────────────────────────────────
// NEWSLETTER_EDITION=west-end produces the West End weekly for WE subscribers;
// default 'broadway' is the original US edition. The edition flips PRIMARY (the
// hero markets) and the branding; each section filters on PRIMARY so one
// generator serves both. West End has no grosses feed, so the WE edition drops
// Box Office / Recoupment / Season Standing entirely; opera gets its own section.
// Defined up here (not with BRAND rendering) because the cross-issue state key
// below is edition-scoped.
const EDITION = resolveNewsletterEdition(process.env.NEWSLETTER_EDITION); // throws on typos — 'westend' must not silently build the Broadway edition
const IS_WE = EDITION === 'west-end';
const PRIMARY = IS_WE ? ['west-end', 'off-west-end'] : ['broadway', 'off-broadway'];
// Owner-approved one-week exceptions (BRO-7547): scoped to this weekStart + edition.
const _editorialOverrides = activeOverrides(loadOverrides(), { weekStart: weekStartStr, edition: EDITION });
// Before the title edits below: runs are matched by their stored titles.
const _currentRunSlugs = currentRunSlugs(shows);
const _reopened = loadReopened();
for (const sh of shows) applyReopened(_reopened, sh);
// Display title applies in memory only (shows.json is never written here) so the
// card, alt text, lede, subject facts and meta all agree on one name.
for (const sh of shows) sh.title = displayTitleFor(_editorialOverrides, sh.id, stripVenueSuffix(sh.title, sh.venue));
const cardTitle = (show) => show.title;
const isPrimaryMarket = (s) => s && PRIMARY.includes(s.category);
// Branding: gold "Broadway Scorecard" vs pink "West End Scorecard". Same domain
// (broadwayscorecard.com), but the WE edition's primary CTA is /west-end.
const BRAND = IS_WE
  ? { prefix: 'West End', accentGrad: 'linear-gradient(135deg,#f472b6 0%,#db2777 100%)', accentSolid: '#f472b6', primaryPath: '/west-end', primaryLabel: 'West End Scorecard', utm: 'we-weekly' }
  : { prefix: 'Broadway', accentGrad: 'linear-gradient(135deg,#d4a574 0%,#b8956a 100%)', accentSolid: '#d4a574', primaryPath: '', primaryLabel: 'Broadway Scorecard', utm: 'weekly' };

// --- Cross-issue memory (data/newsletter-state.json) ---------------------------
// Persisted week-over-week so the digest never re-features last week's biggest
// mover or re-announces a closing it already announced. Best-effort: a missing
// or corrupt file degrades to "no memory" (everything is fair game).
// Entries are EDITION-scoped: the Broadway and West End weeklies both commit
// this file for the same weekStart, so keying by date alone let the second
// run clobber the first edition's memory. Read + write filter on edition
// (legacy entries with no `edition` field are treated as 'broadway').
// NEWSLETTER_STATE_PATH redirects this file for throwaway runs (BRO-2606): the
// newsletter tests and regression-test.mjs's comparison re-run all drive the
// real generator, and each of those used to read AND REWRITE the tracked
// data/newsletter-state.json. `node --test` runs test FILES concurrently, so
// they raced each other on that one path; regression-test.mjs worked around it
// with a snapshot/restore that could itself clobber a concurrent legitimate
// write; and a local test run left a tracked data file dirty in a checkout
// shared with ~20 sessions.
//
// ONLY honoured for a path inside the OS temp dir. A real newsletter send must
// never write its cross-issue memory anywhere but data/newsletter-state.json,
// and this variable is inheritable: refresh-drafts.sh exports everything in
// .env, and workflow/launchd/parent-shell environments flow into the spawn the
// same way (Codex adversarial review, 2026-08-31). A stray value would send the
// generator's ledger to a sandbox while verify-sent-vs-state.mjs and
// newsletter-draft.yml's commit step still read the repo file — drafts would
// look fine and next week's suppression would silently run on stale memory. The
// tmpdir fence also stops a typo'd value (`NEWSLETTER_STATE_PATH=.env`) from
// overwriting an unrelated file with ledger JSON, and stops a relative value
// resolving against whatever cwd the caller happened to have.
const _stateOverride = (process.env.NEWSLETTER_STATE_PATH || '').trim();
let STATE_PATH = path.join(repo, 'data/newsletter-state.json');
if (_stateOverride) {
  const resolved = path.resolve(_stateOverride);
  // Compare against BOTH the raw and the realpath'd temp root. On macOS
  // os.tmpdir() is /var/folders/... while its realpath is /private/var/... —
  // checking only one side rejects a legitimate sandbox whenever the two
  // spellings don't line up, which is exactly what happens when the parent dir
  // doesn't exist yet and realpathSync throws (gpt-5.4-mini review, 2026-08-31).
  const tmpRoots = new Set([os.tmpdir()]);
  try { tmpRoots.add(fs.realpathSync(os.tmpdir())); } catch { /* raw value is the only root we have */ }
  const parent = path.resolve(resolved, '..');
  const candidates = new Set([parent]);
  try { candidates.add(fs.realpathSync(parent)); } catch { /* parent may not exist yet — the raw form still gets checked */ }
  const underTmp = [...candidates].some((c) => [...tmpRoots].some((r) => c === r || c.startsWith(r + path.sep)));
  if (underTmp) {
    STATE_PATH = resolved;
  } else {
    process.stderr.write(`[newsletter] ignoring NEWSLETTER_STATE_PATH=${_stateOverride} — only a path under ${os.tmpdir()} is honoured; using ${STATE_PATH}\n`);
  }
}
let _priorState = { issues: [] };
try { _priorState = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || { issues: [] }; } catch {}
const _issueEdition = (i) => (i && i.edition) || 'broadway';
const _priorIssues = (_priorState.issues || [])
  .filter(i => i && i.weekStart && i.weekStart < weekStartStr && _issueEdition(i) === EDITION)
  .sort((a, b) => b.weekStart.localeCompare(a.weekStart));
// Suppression windows are keyed by DATE, not by "the single most recent issue."
// A stray mid-week regeneration can leave a second issue row (e.g. a 2026-06-02
// row sitting next to the real 2026-06-01 one); keying lastFeaturedIds off only
// _priorIssues[0] then read that stray row, ignored last week's real featured
// set, and let Jerome / Small re-surface via the OB 14-day grace window. A date
// window unions every issue in the lookback no matter how many rows exist.
const _daysBefore = (n) => { const d = new Date(weekStartStr + 'T12:00:00'); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };
const _featuredCutoff = _daysBefore(16);  // ≥ OB grace window (14d) so a re-surface is always caught
const _moverCutoff = _daysBefore(35);     // a mover shouldn't headline again within ~5 weeks (Fallen Angels case)
const _announcedCutoff = _daysBefore(28);
const lastMoverIds = new Set(_priorIssues.filter(i => i.weekStart >= _moverCutoff).flatMap(i => i.moverShowIds || []));
const recentAnnouncedIds = new Set(_priorIssues.filter(i => i.weekStart >= _announcedCutoff).flatMap(i => i.announcedClosingShowIds || []));
// Suppress any show featured in a recent issue from the OB Openings section.
// The 14-day grace window causes OB shows to re-surface the following week even
// though subscribers already saw them. featuredShowIds was always saved; this
// wires it back up on the read side, windowed so multiple prior rows all count.
const lastFeaturedIds = new Set(_priorIssues.filter(i => i.weekStart >= _featuredCutoff).flatMap(i => i.featuredShowIds || []));
// Grace-window catch-ups ask a narrower question: was this show's OPENING
// already covered? A link in an issue whose week ended before the show opened
// (Coming Up, casting) does not count. See grace-window.mjs (BRO-8520).
const { makeOpeningCoveredCheck, makeOpeningCoverageEnd, freshReviewReturn, isWeekNewsOpening, runEndedBefore } = await import('./grace-window.mjs');
const { venueIfTitleShared } = await import('./same-title-venue.mjs');
const _openingCoveredRaw = makeOpeningCoveredCheck(_priorIssues, _featuredCutoff);
const _openingCoverageEnd = makeOpeningCoverageEnd(_priorIssues, _featuredCutoff);
// BRO-9681: a covered opening comes back when a real wave of reviews landed
// after the issue that covered it (Penelope: 3 reviews in the Dec 13 email,
// then 4 more including The New York Times). Filled lazily per show; read by
// showRow (the "new reviews" note) and buildSubjectFacts (the fact line).
const _freshReturns = new Map();
function freshReturnFor(s) {
  if (!s || !s.id) return null;
  if (_freshReturns.has(s.id)) return _freshReturns.get(s.id);
  const end = _openingCoverageEnd(s);
  const r = end ? freshReviewReturn(publishedReviews(s.id), end, weekEndStr) : null;
  _freshReturns.set(s.id, r ? { ...r, coveredEnd: end } : null);
  return _freshReturns.get(s.id);
}
// Every grace-window gate asks this: covered, and nothing new since.
const openingAlreadyCovered = (s) => _openingCoveredRaw(s) && !freshReturnFor(s);
// Award Score Movers dedup: _priorIssues is sorted most-recent-first, so [0] is
// last issue's own row. If the snapshot cron misses a Saturday, the "two most
// recent snapshots" latestMovers() picks are UNCHANGED from last issue — same
// dates, same deltas — and without this check the section would silently
// re-headline last week's movers as if they were new (Codex adversarial review,
// BRO-3531).
const lastAwardMoverSnapshotDate = (_priorIssues[0] && _priorIssues[0].awardMoverSnapshotDate) || null;

// --- Within-issue cross-section de-dup -----------------------------------------
// A show featured in a higher section is suppressed from every lower one, so a
// single show (e.g. Fallen Angels) never appears in Movers AND Closings AND
// Casting in the same email. Sections add their rendered ids as a side effect,
// in render order; lower sections skip anything already claimed.
const featuredShowIds = new Set();
const _moverShowIds = [];
const _announcedShowIds = [];
// Carries forward by default (not null) so a week where the section renders
// nothing (stale/deduped/no significant movers) doesn't erase the memory of
// the last snapshot date actually processed — see the write-state block.
let _awardMoverSnapshotDate = lastAwardMoverSnapshotDate;

// NEWSLETTER_EXCLUDE_SHOWS=id1,id2 (Coverage Verdict S3, task #905): drops
// specific shows from every section entirely — used by pre-send-check.mjs's
// coverage-gap swap to actually remove a gapped show from the draft (not
// just reorder it below the lead), so its incomplete score is never shown to
// subscribers in ANY section (openings, movers, closings, catch-up — all
// display a score). Off by default. Folded into notFeatured() so every
// existing call site inherits it automatically instead of needing a
// per-section opt-in (a 2026-08-03 review caught two call sites — catch-up
// and the WE subject/lede picker — that a scattered per-section check had
// missed; folding into the shared gate closes that whole class at once).
const excludedShowIds = new Set((process.env.NEWSLETTER_EXCLUDE_SHOWS || '').split(',').map(s => s.trim()).filter(Boolean));
const notFeatured = (id) => !featuredShowIds.has(id) && !excludedShowIds.has(id);
const markFeatured = (...ids) => { for (const id of ids) if (id) featuredShowIds.add(id); };

// Score-verdict openings this issue renders (opening hero cards + catch-up
// rows), tagged with their section so the meta write can keep only the
// sections the current edition actually assembles. pre-send-check.mjs reads
// meta.openingShows to hard-gate on a missing image (a 🎭-placeholder hero
// reached the 2026-08-02 WE draft) and on review-completeness (a featured
// show with uncollected aggregator-cited reviews presents an unsettled
// score). Side-effect collected like markFeatured; filtered + deduped at the
// meta write.
const _openingShowRefs = [];
const markOpening = (section, showList) => {
  for (const s of showList || []) {
    if (!s || !s.id) continue;
    // poster: opening cards render images.poster when declared (posterOrThumb),
    // so pre-send-check phantom-checks the poster path too — a valid thumbnail
    // with a phantom poster still breaks the hero card.
    const poster = s.images && s.images.poster
      ? 'https://broadwayscorecard.com' + (s.images.poster.startsWith('/') ? s.images.poster : '/' + s.images.poster)
      : null;
    _openingShowRefs.push({ section, id: s.id, slug: s.slug, title: s.title, category: s.category || null, image: getImage(s), poster });
  }
};

function inWeek(dateStr) { if (!dateStr) return false; return dateStr >= weekStartStr && dateStr <= weekEndStr; }
function inWeekDateOnly(d) { if (!d) return false; const s = (typeof d === 'string') ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10); return s >= weekStartStr && s <= weekEndStr; }
function fmt(dateStr) { const d = new Date(dateStr + (dateStr.length === 10 ? 'T12:00:00' : '')); return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' }); }
function fmtFull(dateStr) { const d = (typeof dateStr === 'string') ? new Date(dateStr + 'T12:00:00') : dateStr; return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' }); }
// Collapse the marketing-length venue names a few houses register under to the
// theatre subscribers actually recognize, e.g.
//   "The Laura Pels Theatre at the Harold and Miriam Steinberg Center for Theatre"
//     → "Laura Pels Theatre"
//   "The Newman Mills Theatre at the Robert W. Wilson MCC Theatre Space"
//     → "Newman Mills Theatre"
// Display-only — never written back to shows.json (the long form is the data of
// record and is referenced elsewhere). Takes the segment before " at the …",
// drops a leading "The", and trims the multi-venue " / " tail first.
function shortVenue(raw) {
  let v = (raw || '').split(' / ')[0].trim();
  v = v.split(/\s+at the\s+/i)[0].trim();
  v = v.replace(/^The\s+/i, '').trim();
  return v;
}
function dayOf(dateStr) { const d = new Date(dateStr + (dateStr.length === 10 ? 'T12:00:00' : '')); return d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' }); }

// --- Editorial-lede show-name italics ------------------------------------------
// Show names in the lede should render in italics. Two inputs, one renderer:
//   • *emphasis* / _emphasis_ markers an editor writes in LEDE_OVERRIDE (these
//     cover short forms the canonical title won't — "Henry VI", "Sinatra"), and
//   • exact canonical titles of this week's shows (so the cron's auto-generated
//     lede — which interpolates full titles verbatim — italicizes with no marker).
// HTML-significant characters never appear in our ledes, so a light-touch regex
// pass is safe and keeps the lede authorable as plain text.
function stripEmphasisMarkers(text) {
  return (text || '').replace(/[*_]([^*_\n]+)[*_]/g, '$1');
}
function italicizeLede(text, titles = []) {
  if (!text) return text;
  // 1) explicit *X* / _X_ markers → <em>X</em>
  let out = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>').replace(/_([^_\n]+)_/g, '<em>$1</em>');
  // 2) exact canonical titles, longest-first so the full title wins over a
  //    pre-colon short form, skipping anything already inside an <em>.
  const sorted = [...new Set(titles)].filter(t => t && t.length >= 4).sort((a, b) => b.length - a.length);
  for (const t of sorted) {
    const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![\\w>])(${esc})(?!\\w)`, 'g');
    out = out.replace(re, (m, p1, off, full) => {
      const before = full.slice(0, off);
      if (before.lastIndexOf('<em>') > before.lastIndexOf('</em>')) return m; // already italic
      return `<em>${p1}</em>`;
    });
  }
  return out;
}

const aggregateScore = createCompositeScoreLoader(
  _testCompositesDir || path.join(repo, 'public/data/shows'),
);
// The reviews behind each published Critic Score, for the Reception facts.
const publishedReviewScores = createReviewScoresLoader(_testCompositesDir || path.join(repo, 'public/data/shows'));
const publishedReviews = createPublishedReviewsLoader(_testCompositesDir || path.join(repo, 'public/data/shows'));


function getImage(show) {
  // The shared email tile image (2:3 poster or its crop), BRO-9344.
  return emailComponents.emailPosterUrl(show);
}

// Badge styling per tier. The local ids (gold/rec/worth/skip/miss) key
// TIER_COLORS and badge-render.mjs; which tier a score lands in comes from
// score-tiers.js, rounded like the site badge.
const NEWSLETTER_TIER_STYLE = {
  'must-see': { id: 'gold', bg: 'linear-gradient(135deg,#DAA520 0%,#FFD700 30%,#FFF0A0 50%,#FFD700 70%,#DAA520 100%)', solid: '#FFD700', text: '#1a1a1a', border: '#C8960E', glow: '0 0 24px rgba(218,165,32,0.55),0 4px 12px rgba(0,0,0,0.3)' },
  recommended: { id: 'rec', bg: '#22c55e', solid: '#22c55e', text: '#fff', glow: '0 2px 8px rgba(34,197,94,0.3)' },
  'worth-seeing': { id: 'worth', bg: '#14b8a6', solid: '#14b8a6', text: '#fff', glow: '0 2px 8px rgba(20,184,166,0.3)' },
  skippable: { id: 'skip', bg: '#d97706', solid: '#d97706', text: '#1a1a1a', glow: '0 2px 8px rgba(217,119,6,0.3)' },
  'stay-away': { id: 'miss', bg: '#ef4444', solid: '#ef4444', text: '#fff', glow: '0 2px 8px rgba(239,68,68,0.3)' },
};
function scoreTier(score, category) {
  if (score == null) return null;
  const tierId = getScoreTierId(Math.round(score), category);
  const style = NEWSLETTER_TIER_STYLE[tierId];
  return { id: style.id, label: SCORE_TIER_LABELS[tierId], ...style };
}
function isGoldTier(score, category) { return scoreTier(score, category)?.id === 'gold'; }

// Badges render as server-generated PNGs (BRO-1392), not styled <div>s —
// Gmail iOS dark mode inverts CSS text color against a bg it can't invert,
// breaking contrast on every score badge. A flat image is immune since Gmail
// can't recolor baked-in pixels. See badge-render.mjs for the rendering path.
// Rendering the image at its own exact `size` sidesteps the old box-sizing
// workarounds entirely — those existed only to compensate for browser box
// model quirks that don't apply to a raster image.
// Both delegate to the shared email kit (email-components.js scoreBadge), so
// the newsletter's badge is the same image every other email sends. The last
// argument is the show (preferred: getTierMarket reads AU regional as Gold 85)
// or a bare category string (BRO-9344 review: two callers passed none, so a
// West End 84 rendered Broadway gold).
const { getTierMarket } = cjsRequire('../lib/market-label.js');
function tierMarketOf(showOrCategory) {
  if (showOrCategory && typeof showOrCategory === 'object') return getTierMarket(showOrCategory);
  return showOrCategory || undefined;
}
function badgeHtml(score, size = 64, showOrCategory) {
  return emailComponents.scoreBadge(score, tierMarketOf(showOrCategory), { size });
}

function smallBadge(score, size = 36, showOrCategory) {
  return emailComponents.scoreBadge(score, tierMarketOf(showOrCategory), { size });
}

function tierLabel(score, category) {
  const t = scoreTier(score, category);
  if (!t) return '';
  return `<div style="font-size:9px;font-weight:600;color:${t.solid};text-transform:uppercase;letter-spacing:0.06em;margin-bottom:6px;">${t.label}</div>`;
}

// Audience grade — secondary, shown as small letter chip
function getAudienceGrade(score) {
  if (score == null) return null;
  if (score >= 90) return { grade: 'A+', label: 'Loving It', color: '#22c55e', textColor: '#fff' };
  if (score >= 88) return { grade: 'A',  label: 'Loving It', color: '#22c55e', textColor: '#fff' };
  if (score >= 83) return { grade: 'A-', label: 'Liking It', color: '#14b8a6', textColor: '#fff' };
  if (score >= 78) return { grade: 'B+', label: 'Liking It', color: '#14b8a6', textColor: '#fff' };
  if (score >= 73) return { grade: 'B',  label: 'Shrugging', color: '#d97706', textColor: '#1a1a1a' };
  if (score >= 68) return { grade: 'B-', label: 'Shrugging', color: '#d97706', textColor: '#1a1a1a' };
  if (score >= 63) return { grade: 'C+', label: 'Disliking', color: '#ef4444', textColor: '#fff' };
  if (score >= 58) return { grade: 'C',  label: 'Disliking', color: '#ef4444', textColor: '#fff' };
  if (score >= 53) return { grade: 'C-', label: 'Disliking', color: '#ef4444', textColor: '#fff' };
  if (score >= 48) return { grade: 'D',  label: 'Loathing',  color: '#ef4444', textColor: '#fff' };
  return { grade: 'F', label: 'Loathing', color: '#ef4444', textColor: '#fff' };
}

// Canonical AudienceChip — mirrors src/components/show-cards/ShowPills.tsx
// Sits BELOW the critic score badge in the score column.
function audienceChip(showId) {
  const buzz = audienceBuzz[showId];
  if (!buzz || buzz.combinedScore == null) return '';
  const totalReviews = cjsRequire('../lib/audience-review-count.js').countVisibleAudienceReviews(buzz.sources, shows.find(s => s.id === showId));
  if (totalReviews < AUDIENCE_GRADE_CONFIG.minReviews) return ''; // shared with the site: src/config/audience-grade.json
  const g = getAudienceGrade(buzz.combinedScore);
  // 12% alpha bg + solid text color, 10px leading-none
  const bg = g.color + '20';
  return `<div style="display:inline-flex;align-items:center;gap:3px;padding:3px 5px;background:${bg};color:${g.color};border-radius:999px;font-size:9px;white-space:nowrap;font-weight:700;line-height:1;margin-top:8px;">
    <span style="opacity:0.6;">Audience:&nbsp;</span><span>${g.grade}</span>
  </div>`;
}

function marketLabel(category) {
  if (category === 'broadway') return 'Bway';
  if (category === 'off-broadway') return 'Off-Bway';
  if (category === 'west-end') return 'West End';
  if (category === 'off-west-end') return 'Off West End';
  return category;
}

// Wrap content in a link to the show page. Inline-block + color:inherit keeps
// the existing typography intact while making the whole title tappable. Used
// across every section that mentions a show.
const SITE = 'https://broadwayscorecard.com';
function showHref(show) { return show && show.slug ? `${SITE}/show/${show.slug}` : SITE; }

// ── Edition (market) ─────────────────────────────────────────────────────────
// NEWSLETTER_EDITION=west-end produces the West End weekly for WE subscribers;
// default 'broadway' is the original US edition. The edition flips PRIMARY (the
// hero markets) and the branding; each section filters on PRIMARY so one
// generator serves both. West End has no grosses feed, so the WE edition drops
// Box Office / Recoupment / Season Standing entirely; opera gets its own section.
// Opera shows (type='opera') are surfaced in their own dedicated Opera
// Openings section and EXCLUDED from every other section. Opera coverage
// follows different conventions: T1-flat weighting (per src/lib/engine.ts
// isOpera path), different audience expectations, narrower critic pool.
// Mixing them into Broadway/Off-Broadway feeds skews subjects and stats.
function isOperaShow(s) { return !!s && s.type === 'opera'; }
function showLink(show, inner) {
  if (!show || !show.slug) return inner;
  return `<a href="${showHref(show)}" style="color:inherit;text-decoration:none">${inner}</a>`;
}

// Per-section "see all" footer. One <tr> with a hairline border-top — much
// tighter than the previous two-row layout (which added a stray &nbsp; line
// that read as a stranded blank between the last show row and the link).
// colspan="9" is intentional over-padding so the link spans the full width
// of 3-col cards (London / Box Office / Tony) and HTML clamps to the real
// column count. NYC sections use brand gold; London uses pink.
function seeAllLink(href, label, opts = {}) {
  const color = opts.color || '#d4a574';
  return `<tr><td colspan="9" style="padding:8px 16px 10px;border-top:1px solid rgba(255,255,255,0.05);">
      <a href="${href}" style="font-size:12px;color:${color};text-decoration:none;font-weight:600;">${label} →</a>
    </td></tr>`;
}

// The SAME slugify() src/lib/data-core.ts re-exports — the outlet/critic
// detail pages (src/lib/data-reviews.ts) derive their slugs from displayName
// via this rule, NOT from the outlet-registry.json key, so any link builder
// here must use it too or it 404s (e.g. registry key "hollywood-reporter" vs
// the actual page slug "the-hollywood-reporter" for displayName "The
// Hollywood Reporter"). Shared, not copied, since S7-T3 added the diacritic
// fold ("José Solís" → jose-solis): a copy here would have kept linking to
// the retired jose-sol-s.
const { slugify } = cjsRequire(path.join(repo, 'scripts/lib/url-slug'));

// Critic + outlet registries — look up the slug for a critic / outlet name so
// we can deep-link to /critics/{slug} and /critics/outlets/{slug}.
let _criticReg, _outletReg;
function loadCriticReg() {
  if (_criticReg) return _criticReg;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(repo, 'data/critic-registry.json'), 'utf8'));
    const byName = new Map();
    // Same bug class as loadOutletReg() below: the live page slug is
    // slugify(displayName) (src/lib/data-reviews.ts), not the registry key.
    // Every critic-registry key happens to already equal slugify(displayName)
    // today, which is why this was never observed 404ing — but nothing
    // enforces that, so derive it the same way the page does rather than
    // relying on the coincidence holding.
    for (const [, c] of Object.entries(raw.critics || {})) {
      if (c.displayName) byName.set(c.displayName.toLowerCase(), slugify(c.displayName));
    }
    _criticReg = byName;
  } catch (err) {
    console.error('[newsletter] critic-registry.json unreadable — all critic links will fall back to plain text:', err.message);
    _criticReg = new Map();
  }
  return _criticReg;
}
function loadOutletReg() {
  if (_outletReg) return _outletReg;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(repo, 'data/outlet-registry.json'), 'utf8'));
    const byName = new Map();
    // Two registry keys ("lighting-and-sound-america" / "lighting-sound-america")
    // both slugify to "lighting-sound-america" — the only known collision as of
    // 2026-09-07. Not a bug in practice: only the first has any reviews (so only
    // it has a real page at that slug), and both displayName variants correctly
    // resolve to it either way. A future collision between two outlets that BOTH
    // have reviews would need real tie-breaking (data-reviews.ts appends
    // -${outletId}); this map doesn't attempt that.
    for (const [, o] of Object.entries(raw.outlets || {})) {
      if (!o.displayName) continue;
      const slug = slugify(o.displayName);
      byName.set(o.displayName.toLowerCase(), slug);
      for (const alias of (o.aliases || [])) byName.set(alias.toLowerCase(), slug);
    }
    _outletReg = byName;
  } catch (err) {
    console.error('[newsletter] outlet-registry.json unreadable — all outlet links will fall back to plain text:', err.message);
    _outletReg = new Map();
  }
  return _outletReg;
}

// Outlet → tier map, also from data/outlet-registry.json. Used by the
// fresh-run gate below (subset scores use the canonical scorer instead).
const DEFAULT_TIER = 3;
let _outletTierMap = null;
function loadOutletTierMap() {
  if (_outletTierMap) return _outletTierMap;
  const m = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(repo, 'data/outlet-registry.json'), 'utf8'));
    for (const [slug, o] of Object.entries(raw.outlets || {})) {
      if (o.tier) m.set(slug, o.tier);
      if (o.displayName) m.set(o.displayName.toLowerCase(), o.tier || DEFAULT_TIER);
      for (const alias of (o.aliases || [])) m.set(alias.toLowerCase(), o.tier || DEFAULT_TIER);
    }
  } catch {}
  _outletTierMap = m;
  return m;
}

// BRO-3822 — a show whose ONLY major-outlet coverage predates the run being
// announced must not be presented as newly opened. Only bites on shows that
// declare `priorRuns` (which is what lets a previous engagement's reviews
// count toward the score in the first place); everything else passes
// untouched. See fresh-run-reviews.mjs for the incident and the owner
// decision behind the T1/T2 rule.
let _reviewsByShow = null;
function reviewsForShow(showId) {
  if (!_reviewsByShow) {
    _reviewsByShow = new Map();
    for (const r of reviews) {
      if (!r || !r.showId) continue;
      let bucket = _reviewsByShow.get(r.showId);
      if (!bucket) { bucket = []; _reviewsByShow.set(r.showId, bucket); }
      bucket.push(r);
    }
  }
  return _reviewsByShow.get(showId) || [];
}

function hasFreshRunCoverage(show) {
  if (!show || !show.id) return true;
  if (waivesFreshRunGate(_editorialOverrides, show.id)) return true; // owner decision, editorial-overrides.json
  const tiers = loadOutletTierMap();
  // An unreadable/empty outlet-registry.json makes loadOutletTierMap() return
  // an empty Map (its parse is wrapped in a bare `catch {}`), which would make
  // EVERY outlet resolve to DEFAULT_TIER=3 — no review could ever be T1/T2 and
  // the gate would silently drop every returning production from the
  // newsletter. Fail open on a missing registry: this gate is an editorial
  // nicety, not a correctness guarantee, and must never be the reason a real
  // opening disappears (adversarial review, 2026-09-20).
  if (tiers.size === 0) return true;
  const tierOf = (outletId) => tiers.get(outletId) || DEFAULT_TIER;
  return hasFreshRunReview(show, reviewsForShow(show.id), tierOf);
}

// Critic Score of a review subset (biggest mover before/after, outlier peer
// average), from the canonical scorer (scripts/lib/compute-critic-score.js):
// critic dedup, outlet share, designation floors, region tiers. A hand-rolled
// tier mean here was compared against the canonical composite, so part of a
// "moved N points" delta was the method gap, not movement (BRO-4313).
const { computeCriticScore: canonicalCriticScore } = cjsRequire('../lib/compute-critic-score');
let _outletRegistryRaw = null;
function tierWeightedAverage(reviewList) {
  if (!reviewList || reviewList.length === 0) return null;
  if (!_outletRegistryRaw) {
    try { _outletRegistryRaw = JSON.parse(fs.readFileSync(path.join(repo, 'data/outlet-registry.json'), 'utf8')).outlets || {}; }
    catch { _outletRegistryRaw = {}; }
  }
  const show = shows.find(s => s.id === reviewList[0].showId) || {};
  const result = canonicalCriticScore(reviewList, _outletRegistryRaw, show.category, show.type);
  return result ? result.s : null;
}
function criticLink(name, inner) {
  if (!name || name === 'Unknown') return inner;
  const slug = loadCriticReg().get(name.toLowerCase());
  if (!slug) return inner;
  return `<a href="${SITE}/critics/${slug}" style="color:inherit;text-decoration:none">${inner}</a>`;
}
function outletLink(name, inner) {
  if (!name) return inner;
  const slug = loadOutletReg().get(name.toLowerCase());
  if (!slug) return inner;
  return `<a href="${SITE}/critics/outlets/${slug}" style="color:inherit;text-decoration:none">${inner}</a>`;
}
// The site's /cast/<slug> pages use url-slug.js slugify (folds accents:
// "José" -> jose); an unfolded copy here linked accented names to 404s.
const { slugify: castSlugify, foldDiacritics } = cjsRequire('../lib/url-slug.js');
// Colliding names get '-2', '-3' on the site (BRO-5165); replay that over the
// cast manifest (built from data/cast when absent) and skip an ambiguous name.
let _castResolver;
function castResolver() {
  if (_castResolver) return _castResolver;
  const { buildCastLinkResolver } = cjsRequire('../lib/cast-link-slugs.js');
  const manifestPath = path.join(repo, 'data/cast-manifest.json');
  let entries = [];
  try {
    if (!fs.existsSync(manifestPath)) cjsRequire('child_process').execFileSync(process.execPath, [path.join(repo, 'scripts/build-cast-manifest.js')], { stdio: 'ignore', timeout: 120000 });
    entries = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).entries || [];
  } catch (e) { console.warn(`[newsletter] cast manifest unavailable (${e.message}); /cast links use plain slugs`); }
  if (!entries.length) console.warn('[newsletter] cast manifest empty; /cast links use plain slugs');
  _castResolver = entries.length ? buildCastLinkResolver(entries, shows) : { slugFor: (n) => castSlugify(n) };
  return _castResolver;
}
function castLink(name, inner) {
  if (!name) return inner;
  const slug = castResolver().slugFor(name);
  if (!slug) return inner;
  return `<a href="${SITE}/cast/${slug}" style="color:inherit;text-decoration:none">${inner}</a>`;
}

// Canonical market tag pill — matches the closings/announced-closings style.
// Use this everywhere a category label is rendered next to a title, instead of
// the older uppercase-gray text. Two palettes: gold for NYC, pink for London.
function marketPill(category) {
  const isLondon = category === 'west-end' || category === 'off-west-end';
  const color = isLondon ? '#f472b6' : '#d4a574';
  const bg = isLondon ? 'rgba(244,114,182,0.12)' : 'rgba(212,165,116,0.12)';
  const label = (category === 'broadway' ? 'BWAY'
    : category === 'off-broadway' ? 'OFF-BWAY'
    : category === 'west-end' ? 'WEST END'
    : category === 'off-west-end' ? 'OFF WEST END'
    : (marketLabel(category) || '').toUpperCase());
  // nowrap: "OFF WEST END" wrapped to three lines in a ~90px info column on a
  // small iPhone (owner, 2026-11-15). The pill is allowed to sit on its own line.
  return `<span class="mp" style="background:${bg};color:${color};white-space:nowrap">${label}</span>`;
}

function pill(label, color = '#c084fc', bg = 'rgba(168,85,247,0.15)') {
  return `<span class="gp" style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;letter-spacing:.05em;line-height:1.5;vertical-align:middle;white-space:nowrap;background:${bg};color:${color}">${label}</span>`;
}

// Neutral tile for a show with no picture (the owner bans the theater masks
// emoji, BRO-9282). data-no-image names the show so pre-send-check can list
// every blank tile as a work item (BRO-9285: the Sunday review missed the
// Dickens row because only featured openings were checked for images).
function noImageTile(show, size) {
  // Same "Image coming soon" box as every other email (BRO-9344).
  return emailComponents.noImageBox({ width: size, height: size, name: (show && show.title) || '(untitled show)' });
}

// Show tiles (BRO-9344): every image of a show in the email is the shared
// 2:3 poster tile (email-components posterImg). The old square thumb() drew
// the thumbnail field cropped by CSS, which Gmail ignores, so the ~60% of
// thumbnails that are portrait were squashed into squares, next to true
// square crops. `size` is the old square's side; the tile keeps that row
// height budget (width 3/4 of it, height 1.5x the width).
function thumb(show, size = 64, { ring = null } = {}) {
  if (!show || !emailComponents.emailPosterUrl(show)) return noImageTile(show, size);
  const href = show.slug ? `${SITE}/show/${show.slug}` : null;
  return emailComponents.posterImg(show, { width: Math.round(size * 0.75), href, ring });
}

// Poster tile for opening cards (2:3), same shared tile at the card's width.
function posterOrThumb(show, posterW = 80) {
  if (!show || !emailComponents.emailPosterUrl(show)) return noImageTile(show, posterW);
  const href = show.slug ? `${SITE}/show/${show.slug}` : null;
  return emailComponents.posterImg(show, { width: posterW, href });
}

// Compute a show's rank by critic score among open shows in the same market.
// Returns { position, total } or null when not scoreable / market too small.
function openMarketRank(show) {
  if (!show || !show.category) return null;
  const peers = shows.filter(s =>
    s.category === show.category
    && s.status === 'open'
  );
  if (peers.length < 5) return null;
  const scored = peers.map(s => {
    const a = aggregateScore(s.id);
    return { id: s.id, score: a && a.count >= minReviews(s) ? a.avg : null };
  }).filter(x => x.score != null);
  // Competition ranking (1,1,3) per memory feedback_competition_rank_for_leaderboards
  scored.sort((a, b) => b.score - a.score);
  const idx = scored.findIndex(x => x.id === show.id);
  if (idx === -1) return null;
  // Find position handling ties
  let position = idx + 1;
  for (let i = 0; i < idx; i++) {
    if (scored[i].score === scored[idx].score) { position = i + 1; break; }
  }
  return { position, total: peers.length };
}

// Critics' Take lookup — data/critic-consensus.json (core-data checkout in CI;
// generated by generate-critic-consensus.js). Returns the 1-2 sentence
// synthesized consensus for a show, or null when absent/unreadable.
let _consensus;
function criticsTake(showId) {
  if (_consensus === undefined) {
    try { _consensus = JSON.parse(fs.readFileSync(path.join(repo, 'data/critic-consensus.json'), 'utf8')).shows || {}; }
    catch { _consensus = {}; }
  }
  const t = _consensus[showId] && toPlainProse(_consensus[showId].text);
  return t && t.trim() ? t.trim() : null;
}

// The site consensus texts run ~130-280 chars (a full 1-2 sentence take) — too
// long for an email card (user, 2026-07-11). Clamp to a tight ~2-line teaser:
// prefer cutting at the FIRST clause boundary (comma / semicolon / em dash) so
// the teaser is a complete thought, else fall back to a word boundary. The card
// links to the show page for the rest.
function clampTake(text, max = 70) {
  if (!text || text.length <= 95) return text;
  const window = text.slice(0, max + 1);
  let cut = -1;
  for (const b of [', ', '; ', ' — ', '—']) { const idx = window.lastIndexOf(b); if (idx > cut) cut = idx; }
  if (cut >= 45) return text.slice(0, cut).replace(/[\s,;:—-]+$/, '') + '…';
  const space = window.lastIndexOf(' ');
  return text.slice(0, space > 0 ? space : max).replace(/[\s,;:.—-]+$/, '') + '…';
}

// Venue text for a row whose title another running show in the same market shares
// (2026-12-27: two different "Cinderella" rows, 75 and 70, looked like one show
// with two scores). '' for every other show, so normal rows are unchanged.
function sameTitleVenue(show) {
  return escapeHtmlText(venueIfTitleShared(show, shows));
}

// Closing date for a newly opened show, '' when unknown (owner Dec 25, BRO-9928).
// Judged on the send day (week end), not on when the script runs. A tour's end
// date is not a closing, so tours never carry it.
function openingClosingLine(show) {
  if (show.category === 'tour') return '';
  // A run that ended on the week's last day is over by the time anyone reads this.
  const day = show.status === 'closed' ? _daysBefore(-7) : weekEndStr;
  return closingLine(show, [], new Date(`${day}T17:00:00Z`), { dropNearbyYear: true });
}

// SHOW ROW — uses POSTER image (2:3) on left for vertical fill; audience chip lives in score column under the critic badge
function showRow(show, opts = {}) {
  // A run back at the same theatre within a year is a return, in every section (Degenerates, 2026-12-28).
  if (!opts.isReopening && isReturnRun(show)) opts = { ...opts, isReopening: true };
  const a = aggregateScore(show.id);
  const eligible = a && a.count >= minReviews(show);
  const score = eligible ? a.avg : null;
  const rank = score != null ? openMarketRank(show) : null;
  // opts.showMarket: render the market pill (e.g. WEST END / OFF WEST END) inline.
  // Off by default — a single-market section's heading already names the market, so
  // the pill would be redundant. Enabled only where one section mixes markets (London
  // Openings carries both west-end and off-west-end, and the gold cards must be
  // distinguishable from the off-west-end ones).
  const marketTag = opts.showMarket ? marketPill(show.category) : '';
  const formatPill = show.type ? pill(resolveShowFormatForShow(show).label, resolveShowFormatForShow(show).emailColor, 'rgba(168,85,247,0.15)') : '';
  const revivalPill = show.isRevival ? pill('REVIVAL', '#d4a574', 'rgba(212,165,116,0.15)') : '';
  const reopenPill = opts.isReopening ? pill('REOPENED', '#a78bfa', 'rgba(167,139,250,0.18)') : '';
  const venue = shortVenue(show.venue);
  // Date label flips for reopenings: "Reopened <day> <date>" instead of
  // "Opened…". reopeningDate is used when present, falls back to openingDate.
  const eventDate = opts.isReopening && show.reopeningDate ? show.reopeningDate : show.openingDate;
  const eventVerb = opts.isReopening ? 'Reopened' : 'Opened';
  // opts.metaDate / opts.metaVenue replace the two meta lines (tours: launch
  // date + the city playing now, BRO-4757). '' hides a line.
  const metaDate = opts.metaDate ?? `${eventVerb} ${dayOf(eventDate)} ${fmt(eventDate)}`;
  const metaVenue = opts.metaVenue ?? venue;
  // Every opening card carries the closing date when known (owner Dec 25, BRO-9928).
  const closing = openingClosingLine(show);
  const audChip = audienceChip(show.id);
  // BRO-9681: a show back for a new wave of reviews says why it is here again.
  const fresh = _freshReturns.get(show.id);
  // Only on an opening card (markOpening runs before the rows render), never a closing or casting row.
  const freshNote = fresh && fresh.oldCount > 0 && !inWeek(show.openingDate) && _openingShowRefs.some(r => r.id === show.id) ? freshReturnNote(fresh) : '';
  const scoreCol = score != null
    ? `<td valign="middle" width="${SCORE_COL_W}" style="padding:12px 10px 12px 0;text-align:center;">
        ${tierLabel(score, getTierMarket(show))}
        ${badgeHtml(score, SCORE_BADGE, show)}
        <div style="font-size:10px;color:#9ca3af;margin-top:6px;">${a.count} reviews</div>
        ${audChip}
      </td>`
    : `<td valign="middle" width="${SCORE_COL_W}" style="padding:12px 10px 12px 0;text-align:center;">
        <div style="font-size:9px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:6px;">Pending</div>
        ${badgeHtml(null, SCORE_BADGE)}
        <div style="font-size:10px;color:#9ca3af;margin-top:6px;">${a ? a.count + ' rev' : '0 reviews'}</div>
        ${audChip}
      </td>`;
  const take = (opts.noConsensus || score == null) ? null : clampTake(criticsTake(show.id));
  const takeHtml = criticsTakeHtml(take, show.slug ? showHref(show) : null);
  return showCardHtml({
    posterHtml: posterOrThumb({ ...show, title: cardTitle(show) }, POSTER_W, POSTER_H),
    infoHtml: `
        <div style="font-size:${cardTitleFontSize(cardTitle(show))}px;font-weight:700;color:#fff;line-height:1.25;">${showLink(show, cardTitle(show))}</div>
        <div style="margin-top:5px;line-height:1.75;">${pillRow(marketTag, formatPill, revivalPill, reopenPill)}</div>
        <div style="font-size:13px;color:#9ca3af;margin-top:4px;line-height:1.25;">${metaDate}</div>
        <div style="font-size:${cardVenueFontSize(metaVenue)}px;color:#9ca3af;margin-top:1px;line-height:1.25;">${metaVenue}</div>${closing ? `
        <div style="font-size:13px;font-weight:600;color:${CLOSING_COLOR};margin-top:1px;line-height:1.25;">${closingLineHtml(closing)}</div>` : ''}${freshNote ? `
        <div style="font-size:12px;color:#b8956a;margin-top:4px;line-height:1.35;">${escapeHtmlText(freshNote)}</div>` : ''}`,
    scoreColHtml: scoreCol,
    takeHtml,
  });
}

// "4 of 7 reviews new this week, incl. The New York Times" (short, so it fits two lines on a phone).
function freshReturnNote(f) {
  const total = f.newCount + f.oldCount;
  const when = f.coveredEnd === _daysBefore(1) ? 'new this week' : `new since ${fmt(f.coveredEnd)}`;
  const t1 = f.tier1Outlets.length ? `, incl. ${f.tier1Outlets[0]}` : '';
  return `${f.newCount} of ${total} reviews ${when}${t1}`;
}
function escapeHtmlText(t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function sectionHeading(title, countNote, opts = {}) {
  // opts.href makes the heading title a link (e.g. Box Office heading → /box-office).
  const titleHtml = opts.href
    ? `<a href="${opts.href}" style="color:#fff;text-decoration:none;">${title}</a>`
    : title;
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
    <td${title.length <= 22 ? ' style="white-space:nowrap;padding-right:10px;"' : ''}><h2 class="showttl">${titleHtml}</h2></td>
    ${countNote ? `<td align="right"><span style="font-size:13px;color:#9ca3af;font-weight:400;">${countNote}</span></td>` : ''}
  </tr></table>`;
}

function sectionWrap(headingHtml, bodyHtml) {
  return `<tr><td style="padding:24px 4px 12px;">${headingHtml}</td></tr><tr><td style="padding:0 4px 4px;">${bodyHtml}</td></tr>`;
}


// "Opening event" helper — a show qualifies for an Openings section if its
// openingDate OR its reopeningDate falls within the week window. Returns
// `{ show, isReopening }` so downstream rendering + newsworthiness scoring
// can use the right verbiage ("Opens on Broadway" vs "Reopens on Broadway").
// reopeningDate is a manual data-repo field; populated when a show closes
// and returns mid-season (e.g. Can I Be Frank, off-Broadway, May 2026).
// Per-show classification (reopeningDate takes precedence when both dates
// fall in the same week — see scripts/lib/opening-events-for-week.js,
// BRO-2594) lives in that colocated lib so it stays unit-testable.
function openingEventsForWeek(category, { lateWeekend = false } = {}) {
  const out = [];
  for (const s of shows) {
    if (s.category !== category) continue;
    if (isOperaShow(s)) continue;
    // lateWeekend (BRO-9681): also last Sat/Sun openings the prior email never
    // covered, so a Sunday-night Broadway opening still gets its card.
    const inWindow = lateWeekend ? (d) => isWeekNewsOpening(d, weekStartStr, weekEndStr, _openingCoveredRaw(s)) : inWeek;
    const event = classifyOpeningEvent(s, inWindow);
    if (event) out.push({ show: s, isReopening: event.isReopening });
  }
  return out;
}

// SECTION: BW openings (includes reopenings — see openingEventsForWeek)
// Card order must match the subject/lede's newsworthiness pick — the same
// class of bug fixed for WE (see londonSection()'s ledeStory float and
// scripts/lib/opening-story-order.js's header comment: BRO-177, a gold-tier
// BW opening rendered second because this section had no sort at all and
// simply mirrored shows.json insertion order).
function broadwayOpenings() {
  // Only feature shows we actually have reviews for (never name a no-review show).
  const events = openingEventsForWeek('broadway', { lateWeekend: true })
    .filter(e => notFeatured(e.show.id) && !excludedShowIds.has(e.show.id))
    .filter(e => { const a = aggregateScore(e.show.id); return a && a.count >= minReviews(e.show); })
    // Same fresh-run gate as the three London/OB opening sections (BRO-3822).
    // Missed on the first pass, which left the BROADWAY edition's own
    // headline section — the one most readers see — announcing a returning
    // production on prior-run reviews (adversarial review, 2026-09-20).
    .filter(e => hasFreshRunCoverage(e.show));
  if (!events.length) return { html: null, list: [], reopeningIds: new Set() };
  events.sort((a, b) => compareOpeningStories(aggregateScore(a.show.id), aggregateScore(b.show.id)));
  const reopeningIds = new Set(events.filter(e => e.isReopening).map(e => e.show.id));
  const list = events.map(e => e.show);
  markFeatured(...list.map(s => s.id));
  markOpening('broadway-openings', list);
  const hasOpen = events.some(e => !e.isReopening);
  const hasReopen = events.some(e => e.isReopening);
  const title = hasOpen && hasReopen ? 'Opened on Broadway'
    : hasReopen && !hasOpen ? 'Reopened on Broadway'
    : 'Opened on Broadway';
  return { html: sectionWrap(sectionHeading(title), list.map(s => showRow(s, { isReopening: reopeningIds.has(s.id) })).join('')), list, reopeningIds };
}

// SECTION: OB openings — only show scored, mention count of pending.
// Empty-shelf guard (2026-05-24): if there are NO scored shows to render, the
// section is dropped entirely. Previously it surfaced a heading + "+N needs
// more reviews" with an empty body — visually broken and uninformative. The
// pending count gets promoted to the heading subtitle only when there's at
// least one show to render alongside it.
function offBroadwayOpenings() {
  // Grace window: include OB shows that opened in the last 14 days, not just the
  // strict in-week opening — this catches shows that were added to our DB late.
  // Opera is excluded (it has its own section); only shows with reviews qualify;
  // the most-reviewed show leads as the featured opening.
  const cutoffDate = new Date(weekStartStr + 'T12:00:00'); cutoffDate.setDate(cutoffDate.getDate() - 14);
  const cutoff = cutoffDate.toISOString().slice(0, 10);
  const withScore = shows
    // A run that opened AND closed this week still opened this week (owner,
    // 2026-12-29: Tim and Scrooge, Dec 21 to 27, led the draft until its status
    // flipped to closed). Only a catch-up must still be running.
    .filter(s => s.category === 'off-broadway' && (s.status === 'open' || (s.status === 'closed' && isWeekNews(s))) && !isOperaShow(s)
      && s.openingDate && s.openingDate >= cutoff && s.openingDate <= weekEndStr
      // openingAlreadyCovered() (grace-window.mjs) suppresses a re-surface within the grace window — but
      // never a show whose openingDate falls IN THIS WEEK: that event could not
      // possibly have been legitimately covered by an earlier issue. Without
      // this bypass a stale/incorrect state.json entry (e.g. an openingDate
      // correction after the fact, or any other cause of bad history) can
      // permanently block a show's real opening feature forever — exactly what
      // happened to The Real Ivanov (owner-reported 2026-08-30): a "featured"
      // entry from 2026-08-10, three weeks before its actual 2026-08-25 press
      // night, suppressed it from ever getting an "Opened Off-Broadway" card.
      && notFeatured(s.id) && (inWeek(s.openingDate) || !openingAlreadyCovered(s))
      && !excludedShowIds.has(s.id))
    .map(s => ({ s, agg: aggregateScore(s.id) }))
    .filter(x => x.agg && x.agg.count >= minReviews('off-broadway') && hasFreshRunCoverage(x.s))
    // This week's openings before grace-window catch-ups (same rule as London),
    // then most-reviewed first, then score — the same lead rule as Broadway and
    // London (owner decision 2026-10-04, BRO-3921; see opening-story-order.js).
    .sort((a, b) => (Number(isWeekNews(b.s)) - Number(isWeekNews(a.s))) || compareOpeningStories(a.agg, b.agg));
  // Editorial lead override: NEWSLETTER_OB_LEAD=<showId> floats one opening to
  // the top of this section regardless of score (e.g. a marquee revival the
  // editor wants leading even if a higher-scored show also opened). Off by
  // default — the scheduled cron sets nothing, so ordering stays most-reviewed-first.
  const obLead = (process.env.NEWSLETTER_OB_LEAD || '').trim();
  if (obLead) {
    const i = withScore.findIndex(x => x.s.id === obLead);
    if (i > 0) withScore.unshift(withScore.splice(i, 1)[0]);
  }
  if (!withScore.length) return { html: null, list: [] };
  const list = withScore.slice(0, 8).map(x => x.s); // cap the recent-openings list
  markFeatured(...list.map(s => s.id));
  markOpening('offbroadway-openings', list);
  const body = list.map(s => showRow(s, {})).join('');
  return { html: sectionWrap(sectionHeading(list.every(isReturnRun) ? 'Reopened Off-Broadway' : 'Opened Off-Broadway'), body), list };
}

// SECTION: Out of Town — a US regional/pre-Broadway-tryout show (category
// 'regional', e.g. A.R.T., Goodman, La Jolla Playhouse) that got its first
// review(s) THIS week. Regional shows are discovered and reviewed on their
// own schedule, independent of the newsletter's weekly cadence — a tryout may
// have opened weeks or months earlier and only get pulled into our pipeline
// (and scored) once its reviews are collected. Unlike broadwayOpenings()/
// offBroadwayOpenings(), which gate on openingDate falling in-week, this
// section gates on the show's EARLIEST scored review publishing in-week (and
// none earlier) — that's the week it actually became newsworthy to readers,
// and it fires exactly once per show (never repeats once older reviews exist).
// US-only: isUkRegionalVenue() routes UK regional houses (RSC, Chichester) to
// their own market vocabulary, not the Broadway "out of town" idiom, and the
// West End edition has no out-of-town section of its own.
function outOfTownOpenings() {
  if (IS_WE) return { html: null, list: [] };
  const withScore = shows
    .filter(s => s.category === 'regional' && !isOperaShow(s) && getRegionalCountry(s.venue) === 'US'
      && notFeatured(s.id) && !excludedShowIds.has(s.id))
    .map(s => {
      const scored = reviews.filter(r => r.showId === s.id && r.assignedScore != null && r.publishDate);
      const earliest = scored.reduce((min, r) => (min == null || r.publishDate < min ? r.publishDate : min), null);
      return { s, earliest, agg: aggregateScore(s.id) };
    })
    .filter(({ earliest, agg, s }) => earliest && inWeek(earliest) && agg && agg.count >= minReviews('off-broadway') && hasFreshRunCoverage(s))
    .sort((a, b) => ((b.agg.raw ?? b.agg.avg) - (a.agg.raw ?? a.agg.avg)));
  if (!withScore.length) return { html: null, list: [] };
  const list = withScore.slice(0, BEYOND_NYC_MAX).map(x => x.s);
  markFeatured(...list.map(s => s.id));
  markOpening('out-of-town-openings', list);
  const extra = withScore.length - list.length;
  const seeAllCard = extra > 0
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" style="background:#1a1a24;border-radius:16px;border:1px solid rgba(212,165,116,0.18);">${seeAllLink(`${SITE}/browse/pre-broadway-out-of-town-shows`, `See ${extra} more out-of-town opening${extra === 1 ? '' : 's'}`)}</table>`
    : '';
  const body = list.map(s => showRow(s, {})).join('') + seeAllCard;
  return { html: sectionWrap(sectionHeading('Out of Town', 'pre-Broadway tryouts & regional premieres'), body), list };
}

// SECTION: Newly Scored Tours — national tours whose Critic Score went public
// this week (owner 2026-10-05, BRO-4757). The stamp is the first build that
// published the score (see scripts/lib/newsletter-tours.js), so a tour is
// featured once, the week it earns its score. NYC edition only: the tours
// are North American. Best score first, capped at 6 like Out of Town.
function newTourScoresSection() {
  if (IS_WE) return null;
  let stamps = {};
  let schedules = {};
  try { stamps = JSON.parse(fs.readFileSync(path.join(repo, 'data/audit/score-public-since.json'), 'utf8')); } catch { return null; }
  try { schedules = JSON.parse(fs.readFileSync(path.join(repo, 'data/tour-schedules.json'), 'utf8')).tours || {}; } catch {}
  const withScore = pickNewlyScoredTours(shows, stamps, weekStartStr, weekEndStr, { reviews, excludeIds: lastFeaturedIds })
    .filter(s => notFeatured(s.id))
    // markOpening below makes a missing image a hard pre-send failure. An
    // opening is worth holding the send for; a tour row is not, so skip it.
    .filter(s => getImage(s))
    // The score must still be public today: the stamp never clears, so a tour
    // whose score dropped back under the minimum (a review flagged later,
    // e.g. death-becomes-her-tour-2026) must not print a stale score.
    .map(s => ({ s, agg: aggregateScore(s.id) }))
    .filter(x => x.agg)
    .sort((a, b) => ((b.agg.raw ?? b.agg.avg) - (a.agg.raw ?? a.agg.avg)) || a.s.title.localeCompare(b.s.title));
  if (!withScore.length) return null;
  const list = withScore.slice(0, BEYOND_NYC_MAX).map(x => x.s);
  markFeatured(...list.map(s => s.id));
  // Feeds pre-send-check's image and coverage gates, like the openings sections.
  markOpening('new-tour-scores', list);
  // Year only when the launch is not this year (a Phantom tour from Nov 2025).
  const launched = (d) => `Tour launched ${fmt(d)}${d.slice(0, 4) !== weekEndStr.slice(0, 4) ? `, ${d.slice(0, 4)}` : ''}`;
  const body = list.map(s => showRow(s, {
    metaDate: s.openingDate ? launched(s.openingDate) : '',
    metaVenue: tourWhereLine(schedules[s.id]?.stops, weekEndStr) || '',
  })).join('');
  const seeAll = seeAllLink(`${SITE}/browse/broadway-national-tours`, 'See every national tour');
  const seeAllCard = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" style="background:#1a1a24;border-radius:16px;border:1px solid rgba(212,165,116,0.18);">${seeAll}</table>`;
  return sectionWrap(sectionHeading('Newly Scored Tours', 'national tours'), body + seeAllCard);
}

// Tracks whether the most recent Coming Up render included a Broadway show.
// Set as a side-effect of upcomingOpeningsSection() so the assembly block
// can decide where to place the card (top vs bottom) without re-running the
// full filter. Reset each render via createSectionRunner.
let _upcomingHasBroadway = false;
// Lede-context captures — set as side-effects of their sections so the
// expanded-lede composer can reference box office / coming-up / closings
// without recomputing. Null when the section didn't render.
let _boxOfficeLede = null;
let _upcomingLede = null;
let _closingLede = null;

// SECTION: Coming Up — forward-looking openings + starting previews.
// Looks 14 days ahead for openingDate, 7 days ahead for previewsStartDate.
// Distinct from the "Opened" sections which look BACKWARD at the past week.
// Surfaces in a single compact card for both BW + OB; opera excluded (lives
// in its own Opera section); West End covered by the dedicated London card.
function upcomingOpeningsSection() {
  const today = weekEndStr; // anchor on the week's last day
  const horizon14 = (() => { const d = new Date(today + 'T12:00:00'); d.setDate(d.getDate() + 14); return d.toISOString().slice(0, 10); })();
  const horizon7 = (() => { const d = new Date(today + 'T12:00:00'); d.setDate(d.getDate() + 7); return d.toISOString().slice(0, 10); })();
  const items = [];
  for (const s of shows) {
    if (!isPrimaryMarket(s)) continue;
    if (isOperaShow(s)) continue;
    // Dance/concert one-offs (type 'special', e.g. City Center programs) read
    // as non-theater in a theater digest — user call 2026-07-11. A Broadway
    // special (Blue Man Group at the Lunt-Fontanne) IS a Broadway opening, and the
    // owner wants every Broadway opening of the week listed (2026-11-15).
    if (s.type === 'special' && s.category !== 'broadway') continue;
    const opensSoon = s.openingDate && s.openingDate > today && s.openingDate <= horizon14;
    const previewsSoon = s.previewsStartDate && s.previewsStartDate > today && s.previewsStartDate <= horizon7
      && (!s.openingDate || s.openingDate > today);
    if (!opensSoon && !previewsSoon) continue;
    // Sort key: nearest event date. Opening takes precedence over previews if
    // both fall in their respective windows — the audience cares more about
    // "opens Monday" than "previews started Tuesday".
    const eventDate = opensSoon ? s.openingDate : s.previewsStartDate;
    const eventLabel = opensSoon ? 'Opens' : 'Previews start';
    items.push({ show: s, eventDate, eventLabel, isPreview: !opensSoon });
  }
  if (!items.length) return null;
  // Every Broadway opening of the coming week is always listed (owner rule
  // 2026-11-15); the rest of the card fills to 4 with the nearest rows.
  const top = selectComingUp(items, { weekEndStr, cap: 4 });
  _upcomingLede = { title: top[0].show.title, id: top[0].show.id, slug: top[0].show.slug, eventLabel: top[0].eventLabel, eventDate: top[0].eventDate, count: items.length };
  const remaining = items.length - top.length;
  // Placement signal: when Coming Up has a Broadway entry it earns a slot near
  // the top of the email (just after the openings cards). An OB-only slate is
  // less prominent news, so the assembly block drops it toward the bottom.
  _upcomingHasBroadway = top.some(it => it.show.category === 'broadway');
  const rows = top.map((it, i, arr) => {
    const isLast = i === arr.length - 1;
    const s = it.show;
    const formatPill = s.type ? pill(resolveShowFormatForShow(s).label, resolveShowFormatForShow(s).emailColor, 'rgba(168,85,247,0.15)') : '';
    const revivalPill = s.isRevival ? pill('REVIVAL', '#d4a574', 'rgba(212,165,116,0.15)') : '';
    const venue = shortVenue(s.venue);
    return `<tr>
      <td valign="middle" width="72" style="padding:${i===0?'14':'10'}px 0 ${isLast?'14':'10'}px 16px;">${thumb(s, 56)}</td>
      <td valign="middle" style="padding:${i===0?'14':'10'}px 8px ${isLast?'14':'10'}px 12px;">
        <div style="font-size:16px;font-weight:700;color:#fff;line-height:1.25;">${showLink(s, s.title)} ${pillRow(marketPill(s.category), formatPill, revivalPill)}</div>
        <div style="font-size:13px;color:#9ca3af;margin-top:6px;line-height:1.4;">
          ${it.eventLabel} ${dayOf(it.eventDate)} ${fmt(it.eventDate)}${venue ? ` · ${venue}` : ''}
        </div>
      </td>
    </tr>${!isLast ? '<tr><td colspan="2" style="padding:0 16px;"><div style="border-top:1px solid rgba(255,255,255,0.05);"></div></td></tr>' : ''}`;
  }).join('');
  // Link where the reader is actually going: one browse page per market in the
  // slate (scripts/lib/newsletter-upcoming-links.js). A single-market slate
  // gets one "See N more" link; a mixed slate gets a link per market.
  const _links = upcomingLinks(top.map(it => it.show.category), SITE);
  const seeAllRow = _links.length > 1
    ? `<tr><td colspan="9" style="padding:8px 16px 10px;border-top:1px solid rgba(255,255,255,0.05);">
        ${_links.map(l => `<a href="${l.href}" style="font-size:12px;color:#d4a574;text-decoration:none;font-weight:600;">${l.label} →</a>`).join('<span style="color:#4b5563;padding:0 6px;">·</span>')}
      </td></tr>`
    : _links.length === 1
      ? seeAllLink(_links[0].href, remaining > 0 ? `See ${remaining} more upcoming` : 'See all upcoming openings')
      : '';
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">${rows}
    ${seeAllRow}
  </table>`;
  return sectionWrap(sectionHeading('Coming Up', 'next 14 days'), body);
}

// SECTION: Biggest Mover — show whose critic score moved most this week from NEW reviews
// Single source of truth for "which shows are critic-mover-worthy this week."
// Used by BOTH biggestMoverSection (renders the cards) AND the newsworthiness
// scorer (decides what goes in the subject). They MUST agree — otherwise the
// subject can advertise a show that no card surfaces (Can I Be Frank case).
// Memoized so neither caller pays for the recomputation.
let _topMoversCache = null;
function findRenderableCriticMovers() {
  if (_topMoversCache) return _topMoversCache;
  const movers = {};
  reviews.forEach(r => {
    if (r.assignedScore == null) return;
    if (!inWeekDateOnly(r.publishDate)) return;
    (movers[r.showId] ||= { thisWeek: [], before: [] }).thisWeek.push(r);
  });
  Object.keys(movers).forEach(id => {
    reviews.forEach(r => {
      if (r.showId !== id || r.assignedScore == null) return;
      if ((r.publishDate || '').slice(0, 10) < weekStartStr) movers[id].before.push(r);
    });
  });
  const candidates = [];
  for (const [id, x] of Object.entries(movers)) {
    if (x.before.length < 4) continue;
    if (x.thisWeek.length < 1) continue;
    const beforeAvg = tierWeightedAverage(x.before);
    const composite = aggregateScore(id);
    if (beforeAvg == null || !composite) continue;
    const allAvg = composite.raw;
    const delta = allAvg - beforeAvg;
    if (Math.abs(delta) < 1) continue;
    const show = shows.find(s => s.id === id);
    if (!show) continue;
    // Suppress: prior mover (lastMoverIds), already claimed by a higher section
    // this issue (notFeatured), OR shown in a recent issue (lastFeaturedIds).
    // The last guard stops a show we featured as an opening last week (Jerome)
    // from re-surfacing this week as a "mover" on one trickle-in review.
    if (lastMoverIds.has(id) || lastFeaturedIds.has(id) || !notFeatured(id)) continue;
    if (!isPrimaryMarket(show)) continue;
    if (isOperaShow(show)) continue;
    // A show that already CLOSED before this week isn't a "mover" in any
    // meaningful sense — late-trickling reviews/audience entries on a finished
    // run aren't current discourse (TRU, closed 2026-05-10, surfaced on a +142
    // audience-review backfill). Shows closing within/after this week stay
    // eligible (reviews often land as a run ends).
    if (show.closingDate && show.closingDate < weekStartStr) continue;
    // Don't double-surface a show that's already in an Openings section.
    // Opens-this-week is the long-standing gate; reopens-this-week was missed,
    // so reopening shows (e.g. Can I Be Frank with reopeningDate=2026-05-21)
    // were appearing in BOTH OB Openings AND Biggest Movers. User-flagged
    // 2026-05-24. Both gates use the same week window helper.
    if (inWeek(show.openingDate)) continue;
    if (inWeek(show.reopeningDate)) continue;
    // A show still inside its opening-review window is settling, not moving
    // (Wanted, 2026-11-09: "66 -> 59" when readers had been told 60). The
    // opening wave dated before the week is only a partial average.
    // scripts/lib/mover-baseline.js
    if (inOpeningWindow(show, weekStartStr, weekEndStr)) continue;
    candidates.push({ show, before: Math.round(beforeAvg), after: Math.round(allAvg), delta, newCount: x.thisWeek.length });
  }
  candidates.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  // Newsworthiness gate: rounded delta ≥ 3 pts, full stop. Tightened 2026-06-14
  // (user-flagged): the old "≥ 2 pts AND ≥ 2 new reviews" branch let a 2-pt
  // wobble headline as a Biggest Mover (The Maids 65 → 67 on two new reviews),
  // which isn't a substantive enough move to be a story. A genuine swing rounds
  // to 3+.
  const significant = candidates.filter(c => {
    const pts = Math.max(1, Math.abs(c.after - c.before));
    return pts >= 3;
  });
  _topMoversCache = significant;
  return significant;
}

function biggestMoverSection() {
  const moverList = findRenderableCriticMovers().slice(0, 3);

  // Audience grade movers — only surface when the LETTER GRADE changes
  // (users never see numeric audience values, so a 88.1 → 87.7 dip isn't a
  // user-visible move; an A → A- is). Compares latest audience snapshot
  // (~weekStart) against current audience-buzz.json. NYC only.
  function audienceGradeMovers() {
    // Baseline: the private full-corpus weekly history first (all shows,
    // freshness-guarded at write time; checkout-core-data clones it to
    // /tmp/core-data-checkout), then the public Tony-season files. A dir with
    // no recent-enough file is skipped, so a stale baseline is never used
    // (BRO-8500: a June file produced a fake "+1364 reviews" mover in November).
    const snapDirs = [
      process.env.AUDIENCE_HISTORY_DIR,
      '/tmp/core-data-checkout/audience-history',
      path.join(repo, 'data/audience-history'),
      path.join(repo, 'data/audience-snapshots'),
    ].filter(Boolean);
    let snapDir, snapFile;
    for (const d of snapDirs) {
      let f = null;
      try { f = pickAudienceSnapshot(fs.readdirSync(d), weekStartStr); } catch { /* dir absent */ }
      if (f) { snapDir = d; snapFile = f; break; }
    }
    if (!snapFile) return [];
    let before;
    try { before = JSON.parse(fs.readFileSync(path.join(snapDir, snapFile), 'utf8')); }
    catch { return []; }
    const totalReviewsFor = (d, show) => cjsRequire('../lib/audience-review-count.js').countVisibleAudienceReviews(d.sources, show);
    const GRADE_ORDER = ['A+','A','A-','B+','B','B-','C+','C','C-','D','F'];
    const grade = (s) => {
      if (s == null) return null;
      if (s >= 90) return 'A+'; if (s >= 88) return 'A'; if (s >= 83) return 'A-';
      if (s >= 78) return 'B+'; if (s >= 73) return 'B'; if (s >= 68) return 'B-';
      if (s >= 63) return 'C+'; if (s >= 58) return 'C'; if (s >= 53) return 'C-';
      if (s >= 48) return 'D'; return 'F';
    };
    const out = [];
    Object.entries(before.shows || {}).forEach(([id, b]) => {
      const n = audienceBuzz[id];
      if (!n || b.combinedScore == null || n.combinedScore == null) return;
      // Per-market review thresholds — Broadway shows pass at 15+, but Off-Broadway
      // needs 100+ to avoid niche shows where a few new reviews swing a small n
      // hard enough to cross a grade boundary.
      const show = shows.find(s => s.id === id);
      if (!show) return;
      const nReviews = totalReviewsFor(n, show);
      const bReviews = totalReviewsFor(b, show);
      if (lastMoverIds.has(id) || lastFeaturedIds.has(id) || !notFeatured(id)) return; // no week-over-week repeat; no recent-feature repeat; no cross-section dupe
      if (show.closingDate && show.closingDate < weekStartStr) return; // a run that closed before this week isn't a current "mover" (TRU backfill case)
      if (!isPrimaryMarket(show)) return;
    if (isOperaShow(show)) return;
      // Off-Broadway threshold lowered 100 → 50 (Gemini final review): 100
      // was effectively gating out every OB audience mover; many OB shows
      // have a steady-state audience review count in the 60–90 range, so a
      // genuine grade flip with ~10 new reviews was being suppressed. 50
      // still requires real sample size — a 5-review-base show flipping a
      // grade is noise, but a 50-review show flipping is signal.
      const minReviewsForMover = show.category === 'broadway' ? 15 : 50;
      if (bReviews < minReviewsForMover || nReviews < minReviewsForMover) return;
      // Never feature a show whose audience review count went DOWN. A grade
      // change with no net-new audience input (Mercury: A- → B+ on -7 reviews)
      // is data churn — reviews removed/recategorized in a snapshot — not a real
      // audience move. A genuine mover gained reviews and those moved the grade.
      if (nReviews <= bReviews) return;
      // BRO-9282: a broken snapshot (star-scale Show Score on 2026-12-07) or a
      // swing no new reviews can explain is a data change, not an audience move.
      if (implausibleAudienceEntry(b, show) || implausibleAudienceEntry(n, show)) return;
      if (unexplainedAudienceSwing({ beforeScore: b.combinedScore, afterScore: n.combinedScore, beforeReviews: bReviews, afterReviews: nReviews })) return;
      const bg = grade(b.combinedScore);
      const ng = grade(n.combinedScore);
      if (!bg || !ng || bg === ng) return;
      if (Math.abs(n.combinedScore - b.combinedScore) < 2) return;
      const dir = n.combinedScore > b.combinedScore ? 'up' : 'down';
      const gradeSteps = Math.abs(GRADE_ORDER.indexOf(ng) - GRADE_ORDER.indexOf(bg));
      out.push({
        show,
        beforeGrade: bg, afterGrade: ng,
        dir,
        gradeCount: gradeSteps || 1,
        magnitude: Math.abs(n.combinedScore - b.combinedScore),
        reviewCount: nReviews,
        reviewDelta: nReviews - bReviews,
        isBroadway: show.category === 'broadway',
      });
    });
    // Sort: Broadway first, then Off-Broadway by review-count (larger n = more
    // trustworthy mover, less likely to be a niche show swinging on small data).
    out.sort((a, b) => {
      if (a.isBroadway !== b.isBroadway) return a.isBroadway ? -1 : 1;
      if (a.isBroadway) return b.magnitude - a.magnitude; // among BW, biggest mover wins
      return b.reviewCount - a.reviewCount; // among OB, most-reviewed wins
    });
    return out.slice(0, 1);
  }
  const audMovers = audienceGradeMovers();
  // Record what the mover section actually rendered (for cross-section de-dup
  // below + next week's cross-issue memory).
  [...moverList, ...audMovers].forEach(m => { _moverShowIds.push(m.show.id); markFeatured(m.show.id); });
  function audGradeColor(g) {
    if (!g) return '#6b7280';
    if (g === 'A+' || g === 'A') return '#22c55e';
    if (g === 'A-') return '#14b8a6';
    if (g === 'B+') return '#14b8a6';
    if (g === 'B') return '#d97706';
    if (g === 'B-') return '#d97706';
    if (g === 'C+' || g === 'C' || g === 'C-') return '#ef4444';
    if (g === 'D') return '#ef4444';
    return '#ef4444'; // F
  }
  function audGradeBox(g) {
    const c = audGradeColor(g);
    return `<div style="box-sizing:border-box;display:inline-block;width:40px;height:40px;border-radius:8px;background:${c};color:#fff;font-size:15px;font-weight:700;line-height:40px;text-align:center;box-shadow:0 2px 6px ${c}40;">${g}</div>`;
  }
  const audRows = audMovers.map((m, i, arr) => {
    const isLast = i === arr.length - 1 && moverList.length === 0; // simpler: always show border between, drop on absolute last
    const dirColor = m.dir === 'up' ? '#22c55e' : '#ef4444';
    const dirArrow = m.dir === 'up' ? '▲' : '▼';
    return `<tr>
      <td valign="middle" width="48" style="padding:12px 0 12px 12px;border-bottom:1px solid rgba(255,255,255,0.05);">${thumb(m.show, 48)}</td>
      <td valign="middle" style="padding:12px 6px 12px 10px;overflow-wrap:anywhere;word-break:break-word;border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:16px;font-weight:700;color:#fff;line-height:1.25;">${showLink(m.show, m.show.title)} ${marketPill(m.show.category)}</div>
        <div style="font-size:13px;color:#9ca3af;margin-top:6px;">${m.reviewDelta > 0 ? '+' : ''}${m.reviewDelta} audience ${pluralNoun(Math.abs(m.reviewDelta), 'review')}</div>
      </td>
      <td valign="middle" width="96" align="center" style="padding:12px 10px 12px 4px;border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:10px;letter-spacing:0.08em;color:#9ca3af;font-weight:700;text-transform:uppercase;margin-bottom:5px;">Audience Grade</div>
        <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 auto;"><tr>
          <td align="center" valign="middle">${audGradeBox(m.beforeGrade)}</td>
          <td valign="middle" style="padding:0 3px;color:#6b7280;font-size:14px;">→</td>
          <td align="center" valign="middle">${audGradeBox(m.afterGrade)}</td>
        </tr></table>
        <div style="font-size:11px;color:${dirColor};margin-top:6px;font-weight:700;">${dirArrow} ${m.dir} ${pluralize(m.gradeCount, 'grade')}</div>
      </td>
    </tr>`;
  }).join('');
  const rows = moverList.map((m, i, arr) => {
    const isLast = i === arr.length - 1;
    const dirColor = m.delta > 0 ? '#22c55e' : '#ef4444';
    const dirArrow = m.delta > 0 ? '▲' : '▼';
    const dirWord = m.delta > 0 ? 'up' : 'down';
    const ptsRounded = Math.max(1, Math.abs(m.after - m.before));
    // Always emit border-bottom; the strip-final-border block below removes
    // it from whichever row ends up last in the combined list.
    return `<tr>
      <td valign="middle" width="48" style="padding:12px 0 12px 12px;border-bottom:1px solid rgba(255,255,255,0.05);">${thumb(m.show, 48)}</td>
      <td valign="middle" style="padding:12px 6px 12px 10px;overflow-wrap:anywhere;word-break:break-word;border-bottom:1px solid rgba(255,255,255,0.05);">
        <div style="font-size:16px;font-weight:700;color:#fff;line-height:1.25;">${showLink(m.show, m.show.title)} ${marketPill(m.show.category)}</div>
        <div style="font-size:13px;color:#9ca3af;margin-top:6px;">+${m.newCount} review${m.newCount!==1?'s':''}</div>
      </td>
      <td valign="middle" width="96" align="center" style="padding:12px 10px 12px 4px;border-bottom:1px solid rgba(255,255,255,0.05);">
        <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 auto;"><tr>
          <td align="center" valign="middle">${smallBadge(m.before, 40, m.show)}</td>
          <td valign="middle" style="padding:0 3px;color:#6b7280;font-size:14px;">→</td>
          <td align="center" valign="middle">${smallBadge(m.after, 40, m.show)}</td>
        </tr></table>
        <div style="font-size:11px;color:${dirColor};margin-top:6px;font-weight:700;">${dirArrow} ${dirWord} ${pluralize(ptsRounded, 'pt')}</div>
      </td>
    </tr>`;
  }).join('');
  // Drop the trailing border from whichever row is last in the combined list.
  // Each row carries border-bottom on all 3 cells, so strip the last 3 to clear
  // the entire bottom edge — otherwise a partial line lingers under the card.
  let allRows = rows + audRows;
  const BORDER_STR = 'border-bottom:1px solid rgba(255,255,255,0.05);';
  for (let i = 0; i < 3; i++) {
    const last = allRows.lastIndexOf(BORDER_STR);
    if (last === -1) break;
    allRows = allRows.slice(0, last) + allRows.slice(last + BORDER_STR.length);
  }
  const totalRows = moverList.length + audMovers.length;
  // Drop the section entirely on a quiet week rather than rendering a bare
  // "Biggest Mover" heading over an empty table. This stayed latent while the
  // audience-mover baseline was stuck ~5 weeks back (it always found *some*
  // drifted grade); with a correct one-week baseline a genuinely quiet week
  // legitimately has zero movers.
  if (totalRows === 0) return null;
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">${allRows}</table>`;
  const title = totalRows > 1 ? 'Biggest Movers' : 'Biggest Mover';
  return sectionWrap(sectionHeading(title), body);
}

// SECTION: Award Score Movers — composite Site Award Score week-over-week
// deltas, sourced from data/award-score-history/ snapshots (Saturday cron,
// scripts/snapshot-award-scores.js; diff logic in scripts/lib/award-score-
// movers.js, shared with the award-score-movers.js CLI). Each edition reads
// its own market's snapshots.
//
// Round "medal" circle is the site's AwardScoreBadge look, baked into a PNG
// from the same color table (src/lib/award-badge-styles.ts, BRO-9682), so a
// subscriber who's seen the /award-score leaderboard recognizes the same
// gold/silver/bronze medals here.
// BRO-3555 — award ring now renders as a flat PNG (badgeImg pattern from
// BRO-1392), not a styled <div>: Gmail iOS dark mode flips the div's `color`
// against a `background` it can't invert, breaking the same contrast bug as
// the score badges. `awardTierId` names a row of the shared medal table
// (src/lib/award-badge-styles.ts) that the route renders.
function awardTierId(badge) {
  if (badge === 'sweeper') return 'sweeper';
  if (badge === 'decorated') return 'decorated';
  if (badge === 'honored') return 'honored';
  if (badge === 'in-the-hunt') return 'in-the-hunt';
  if (badge === 'nominated') return 'nominated';
  return 'eligible'; // eligible / unknown
}
function awardBadgeBox(score, badge, inProgress = false, size = 40) {
  const fontSize = Math.round(size * 0.36);
  return awardBadgeImg({ tierId: awardTierId(badge), score, size, fontSize, inProgress });
}
function awardScoreMoversSection(market) {
  const { latestMovers } = cjsRequire(path.join(repo, 'scripts/lib/award-score-movers.js'));
  // top:Infinity — closures/new-entrants dominate the raw ranking (a show
  // leaving the pool reads as a full drop to 0, see diffSnapshots), and the
  // presentBefore/presentAfter filter below drops those. Cap AFTER filtering,
  // not before — market size (~40-100 shows) makes the full diff cheap, and a
  // fixed pre-filter cap can starve every real mover in a heavy-turnover week
  // (Codex adversarial review, BRO-3531).
  const result = latestMovers({ historyDir: process.env.AWARD_SCORE_HISTORY_DIR || path.join(repo, 'data/award-score-history'), market, top: Infinity });
  if (!result || !result.movers.length) return null;
  // Cron gone quiet (feedback_github_cron_delays.md: crons silently disable
  // after ~60d inactivity) — stop resurfacing an increasingly stale
  // comparison rather than showing the same "movers" issue after issue.
  if (result.weekEnd < _daysBefore(14)) return null;
  // Same snapshot pair as last issue (cron missed a Saturday) — nothing NEW
  // to report; re-showing it would look like fresh movement to a subscriber
  // who already saw this exact comparison (Codex adversarial review).
  if (result.weekEnd === lastAwardMoverSnapshotDate) return null;
  // Record the snapshot date as "processed" as soon as we know it's genuinely
  // new — even if it ends up rendering zero movers below, we've still seen
  // it, and must not treat this same date as fresh again next issue.
  _awardMoverSnapshotDate = result.weekEnd;
  // A show leaving the snapshot pool (closed, or dropped out of Tony
  // eligibility) isn't a score MOVE — it's a status change already covered
  // by Closing This Week. Filtering to shows present in both snapshots keeps
  // this section to genuine score shifts.
  const candidates = result.movers
    .filter((m) => m.presentBefore && m.presentAfter)
    // Newsworthiness gate mirrors biggestMoverSection's critic-score bar
    // (≥3 pts, full stop) — a 1-pt award-score wobble shouldn't be able to
    // claim a show via markFeatured() and bump it out of Closing This Week.
    .filter((m) => Math.abs(m.delta) >= 3)
    // Owner rule (Dec 21 2026): only shows going UP. Awards aren't taken
    // back, so a drop only ever comes from a data or formula change on our
    // side (Dec 19: BVSC 78 to 75 and MJ 77 to 74 came from the Dec 14
    // snapshot scorer swap), never something worth telling subscribers.
    .filter((m) => m.delta > 0)
    .map((m) => ({ ...m, show: shows.find((s) => s.id === m.showId) }))
    .filter((m) => m.show && isPrimaryMarket(m.show) && notFeatured(m.show.id))
    // A show closing THIS issue's week is a more actionable "last chance to
    // see it" notice than an award-score badge move — never let this section
    // claim it via markFeatured() and bump it out of Closing This Week
    // (same window closingSection() itself gates on). Independent Claude
    // review, BRO-3531.
    .filter((m) => !(hasFinalClosingDate(m.show) && m.show.closingDate > weekEndStr && m.show.closingDate <= horizon7Str));
  const top = candidates.slice(0, 3);
  if (!top.length) return null;
  top.forEach((m) => markFeatured(m.show.id));
  const rows = top.map((m, i, arr) => {
    const isLast = i === arr.length - 1;
    const border = !isLast ? 'border-bottom:1px solid rgba(255,255,255,0.05);' : '';
    const dirColor = m.delta > 0 ? '#22c55e' : '#ef4444';
    const dirArrow = m.delta > 0 ? '▲' : '▼';
    const dirWord = m.delta > 0 ? 'up' : 'down';
    const pts = Math.abs(m.delta);
    return `<tr>
      <td valign="middle" width="68" style="padding:10px 10px 10px 0;${border}">${thumb(m.show, 48)}</td>
      <td valign="middle" style="padding:10px 0;${border}">
        <div style="font-size:16px;font-weight:700;color:#fff;line-height:1.25;">${showLink(m.show, m.show.title)}</div>
        <div style="font-size:11px;color:#9ca3af;margin-top:2px;">Award Score</div>
      </td>
      <td valign="middle" width="120" align="center" style="padding:10px 16px 10px 4px;${border}">
        <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 auto;"><tr>
          <td align="center" valign="middle">${awardBadgeBox(m.before, m.beforeBadge, m.beforeInProgress)}</td>
          <td valign="middle" style="padding:0 3px;color:#6b7280;font-size:14px;">→</td>
          <td align="center" valign="middle">${awardBadgeBox(m.after, m.afterBadge, m.afterInProgress)}</td>
        </tr></table>
        <div style="font-size:11px;color:${dirColor};margin-top:6px;font-weight:700;">${dirArrow} ${dirWord} ${pluralize(pts, 'pt')}</div>
      </td>
    </tr>`;
  }).join('');
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:4px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table>
    </td></tr>
  </table>`;
  // "since <date>" rather than a hardcoded "last 7 days" — the snapshot cron
  // only just started running weekly (BRO-1226); the first live comparison
  // spans months, not a week, and a fixed "7 days" label would misrepresent
  // that to subscribers (Codex adversarial review, BRO-3531).
  const race = market === 'west-end' ? 'Olivier race' : 'Tony race';
  return sectionWrap(sectionHeading('Award Score Movers', `${race} · since ${fmt(result.weekStart)}`), body);
}

// SECTION: Awards Race Movers — Tony odds shifts week-over-week
// Source: data/tony-polymarket-odds.json already has nominees + prevNominees
function awardsMoversSection() {
  let pm;
  try { pm = JSON.parse(fs.readFileSync(path.join(repo, 'data/tony-polymarket-odds.json'), 'utf8')); }
  catch { return null; }
  const moves = [];
  Object.entries(pm.categories || {}).forEach(([category, c]) => {
    if (!c.nominees || !c.prevNominees) return;
    Object.entries(c.nominees).forEach(([nominee, current]) => {
      const prev = c.prevNominees[nominee];
      if (prev == null) return;
      const delta = (current - prev) * 100;
      if (Math.abs(delta) < 2) return; // suppress noise
      // Find matching show by title (loose)
      const show = shows.find(s => s.title.toLowerCase() === nominee.toLowerCase()) ||
                   shows.find(s => s.title.toLowerCase().replace(/[^\w]/g, '') === nominee.toLowerCase().replace(/[^\w]/g, ''));
      moves.push({ category, nominee, show, prev: Math.round(prev * 100), current: Math.round(current * 100), delta });
    });
  });
  if (!moves.length) return null;
  moves.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const top = moves.slice(0, 3);
  const rows = top.map((m, i, arr) => {
    const isLast = i === arr.length - 1;
    const dirColor = m.delta > 0 ? '#22c55e' : '#ef4444';
    const dirArrow = m.delta > 0 ? '▲' : '▼';
    const dirWord = m.delta > 0 ? 'up' : 'down';
    const pts = Math.round(Math.abs(m.delta));
    const thumbHtml = m.show ? thumb(m.show, 56) : `<div style="width:56px;height:56px;border-radius:8px;background:#2a2a38;text-align:center;line-height:56px;font-size:22px;color:#6b7280;">🏆</div>`;
    return `<tr>
      <td valign="middle" width="68" style="padding:10px 10px 10px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">${thumbHtml}</td>
      <td valign="middle" style="padding:10px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">
        <div style="font-size:16px;color:#fff;font-weight:700;line-height:1.25;">${m.nominee}</div>
        <div style="font-size:11px;color:#9ca3af;margin-top:2px;">${m.category}</div>
        <div style="font-size:12px;color:#d1d5db;margin-top:4px;"><span style="color:#9ca3af;">${m.prev}%</span> → <span style="font-weight:700;">${m.current}%</span> <span style="color:${dirColor};font-weight:700;margin-left:4px;">${dirArrow} ${dirWord} ${pts} pts</span></div>
      </td>
    </tr>`;
  }).join('');
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:4px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table>
    </td></tr>
  </table>`;
  return sectionWrap(sectionHeading('Awards Race Movers', 'Tony odds · last 7 days'), body);
}

// SECTION: Tony Predictions — REMOVED 2026-06-21 (user direction). The
// 2025-2026 Tony ceremony happened 2026-06-08, so the predictions section is
// retired permanently — it must never render again, this week or any future
// week. Deleted outright (rather than left dormant / off-season-gated) so a
// future ceremony date can't accidentally revive stale predictions copy. If a
// new season's predictions section is ever wanted, build it fresh.
// (Was: tonyWatchSection() — live snapshot via dump-tony-predictions.ts.)

// Quote-quality filter: pullQuote is auto-extracted and often starts mid-paragraph
// ("But for all their..."), references the creative team without context ("Lynn and
// director Rob Melrose..."), or is a photo caption ("John Foster (Joe Tapper, right)
// here with..."). Better to omit the blockquote than render a bad one.
function isLowQualityQuote(q) {
  if (!q) return true;
  const head = q.trim().slice(0, 80);
  if (/^(But|And|Yet|So|Still|Though|However|Unfortunately,|Fortunately,)\b/.test(head)) return true;
  if (/^[A-Z][a-z]+\s+[A-Z][a-z]+\s*\(/.test(head)) return true;
  if (/^[A-Z][a-z]+\s+and\s+(director|choreographer|composer|actor|writer|playwright|designer)\b/i.test(head)) return true;
  return false;
}

// Pick the best quote text from a review. Preference:
//   r.quote > r.summary > clean pullQuote > "second clause" of bad pullQuote > raw pullQuote
// We DOWNRANK low-quality pullQuotes but never drop them entirely — even an
// imperfect quote beats a quote-shaped void on the Outlier card. For flagged
// pullQuotes ("Lynn and director Rob Melrose do deserve praise…, but what we
// get is…") we try to extract the assertive second clause after a conjunction.
function pickReviewQuote(r) {
  if (r.quote) return truncateAtSentence(r.quote);
  if (r.summary) return truncateAtSentence(r.summary);
  const pq = r.pullQuote || '';
  if (!pq) return '';
  if (!isLowQualityQuote(pq)) return truncateAtSentence(pq);
  // Bad opener — try to extract a useful second clause after a conjunction.
  const conjMatch = pq.match(/^[^,]+,\s+(but|and|though|yet|however|still)\s+(.+)$/i);
  if (conjMatch && conjMatch[2].length >= 40) {
    const tail = conjMatch[2].charAt(0).toUpperCase() + conjMatch[2].slice(1);
    return truncateAtSentence(tail);
  }
  // Last resort — render the raw pullQuote. Better than nothing.
  return truncateAtSentence(pq);
}

function truncateAtSentence(source) {
  // Every caller wraps the result in &ldquo;...&rdquo;, so a quotation inside
  // the quote takes single marks: 'raw force,' not "raw force," (BRO-9684: the
  // Pan card rendered "...unflinching."" with doubled marks).
  let clean = source.replace(/['’‘]/g, "'").replace(/[“”"]/g, "'");
  if (clean.length > 200) {
    const w = clean.slice(0, 200);
    const lastBoundary = Math.max(w.lastIndexOf('. '), w.lastIndexOf('! '), w.lastIndexOf('? '));
    clean = lastBoundary >= 60 ? clean.slice(0, lastBoundary + 1) : w.replace(/\s+\S*$/, '') + '…';
  }
  return clean;
}

// Helper retained — used internally for diagnostics but no longer surfaces
// in the rendered email. Outlier of the Week was restored as its own section.
function findDrivingReviewForShow(showId) {
  const newRs = reviews.filter(r => r.showId === showId && r.assignedScore != null && inWeekDateOnly(r.publishDate));
  if (newRs.length === 0) return null;
  const priorRs = reviews.filter(r => r.showId === showId && r.assignedScore != null && (r.publishDate || '').slice(0, 10) < weekStartStr);
  if (priorRs.length < 2) return null;
  const priorAvg = tierWeightedAverage(priorRs);
  if (priorAvg == null) return null;
  let best = null;
  for (const r of newRs) {
    const diff = r.assignedScore - priorAvg;
    if (!best || Math.abs(diff) > Math.abs(best.diff)) best = { review: r, diff, priorAvg };
  }
  return best;
}

// Returns the single most-divergent reviewer of the week (across all shows
// with ≥4 reviews this week). Threshold ≥12 pts below/above show average.
// Used by both the rendered Outlier section and the newsworthiness scorer.
function findWeekOutlier() {
  const wr = reviews.filter(r => inWeekDateOnly(r.publishDate) && r.assignedScore != null);
  const byShow = {};
  wr.forEach(r => { (byShow[r.showId] ||= []).push(r); });
  let best = null;
  for (const id of Object.keys(byShow)) {
    const rs = byShow[id];
    if (rs.length < 4) continue;
    for (const r of rs) {
      const others = rs.filter(x => x !== r);
      const avg = tierWeightedAverage(others);
      if (avg == null) continue;
      const diff = r.assignedScore - avg;
      // Only positive outliers — a lone rave is a delight; a lone pan just signals disagreement
      // without telling readers something actionable. If no positive outlier exists this week, skip.
      if (diff > 0 && (!best || diff > best.diff)) {
        const show = shows.find(s => s.id === id);
        if (show && (show.category === 'broadway' || show.category === 'off-broadway') && !isOperaShow(show)) {
          best = { review: r, show, diff, peerAvg: Math.round(avg), outlet: r.outlet };
        }
      }
    }
  }
  if (!best || best.diff < 12) return null;
  return best;
}

// SECTION: Outlier of the Week — single critic far from consensus.
// Reads from findWeekOutlier() so the newsworthiness scorer can score the
// same data point without re-running the loop.
function outlierSection() {
  const best = findWeekOutlier();
  if (!best) return null;
  const r = best.review;
  const directionWord = 'above'; // always positive outlier now
  const cleanQuote = pickReviewQuote(r);
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr>
      <td valign="middle" width="68" style="padding:14px 0 14px 14px;">${thumb(best.show, 56)}</td>
      <td valign="middle" style="padding:14px 8px 14px 10px;">
        <div style="font-size:13px;color:#fff;font-weight:700;line-height:1.25;">${criticLink(r.criticName, r.criticName || 'Unknown critic')} <span style="color:#9ca3af;font-weight:400;">· ${outletLink(r.outlet, r.outlet)}</span></div>
        <div style="font-size:13px;color:#d1d5db;margin-top:2px;">on <strong style="color:#fff;">${showLink(best.show, best.show.title)}</strong> ${marketPill(best.show.category)}</div>
      </td>
      <td valign="middle" width="60" align="center" style="padding:14px 14px 14px 4px;">
        ${smallBadge(r.assignedScore, 48, best.show)}
        <div style="font-size:10px;color:#9ca3af;margin-top:4px;font-weight:600;line-height:1.3;">${Math.abs(best.diff).toFixed(0)} ${directionWord}<br><span style="color:#6b7280;font-weight:400;">show avg ${best.peerAvg}</span></div>
      </td>
    </tr>
    ${cleanQuote ? `<tr><td colspan="3" style="padding:0 14px 14px;">
      <div style="font-size:12px;line-height:1.5;color:#9ca3af;font-style:italic;border-left:2px solid #d4a574;padding:2px 0 2px 10px;">&ldquo;${cleanQuote}&rdquo;</div>
    </td></tr>` : ''}
  </table>`;
  return sectionWrap(sectionHeading('Outlier of the Week'), body);
}

// Rave & Pan of the Week — the most glowing and most brutal pull quotes of the
// week, whatever the consensus. Different from the (statistical) Outlier: picked
// for PUNCH, not divergence. A rave can be for a show everyone loved; a pan for
// a show everyone panned. NYC + West End (opera excluded — has its own voice).
let _weekRavePan = null;
function findWeekRavePan() {
  // Memoised: the meta write calls this again after later sections have
  // marked more shows featured, and must report the pick that was rendered.
  if (_weekRavePan) return _weekRavePan;
  return (_weekRavePan = _findWeekRavePan());
}
function _findWeekRavePan() {
  const reviewCount = {};
  const eligible = reviews.filter(r => {
    if (!inWeekDateOnly(r.publishDate) || r.assignedScore == null) return false;
    if (!(r.quote || r.summary || r.pullQuote)) return false;
    // A named critic + real byline is what makes a Rave/Pan quotable — an
    // "Unknown / London Theatre Reviews" line reads as anonymous filler. Skip
    // missing/Unknown bylines (user, 2026-07-12).
    const critic = (r.criticName || '').trim();
    if (!critic || /^unknown\b/i.test(critic)) return false;
    const s = shows.find(x => x.id === r.showId);
    return s && !isOperaShow(s) && PRIMARY.includes(s.category);
  });
  if (!eligible.length) return { rave: null, pan: null };
  // Per-show review volume (this-week window) — used to tie-break toward the
  // more-reviewed (marquee) show when two reviews share the extreme score.
  reviews.forEach(r => { if (inWeekDateOnly(r.publishDate) && r.assignedScore != null) reviewCount[r.showId] = (reviewCount[r.showId] || 0) + 1; });
  const rc = (r) => reviewCount[r.showId] || 0;
  // Prefer a complete line in the critic's own words (Dec 20: "This is not
  // merely one of the finest productions..." with the "but" half missing won
  // the Rave). If no candidate passes, fall back to the old first-usable pick
  // so the section never vanishes; pre-send-check then flags that quote.
  const preferClean = process.env.NEWSLETTER_EDITORIAL_CHECKS_DISABLED !== '1';
  const pick = (arr) => {
    let fallback = null;
    for (const r of arr) {
      const q = pickReviewQuote(r);
      // BRO-9684: never feature a setup sentence whose point is in the next
      // sentence ("This is not merely one of the finest productions ... I have
      // seen."); the next-best review is picked instead.
      // Judged on the raw text too: truncateAtSentence rewrites quote marks.
      const raw = r.quote || r.summary || r.pullQuote || '';
      if (!q || q.length < 30 || isSetupSentence(q) || isSetupSentence(raw)) continue;
      const hit = { review: r, quote: q, show: shows.find(s => s.id === r.showId) };
      // BRO-9685: then prefer a line with no other cut-off/borrowed signs.
      if (!preferClean || !quoteProblems(q).length) return hit;
      if (!fallback) fallback = hit;
    }
    return fallback;
  };
  // Rave: highest score, then the more-reviewed show (a rave for a widely-seen
  // marquee show lands harder than one for a 2-review curio).
  // A show with a card in this issue comes first: the quote then backs a show
  // the reader just saw (2026-11-23 WE draft: the Rave went to a blog's 100
  // for a Cinderella with no card, over 89-97s for the featured A Christmas
  // Carol). Runs after the opening sections, so featuredShowIds is filled.
  const inIssue = (r) => (featuredShowIds.has(r.showId) ? 1 : 0);
  const raveArr = eligible.filter(r => r.assignedScore >= 85)
    .sort((a, b) => inIssue(b) - inIssue(a) || b.assignedScore - a.assignedScore || rc(b) - rc(a));
  const panArr = eligible.filter(r => r.assignedScore <= 52)
    .sort((a, b) => inIssue(b) - inIssue(a) || a.assignedScore - b.assignedScore || rc(b) - rc(a));
  const rave = pick(raveArr);
  let pan = pick(panArr);
  if (rave && pan && pan.review === rave.review) pan = null;
  return { rave, pan };
}

// SECTION: Rave & Pan of the Week — up to two quote cards (green rave / red pan).
function ravePanSection() {
  const { rave, pan } = findWeekRavePan();
  if (!rave && !pan) return null;
  const card = (pick, kind) => {
    if (!pick) return '';
    const accent = kind === 'rave' ? '#22c55e' : '#ef4444';
    const label = kind === 'rave' ? 'RAVE OF THE WEEK' : 'PAN OF THE WEEK';
    const r = pick.review, s = pick.show;
    // Score the critic gave, bolded + tier-coloured (gold/green/red per the same
    // scale as the score badges) so it reads at a glance (user 2026-07-12).
    const st = scoreTier(Math.round(r.assignedScore), s.category);
    const scoreColor = st ? st.solid : '#d1d5db';
    return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg" style="margin-bottom:10px;">
      <tr><td colspan="2" style="padding:12px 16px 0;"><span style="font-size:10px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${accent};">${label}</span></td></tr>
      <tr>
        <td valign="top" width="68" style="padding:10px 0 14px 16px;">${thumb(s, 56)}</td>
        <td valign="top" style="padding:10px 16px 14px 12px;">
          <div style="font-size:15px;line-height:1.5;color:#e5e7eb;font-style:italic;border-left:2px solid ${accent};padding-left:12px;">&ldquo;${pick.quote}&rdquo;</div>
          <div style="font-size:12px;color:#9ca3af;margin-top:10px;">${criticLink(r.criticName, r.criticName || 'Unknown critic')} <span style="color:#6b7280;">· ${outletLink(r.outlet, r.outlet)}</span></div>
          <div style="font-size:13px;color:#d1d5db;margin-top:3px;">on <strong style="color:#fff;">${showLink(s, s.title)}</strong> ${marketPill(s.category)} <span style="color:#6b7280;font-size:12px;">· scored it <strong style="color:${scoreColor};font-size:15px;">${Math.round(r.assignedScore)}</strong></span></div>
        </td>
      </tr>
    </table>`;
  };
  const heading = (rave && pan) ? 'Rave &amp; Pan of the Week' : rave ? 'Rave of the Week' : 'Pan of the Week';
  return sectionWrap(sectionHeading(heading), card(rave, 'rave') + card(pan, 'pan'));
}

// SECTION: Recently Announced Closings (Broadway only)
// Reads first-class `closure` cast-events: any closure added IN THE WEEK
// WINDOW with a future date. Earlier versions used a 28-day lookback to give
// missed-the-newsletter readers a re-surface, but for a weekly digest that
// re-surfaces 3-week-old closures (e.g. Ragtime, added May 5, reappearing in
// the May 18 newsletter under "Recently Announced Closings" — user-flagged
// 2026-05-24). The weekly is "what happened this week"; stale announcements
// belong in the show page, not the digest.
function announcedClosingsSection() {
  const announcements = [];
  Object.entries(castData.shows).forEach(([showId, data]) => {
    const closures = (data.upcoming || []).filter(e =>
      e.type === 'closure'
      && e.addedDate && e.addedDate >= weekStartStr && e.addedDate <= weekEndStr
    );
    if (closures.length === 0) return;
    const show = shows.find(s => s.id === showId);
    if (!show || show.category !== 'broadway' || isOperaShow(show) || show.status !== 'open' || !show.closingDate) return;
    if (!hasFinalClosingDate(show)) return;
    if (show.closingDate <= weekEndStr) return; // already passed
    if (!notFeatured(show.id) || recentAnnouncedIds.has(show.id)) return; // shown above, or already announced in a recent issue
    announcements.push({ show, closingDate: show.closingDate });
  });
  if (!announcements.length) return null;
  announcements.sort((a, b) => a.closingDate.localeCompare(b.closingDate));
  announcements.forEach(a => { _announcedShowIds.push(a.show.id); markFeatured(a.show.id); });
  const rows = announcements.map((a, i, arr) => {
    const isLast = i === arr.length - 1;
    const agg = aggregateScore(a.show.id);
    const score = agg && agg.count >= minReviews(a.show) ? agg.avg : null;
    const closingFmt = fmt(a.closingDate) + ', ' + a.closingDate.slice(0, 4);
    return `<tr>
      <td valign="middle" width="68" style="padding:12px 10px 12px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">${thumb(a.show, 56)}</td>
      <td valign="middle" style="padding:12px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">
        <div style="font-size:16px;color:#fff;font-weight:700;line-height:1.25;">${showLink(a.show, a.show.title)}</div>
        <div style="font-size:13px;color:#9ca3af;margin-top:3px;">Closes <span style="color:#fbbf24;font-weight:600;">${closingFmt}</span></div>
      </td>
      <td valign="middle" width="48" align="right" style="padding:12px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">
        ${score != null ? smallBadge(score, 48, a.show) : ''}
      </td>
    </tr>`;
  }).join('');
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:4px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table>
    </td></tr>
  </table>`;
  return sectionWrap(sectionHeading('Recently Announced Closings', 'Broadway'), body);
}

// SECTION: Commercial — recoupment announcements this week (Broadway).
// News-freshness gate lives in scripts/lib/recoupment-news.js (shared with
// the subject/lede ranker input): the announcement month (recoupedDate) must
// be current AND firstAdded must fall in the week window. History: firstAdded
// alone caused a 2026-07-20 backfill of years-old recoupments to surface as
// news; recoupedDate alone caused Giant (recouped 2026-05) to repeat 8+
// weekly issues. See the helper's comments for the full rules.
function commercialSection() {
  let comm;
  try { comm = JSON.parse(fs.readFileSync(path.join(repo, 'data/commercial.json'), 'utf8')); }
  catch { return null; }
  const slugToShow = new Map();
  shows.forEach(s => { if (s.category === 'broadway' && !isOperaShow(s) && s.slug) slugToShow.set(s.slug, s); });
  const fresh = [];
  Object.entries(comm.shows || {}).forEach(([slug, c]) => {
    // Shared gate (scripts/lib/recoupment-news.js): announcement month must be
    // in the issue week AND firstAdded in the window — a backfill of historical
    // recoupments must never surface as news (owner, 2026-07-26).
    if (!isFreshRecoupmentNews(c, weekStartStr, weekEndStr)) return;
    const show = slugToShow.get(slug);
    if (!show) return;
    fresh.push({ show, c });
  });
  if (!fresh.length) return null;
  // Compute weeks-to-recoup from opening night (for a run that switched from
  // a nonprofit, from its commercial start: recoupClockStart) to the middle
  // of the recoupedDate month (recoupedDate is YYYY-MM monthly granularity).
  // Falls back to "" when there is no start date so the row still renders.
  function weeksToRecoupLabel(show, c) {
    const weeks = newsletterWeeksToRecoup(recoupClockStart(c, show?.openingDate), c.recoupedDate, show?.closingDate, c.isEstimate?.recoupedDate === true);
    if (weeks === null) return '';
    return ` in ${pluralize(weeks, 'week')}${isConvertedToCommercial(c) ? ' of its commercial run' : ''}`;
  }
  const rows = fresh.map((f, i, arr) => {
    const isLast = i === arr.length - 1;
    // "~" marks our estimate, "up to" a Form D maximum: the same rules as the site (BRO-5517, BRO-5660).
    const capMark = isMaximumCapitalization(f.c) ? 'up to ' : isEstimatedCapitalization(f.c) ? '~' : '';
    const cap = f.c.capitalization ? capMark + '$' + (f.c.capitalization / 1e6).toFixed(1) + 'M' : '—';
    const weeksTail = weeksToRecoupLabel(f.show, f.c);
    return `<tr>
      <td valign="middle" width="68" style="padding:12px 10px 12px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">${thumb(f.show, 56)}</td>
      <td valign="middle" style="padding:12px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">
        <div style="font-size:16px;color:#fff;font-weight:700;line-height:1.25;">${showLink(f.show, f.show.title)}</div>
        <div style="font-size:11px;color:#22c55e;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;margin-top:3px;">Recouped${weeksTail}</div>
        <div style="font-size:11px;color:#9ca3af;margin-top:3px;">Capitalization: ${cap}</div>
      </td>
    </tr>`;
  }).join('');
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:4px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table>
    </td></tr>
    ${seeAllLink(`${SITE}/biz`, 'See the Profitability Scorecard')}
  </table>`;
  // BRO-6772: named after the /biz page it links to (was "Recoupment").
  return sectionWrap(sectionHeading('Profitability Scorecard', 'Broadway'), body);
}

// SECTION: closing (next 7d from weekEnd)
function closingSection() {
  const list = shows.filter(s => {
    if (!hasFinalClosingDate(s)) return false;
    if (!s.closingDate || s.closingDate <= weekEndStr || s.closingDate > horizon7Str) return false;
    if (s.status !== 'open') return false;
    if (!isPrimaryMarket(s)) return false; // primary market only
    if (isOperaShow(s)) return false; // opera has its own section — never in NYC closings
    if (!notFeatured(s.id)) return false; // already surfaced in a higher section
    // Must have a qualifying critic score (drop pending/no-score shows)
    const a = aggregateScore(s.id);
    return a && a.count >= minReviews(s);
  }).sort((a, b) => a.closingDate.localeCompare(b.closingDate));
  if (!list.length) return null;
  _closingLede = { title: list[0].title, id: list[0].id, slug: list[0].slug, closingDate: list[0].closingDate, count: list.length };
  markFeatured(...list.map(s => s.id));
  const rowFor = (s, isLast) => {
    const a = aggregateScore(s.id);
    const score = a && a.count >= minReviews(s) ? a.avg : null;
    const borderBottom = !isLast ? 'border-bottom:1px solid rgba(255,255,255,0.05);' : '';
    return `<tr>
      <td valign="middle" width="68" style="padding:12px 10px 12px 0;${borderBottom}">${thumb(s, 56)}</td>
      <td valign="middle" style="padding:12px 0;${borderBottom}">
        <div style="font-size:16px;color:#fff;font-weight:700;">${showLink(s, s.title)}</div>
        <div style="font-size:13px;color:#9ca3af;margin-top:3px;">Closes <span style="color:#fbbf24;font-weight:600;">${dayOf(s.closingDate)} ${fmt(s.closingDate)}</span>${sameTitleVenue(s) ? ` · ${sameTitleVenue(s)}` : ''}</div>
      </td>
      <td valign="middle" width="48" align="right" style="padding:12px 0;${borderBottom}">
        ${score != null ? smallBadge(score, 48, s) : ''}
      </td>
    </tr>`;
  };
  // Split Broadway (top) and Off-Broadway (below) under their own sub-labels.
  const groupBlock = (label, items) => {
    if (!items.length) return '';
    const rows = items.map((s, i) => rowFor(s, i === items.length - 1)).join('');
    return `<tr><td style="padding:14px 16px 2px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#d4a574;">${label}</td></tr>
      <tr><td style="padding:0 16px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table></td></tr>`;
  };
  const bw = list.filter(s => s.category === PRIMARY[0]);
  const ob = list.filter(s => s.category === PRIMARY[1]);
  const divider = (bw.length && ob.length)
    ? '<tr><td style="padding:6px 16px;"><div style="border-top:1px solid rgba(255,255,255,0.08);"></div></td></tr>'
    : '';
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">${groupBlock(IS_WE ? 'West End' : 'Broadway', bw)}${divider}${groupBlock(IS_WE ? 'Off West End' : 'Off-Broadway', ob)}</table>`;
  return sectionWrap(sectionHeading('Closing this Week'), body);
}

// Compact "opened a little while ago" rows (thumb + title + opening date +
// score). Shared by Also Opened Recently and the WE edition's London
// catch-up block, so a show caught up late looks the same wherever it lands.
function recentOpeningRows(list) {
  return list.map(({ s, a }, i, arr) => {
    const isLast = i === arr.length - 1;
    const border = !isLast ? 'border-bottom:1px solid rgba(255,255,255,0.05);' : '';
    const closing = openingClosingLine(s);
    return `<tr>
      <td valign="middle" width="68" style="padding:12px 10px 12px 0;${border}">${thumb(s, 56)}</td>
      <td valign="middle" style="padding:12px 0;${border}">
        <div style="font-size:16px;color:#fff;font-weight:700;line-height:1.25;">${showLink(s, s.title)} ${marketPill(s.category)}</div>
        <div style="font-size:13px;color:#9ca3af;margin-top:3px;">${isReturnRun(s) ? 'Reopened' : 'Opened'} ${fmt(s.openingDate)} · ${a.count} reviews${sameTitleVenue(s) ? ` · ${sameTitleVenue(s)}` : ''}</div>${closing ? `
        <div style="font-size:13px;font-weight:600;color:${CLOSING_COLOR};margin-top:2px;">${closingLineHtml(closing)}</div>` : ''}
      </td>
      <td valign="middle" width="48" align="right" style="padding:12px 0;${border}">${smallBadge(a.avg, 48, s)}</td>
    </tr>`;
  }).join('');
}

// SECTION: Also Opened Recently — a one-off catch-up for the FIRST issue of an
// edition (nobody's seen a prior digest). NEWSLETTER_CATCHUP_DAYS>0 pulls in
// scored openings from the weeks BEFORE this issue's window that aren't already
// featured or closing this week. Compact rows (thumb + title + score), best
// first, capped. Default 0 -> section never renders on a normal weekly.
function catchupOpeningsSection() {
  const days = parseInt(process.env.NEWSLETTER_CATCHUP_DAYS || '0', 10);
  if (!days || days <= 0) return null;
  const start = (() => { const d = new Date(weekStartStr + 'T12:00:00'); d.setDate(d.getDate() - days); return d.toISOString().slice(0, 10); })();
  const list = shows.map(s => ({ s, a: aggregateScore(s.id) })).filter(({ s, a }) => {
    if (!isPrimaryMarket(s) || isOperaShow(s)) return false;
    if (s.status !== 'open') return false;
    if (!s.openingDate || s.openingDate < start || s.openingDate >= weekStartStr) return false; // before this week's window
    if (!notFeatured(s.id) || excludedShowIds.has(s.id)) return false; // not already a hero card or a closing-this-week row
    return a && a.count >= minReviews(s) && hasFreshRunCoverage(s);
  }).sort((a, b) => b.a.avg - a.a.avg)
    .slice(0, 6);
  if (!list.length) return null;
  list.forEach(x => markFeatured(x.s.id));
  markOpening('also-opened-recently', list.map(x => x.s));
  const rows = recentOpeningRows(list);
  const seeAll = seeAllLink(`${SITE}${BRAND.primaryPath}`, `Explore the full ${BRAND.primaryLabel}`, { color: BRAND.accentSolid });
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:4px 16px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table></td></tr>
    ${seeAll}
  </table>`;
  return sectionWrap(sectionHeading('Also Opened Recently', 'the last few weeks'), body);
}

// SECTION: casting (Broadway, prev 14 days)
function castingSection() {
  const eventsAll = [];
  Object.keys(castData.shows).forEach(showId => {
    const show = shows.find(s => s.id === showId);
    if (!show || !isPrimaryMarket(show) || isOperaShow(show)) return;
    const data = castData.shows[showId];
    // Defend at the READ boundary against a stale closure date: cast-changes.json
    // is only healed by the weekly audit, so between runs (or in local preview) a
    // closure event may still carry the pre-extension date. Reconcile it to the
    // broadway.com-audited shows.json closingDate FIRST so reconcileClosure folds
    // departures against the correct date. Then reconcileClosure PER SHOW (never
    // across shows — a closure in one show must not suppress a same-date departure
    // in another).
    const healed = reconcileClosureDateWithClosingDate(data.upcoming || [], show.closingDate).events;
    reconcileClosure(healed).forEach(u =>
      eventsAll.push({ ...u, showId, showTitle: show.title }),
    );
  });
  // Recent: addedDate IN THE WEEK WINDOW. Earlier versions used a 14-day
  // window (weekStart - 7d) but that resurfaces last-week's casting in this
  // week's email, which contradicts the weekly-digest premise. Aligned with
  // the announced-closings tightening per user note 2026-05-24.
  // Closures belong in the closing sections, never here — exclude them so this
  // section only ever shows real cast moves (joins / departures / swaps).
  // A renderable cast move must be an arrival/departure/swap with a REAL
  // performer name and at least one date. Filters out: closures (own section),
  // note/absence rows, placeholder names ("X replacement", "TBA"/"TBD"), and
  // dateless rows ("no dates means these aren't useful" — user, 2026-05-30).
  const PLACEHOLDER = /\breplacement\b|^tba$|^tbd$|^t\.?b\.?[ad]\.?$/i;
  // A "departure" whose name IS the production (e.g. "Moulin Rouge! The Musical
  // Company") is a show-wide closing restated as a per-actor row, not a person.
  // Rendering it prints "<Show> Company departs" — the closure-as-departure bug.
  const norm = (s) => foldDiacritics(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const isProductionName = (e) => {
    const n = norm(e.name);
    const t = norm(e.showTitle);
    return !!n && !!t && (n === t || n.startsWith(t));
  };
  const isRealMove = (e) => {
    if (!['arrival', 'departure'].includes(e.type)) return false;
    const name = (e.name || '').trim();
    if (!name || PLACEHOLDER.test(name)) return false;
    if (isProductionName(e)) return false;
    if (!e.date && !e.endDate) return false;
    return true;
  };
  const recent = eventsAll.filter(e => isRealMove(e) && e.addedDate && e.addedDate >= weekStartStr && e.addedDate <= weekEndStr);
  if (!recent.length) return null;
  const byShow = {};
  recent.forEach(e => { (byShow[e.showId] ||= []).push(e); });
  const showEntries = Object.values(byShow);
  // cast-changes.json uses `date` (start) and `endDate` (last performance).
  function rangeOf(e) {
    const parts = [];
    if (e && e.date) parts.push(`from ${fmt(e.date)}`);
    if (e && e.endDate) parts.push(`through ${fmt(e.endDate)}`);
    return parts.length ? ` <span style="color:#fbbf24;">· ${parts.join(' · ')}</span>` : '';
  }
  // For each show, surface a single arrival/departure/swap row.
  const groups = [];
  showEntries
    .filter(events => events.length && notFeatured(events[0].showId))
    .slice(0, 5).forEach(events => {
    markFeatured(events[0].showId);
    const showTitle = events[0].showTitle;
    const arr = events.find(e => e.type === 'arrival');
    const dep = events.find(e => e.type === 'departure');
    const items = [];
    if (arr && dep) {
      const range = rangeOf(arr);
      items.push({ icon: '↻', color: '#d4a574', text: `${castLink(arr.name, `<strong style="color:#fff;">${arr.name}</strong>`)} in for ${castLink(dep.name, dep.name)}${range}` });
    } else if (arr) {
      const range = rangeOf(arr);
      items.push({ icon: '↗', color: '#22c55e', text: `${castLink(arr.name, `<strong style="color:#fff;">${arr.name}</strong>`)} joins${arr.role ? ' as ' + arr.role : ''}${range}` });
    } else if (dep) {
      const tail = dep.date ? ` <span style="color:#fbbf24;">· final ${fmt(dep.date)}</span>` : '';
      items.push({ icon: '↘', color: '#9ca3af', text: `${castLink(dep.name, `<strong style="color:#fff;">${dep.name}</strong>`)} departs${tail}` });
    }
    if (items.length) groups.push({ showTitle, items });
  });
  if (!groups.length) return null;
  const rows = groups.map((g, i) => `
    <div style="padding:12px 0;${i < groups.length - 1 ? 'border-bottom:1px solid rgba(255,255,255,0.05);' : ''}">
      <div style="font-size:11px;color:#d4a574;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:6px;">${g.showTitle}</div>
      ${g.items.map(it => `<div style="font-size:13px;color:#d1d5db;line-height:1.5;display:table;"><span style="display:table-cell;color:${it.color};font-weight:700;padding-right:8px;font-size:13px;width:18px;">${it.icon}</span><span style="display:table-cell;">${it.text}</span></div>`).join('')}
    </div>`).join('');
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:4px 16px;">${rows}</td></tr>
    ${seeAllLink(`${SITE}/cast-changes`, 'See all casting moves')}
  </table>`;
  return sectionWrap(sectionHeading('Casting Updates', 'Broadway'), body);
}

// SECTION: Box Office — top performers on Broadway this week (gross / capacity / ATP)
// Includes "vs market" delta for gross — isolates show-specific from seasonal industry moves
function boxOfficeSection() {
  let grosses;
  try { grosses = JSON.parse(fs.readFileSync(path.join(repo, 'data/grosses.json'), 'utf8')); }
  catch { return null; }
  // Grosses are keyed by SLUG, not show id. Build a slug→show map for BW shows
  // with valid this-week data. status 'open' OR 'closed' — NOT 'open' only.
  // Mirrors src/app/box-office/page.tsx's inclusion exactly: "Include any show
  // with thisWeek data (not just 'open' — shows that closed during the
  // reporting week still have valid grosses for that week)". A stricter
  // 'open'-only filter here silently drops a show that just played its final
  // week from Top Gross/Capacity/ATP consideration even when its numbers win —
  // Ragtime closed 2026-08-16 (final-week capacity 100%/$233 ATP, both above
  // Hamilton's 99.8%/$201) and the newsletter still credited Hamilton with
  // "Highest Capacity" and "Top Average Ticket Price" while linking to the
  // /box-office page that correctly showed Ragtime ahead on both (user-flagged
  // 2026-08-23, contradicted its own linked page).
  const slugToShow = new Map();
  // Intentionally NOT isBroadwayCategory(): this must match isBroadwayShow()
  // in src/lib/data-core.ts (strict `category === 'broadway'`, no
  // missing-category fallback) — the same predicate that decides what
  // appears on the linked /box-office page. isBroadwayCategory() treats a
  // missing category as Broadway too, which would let this list diverge
  // from the page it links to again.
  shows.forEach(s => { if ((s.status === 'open' || s.status === 'closed') && s.category === 'broadway' && !isOperaShow(s) && s.slug) slugToShow.set(s.slug, s); });
  const entries = Object.entries(grosses.shows)
    .filter(([slug, g]) => slugToShow.has(slug) && g.thisWeek && g.thisWeek.gross > 0)
    .map(([slug, g]) => ({ slug, ...g.thisWeek, show: slugToShow.get(slug) }));
  if (entries.length < 3) return null;
  // Simple week-over-week — easier to grok than "vs market" framing.
  // Caveat: WoW alone is partly seasonal (school breaks, holidays lift everything).
  function wowChange(e, metric) {
    const prevKey = metric === 'gross' ? 'grossPrevWeek' : metric === 'capacity' ? 'capacityPrevWeek' : 'atpPrevWeek';
    if (!e[prevKey]) return null;
    const pct = ((e[metric] - e[prevKey]) / e[prevKey]) * 100;
    if (Math.abs(pct) < 1) return null;
    // An established show never swings >150% WoW on gross/ATP/capacity. A number
    // that large means the prior-week value is stale or corrupt (e.g. the 2026-06
    // grosses column-shift left last week's ATP at $8, producing "+2585% WoW").
    // Suppress rather than print an absurd badge.
    if (Math.abs(pct) > 150) return null;
    const sign = pct > 0 ? '+' : '−';
    const color = pct > 0 ? '#22c55e' : '#ef4444';
    return `<span style="font-size:10px;color:${color};font-weight:700;">${sign}${Math.abs(pct).toFixed(0)}% WoW</span>`;
  }
  const topGross = [...entries].sort((a, b) => b.gross - a.gross).slice(0, 1)[0];
  const topCap = [...entries].sort((a, b) => b.capacity - a.capacity).slice(0, 1)[0];
  const topAtp = [...entries].sort((a, b) => b.atp - a.atp).slice(0, 1)[0];
  function fmtPct(pct) {
    if (pct == null || !isFinite(pct)) return null;
    // Suppress sub-1% noise — "↓ 0%" reads as broken even when accurate.
    if (Math.abs(pct) < 1) return 'flat';
    const arrow = pct >= 0 ? '↑' : '↓';
    return `${arrow} ${Math.abs(pct).toFixed(0)}%`;
  }
  // Market-wide WoW/YoY from grosses-history.json total-market sums — the headline
  // figures BroadwayWorld / Playbill / broadwaynews publish (sum of ALL running shows
  // this week vs the prior week and the same week last year). The earlier per-show
  // like-for-like sum silently dropped shows that had closed, so it understated the
  // market — it showed ↓2% the week the market was actually down ~6% after three
  // closings (2026-07-05). Falls back to nulls (delta line omitted) if history is absent.
  function toISO(md) {
    // grosses.weekEnding is "M/D/YYYY"; grosses-history keys are "YYYY-MM-DD".
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec((md || '').trim());
    return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
  }
  function marketDeltas() {
    let weeks;
    try { weeks = JSON.parse(fs.readFileSync(path.join(repo, 'data/grosses-history.json'), 'utf8')).weeks; }
    catch { return { wow: null, yoy: null, curKey: null }; }
    const sum = (wk) => weekTotal(weeks, wk);
    const keys = Object.keys(weeks).sort();
    if (!keys.length) return { wow: null, yoy: null, curKey: null };
    const iso = toISO(grosses.weekEnding);
    const curKey = (iso && weeks[iso]) ? iso : keys[keys.length - 1];
    const ci = keys.indexOf(curKey);
    const prevKey = ci > 0 ? keys[ci - 1] : null;
    // Prior-year = the history week 52 weeks before curKey (none within ~10 days = no YoY).
    const yoyKey = priorYearWeekKey(keys, curKey);
    const cur = sum(curKey), prev = prevKey ? sum(prevKey) : null, yoy = yoyKey ? sum(yoyKey) : null;
    const pct = (a, b) => (a != null && b != null && b > 0) ? ((a - b) / b) * 100 : null;
    return { wow: pct(cur, prev), yoy: pct(cur, yoy), curKey };
  }
  const _md = marketDeltas();
  const wowStr = fmtPct(_md.wow);
  const yoyStr = fmtPct(_md.yoy);
  const marketDelta = [wowStr ? `${wowStr} WoW` : null, yoyStr ? `${yoyStr} YoY` : null].filter(Boolean).join(' · ');
  // Broadway grosses weeks end Sunday; label the week by that Sunday, as
  // BWW/Playbill do (scripts/lib/grosses-week-label.js handles Sunday keys
  // and legacy Monday keys).
  const weekLabel = grossesWeekLabel(_md.curKey, grosses.weekEnding);
  function row(label, entry, valueStr, sublabel, metric, isLast = false) {
    const vsm = wowChange(entry, metric);
    const borderStyle = isLast ? '' : 'border-bottom:1px solid rgba(255,255,255,0.05);';
    // Tightened: thumb 40→36, vertical padding 10→7. Each row ~10px shorter.
    return `<tr>
      <td valign="middle" width="68" style="padding:7px 8px 7px 0;${borderStyle}">${thumb(entry.show, 56)}</td>
      <td valign="middle" style="padding:7px 0;${borderStyle}">
        <div style="font-size:10px;color:#d4a574;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;">${label}</div>
        <div style="font-size:16px;color:#fff;font-weight:700;margin-top:1px;">${showLink(entry.show, entry.show.title)}</div>
        ${sublabel ? `<div style="font-size:11px;color:#9ca3af;margin-top:1px;">${sublabel}</div>` : ''}
      </td>
      <td valign="middle" width="90" align="right" style="padding:7px 0;${borderStyle}">
        <div style="font-size:16px;color:#fff;font-weight:700;">${valueStr}</div>
        ${vsm ? `<div style="margin-top:2px;">${vsm}</div>` : ''}
      </td>
    </tr>`;
  }
  _boxOfficeLede = { wow: _md.wow, topTitle: topGross.show.title, topId: topGross.show.id, topSlug: topGross.show.slug, topGross: topGross.gross };
  const rowsClean = [
    row('Top Gross',        topGross, '$' + (topGross.gross / 1000000).toFixed(2) + 'M', `${topGross.performances} perf`, 'gross'),
    row('Highest Capacity', topCap,   topCap.capacity.toFixed(1) + '%', topCap.attendance.toLocaleString() + ' attendees', 'capacity'),
    row('Top Average Ticket Price', topAtp, '$' + Math.round(topAtp.atp), '', 'atp', true),
  ].join('');
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:6px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rowsClean}</table>
    </td></tr>
    ${seeAllLink(`${SITE}/box-office`, 'See full box office')}
  </table>`;
  const subhead = [`Week of ${weekLabel}`, marketDelta].filter(Boolean).join(' · ');
  return sectionWrap(sectionHeading('Box Office', subhead, { href: 'https://broadwayscorecard.com/box-office' }), body);
}

// SECTION: Buzziest — uses canonical SocialPulseCard chrome (NOT critic score).
// Reads per-show .social.json files which contain the SocialPulsePayload schema
// (tier, rank, volume, sentiment %, platform breakdown).
function buzziestSection() {
  // Mirrors src/lib/social-pulse-display.ts's shouldShowSentiment/MIN_OPINION_SAMPLE —
  // duplicated (not imported) because this is a plain .mjs script and that file is
  // TypeScript. Keep in sync: a null/thin-sample % must never render as a real number
  // here either — the 2026-07-26 credibility audit found "0% positive" branded shows
  // with zero opinion-bearing posts, and the newsletter was an unaudited consumer of
  // the same `p`/`os` fields that had just been fixed on the web cards.
  // Object arg (not positional) so a transposed call site is a visible diff,
  // not a silent argument-order bug — same contract as the TS original.
  const MIN_OPINION_SAMPLE = 10;
  function shouldShowSentiment({ positivePct, opinionSample }) {
    if (typeof positivePct !== 'number' || !Number.isFinite(positivePct) || positivePct < 0 || positivePct > 100) {
      return false;
    }
    if (opinionSample === undefined || opinionSample === null) return true;
    return opinionSample >= MIN_OPINION_SAMPLE;
  }
  const TIER_RANK = { Buzzing: 0, Rising: 1, Steady: 2, BuildingBaseline: 2, Troubled: 3, Hidden: 99 };
  const TIER_DISPLAY = {
    Buzzing: { label: 'BUZZING', emoji: '🔥', color: '#f97316', sub: 'Trending hot right now' },
    Rising:  { label: 'RISING',  emoji: '📈', color: '#10b981', sub: 'Picking up momentum' },
    Steady:  { label: 'STEADY',  emoji: '⚪', color: '#3b82f6', sub: 'Consistent buzz' },
    BuildingBaseline: { label: 'STEADY', emoji: '⚪', color: '#3b82f6', sub: 'Consistent buzz' },
    Troubled:{ label: 'TROUBLED', emoji: '💔', color: '#ef4444', sub: 'Negative chatter outweighs positive' },
  };
  // BRO-3555 — Social Buzz rank box renders as a flat PNG (badgeImg pattern
  // from BRO-1392), not a styled <div>: same Gmail-iOS-dark-mode text/bg
  // inversion mismatch as the score badges. `id` maps to a fixed color row
  // on the route (RANK_COLORS in src/app/api/newsletter-badge/route.tsx);
  // `shadow` is a local-only decorative box-shadow color (never crosses the
  // wire) kept in sync with the same buckets for the drop-shadow tint.
  function rankBadgeColor(pos, total) {
    if (!total) return { id: 'none', shadow: '#374151' };
    const pct = pos / total;
    if (pct <= 0.1) return { id: 'top10', shadow: '#f59e0b' };
    if (pct <= 0.2) return { id: 'top20', shadow: '#f97316' };
    if (pct <= 0.4) return { id: 'top40', shadow: '#10b981' };
    if (pct <= 0.6) return { id: 'top60', shadow: '#3b82f6' };
    return { id: 'rest', shadow: '#475569' };
  }
  function parseRank(r) {
    if (!r) return null;
    const m = /^(\d+)\/(\d+)\s+(.+)$/.exec(r);
    if (!m) return null;
    return { position: +m[1], total: +m[2], market: m[3] };
  }
  // Load social pulse for open BW/OB shows. .social.json keyed by SHOW ID.
  // Only 'open'/'previews' shows are eligible: the social-pulse fetcher
  // (scripts/lib/list-running-shows.js) only refreshes running shows, so an
  // 'upcoming' or 'closed' show carries a frozen .social.json that would
  // surface stale data every week under the "last 7 days" heading.
  // (School Girls; Or, The African Mean Girls Play was stuck at its 2026-04-13
  // fetch for 6+ weeks because it's upcoming — opens 2026-09-08.)
  // Staleness guard below is the belt-and-suspenders backstop in case the
  // weekly cron skips a still-running show.
  const socialDir = path.join(repo, 'public/data/shows');
  // Reject pulse data fetched more than 10 days before this newsletter's week
  // end. The cron runs Mondays; fresh data is at most ~7 days old, +3 days slack
  // for a late/missed cron. Computed off argDate (not Date.now) to stay deterministic.
  const pulseStaleCutoff = new Date(weekEndDate); pulseStaleCutoff.setDate(pulseStaleCutoff.getDate() - 10);
  const candidates = [];
  shows.forEach(s => {
    if (!['open', 'previews'].includes(s.status)) return;
    if (s.category !== 'broadway' && s.category !== 'off-broadway') return;
    if (isOperaShow(s)) return;
    const f = path.join(socialDir, s.id + '.social.json');
    if (!fs.existsSync(f)) return;
    try {
      const sp = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (sp.t === 'Hidden') return;
      // Skip stale pulse data — `u` is the fetchedAt ISO timestamp.
      const fetchedAt = sp.u ? new Date(sp.u) : null;
      if (!fetchedAt || Number.isNaN(fetchedAt.getTime()) || fetchedAt < pulseStaleCutoff) return;
      candidates.push({ show: s, sp, rank: parseRank(sp.r) });
    } catch {}
  });
  if (!candidates.length) return null;
  // Sort: rank position only (lower = better). Keeps the list consecutive
  // (#1, #2, #3) rather than tier-grouped (#1, #3, #4) which surprises readers.
  // The tier label + emoji still surfaces the Buzzing/Rising distinction visually.
  candidates.sort((a, b) => {
    const ra = a.rank?.position ?? 999;
    const rb = b.rank?.position ?? 999;
    if (ra !== rb) return ra - rb;
    return (b.sp.v || 0) - (a.sp.v || 0);
  });
  const top = candidates[0];
  const display = TIER_DISPLAY[top.sp.t] || TIER_DISPLAY.Steady;
  const rankColors = top.rank ? rankBadgeColor(top.rank.position, top.rank.total) : null;
  // Real brand favicons via Google s2 — same pattern used for the Outlier outlet logo.
  // PNG, hosted, no email-client SVG compat issues.
  // Tiny inline platform glyphs — same line as mentions count, very small.
  // Used to be a standalone row of larger badges; collapsed here per design feedback
  // (hero card was too tall) — readers still get the "which platforms" signal.
  function platformGlyph(key, count) {
    if (!count) return '';
    const domain = { reddit: 'reddit.com', x: 'x.com', tiktok: 'tiktok.com', instagram: 'instagram.com' }[key];
    if (!domain) return '';
    return `<img src="https://www.google.com/s2/favicons?domain=${domain}&sz=64" alt="" width="12" height="12" style="display:inline-block;border-radius:2px;vertical-align:-2px;margin-right:3px;background:#fff;">`;
  }
  const xCount = top.sp.xv || top.sp.pl?.x || 0;
  const activePlatforms = [
    ['reddit', top.sp.pl?.r || 0],
    ['x', xCount],
    ['tiktok', top.sp.pl?.tt || 0],
    ['instagram', top.sp.pl?.ig || 0],
  ].filter(([, c]) => c > 0);
  const glyphs = activePlatforms.map(([k]) => platformGlyph(k, 1)).join('');
  const showSentiment = shouldShowSentiment({ positivePct: top.sp.p, opinionSample: top.sp.os });
  const sentPct = showSentiment ? top.sp.p : 0;
  // Sentiment bar + inline meta (platforms + mentions on one small line).
  // Hidden entirely (no bar, no %) when there's no trustworthy evidence behind it —
  // matches SocialPulseCard/TrendingShowCard on the site.
  const sentBar = showSentiment
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:6px;">
    <tr><td style="height:8px;background:rgba(255,255,255,0.05);border-radius:4px;overflow:hidden;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
        <td style="width:${sentPct}%;height:8px;background:linear-gradient(90deg,#6366f1 0%,#3b82f6 50%,#10b981 100%);"></td>
        <td style="width:${100-sentPct}%;height:8px;background:transparent;"></td>
      </tr></table>
    </td></tr>
  </table>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:6px;"><tr>
    <td align="left" style="font-size:11px;color:#d1d5db;font-weight:600;">${sentPct}% positive</td>
    <td align="right" style="font-size:11px;color:#6b7280;">${glyphs}${top.sp.v || 0} mentions</td>
  </tr></table>`
    : `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:6px;"><tr>
    <td align="right" style="font-size:11px;color:#6b7280;">${glyphs}${top.sp.v || 0} mentions</td>
  </tr></table>`;
  // Top 3 mini-cards: tier emoji + show + rank
  // Tier label moves ABOVE the rank box (same pattern as critic-score tier labels
  // sitting above the score badge in opening-card score columns).
  const restRows = candidates.slice(1, 3).map((c, i, arr) => {
    const d = TIER_DISPLAY[c.sp.t] || TIER_DISPLAY.Steady;
    const rc = c.rank ? rankBadgeColor(c.rank.position, c.rank.total) : null;
    const isLast = i === arr.length - 1;
    const rowShowSentiment = shouldShowSentiment({ positivePct: c.sp.p, opinionSample: c.sp.os });
    const ment = c.sp.v || 0;
    const metaLine = rowShowSentiment ? `${c.sp.p}% positive · ${ment} mentions` : `${ment} mentions`;
    // Tighter padding on #2/#3 rows + drop the redundant "of N" subtitle —
    // it's already on the hero. Frees ~14px per row of vertical space.
    return `<tr>
      <td valign="middle" width="68" style="padding:6px 10px 6px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">${thumb(c.show, 56)}</td>
      <td valign="middle" style="padding:6px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">
        <div style="font-size:14px;font-weight:700;color:#fff;line-height:1.25;">${showLink(c.show, c.show.title)} ${marketPill(c.show.category)}</div>
        <div style="font-size:11px;color:#9ca3af;margin-top:2px;">${metaLine}</div>
      </td>
      ${rc && c.rank ? `<td valign="middle" width="60" align="center" style="padding:6px 0;${!isLast?'border-bottom:1px solid rgba(255,255,255,0.05);':''}">
        <div style="font-size:9px;font-weight:700;color:${d.color};letter-spacing:0.06em;text-transform:uppercase;margin-bottom:3px;">${d.label}</div>
        ${rankBadgeImg({ tierId: rc.id, position: i + 2, size: 36, fontSize: 14, radius: 8, shadow: `0 2px 6px ${rc.shadow}55` })}
      </td>` : '<td></td>'}
    </tr>`;
  }).join('');
  // Hero mirrors the #2/#3 row layout: thumb left, title block middle, tier
  // label + rank box right. Sentiment bar lives below the row so the hero stays
  // visually consistent with the rest of the card stack across the email.
  const heroRow = `<tr>
      <td valign="middle" width="68" style="padding:6px 10px 6px 0;">${thumb(top.show, 56)}</td>
      <td valign="middle" style="padding:6px 0;">
        <div style="font-size:16px;font-weight:700;color:#fff;line-height:1.25;">${showLink(top.show, top.show.title)} ${marketPill(top.show.category)}</div>
        <div style="font-size:11px;color:#9ca3af;margin-top:3px;">${top.rank ? `in <span style="color:#d1d5db;font-weight:600;">${top.rank.market}</span> social buzz` : display.sub}</div>
      </td>
      ${rankColors && top.rank ? `<td valign="middle" width="60" align="center" style="padding:6px 0;">
        <div style="font-size:9px;font-weight:700;color:${display.color};letter-spacing:0.06em;text-transform:uppercase;margin-bottom:2px;">${display.label}</div>
        ${rankBadgeImg({ tierId: rankColors.id, position: top.rank.position, size: 40, fontSize: 15, radius: 8, shadow: `0 2px 6px ${rankColors.shadow}55` })}
        <div style="font-size:9px;color:#9ca3af;margin-top:2px;font-weight:500;">of ${top.rank.total}</div>
      </td>` : `<td valign="middle" width="60" align="center" style="padding:6px 0;">
        <div style="width:40px;height:40px;border-radius:8px;background:${display.color}22;text-align:center;line-height:40px;font-size:20px;">${display.emoji}</div>
      </td>`}
    </tr>`;
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:8px 16px 4px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${heroRow}</table>
      ${sentBar}
    </td></tr>
    ${restRows ? `<tr><td style="padding:12px 16px 0;"><div style="border-top:1px solid rgba(255,255,255,0.1);"></div></td></tr>
    <tr><td style="padding:4px 16px 8px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${restRows}</table></td></tr>` : ''}
    ${seeAllLink(`${SITE}/audience-buzz`, 'See the full Social Buzz')}
  </table>`;
  return sectionWrap(sectionHeading('Social Buzz', 'last 7 days', { href: `${SITE}/audience-buzz` }), body);
}

// SECTION: Season Standing — rank a newly-opened BW show against the season's same-category peers
function seasonStandingFor(openedShow, isReopening) {
  // ONLY for NEW (non-revival), non-reopening shows — see
  // isEligibleForSeasonStanding() for why reopenings are skipped rather than
  // re-anchored (BRO-2564).
  if (!isEligibleForSeasonStanding(openedShow, isReopening)) return null;
  // Same season = the real Broadway season (Memorial Day to Memorial Day, scripts/lib/broadway-seasons.js)
  // that openedShow's own opening date falls in — the SAME boundary getSeasonSlug()
  // uses for the site's "This Season" browse pages/rank cells. Was previously a rolling
  // "12 months before weekEnd" window, which happily spanned a season boundary: a show
  // that opened in the first days of a brand-new season (e.g. late Aug) got compared
  // against shows from the tail of the PRIOR season (as late as the previous Sep),
  // reading as "New Plays This Season" while actually mixing two different seasons
  // (owner-flagged, 2026-08-30 — Paranormal Activity opened Aug 25 2026, the start of
  // 2026-27, and was shown ranked against Punch/Giant/etc. from the 2025-26 season).
  const openedSeason = getSeasonForDate(openedShow.openingDate);
  const { start: seasonStartDate, end: seasonEndDate } = getSeasonDates(openedSeason);
  const seasonStartStr = seasonStartDate.toISOString().slice(0, 10);
  const seasonEndStr = seasonEndDate.toISOString().slice(0, 10);
  const peers = shows.filter(s =>
    s.category === 'broadway'
    && s.type === openedShow.type
    && !!s.isRevival === !!openedShow.isRevival
    && s.openingDate
    && s.openingDate >= seasonStartStr
    && s.openingDate <= seasonEndStr
    && s.openingDate <= weekEndStr
  );
  if (peers.length < 3) return null;
  const scored = peers.map(s => ({ s, agg: aggregateScore(s.id) })).filter(x => x.agg && x.agg.count >= minReviews(x.s));
  if (scored.length < 3) return null;
  scored.sort((a, b) => b.agg.avg - a.agg.avg);
  // Category label
  const typeWord = resolveShowFormatForShow(openedShow).title;
  const seasonLabel = openedShow.isRevival ? `${typeWord} Revivals This Season` : `New ${typeWord}s This Season`;
  const rows = scored.slice(0, 8).map((x, i, arr) => {
    const isHighlight = x.s.id === openedShow.id;
    const isLast = i === arr.length - 1;
    const rank = i + 1;
    // Highlight row gets brand-gold left rule, slight bg tint, and JUST OPENED chip
    const rowBg = isHighlight ? 'background:rgba(212,165,116,0.06);' : '';
    const leftBorder = isHighlight ? 'border-left:3px solid #d4a574;padding-left:9px;' : 'padding-left:12px;';
    return `<tr>
      <td valign="middle" width="32" style="padding:10px 6px 10px 0;text-align:center;${rowBg}${leftBorder}">
        <div style="font-size:14px;font-weight:700;color:${isHighlight ? '#d4a574' : '#6b7280'};">${rank}</div>
      </td>
      <td valign="middle" width="48" style="padding:10px 10px 10px 0;${rowBg}">
        ${thumb(x.s, 56, { ring: isHighlight ? '#d4a574' : null })}
      </td>
      <td valign="middle" style="padding:10px 0;${!isLast ? 'border-bottom:1px solid rgba(255,255,255,0.05);' : ''}${rowBg}">
        <div style="font-size:14px;font-weight:${isHighlight ? '700' : '600'};color:${isHighlight ? '#fff' : '#f3f4f6'};line-height:1.3;">${showLink(x.s, x.s.title)}</div>
        ${/* BRO-3560 — outline chip, not a filled bg+text pair: same Gmail-iOS
           dark-mode bug class as BRO-1392/BRO-3555 (a colored background with
           separately-styled text can flip independently and lose contrast),
           but this chip is variable-width text so it doesn't fit the fixed-
           size PNG badge pattern those used. Dropping the background instead
           of baking a raster removes the vulnerable pair entirely — a single
           color used for both border and text is the same safe category as
           the plain colored prose text already used elsewhere in this email
           (e.g. the tier labels above), which has never needed the PNG fix. */
        isHighlight ? '<div style="display:inline-block;margin-top:4px;padding:1px 6px;border:1px solid #d4a574;border-radius:999px;color:#d4a574;font-size:9px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Just opened</div>' : ''}
        <div style="font-size:11px;color:#9ca3af;margin-top:${isHighlight ? '4' : '2'}px;">${isReturnRun(x.s) ? 'Reopened' : 'Opened'} ${fmt(x.s.openingDate)} · ${x.agg.count} reviews</div>
      </td>
      <td valign="middle" width="48" align="right" style="padding:10px 12px 10px 0;${!isLast ? 'border-bottom:1px solid rgba(255,255,255,0.05);' : ''}${rowBg}">
        ${smallBadge(x.agg.avg, 48, x.s)}
      </td>
    </tr>`;
  }).join('');
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:4px 4px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table>
    </td></tr>
  </table>`;
  return sectionWrap(sectionHeading(`${seasonLabel}: how ${openedShow.title} stacks up`), body);
}

// Tracks whether London Openings contains a Critical Gold show this week.
// Set as side-effect of londonSection() so the assembly block can promote the
// section to an early slot (right after NYC openings) — same pattern as
// `_upcomingHasBroadway` for Coming Up.
let _londonHasGoldOpening = false;

// SECTION: From London — show market label per show.
// When a West End show opens to Critical Gold (≥85), it earns the full
// `showRow` treatment (poster + score badge + venue) and the section floats
// up next to the NYC opening cards. Non-gold shows keep the compact layout.
// The week's biggest WE opening STORY — single source of truth shared by the
// subject/lede candidate input (weGoldOpenings, assembly block) and the card
// order in londonSection. Most-reviewed first: marquee openings draw more
// critics, so review count is the "biggest event" signal — sorting by score
// alone let a 3-review dance revival outrank an 18-review marquee premiere
// (owner, 2026-08-02). Raw score breaks count ties. The US edition keeps its
// >=75 subject-eligibility gate. Before this helper, the subject pick among
// equal-weight WE openings fell to shows.json insertion order — an accident.
// NEWSLETTER_WE_LEAD=<showId> is a manual editor override (mirrors
// NEWSLETTER_OB_LEAD): floats that show to story #1 regardless of count.
// West End (the full-scale venue tier) always ranks ahead of Off West End
// (the smaller-venue tier) — mirrors Broadway always ranking ahead of
// Off-Broadway. Shared by weOpeningStories() and londonSection() so the lead
// story, the card order, and the subject/lede (newsworthiness.mjs mirrors
// this same tier split) can never disagree about which show is "first."
function weTierRank(category) { return category === 'west-end' ? 0 : 1; }

// Grace window (mirrors offBroadwayOpenings()'s 14-day catch-up): a WE/OWE
// show whose openingDate falls in-week always qualifies; one that opened up
// to 14 days earlier still qualifies IF it hasn't already been featured in a
// recent issue whose week ended on/after its opening (openingAlreadyCovered,
// grace-window.mjs; BRO-8520). Without this, a show that opens late in the
// week and only crosses minReviews() after that Saturday's cron has already
// run (e.g. As You Like It - Globe: opened Aug 21, still only had 2 reviews
// at the Aug 22 11:30 UTC cron, didn't cross the 5-review threshold until
// Aug 23) falls through permanently — inWeek() never matches again the
// following week since its openingDate has moved out of window.
const LONDON_GRACE_DAYS = 14;
function inLondonOpeningWindow(s) {
  if (inWeek(s.openingDate)) return true;
  if (!s.openingDate) return false;
  // A catch-up is there so readers can still go. One whose run ended before the
  // send day is not news (2026-12-27: Yippee Ki Yay, closed Dec 19, took a card
  // in both editions). Openings from this week always stay (owner, 2026-08-09).
  if (runEndedBefore(s, weekEndStr)) return false;
  return s.openingDate >= _daysBefore(LONDON_GRACE_DAYS) && s.openingDate < weekStartStr && !openingAlreadyCovered(s);
}

function weOpeningStories() {
  const ranked = shows
    .filter(s => (s.category === 'west-end' || s.category === 'off-west-end') && !isOperaShow(s) && inLondonOpeningWindow(s) && !excludedShowIds.has(s.id))
    .map(s => ({ s, agg: aggregateScore(s.id), isCatchUp: !isWeekNews(s) }))
    .filter(x => x.agg && x.agg.count >= minReviews(x.s) && hasFreshRunCoverage(x.s) && (IS_WE || quietBroadwayWeek || x.agg.avg >= 75))
    // Genuine in-week openings always outrank a grace-window catch-up show
    // (openingDate outside this week — see inLondonOpeningWindow()), however
    // many reviews the catch-up show has: a catch-up show is there to be
    // caught, not to steal this week's subject/lede from the real story.
    .sort((a, b) => (Number(a.isCatchUp) - Number(b.isCatchUp))
      || (weTierRank(a.s.category) - weTierRank(b.s.category))
      || ((b.agg.count ?? 0) - (a.agg.count ?? 0)) || ((b.agg.raw ?? b.agg.avg) - (a.agg.raw ?? a.agg.avg)));
  const weLead = (process.env.NEWSLETTER_WE_LEAD || '').trim();
  if (weLead) {
    const i = ranked.findIndex(x => x.s.id === weLead);
    if (i > 0) ranked.unshift(ranked.splice(i, 1)[0]);
  }
  return ranked;
}

function londonSection() {
  // Opera is not West End theatre (owner, 2026-11-08: ENO's Iphigenie en
  // Tauride led the WE weekly's subject and hero card). It gets its own
  // Opera Openings section lower down, in both editions.
  const list = shows.filter(s => (s.category === 'west-end' || s.category === 'off-west-end') && !isOperaShow(s) && inLondonOpeningWindow(s) && !excludedShowIds.has(s.id));
  if (!list.length) return null;
  const withScore = list.map(s => ({ s, agg: aggregateScore(s.id), isCatchUp: !isWeekNews(s) })).filter(x => x.agg && x.agg.count >= minReviews(x.s) && hasFreshRunCoverage(x.s));
  if (!withScore.length) return null;
  // Sort: genuine in-week openings before grace-window catch-up shows (see
  // weOpeningStories()), then West End before Off West End (see weTierRank),
  // then Gold first, then by score desc. When the DISPLAYED (rounded) scores
  // tie, rank the better-reviewed show first — more reviews is a more
  // settled verdict — rather than letting a sub-point raw difference decide
  // order (Sinatra 64 on 29 reviews should sit above Archduke 64 on 7).
  withScore.sort((a, b) => {
    const ac = Number(a.isCatchUp), bc = Number(b.isCatchUp);
    if (ac !== bc) return ac - bc;
    const at = weTierRank(a.s.category), bt = weTierRank(b.s.category);
    if (at !== bt) return at - bt;
    const ag = isGoldTier(a.agg.avg, a.s.category) ? 1 : 0;
    const bg = isGoldTier(b.agg.avg, b.s.category) ? 1 : 0;
    if (ag !== bg) return bg - ag;
    const ar = a.agg.raw ?? a.agg.avg, br = b.agg.raw ?? b.agg.avg;
    if (Math.round(ar) === Math.round(br)) return (b.agg.count ?? 0) - (a.agg.count ?? 0);
    return br - ar;
  });
  // The subject/lede names weOpeningStories()[0] — that show must also be the
  // FIRST card, or the email contradicts its own subject line (owner,
  // 2026-08-02: subject said Tao of Glass, cards led with Brainiac Live).
  // Float it to the front; the rest keep the gold-first/score-desc order.
  // (WE edition: catch-ups then move under "Also opened recently" below,
  // except the lede show itself, which stays the first full card.)
  // WE edition only: in the US edition the subject rarely names a London show
  // (WE_OPENING_SECONDARY_BASE ranks below every NY opening), so reordering
  // its London cards for a subject that never mentions them is noise.
  // Also float on a quiet Broadway week: that's exactly when weOpeningStories()
  // (relaxed >=75 gate, see quietBroadwayWeek above) can drive the BW-edition
  // subject/lede too, and without this float its own separate sort (gold-tier
  // first, then rounded score) can disagree with weOpeningStories() on which
  // show is #1 — the subject/lede would then name a show that isn't the
  // first "London Openings" card (second-opinion review, 2026-09-07: the
  // exact BRO-273 class this float already fixes for the WE edition, left
  // open here when this fallback was first added).
  const ledeStory = (IS_WE || quietBroadwayWeek) ? weOpeningStories()[0] : null;
  if (ledeStory) {
    const li = withScore.findIndex(x => x.s.id === ledeStory.s.id);
    if (li > 0) withScore.unshift(withScore.splice(li, 1)[0]);
  }
  // Broadway edition: cap (owner, 2026-12-14, BRO-9314). Only the shown cards
  // are marked featured, so a capped show stays eligible for next week.
  // Any London show the subject/lede can name (weOpeningStories() drives it on
  // a quiet Broadway week) is kept even past the cap, so the lede-in-body
  // pre-send gate never trips on a capped card.
  let _londonExtra = 0;
  if (!IS_WE && withScore.length > BEYOND_NYC_MAX) {
    const ledeIds = new Set(quietBroadwayWeek ? weOpeningStories().slice(0, 5).map(x => x.s.id) : []);
    const kept = withScore.filter((x, i) => i < BEYOND_NYC_MAX || ledeIds.has(x.s.id));
    _londonExtra = withScore.length - kept.length;
    withScore.splice(0, withScore.length, ...kept);
  }
  _londonHasGoldOpening = withScore.some(x => isGoldTier(x.agg.avg, x.s.category));
  // Mark featured (mirrors offBroadwayOpenings()) so next week's
  // inLondonOpeningWindow() grace window — via openingAlreadyCovered(), sourced from
  // this issue's persisted featuredShowIds — doesn't re-surface a show
  // that's already been rendered here. Without this, every WE/OWE opening
  // stayed eligible for up to 14 more days and could out-rank (by review
  // count) the following week's actual in-week lead story — caught by
  // we-opening-stories.test.mjs (Trainspotting the Musical, opened Jul 22,
  // outranking the real Jul 27 week's Tao of Glass lead).
  markFeatured(...withScore.map(x => x.s.id));
  markOpening('london-openings', withScore.map(x => x.s));
  // Every opening is a full feature card — same large size for all opening
  // shows (user 2026-07-11). The old gold-hero / non-gold-compact split (which
  // rendered e.g. Allegra as a small row next to a big Jesus Christ Superstar
  // card) is gone; showRow already renders the real tier badge, not the gold
  // shimmer, so a non-gold opening shows its actual colour.
  const seeAll = seeAllLink(`${SITE}/west-end`, _londonExtra ? `See ${_londonExtra} more London opening${_londonExtra === 1 ? '' : 's'}` : 'Explore the full West End Scorecard', { color: '#f472b6' });
  const seeAllCard = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" style="background:#1a1a24;border-radius:16px;border:1px solid rgba(244,114,182,0.18);">${seeAll}</table>`;
  // WE edition: shows that opened in the two weeks BEFORE this one (grace
  // window catch-ups) go under their own "Also opened recently" heading, so
  // the main heading only holds this week's openings and matches the lede's
  // "N openings" count (owner, 2026-11-29: the intro said 9 openings over a
  // list of 18). The BW edition's London Openings keeps one list.
  // The lede show (floated above) always stays a full card under the main
  // heading, even when NEWSLETTER_WE_LEAD names a catch-up, so the subject
  // never names a show buried in the compact block below.
  const ledeEntry = ledeStory ? withScore.find(x => x.s.id === ledeStory.s.id) : null;
  const isLate = (x) => IS_WE && x.isCatchUp && !(ledeEntry && x === ledeEntry && withScore.some(y => !y.isCatchUp));
  const fresh = withScore.filter(x => !isLate(x));
  const late = withScore.filter(isLate);
  // Heading must match the cards (owner, 2026-11-08: "Opened in the West End"
  // over a list of only Off West End shows read as an error).
  // Comedy, dance, magic... are not plays or musicals, so they get a section of their own (owner,
  // 2026-12-21). It follows the theatre cards unless the lede show is one of them: the subject's
  // show must stay the first card.
  const isEvent = (x) => isEventShow(x.s);
  const events = IS_WE ? fresh.filter(isEvent) : [];
  const theatre = IS_WE ? fresh.filter(x => !isEvent(x)) : fresh;
  const _cats = new Set(theatre.map(x => x.s.category));
  const weHeading = _cats.size > 1 ? 'Opened in London' : _cats.has('off-west-end') ? 'Opened Off West End' : 'Opened in the West End';
  const eventsHtml = events.length
    ? sectionWrap(sectionHeading('Comedy, Dance &amp; Events', null, { href: `${SITE}/browse/london-comedy-dance-events` }),
      events.map(x => showRow(x.s, { showMarket: true })).join('') + (theatre.length || late.length ? '' : seeAllCard))
    : '';
  const mainHtml = theatre.length
    ? sectionWrap(sectionHeading(IS_WE ? weHeading : 'London Openings', null, { href: `${SITE}/west-end` }),
      theatre.map(x => showRow(x.s, { showMarket: true })).join('') + (late.length ? '' : seeAllCard))
    : '';
  const lateHtml = late.length
    ? sectionWrap(sectionHeading('Also opened recently'),
      `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg" style="margin-bottom:12px;">
    <tr><td style="padding:4px 16px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${recentOpeningRows(late.map(x => ({ s: x.s, a: x.agg })))}</table></td></tr>
  </table>` + seeAllCard)
    : '';
  const eventLeads = ledeEntry && events.includes(ledeEntry);
  return (eventLeads ? eventsHtml + mainHtml : mainHtml + eventsHtml) + lateHtml;
}

// Grace window for the WE edition's Broadway section — mirrors
// inLondonOpeningWindow() (14-day catch-up, suppressed once a prior WE issue
// covered its opening: openingAlreadyCovered()). _priorIssues is edition-scoped
// (see _issueEdition), so this reads the WE edition's OWN history, never the
// BW edition's.
function inBroadwayOpeningWindowForWE(s) {
  if (inWeek(s.openingDate)) return true;
  if (!s.openingDate) return false;
  return s.openingDate >= _daysBefore(14) && s.openingDate < weekStartStr && !openingAlreadyCovered(s);
}

// SECTION: Broadway Openings for the West End edition — mirrors London
// Openings in the NYC edition (owner request 2026-08-31): West End
// subscribers get a secondary feed of what opened on Broadway that week.
// Broadway category ONLY, never Off-Broadway — asymmetric from
// londonSection(), which includes both West End AND Off West End.
// Self-gates on IS_WE (returns null immediately for the Broadway edition
// run) rather than relying on the call site to skip it — bwO/obO were
// unconditionally called until 2026-08-30 (BRO-2573), which fired
// markFeatured() on every NYC opening even in WE runs where the output was
// never rendered, polluting the WE edition's OWN featuredShowIds with
// Broadway/OB ids. This function must not reintroduce that failure mode in
// reverse (a Broadway-run call polluting WE-only state), so self-gating is
// the safer default even though today's call site already only needs the
// WE-edition value.
// Returns { html, list } — mirrors broadwayOpenings()/offBroadwayOpenings()'s
// shape (BRO-2598) so the newsworthiness scorer's bwOpenings candidate feed
// can consume the SAME shows this section renders (lede ⊆ body), the way
// bwO.list already feeds the Broadway edition's own bwOpenings candidates.
function weBroadwaySection() {
  if (!IS_WE) return { html: null, list: [] };
  const list = shows.filter(s => isBroadwayCategory(s) && inBroadwayOpeningWindowForWE(s) && notFeatured(s.id));
  if (!list.length) return { html: null, list: [] };
  const withScore = list
    .map(s => ({ s, agg: aggregateScore(s.id), isCatchUp: !isWeekNews(s) }))
    .filter(x => x.agg && x.agg.count >= minReviews(x.s) && hasFreshRunCoverage(x.s));
  if (!withScore.length) return { html: null, list: [] };
  // Sort: genuine in-week openings before grace-window catch-up shows, then
  // Gold first, then by score desc, ties broken by review count — same
  // ordering rules as londonSection() minus the WE-only tier split (this
  // section is single-category).
  withScore.sort((a, b) => {
    const ac = Number(a.isCatchUp), bc = Number(b.isCatchUp);
    if (ac !== bc) return ac - bc;
    const ag = isGoldTier(a.agg.avg, 'broadway') ? 1 : 0;
    const bg = isGoldTier(b.agg.avg, 'broadway') ? 1 : 0;
    if (ag !== bg) return bg - ag;
    const ar = a.agg.raw ?? a.agg.avg, br = b.agg.raw ?? b.agg.avg;
    if (Math.round(ar) === Math.round(br)) return (b.agg.count ?? 0) - (a.agg.count ?? 0);
    return br - ar;
  });
  // Editorial override applies to both the cards and the subject candidate feed.
  const bwWeLead = (process.env.NEWSLETTER_BW_WE_LEAD || '').trim();
  if (bwWeLead) {
    const i = withScore.findIndex(x => x.s.id === bwWeLead);
    if (i > 0) withScore.unshift(withScore.splice(i, 1)[0]);
  }
  markFeatured(...withScore.map(x => x.s.id));
  markOpening('broadway-we', withScore.map(x => x.s));
  const cards = withScore.map(x => showRow(x.s)).join('');
  const seeAll = seeAllLink(SITE, 'Explore the full Broadway Scorecard', { color: '#d4a574' });
  const seeAllCard = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" style="background:#1a1a24;border-radius:16px;border:1px solid rgba(212,165,116,0.18);">${seeAll}</table>`;
  const html = sectionWrap(sectionHeading('Opened on Broadway', null, { href: SITE }), cards + seeAllCard);
  return { html, list: withScore.map(x => x.s) };
}

// SECTION: Opera Openings — mirrors London Openings (compact card, themed
// accent color, see-all link to /opera). Opera shows are excluded from every
// other section because their tier model (T1-flat) and audience expectations
// differ from theatre. Indigo/violet accent picks a color distinct from
// gold (NYC) and pink (London) so the three feeds read as siblings.
// market (Broadway edition only, owner 2026-12-14): 'nyc' keeps NYC opera
// (broadway/off-broadway category, e.g. the Met) in the NYC block; 'beyond'
// keeps the rest for the Beyond NYC band. WE edition passes nothing.
const isNycShow = (s) => isBroadwayCategory(s) || isOffBroadwayCategory(s);
function operaOpeningsSection(market) {
  // WE edition: London opera only (ENO, Royal Opera...), using the same
  // 14-day catch-up window as London Openings so an opera that opened late
  // last week and was never featured still gets its card. Broadway edition
  // keeps every in-week opera opening.
  const isLondon = (s) => s.category === 'west-end' || s.category === 'off-west-end';
  const list = shows.filter(s => isOperaShow(s) && !excludedShowIds.has(s.id)
    && (IS_WE ? (isLondon(s) && inLondonOpeningWindow(s)) : inWeek(s.openingDate))
    && (market === 'nyc' ? isNycShow(s) : market === 'beyond' ? !isNycShow(s) : true));
  if (!list.length) return null;
  // Opera carries the most priorRuns in the corpus (Met revivals:
  // carmen-off-broadway-2025 and don-giovanni-off-broadway-2025 both mix
  // 2023/2024 reviews into a later run), so this section needs the
  // fresh-run gate at least as much as the others (QA review, 2026-09-20).
  const withScore = list.map(s => ({ s, agg: aggregateScore(s.id) })).filter(x => x.agg && x.agg.count >= 3 && hasFreshRunCoverage(x.s));
  if (!withScore.length) return null;
  // This week's openings before grace-window catch-ups (same rule as London Openings).
  withScore.sort((a, b) => Number(!inWeek(a.s.openingDate)) - Number(!inWeek(b.s.openingDate)));
  if (market === 'beyond' && withScore.length > BEYOND_NYC_MAX) {
    // owner cap, BRO-9314: keep the best-reviewed (score, then review count)
    withScore.sort((a, b) => ((b.agg.raw ?? b.agg.avg) - (a.agg.raw ?? a.agg.avg)) || ((b.agg.count ?? 0) - (a.agg.count ?? 0)));
    withScore.splice(BEYOND_NYC_MAX);
  }
  const marketColor = '#a78bfa'; // indigo/violet — opera's accent
  if (IS_WE) markFeatured(...withScore.map(x => x.s.id)); // grace window: don't repeat next week
  markOpening('opera-openings', withScore.map(x => x.s));
  // All opening cards are the same large feature size (user 2026-07-11) —
  // mirrors London Openings. showRow renders the OPERA + market pills.
  const cards = withScore.map(x => showRow(x.s, { showMarket: true })).join('');
  const seeAll = seeAllLink(`${SITE}/opera`, 'Explore the full Opera Scorecard', { color: marketColor });
  const seeAllCard = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" style="background:#1a1a24;border-radius:16px;border:1px solid rgba(167,139,250,0.18);">${seeAll}</table>`;
  return sectionWrap(sectionHeading('Opera Openings', null, { href: `${SITE}/opera` }), cards + seeAllCard);
}

// SECTION: Trending This Week — show pages with the biggest WoW page-view
// growth. Earlier "Most-Read" version was sorted by raw views and Hamilton +
// Wicked won every week (evergreen blockbusters). Climbers surface MOVEMENT,
// which is what a weekly digest is for. Source: popular-pages.mjs runs a
// multi-range GA4 query and returns {slug, views, prior, growth} sorted by
// growth desc. Section silently skips when GA4 creds are missing or no show
// crosses the noise floor.
function mostReadSection(climberList) {
  if (!Array.isArray(climberList) || climberList.length === 0) return null;
  const items = [];
  for (const p of climberList) {
    const show = shows.find(s => s.slug === p.slug);
    if (!show) continue;
    if (!isPrimaryMarket(show)) continue;
    if (isOperaShow(show)) continue;
    const a = aggregateScore(show.id);
    const trendingMin = show.category === 'broadway' ? 5 : 5; // OB default is 3, too low for Trending
    const eligible = a && a.count >= trendingMin;
    if (!eligible) continue; // Trending list: scored shows only (user 2026-05-24)
    items.push({
      show,
      title: show.title,
      slug: show.slug,
      category: show.category,
      score: a.avg,
      views: p.views,
      prior: p.prior,
      growth: p.growth,
    });
    if (items.length >= 3) break;
  }
  if (!items.length) return null;
  // Format growth as "↑ 3.2× from last week" — multiplicative reads better
  // than raw delta when the base is small. Round to 1 decimal.
  const fmtGrowth = (g) => `↑ ${Math.round(g)}× from last week`;
  const rows = items.map((it, i, arr) => {
    const border = i < arr.length - 1 ? 'border-bottom:1px solid rgba(255,255,255,0.05);' : '';
    return `<tr>
    <td valign="middle" width="68" style="padding:7px 10px 7px 0;${border}">${thumb(it.show, 56)}</td>
    <td valign="middle" style="padding:7px 0;${border}">
      <a href="${SITE}/show/${it.slug}" style="text-decoration:none;display:block;">
        <div style="font-size:14px;font-weight:700;color:#fff;line-height:1.3;">${it.title} ${marketPill(it.show.category)}</div>
        <div style="font-size:11px;color:#22c55e;margin-top:2px;font-weight:600;">${fmtGrowth(it.growth)}</div>
      </a>
    </td>
    <td valign="middle" width="56" align="right" style="padding:7px 8px 7px 4px;${border}">
      ${smallBadge(it.score, 48, it.category)}
    </td>
  </tr>`;
  }).join('');
  const body = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#1a1a24" class="cardbg">
    <tr><td style="padding:4px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table>
    </td></tr>
  </table>`;
  return sectionWrap(sectionHeading('Trending This Week', 'biggest traffic gainers'), body);
}

// ──────────────────────────────────────────
// Section runner: every render goes through `sections.run(name, fn)` so we
// get a build report of which sections fired / which got skipped + why.
// Two sections (Broadway / Off-Broadway openings) return `{html, list}` so
// their `list` can be consumed by downstream sections (season standing).
// Those are called directly and recorded by passing the html through the runner.
const { pickNewlyScoredTours, tourWhereLine } = cjsRequire(path.join(scriptDir, '..', 'lib', 'newsletter-tours.js'));
const { createSectionRunner } = cjsRequire(path.join(scriptDir, '..', 'lib', 'newsletter-sections.js'));
const sections = createSectionRunner();

// ORDERING CONTRACT (do not reorder without care): sections that share the
// `featuredShowIds` cross-section de-dup MUST be CALLED in render order —
// openings → biggest-movers → closing-this-week → announced-closings →
// casting-updates. Each marks the shows it renders; later sections skip them.
// Reordering silently moves shows between sections (no crash). The subject/lede
// block (below) ALSO depends on bwO/obO being computed first — it reads
// bwO.list/obO.list, so it must stay after these calls.
//
// IS_WE-gated like every other Broadway/OB-only section (see the mover/clo/
// announced/box/commercial guards below, added 2026-07-12 for the exact same
// failure mode): sectionOrder never renders bwO.html/obO.html in the WE
// edition, but running them unconditionally still called markFeatured() on
// every NYC show that opened that week, polluting the WE edition's own
// data/newsletter-state.json featuredShowIds entry with Broadway/OB show ids
// alongside its real West End ones (found + fixed 2026-08-30 while tracing
// why a real NYC opening's own feature got suppressed weeks later).
const bwO = IS_WE ? { html: null, list: [], reopeningIds: new Set() } : broadwayOpenings();
const obO = IS_WE ? { html: null, list: [] } : offBroadwayOpenings();
// Subject/lede must describe the SAME shows the body actually renders. Use
// these lists (bwO.list / obO.list) — they already apply the review gate AND
// the OB 14-day grace window. Recomputing with the strict in-week window
// elsewhere was the bug that made the subject ignore Heated Rivalry (opened
// May 12, shown in the body) and fall back to an obscure closing.
// `let`, not `const`: the IS_WE branch is reassigned once weBwO (weBroadwaySection's
// own list) is available, a few dozen lines below (BRO-2598) — see that
// reassignment for why. Stays `[]` here in the interim, which is correct for
// quietBroadwayWeek immediately below (that flag is `!IS_WE && ...`, so the
// WE-branch's value never affects it either way).
let bwEvents = IS_WE ? [] : bwO.list.map(s => ({ show: s }));
const obEvents = IS_WE ? [] : obO.list.map(s => ({ show: s, isReopening: isReturnRun(s) }));
// A genuinely dead Broadway/Off-Broadway OPENINGS week (no new BW/OB show
// this week — a closing, mover, or recoupment can still be real news and
// will still outrank a relaxed-gate WE opening on weight; see the
// _bwOpener/`_leadIsWe` check below, which is what actually decides whether
// the "quiet week" framing sentence is honest). Declared here, immediately
// after bwO/obO, NOT further down near newsworthyInputs where it used to
// live: londonSection() (called a few dozen lines below) and
// weOpeningStories() both read this, and both run before the rest of this
// file's `const`s are initialized — moving it after them was a real
// ReferenceError (TDZ) waiting for the next `||` reorder (caught in review).
const quietBroadwayWeek = !IS_WE && bwEvents.length === 0 && obEvents.length === 0;
const otO = outOfTownOpenings(); // already IS_WE-gated inside its own body
sections.run('broadway-openings', () => bwO.html);
sections.run('offbroadway-openings', () => obO.html);
sections.run('out-of-town-openings', () => otO.html);
const tours = sections.run('new-tour-scores', () => newTourScoresSection());

const upcoming = sections.run('upcoming-openings', () => upcomingOpeningsSection());
// Broadway-only sections: SKIP them entirely in the West End edition. They
// aren't in the WE assembly, but running them still fires markFeatured() as a
// side-effect — which wrongly suppressed a WE show (Cyrano, a mover) from the
// catch-up section that IS rendered (2026-07-12). Don't run what won't render.
const mover = IS_WE ? null : sections.run('biggest-movers', () => biggestMoverSection());
let awardMover = IS_WE ? null : sections.run('award-score-movers', () => awardScoreMoversSection(EDITION));
const clo   = sections.run('closing-this-week', () => closingSection());
const announced = IS_WE ? null : sections.run('announced-closings', () => announcedClosingsSection());
const box      = IS_WE ? null : sections.run('box-office', () => boxOfficeSection());
const commercial = IS_WE ? null : sections.run('recoupment', () => commercialSection());
const bz   = sections.run('social-buzz', () => buzziestSection());
// Tony Predictions section REMOVED 2026-06-21 — see retired tonyWatchSection()
// comment above. The 2026-06-08 ceremony is over; this section never renders again.
// Beat the Critics promo shelf REMOVED 2026-06-14. It was a $200-TodayTix Tony
// pick-em contest tied to the 2026-06-08 ceremony; the ceremony has happened, so
// the promo is permanently retired and must never render again. (Was a
// date-gated section here; deleted outright rather than left dormant so a future
// ceremony date can't accidentally revive stale copy.)

const cas  = sections.run('casting-updates', () => castingSection());

const lon  = sections.run('london-openings', () => londonSection());
// weBwO is captured as a side effect of the sections.run() call below rather
// than computed beforehand — keeps weBroadwaySection() inside the runner's
// try/catch (a thrown error degrades to one skipped section, same as every
// other section here) instead of aborting the whole generate.mjs run.
let weBwO = { html: null, list: [] };
const bwWe = sections.run('broadway-we', () => { weBwO = weBroadwaySection(); return weBwO.html; });
const opera = sections.run('opera-openings', () => operaOpeningsSection(IS_WE ? undefined : 'nyc'));
const operaBeyond = IS_WE ? null : sections.run('opera-openings-beyond', () => operaOpeningsSection('beyond'));
// Runs AFTER london-openings + closing so its notFeatured() gate excludes both
// this week's hero openings and the closing-this-week rows (NEWSLETTER_CATCHUP_DAYS).
const catchup = sections.run('also-opened-recently', () => catchupOpeningsSection());
// West End openings must claim their shows before award movers, as Broadway
// openings already do above. Otherwise a new opening appears in both sections.
if (IS_WE) awardMover = sections.run('award-score-movers', () => awardScoreMoversSection(EDITION));

// Persist this issue's memory (mover + announced closings + everything featured)
// so next week's run suppresses repeats. Best-effort — never fail the build.
//
// MUST stay below EVERY section that calls markFeatured(), including the final
// West End award movers, london-openings, broadway-we and also-opened-recently
// (BRO-2606). This block used to sit above them, so the shows those sections
// featured never reached the persisted featuredShowIds and next week's
// lastFeaturedIds could not suppress them: the WE edition led with As You Like
// It and gave it the hero "Opened in the West End" card in the 2026-08-24 AND
// 2026-08-31 issues back to back. londonSection()'s own markFeatured() comment
// describes the mechanism ("via lastFeaturedIds, sourced from this issue's
// persisted featuredShowIds") that this ordering had silently disabled;
// BRO-2590's inBroadwayOpeningWindowForWE() grace window depended on it too.
// If you add a section that calls markFeatured(), put it ABOVE this block.
try {
  // Drop only THIS edition's entry for the week — keep the other edition's so
  // the two weeklies don't clobber each other's memory (they commit the same
  // file). slice(-24) keeps ~12 weeks × 2 editions.
  const _issues = (_priorState.issues || []).filter(i => !(i && i.weekStart === weekStartStr && _issueEdition(i) === EDITION));
  // A late rebuild of an already-sent week keeps what was sent (BRO-8561).
  const _prevIssue = (_priorState.issues || []).find(i => i && i.weekStart === weekStartStr && _issueEdition(i) === EDITION);
  _issues.push(_sentEdits.carrySentFields(_prevIssue, {
    weekStart: weekStartStr,
    edition: EDITION,
    moverShowIds: _moverShowIds,
    announcedClosingShowIds: _announcedShowIds,
    featuredShowIds: Array.from(featuredShowIds),
    awardMoverSnapshotDate: _awardMoverSnapshotDate,
  }));
  _issues.sort((a, b) => a.weekStart.localeCompare(b.weekStart));
  fs.writeFileSync(STATE_PATH, JSON.stringify({ issues: _issues.slice(-24) }, null, 2) + '\n');
} catch (e) { process.stderr.write('[newsletter] state write failed: ' + e.message + '\n'); }
const ravepan = sections.run('rave-pan-of-the-week', () => ravePanSection());

// Most-read show pages — real GA4 page-view data via popular-pages.mjs.
// Async because GA4 client returns a Promise. If creds missing or API errors,
// fetchPopularShowPages returns null and the section silently skips.
const { fetchPopularShowPages } = await import('./popular-pages.mjs');
// Anchor the Trending window to the issue's Saturday draft date (weekStart + 5;
// weekStartStr is the Monday). The newsletter drafts Saturday / sends Sunday, so
// a delayed run must still reflect the Saturday window — otherwise the GA growth
// window slides off the issue's week and the section empties (post-Tony-spike
// collapse was the trigger). See popular-pages.mjs.
const _trendingAsOf = (() => { const d = new Date(weekStartStr + 'T12:00:00'); d.setDate(d.getDate() + 5); return d.toISOString().slice(0, 10); })();
const popularList = await fetchPopularShowPages({ repo, days: 7, limit: 8, asOf: _trendingAsOf, slugMap: _currentRunSlugs });
const popular = sections.run('most-read-pages', () => mostReadSection(popularList));

// Season standing renders one card per qualifying BW opening (not strictly
// "a section"). Recorded as a single entry with the count baked in.
const seasonStandings = bwO.list.map(s => seasonStandingFor(s, bwO.reopeningIds.has(s.id))).filter(Boolean);
if (seasonStandings.length) {
  sections.run('season-standing', () => seasonStandings.join(''));
}

// Order (2026-05-24): openings → biggest movers → outlier (review news first)
// → closings → box office → recoupment → social buzz → tony predictions →
// casting → London → season standing → most-read pages.
// Outlier of the Week sits AFTER Tony Predictions per user direction
// (2026-05-24): it's a satisfying coda to the awards-prediction storyline
// rather than a top-of-email surprise.
// Opera Openings sits directly after London Openings — both are the
// "secondary market" feeds that read as siblings to NYC theatre.
// "Coming Up" follows the just-opened sections so the reader sees the past
// week's drama, then naturally looks ahead to what's next, before pivoting
// to score movers / box office / etc.
// "Coming Up" placement is conditional (user direction 2026-05-24):
//   • Has a Broadway show → top slot (right after the just-opened cards).
//   • OB-only slate → drop to bottom, just above Most-Read Pages — still
//     in the email for fans planning ahead, but not leading.
// London Openings placement: when a Critical Gold West End show opens, it
// earns a slot right next to the NYC opening cards (before movers). A Gold
// West End opening is as significant as a Gold NYC opening. Non-gold weeks:
// London stays at the bottom alongside opera/casting.
const upcomingTop = upcoming && _upcomingHasBroadway ? upcoming : null;
const upcomingBottom = upcoming && !_upcomingHasBroadway ? upcoming : null;

// Drop list (NEWSLETTER_DROP_SECTIONS) is a one-off lever for suppressing
// any section ad hoc. OPT_IN_SECTIONS is empty — tony-predictions was
// previously opt-in but is now always-on (returns null gracefully off-season).
const _dropEnv = (process.env.NEWSLETTER_DROP_SECTIONS || '').trim();
const _dropSet = new Set(_dropEnv ? _dropEnv.split(',').map(s => s.trim()).filter(Boolean) : []);
const _includeEnv = (process.env.NEWSLETTER_INCLUDE_SECTIONS || '').trim();
const _includeSet = new Set(_includeEnv ? _includeEnv.split(',').map(s => s.trim()).filter(Boolean) : []);
const OPT_IN_SECTIONS = new Set([]);
function _slot(name, html) {
  if (_dropSet.has(name)) return null;
  if (OPT_IN_SECTIONS.has(name) && !_includeSet.has(name)) return null;
  return html;
}
if (_dropSet.size) process.stderr.write(`[newsletter] dropping sections: ${[..._dropSet].join(', ')}\n`);
if (_includeSet.size) process.stderr.write(`[newsletter] opt-in sections: ${[..._includeSet].join(', ')}\n`);
// WE edition: a lean, West End-first order. No Box Office (no WE grosses feed),
// no Off-Broadway openings, no Recoupment / Announced-Closings / Season
// Standing. London opera gets its own Opera Openings section below Broadway. The WE openings (londonSection, relabeled "Opened in the West End")
// are the hero; Broadway (weBroadwaySection, "Opened on Broadway") is the
// secondary cross-market feed, placed right after Closing this Week — the
// same relative slot londonSection occupies in the Broadway edition's own
// order below (right after Closing/Announced Closings).
const sectionOrder = IS_WE ? [
  _slot('london-openings', lon),
  _slot('also-opened-recently', catchup),
  _slot('award-score-movers', awardMover),
  _slot('closing-this-week', clo),
  _slot('broadway-we', bwWe),
  // Opera has its own section, below the West End and Broadway theatre news
  // (owner, 2026-11-08), mirroring the Broadway edition.
  _slot('opera-openings', opera),
  _slot('rave-pan-of-the-week', ravepan),
  _slot('casting-updates', cas),
  _slot('upcoming-openings', upcomingTop || upcomingBottom),
  _slot('most-read-pages', popular),
].filter(Boolean) : [
  // NYC first, everything else after (owner, 2026-12-14): every NYC section
  // sits together, in the order Tom gave (Coming Up, Movers, Closing, Rave &
  // Pan, Trending, Box Office), then a "Beyond NYC" band holds out-of-town
  // tryouts, tours, London and opera. Replaces the 2026-07-12 "London after
  // closings" and 2026-05-24 "OB-only Coming Up drops to the bottom" rules.
  _slot('broadway-openings', bwO.html),
  _slot('offbroadway-openings', obO.html),
  _slot('upcoming-openings', upcoming),
  _slot('biggest-movers', mover),
  _slot('award-score-movers', awardMover),
  _slot('closing-this-week', clo),
  _slot('announced-closings', announced),
  // Social Buzz removed 2026-07-05 pending fix: mention-volume metric is
  // compressed into a ~170-210 band so the same show (Every Brilliant Thing)
  // holds #1 for weeks and the section reads as unchanged. Re-enable once the
  // social-pulse fetcher produces discriminating volumes. _slot('social-buzz', bz),
  _slot('rave-pan-of-the-week', ravepan),
  _slot('most-read-pages', popular),
  _slot('box-office', box),
  _slot('recoupment', commercial),
  _slot('opera-openings', opera), // NYC opera (the Met etc.); non-NYC opera sits in the band
  _slot('casting-updates', cas),
  ...(_dropSet.has('season-standing') ? [] : seasonStandings),
  beyondNycBlock([
    _slot('out-of-town-openings', otO.html),
    // Tours stay right after Out of Town (owner, 2026-11-02).
    _slot('new-tour-scores', tours),
    _slot('london-openings', lon),
    _slot('opera-openings-beyond', operaBeyond),
  ]),
].filter(Boolean);

const headerCounts = (IS_WE ? [] : [
  bwO.list.length ? `${bwO.list.length} BW opening${bwO.list.length!==1?'s':''}` : null,
  obO.list.length ? `${obO.list.length} OB` : null,
]).filter(Boolean).join(' · ') || 'A quiet week';

// Subject + lede are driven by a cross-section newsworthiness scorer
// (see ./newsworthiness.mjs). Each candidate feed is queried below and passed
// through `scoreCandidates`, which orders them by importance. The top 3 drive
// both the subject line and the editorial lede paragraph.
const { scoreCandidates, buildSubjectFromCandidates, buildLedeFromCandidates, buildLedeSentences } =
  await import('./newsworthiness.mjs');

// Gather candidate-source data from the same feeds the sections render from.
// Re-queries are cheap (everything is in-memory JSON already loaded).
// Compute the opening EVENTS (with isReopening flag) for the scorer so its
// verbiage matches the section's "Reopened" verb. broadwayOpenings()/
// offBroadwayOpenings() return shows-only; we re-derive the flag here.
// Never advertise a show in the subject/lede that has no reviews yet.
const _subjHasScore = (s) => { const a = aggregateScore(s.id); return a && a.count >= minReviews(s); };
// Subject/lede must describe the SAME shows the body actually renders. Use the
// section's returned lists (bwO.list / obO.list) — these already apply the
// review gate AND the OB 14-day grace window. Recomputing with the strict
// in-week window here was the bug that made the subject ignore Heated Rivalry
// (opened May 12, shown in the body) and fall back to an obscure closing.
// (bwEvents/obEvents/quietBroadwayWeek themselves are computed right after
// bwO/obO above — londonSection() and weOpeningStories() both read
// quietBroadwayWeek and are called before this point in the file, so it has
// to be defined that early or every such call throws a TDZ ReferenceError.)
//
// WE edition: reassign bwEvents to weBwO.list (weBroadwaySection's own
// "Opened on Broadway" list, the SAME shows that section renders) as
// SECONDARY candidates (BRO-2598) — never bwO.list, which is forced empty
// for IS_WE (see bwO's own comment above) to avoid double-marking
// Broadway/OB shows featured. weBwO is available here (computed above at the
// broadway-we sections.run() call, well before this point).
// Non-WE (primary) path: bwO.reopeningIds actually carries the flag this
// comment block promises — the earlier declaration was dropping it
// (pre-existing gap, found while wiring BRO-2598: a Broadway reopening's
// subject/lede headline always said "opens", never "reopens", same bug
// seasonStandings already works around via bwO.reopeningIds at line ~2444).
// weBwO has no reopening concept (weBroadwaySection() doesn't track it), so
// the WE-edition arm is unaffected either way.
bwEvents = IS_WE
  ? weBwO.list.map(s => ({ show: s, isReopening: isReturnRun(s) }))
  : bwO.list.map(s => ({ show: s, isReopening: bwO.reopeningIds.has(s.id) }));
// West End openings that lead the subject/lede: Recommended-or-better (score
// >= 75), not gold-only — a marquee WE opening like Jesus Christ Superstar
// (75, Palladium, 19 reviews) is genuinely the week's biggest story and the
// reader should see it (user, 2026-07-12). The scorer phrases by score, so a
// 75 reads "opens at 75/100". On a quiet
// Broadway week ONLY, every scored London opening enters the pool regardless
// of tier — normal weeks are unaffected (bwEvents/obEvents non-empty keeps
// quietBroadwayWeek false, so the >=75 gate is unchanged).
// Ordering matters: candidates tie on weight within an edition, so the FIRST
// entry here is the one the subject/lede names. weOpeningStories() ranks
// most-reviewed-first and londonSection floats the same show to the top card,
// so subject, lede, and card stack always agree.
const weGoldEvents = weOpeningStories().map(x => ({ show: x.s, isCatchUp: !!x.isCatchUp, isReopening: isReturnRun(x.s) }));

const newsworthyInputs = {
  edition: EDITION,  // West End openings are primary in the WE edition, secondary in the US edition
  bwOpenings: bwEvents,
  obOpenings: obEvents,
  weGoldOpenings: weGoldEvents,
  aggregateScore,
  // Lede ⊆ body: the Recoupment section is Broadway-edition-only (line ~2017),
  // so the WE edition's ranker must not see recoupment candidates at all — the
  // WE lede once read "Oh, Mary! recoups" with no recoupment anywhere in the
  // email (owner, 2026-07-26). Same shared freshness gate as commercialSection.
  recoupments: IS_WE ? [] : (() => {
    try {
      const comm = JSON.parse(fs.readFileSync(path.join(repo, 'data/commercial.json'), 'utf8'));
      const out = [];
      for (const [slug, c] of Object.entries(comm.shows || {})) {
        if (!isFreshRecoupmentNews(c, weekStartStr, weekEndStr)) continue;
        const show = shows.find(s => s.slug === slug && s.category === 'broadway');
        if (!show || isOperaShow(show)) continue;
        // Same weeks-to-recoup math the section uses.
        const weeksToRecoup = newsletterWeeksToRecoup(recoupClockStart(c, show.openingDate), c.recoupedDate, show.closingDate, c.isEstimate?.recoupedDate === true);
        out.push({ show, weeksToRecoup, fromCommercialRun: isConvertedToCommercial(c) });
      }
      return out;
    } catch { return []; }
  })(),
  // Closings the lede may mention = the ones ACTUALLY in the body's "Closing
  // this Week" section (upcoming, next 7d, featured). The old window was the
  // PAST week (weekStart..weekEnd), so the lede name-checked a show that had
  // already closed and appeared nowhere in the email — e.g. "The Fear of 13
  // plays final performance" with no Fear of 13 anywhere in the body (user,
  // 2026-07-12). Gate to featuredShowIds so lede ⊆ body.
  closingsThisWeek: shows.filter(s =>
    s.closingDate && s.closingDate > weekEndStr && s.closingDate <= horizon7Str
    && s.status === 'open' && isPrimaryMarket(s) && !isOperaShow(s)
    && featuredShowIds.has(s.id) && _subjHasScore(s)),
  // IS_WE-gated (lede ⊆ body invariant, card #482 — same fix as the
  // recoupments/topMover gates above): announced-closings is Broadway-edition-
  // only (`IS_WE ? null : sections.run(...)`, line ~2346) and this loop only
  // ever considers `show.category === 'broadway'` shows, so an announced
  // Broadway closing could win a quiet WE week's lede/subject while never
  // appearing anywhere in that WE issue's body — pre-existing gap, found
  // while auditing every newsworthyInputs feed for BRO-2598.
  announcedClosings: IS_WE ? [] : (() => {
    // Mirror announcedClosingsSection exactly: closure events added IN THE
    // WEEK WINDOW only. The prior 28-day lookback resurfaced 3-week-old
    // closures (Ragtime case, user-flagged 2026-05-24).
    const out = [];
    for (const [showId, data] of Object.entries(castData.shows)) {
      const closures = (data.upcoming || []).filter(e =>
        e.type === 'closure'
        && e.addedDate && e.addedDate >= weekStartStr && e.addedDate <= weekEndStr);
      if (closures.length === 0) continue;
      const show = shows.find(s => s.id === showId);
      if (!show || show.category !== 'broadway' || isOperaShow(show) || show.status !== 'open' || !show.closingDate) continue;
      if (show.closingDate <= weekEndStr) continue;
      // Parity with announcedClosingsSection: a closing already featured in a
      // recent issue is suppressed from the body, so the lede must not
      // resurface it either (Titanique 2026-07-11: lede said "sets closing
      // date" while the body correctly skipped it via recentAnnouncedIds).
      if (recentAnnouncedIds.has(show.id)) continue;
      out.push({ show });
    }
    return out;
  })(),
  // Outlier helper is shared with the section renderer above.
  topOutlier: findWeekOutlier(),
  // Biggest critic-mover: derive from same data biggestMoverSection uses.
  // Single show, single direction — small enough to recompute here.
  // Same source of truth biggestMoverSection uses — the scorer can never
  // surface a mover that the section doesn't actually render. Returns null
  // when no candidate passes the section's newsworthy gates. IS_WE-gated
  // (lede ⊆ body invariant, card #482): the Biggest Movers section is
  // Broadway-edition-only (line ~2003, `IS_WE ? null : sections.run(...)`),
  // so findRenderableCriticMovers()'s isPrimaryMarket() gate — which is
  // itself edition-aware and would happily pass a WE show — isn't enough;
  // the WE edition must never see a mover candidate at all, same fix as
  // the recoupments gate above.
  topMover: IS_WE ? null : (() => { const m = findRenderableCriticMovers()[0]; return (m && Math.abs(m.after - m.before) >= 5) ? m : null; })(),
  tonyDaysOut: (() => {
    const ceremony = new Date('2026-06-08T00:00:00');
    return Math.max(0, Math.ceil((ceremony - new Date(weekEndStr + 'T12:00:00')) / 86400000));
  })(),
};

const newsworthyCandidates = scoreCandidates(newsworthyInputs);
// Owner-approved week voice (BRO-3921, 2026-10-04): when a New York opening is
// the week's top story, the subject says how many shows opened and the lede
// characterises the week (packed / steady / slow) — "Schmigadoon! and 5 other
// shows open on Broadway this week". Lead = most reviews, then score (the
// same order bwO/obO render their cards in). Every other week (a closing or
// mover leads, a quiet Broadway week, the West End edition) keeps the
// newsworthiness subject/lede below. NEWSLETTER_VOICE=legacy turns it off.
const { composeWeekVoice, composeWeOpener } = await import('./week-voice.mjs');
const _NYC_OPENING_KINDS = new Set(['bw-opening', 'bw-reopening', 'ob-opening', 'ob-reopening']);
// The voice says "this week", so it only names and counts shows whose opening
// night fell in the week: the OB section's 14-day grace catch-ups stay out,
// and so does any section NEWSLETTER_DROP_SECTIONS removed from the body.
// counts are calendar counts (incl. openings too thinly reviewed to name) so
// "just two openings" is never said of a week that had three.
// Median openings per week over the 8 weeks before this issue, so the lede
// only calls a week busy or quiet when it is (week-voice.mjs weekSize()).
function _typicalWeekly(pred) {
  const counts = [];
  for (let k = 1; k <= 8; k++) {
    const a = new Date(weekStartStr + 'T12:00:00'); a.setDate(a.getDate() - 7 * k);
    const b = new Date(a); b.setDate(b.getDate() + 6);
    const from = a.toISOString().slice(0, 10), to = b.toISOString().slice(0, 10);
    counts.push(shows.filter(s => !isOperaShow(s) && s.openingDate && s.openingDate >= from && s.openingDate <= to && pred(s)).length);
  }
  counts.sort((x, y) => x - y);
  return (counts[3] + counts[4]) / 2;
}
// lateWeekend: count last Sat/Sun openings the prior email missed, like the lead (BRO-9681).
const _calendarOpenings = (cat) => openingEventsForWeek(cat, { lateWeekend: true }).filter(e => !excludedShowIds.has(e.show.id) && !isReturnRun(e.show)).length;
// Broadway openings that already had their own opening-night email: the
// voice leads with Off Broadway instead of repeating them (owner, 2026-11-02).
const _announcedIds = announcedShowIds(loadSentShows(repo), bwEvents.map(e => e.show.id), 'broadway');
const _notableObIds = new Set(obEvents.filter(e => isNotableRevival(e.show, shows)).map(e => e.show.id));
const _weekVoice = (!IS_WE && process.env.NEWSLETTER_VOICE !== 'legacy' && _NYC_OPENING_KINDS.has(newsworthyCandidates[0]?.kind))
  ? composeWeekVoice({
    announcedIds: _announcedIds,
    notableIds: _notableObIds,
    bw: _dropSet.has('broadway-openings') ? [] : bwEvents.map(e => ({ show: e.show, agg: aggregateScore(e.show.id), isReopening: !!e.isReopening })),
    // isWeekNews, not inWeek (BRO-9681): the template lede led with Wild Rose (60) over
    // A View from the Bridge (86, more reviews), which opened Sunday too late for last week's email.
    ob: _dropSet.has('offbroadway-openings') ? [] : obEvents.filter(e => isWeekNews(e.show)).map(e => ({ show: e.show, agg: aggregateScore(e.show.id), isReopening: !!e.isReopening })),
    counts: { bw: _calendarOpenings('broadway'), ob: _calendarOpenings('off-broadway') },
    typical: {
      // Intentionally NOT isBroadwayCategory: strict categories, matching openingEventsForWeek()'s counts.
      total: _typicalWeekly(s => s.category === 'broadway' || s.category === 'off-broadway'),
      ob: _typicalWeekly(s => s.category === 'off-broadway'),
    },
  })
  : null;
// SUBJECT_OVERRIDE / LEDE_OVERRIDE let an editor hand-set the subject and lede
// for a special issue the auto-scorer can't rank well — e.g. a marquee opening
// that has no critic score yet (Shakespeare in the Park), or a post-ceremony
// note. When unset, the newsworthiness scorer drives both.
// SUBJECT_OVERRIDE is hand-written editorial copy the gate can't parse into
// show references, same reasoning as LEDE_OVERRIDE below.
const _subjectResult = process.env.SUBJECT_OVERRIDE
  ? { subject: process.env.SUBJECT_OVERRIDE, showRefs: [] }
  : _weekVoice
    ? { subject: _weekVoice.subject, showRefs: [{ id: _weekVoice.lead.id, slug: _weekVoice.lead.slug, title: _weekVoice.lead.title }] }
    : buildSubjectFromCandidates(newsworthyCandidates);
const _subjectRaw = _subjectResult.subject;

// ── Lede composition ─────────────────────────────────────────────────────────
// NEWSLETTER_LEDE_STYLE controls editorial depth (user decision 2026-07-11):
//   expanded-brief (default) — news sentences + a compact tagged strip
//                              (Box office / Last chance / Coming up)
//   expanded-para    — one flowing paragraph: 4 candidate sentences + context
//   expanded-two     — two mini-paragraphs: news ¶ then box-office/forward ¶
//   short            — the original 1-3 sentence lede
// Context lines are deterministic (no LLM): derived from the same data the
// Box Office / Coming Up / Closing sections just rendered.
const LEDE_STYLE = process.env.NEWSLETTER_LEDE_STYLE || 'short';
// Each context builder returns { tag, text, brief }: `text` is a full prose
// sentence (paragraph styles); `brief` is a compact fragment for the bullet
// strip, phrased so it doesn't repeat its own tag.
function _boxOfficeCtx() {
  if (!_boxOfficeLede) return null;
  const money = '$' + (_boxOfficeLede.topGross / 1e6).toFixed(2) + 'M';
  const showRef = { id: _boxOfficeLede.topId, slug: _boxOfficeLede.topSlug, title: _boxOfficeLede.topTitle };
  const wow = _boxOfficeLede.wow;
  if (wow == null) return { tag: 'Box office', text: `${_boxOfficeLede.topTitle} led the box office at ${money}.`, brief: `${_boxOfficeLede.topTitle} led at ${money}`, showRef };
  const r = Math.round(Math.abs(wow));
  const move = wow <= -2 ? `slipped ${r}% week-over-week` : wow >= 2 ? `climbed ${r}% week-over-week` : 'held steady week-over-week';
  const arrow = wow <= -2 ? '↓' : wow >= 2 ? '↑' : '→';
  return {
    tag: 'Box office',
    text: `At the box office, grosses ${move}, with ${_boxOfficeLede.topTitle} on top at ${money}.`,
    brief: `${arrow} ${r}% week-over-week · ${_boxOfficeLede.topTitle} led at ${money}`,
    showRef,
  };
}
function _comingUpCtx() {
  if (!_upcomingLede) return null;
  const verb = _upcomingLede.eventLabel === 'Opens' ? 'opens' : 'starts previews';
  const when = `${dayOf(_upcomingLede.eventDate)} ${fmt(_upcomingLede.eventDate)}`;
  const n = _upcomingLede.count - 1;
  const moreText = n > 0 ? (n === 1 ? ', with one more on deck' : `, with ${n} more on deck`) : '';
  return {
    tag: 'Coming up',
    text: `Looking ahead, ${_upcomingLede.title} ${verb} ${when}${moreText}.`,
    brief: `${_upcomingLede.title} ${verb} ${when}${n > 0 ? ` (+${n} more)` : ''}`,
    showRef: { id: _upcomingLede.id, slug: _upcomingLede.slug, title: _upcomingLede.title },
  };
}
function _closingCtx(usedKinds) {
  if (!_closingLede || usedKinds.includes('closing-final')) return null;
  const when = `${dayOf(_closingLede.closingDate)} ${fmt(_closingLede.closingDate)}`;
  const n = _closingLede.count;
  return {
    tag: 'Last chance',
    text: `Last chance for ${_closingLede.title}, which plays its final performance ${when}${n > 1 ? `, one of ${n} productions in their final week` : ''}.`,
    brief: `${_closingLede.title} plays its final performance ${when}${n > 1 ? ` (one of ${n} closing)` : ''}`,
    showRef: { id: _closingLede.id, slug: _closingLede.slug, title: _closingLede.title },
  };
}
// A quiet Broadway week's candidate pool is USUALLY nothing but same-run WE
// openings (see quietBroadwayWeek above), so the run-compression in
// buildLedeSentences folds everything past the anchor into one clause
// anyway — the normal 3-sentence cap would otherwise silently truncate the
// pool BEFORE compression runs, dropping whichever show sorted last (venue
// tier outranks score — see weTierRank — so this can and did drop the
// actual best-reviewed show of the week, off-West-End A Month in the
// Country at 80, in favor of keeping two lower-scoring West End openings).
// It's NOT always ONLY WE openings though: a closing/mover/recoupment can
// legitimately outrank the relaxed-gate WE candidates and take a slot too
// (Codex adversarial review, 2026-09-07) — a fixed, modest bump (5, not
// scaled to newsworthyCandidates.length) keeps the lede's length bounded and
// sane either way; a week with more WE openings than that still shows all
// of them in the "London Openings" card section, just not all named in the
// shorter lede paragraph — the same curated-top-N tradeoff every other week
// already makes at the original cap of 3.
const _maxLedeSentences = LEDE_STYLE === 'short' ? (quietBroadwayWeek ? 5 : 3) : 4;
const _ledeParts = buildLedeSentences(newsworthyCandidates, _maxLedeSentences) || { sentences: [], kinds: [], showRefs: [] };
// WE aggregate opener (owner, 2026-08-02: the two-sentence lede reads too
// sparse on a big opening week; wanted e.g. "A big weekend for London theatre,
// six shows opening, four scoring over 75"). Fires only in the WE edition when
// the week had 3+ scored openings. Names no shows, so the lede-⊆-body
// invariant (card #482) is unaffected; the preheader picks it up as its first
// sentence, which is the desired inbox preview.
// Kept OUTSIDE _ledeParts and prepended per style below: mutating
// _ledeParts.sentences would desync it from the parallel kinds/showRefs
// arrays, and the 'short' style's slice(0, 3) would evict the third real news
// sentence to make room (second-opinion review, 2026-08-02).
let _weOpener = '';
if (IS_WE && !process.env.LEDE_OVERRIDE) {
  // Typical = scored London openings per week (matches weOpeningStories()'s gate).
  const _weTypical = _typicalWeekly(s => (s.category === 'west-end' || s.category === 'off-west-end')
    && (() => { const a = aggregateScore(s.id); return a && a.count >= minReviews(s); })());
  _weOpener = composeWeOpener(weOpeningStories(), { typical: _weTypical });
  process.stderr.write(`[newsletter] WE week size: ${weOpeningStories().filter(x => !x.isCatchUp).length} openings vs typical ${_weTypical}\n`);
}
// US-edition counterpart: on a quiet Broadway week (see quietBroadwayWeek
// above) the lede can now be built entirely from secondary London
// candidates — say so up front rather than launching straight into
// "Electra / Persona opens to decent reviews" with no framing for why a
// NYC-branded email is suddenly talking about London. Gated on the actual
// #1 candidate being a WE/OWE opening, NOT merely on quietBroadwayWeek: no
// NEW openings this week doesn't mean no Broadway news — a closing, a
// biggest-mover, or a recoupment story can still legitimately outweigh every
// relaxed-gate WE candidate and lead the newsworthyCandidates list, and
// "A quiet week on Broadway." reads as a self-contradiction stapled in front
// of real Broadway news (second-opinion review, 2026-09-07).
let _bwOpener = '';
if (quietBroadwayWeek && !process.env.LEDE_OVERRIDE && newsworthyCandidates[0]?.kind === 'we-opening') {
  // >= 1, not >= 2 (Codex adversarial review, 2026-09-07): a single relaxed-
  // gate WE story is exactly the confusing case this opener exists for — a
  // Broadway-branded email launching straight into "Electra / Persona opens
  // to decent reviews" with zero framing. weOpeningStories() is already
  // guaranteed non-empty here (the >=1 gate above requires a we-opening
  // candidate, and weGoldEvents is built from this same function's output).
  const _stories = weOpeningStories();
  if (_stories.length >= 1) _bwOpener = 'A quiet week on Broadway.';
}
const _opener = _weOpener || _bwOpener;
const _withOpener = (sentences) => _opener ? [_opener, ...sentences] : sentences;
const _ctx = [];
if (LEDE_STYLE !== 'short' && !process.env.LEDE_OVERRIDE) {
  // Week voice replaces the news sentences (openings only), so a closing the
  // news sentences would have carried must come back as context here.
  const _usedKinds = _weekVoice ? [] : _ledeParts.kinds;
  for (const c of [_boxOfficeCtx(), _closingCtx(_usedKinds), _comingUpCtx()]) if (c) _ctx.push(c);
}
// De-dupe {id, slug, title} refs by id (falls back to slug) — subject and
// lede draw from the same candidate list, so the same show commonly appears
// in both.
function dedupeShowRefs(refs) {
  const seen = new Set();
  const out = [];
  for (const r of refs) {
    if (!r) continue;
    const key = r.id || r.slug;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}
let ledeText;               // primary paragraph (all styles)
let ledeSecondaryText = ''; // second paragraph (expanded-two)
let ledeBullets = [];       // compact strip (expanded-brief): {tag, text}
// Shows the PRIMARY paragraph (ledeText) names — the mechanical input to the
// pre-send-check lede-⊆-body gate (scripts/lib/lede-body-invariant.js). Only
// track this when the primary paragraph is auto-generated: LEDE_OVERRIDE is
// hand-written editorial copy the gate can't parse into show references.
let ledeShowRefs = [];
if (process.env.LEDE_OVERRIDE) {
  ledeText = process.env.LEDE_OVERRIDE;
} else if (LEDE_STYLE === 'expanded-para') {
  ledeText = _withOpener(_ledeParts.sentences.concat(_ctx.map(c => c.text))).join(' ');
  ledeShowRefs = _ledeParts.showRefs.concat(_ctx.map(c => c.showRef));
} else if (LEDE_STYLE === 'expanded-two') {
  ledeText = _withOpener(_ledeParts.sentences).join(' ');
  ledeSecondaryText = _ctx.map(c => c.text).join(' ');
  ledeShowRefs = _ledeParts.showRefs;
} else if (LEDE_STYLE === 'expanded-brief') {
  ledeText = _withOpener(_ledeParts.sentences).join(' ');
  ledeBullets = _ctx;
  ledeShowRefs = _ledeParts.showRefs;
} else {
  // Opener prepends AFTER the slice — it must add to the news sentences, not
  // evict the last one (second-opinion review, 2026-08-02). Slice by
  // _maxLedeSentences, NOT a hardcoded 3: buildLedeSentences' run-compression
  // (BRO-2589) can fold N candidates into ONE sentence string, so
  // sentences.length and showRefs.length routinely diverge post-compression
  // (showRefs stays one-entry-per-candidate by design — see the compression
  // comment in newsworthiness.mjs). A bare `.slice(0, 3)` here re-truncated
  // showRefs independently of the count buildLedeSentences was already given,
  // silently dropping a show the rendered sentence text still names — caught
  // by the quiet-Broadway-week fallback (2026-09-07): the compressed sentence
  // named all 4 London openings, but this line's own cap left the 4th out of
  // ledeShowRefs / meta.ledeShows, the exact list the lede-⊆-body invariant
  // trusts. _maxLedeSentences matches the cap buildLedeSentences was actually
  // called with, so this is a no-op for every pre-existing case (still 3)
  // and only changes behavior for the new quiet-week case (fixed cap of 5).
  ledeText = _withOpener(_ledeParts.sentences.slice(0, _maxLedeSentences)).join(' ') || '';
  ledeShowRefs = _ledeParts.showRefs.slice(0, _maxLedeSentences);
}
// Week voice replaces the news sentences of the primary paragraph (see
// _weekVoice above); style-specific context (expanded-para's box-office /
// closing / coming-up sentences, expanded-two's second paragraph,
// expanded-brief's strip) is kept as it was.
if (_weekVoice && !process.env.LEDE_OVERRIDE) {
  const _extra = LEDE_STYLE === 'expanded-para' ? _ctx : [];
  ledeText = _weekVoice.sentences.concat(_extra.map(c => c.text)).join(' ');
  ledeShowRefs = _weekVoice.showRefs.concat(_extra.map(c => c.showRef));
}
// ── AI subject, preview text and opening (subject-writer.mjs) ────────────────
// Owner, 2026-11-08 (BRO-7168, option A): the template subjects read like a
// database and opened every issue the same way. Claude writes candidates from
// a fact sheet of THIS issue, code + GPT-5.5 check every fact, Claude ranks
// the survivors; runners-up go to meta.subjectAlternates for the owner's
// [DRAFT] preview. Any failure keeps the template subject/lede above.
let _ai = null, _aiOff = null, _weekSubject = null;
// This issue's ledger entry from before this run, and a subject the owner
// typed into its Resend draft (null when none). Read here, outside the AI
// block, because the owner-wording step below needs them too (BRO-9699).
const _prevIssueThisWeek = (_priorState.issues || []).find(i => i && i.weekStart === weekStartStr && _issueEdition(i) === EDITION);
let _ownerSubject = null, _ownerLede = null;
try { ({ subject: _ownerSubject, lede: _ownerLede } = await ownerDraftEdits(_prevIssueThisWeek)); }
catch (e) { process.stderr.write(`[newsletter] could not read the draft's wording: ${String(e.message || e).slice(0, 160)}\n`); }
// The whole block is best-effort: any error keeps the template subject.
try {
  const _sw = await import('./subject-writer.mjs');
  const { writeSubject, aiSubjectDisabledReason, reusable } = _sw;
  _aiOff = aiSubjectDisabledReason();
  // Template fallback for a roundup week: a week-level subject, never one show (BRO-8064).
  try { _weekSubject = _sw.weekSubject(_sw.buildPool(buildSubjectFacts(_sw))); } catch { _weekSubject = null; }
  // Debug aid: print the fact sheet the writer would get (no API calls).
  if (process.env.NEWSLETTER_PRINT_SUBJECT_FACTS === '1') {
    const f = buildSubjectFacts(_sw);
    process.stderr.write(`[newsletter] subject facts:\n${f.lines.map(l => '  - ' + l).join('\n')}\n[newsletter] recent subjects: ${JSON.stringify(await recentSubjects())}\n`);
    // Whole fact object as JSON, for replaying the writer's checks offline (BRO-8064).
    if (process.env.NEWSLETTER_SUBJECT_FACTS_JSON) fs.writeFileSync(process.env.NEWSLETTER_SUBJECT_FACTS_JSON, JSON.stringify(f, null, 1));
  }
  if (_aiOff) {
    process.stderr.write(`[newsletter] AI subject off: ${_aiOff}\n`);
  } else {
    const _facts = buildSubjectFacts(_sw);
    // Sticky per issue: a later run for the same week and edition (Sunday
    // refresh, recovery) keeps the subject the owner previewed while it still
    // checks out against today's facts, and keeps a subject the owner typed
    // into the Resend draft themselves.
    const _prev = _prevIssueThisWeek;
    _ai = reusable(_prev && _prev.ai, _facts, recentLedes());
    // writerSubject = what the writer itself produced, kept apart from any
    // subject the owner typed into the draft, so the draft-vs-sent pairs
    // (BRO-8561) compare the owner's edit with the writer's own words.
    if (_ai) _ai = { ..._ai, writerSubject: (_prev.ai && _prev.ai.writerSubject) || _ai.subject };
    if (_ai && _ownerSubject) _ai = { ..._ai, subject: _ownerSubject, angle: 'owner edit' };
    if (_ai) process.stderr.write(`[newsletter] AI subject reused for this issue: ${_ai.subject}\n`);
    else {
      // The owner's recent hand edits, as style examples (BRO-8561).
      // NEWSLETTER_OWNER_EDITS_DISABLED=1 turns them off (A/B, kill switch).
      const _ownerEdits = process.env.NEWSLETTER_OWNER_EDITS_DISABLED === '1' ? ''
        : _sentEdits.ownerEditsPromptBlock(_sentEdits.ownerEditPairs(_priorState, EDITION));
      if (_ownerEdits) process.stderr.write(`[newsletter] subject writer sees the owner's recent edits\n`);
      _ai = await writeSubject(_facts, { recent: await recentSubjects(), recentLedes: recentLedes(), ownerEdits: _ownerEdits, log: (m) => process.stderr.write(m + '\n') });
      if (_ai) _ai = { ..._ai, writerSubject: _ai.subject };
      if (_ai && _ownerSubject) _ai = { ..._ai, subject: _ownerSubject, angle: 'owner edit' };
      if (_ai) process.stderr.write(`[newsletter] AI subject (${_ai.angle}): ${_ai.subject}\n`);
    }
  }
} catch (e) {
  _ai = null;
  _aiOff = `subject writer error: ${String(e.message || e).slice(0, 160)}`;
  process.stderr.write(`[newsletter] ${_aiOff}; keeping the template subject\n`);
}
if (_ai) {
  ledeText = _ai.lede;
  ledeSecondaryText = '';
  ledeShowRefs = _ai.showRefs;
  _subjectResult.showRefs = _ai.showRefs;
  // Drop strip items the new opening already tells.
  const _named = new Set(_ai.showRefs.map(r => r.id));
  ledeBullets = ledeBullets.filter(b => !(b.showRef && _named.has(b.showRef.id)));
}


// Editorial note for an owner-approved returning show (BRO-7547): one plain
// sentence after the opening, whatever wrote the opening (template, week
// voice or AI). Only when the show is actually rendered as a card.
for (const o of _editorialOverrides.filter(x => x.waiveFreshRunGate)) {
  const sh = shows.find(x => x.id === o.showId);
  if (!sh || !sectionOrder.join('').includes(`/show/${sh.slug}`)) continue; // rendered as a card (unique href, not a title substring)
  const _cut = freshCutoffFor(sh);
  const _rs = reviewsForShow(sh.id);
  const note = movedNote(sh, aggregateScore(sh.id), `*${cardTitle(sh)}*`, { fresh: _cut ? _rs.filter(r => (r.publishDate || '') >= _cut).length : null, total: _rs.length });
  if (!note) { process.stderr.write(`[newsletter] WARNING: override for ${sh.id} is rendered but has no moved note (no priorRuns venue differing from ${sh.venue})\n`); continue; }
  if (!ledeText || ledeText.includes(note)) continue;
  ledeText = `${ledeText} ${note}`;
  if (!ledeShowRefs.some(r => r && r.id === sh.id)) ledeShowRefs = ledeShowRefs.concat([{ id: sh.id, slug: sh.slug, title: sh.title }]);
}

// Owner wording (BRO-9699): words the owner asked for on this unsent draft
// (subject, preview line, opening paragraph), stored on the issue by
// set-owner-wording.mjs from a newsletter-draft-refresh.yml dispatch. They
// win over the writer's and template's words on every run for this issue, so
// a refresh never brings the old wording back. Applied after every other
// opening rule: the owner's paragraph is used exactly as written.
// A manual run's SUBJECT_OVERRIDE / LEDE_OVERRIDE is the newer, explicit ask
// for that run, so it beats the stored wording for that field.
const _writerLede = ledeText;
const _ownerWording = _ownerWordingLib.resolveOwnerWording(
  _prevIssueThisWeek && _prevIssueThisWeek.ownerWording,
  { subject: null, preheader: null, lede: ledeText },
  _ownerSubject,
  new Date().toISOString(),
  _ownerLede,
);
if (process.env.SUBJECT_OVERRIDE && _ownerWording.used.subject) { _ownerWording.used.subject = false; process.stderr.write('[newsletter] SUBJECT_OVERRIDE beats the stored owner subject for this run\n'); }
if (process.env.LEDE_OVERRIDE && _ownerWording.used.lede) { _ownerWording.used.lede = false; if (_ownerWording.derivedPreheader) _ownerWording.used.preheader = false; process.stderr.write('[newsletter] LEDE_OVERRIDE beats the stored owner opening for this run\n'); }
if (_ownerWording.used.lede) {
  ledeText = _ownerWording.lede;
  ledeSecondaryText = '';
  // Hand-written copy: the lede-⊆-body gate can't parse it (same as LEDE_OVERRIDE).
  ledeShowRefs = [];
  process.stderr.write(`[newsletter] opening paragraph: owner wording\n`);
}

// Facts for the subject writer: only what this email renders, as plain true
// sentences. Includes every well-reviewed primary-market show closing in the
// closing window, whatever week it opened (owner, 2026-11-08).
// This week's opening news (BRO-9681): opened this week, OR opened last
// Saturday/Sunday too late for last week's email (no scored reviews when it went
// out, so it never covered them). A View from the Bridge and Spring Awakening
// opened Sunday Dec 13, hours after the Dec 13 email; their reviews were the
// Dec 20 email's news, yet only Wild Rose (Mon Dec 14) was allowed to lead.
// Earlier weekdays stay "opened recently": calling a Wednesday opening one of
// this week's would make the week's opening count untrue.
function isWeekNews(s) {
  return !!s && isWeekNewsOpening(s.openingDate, weekStartStr, weekEndStr, _openingCoveredRaw(s));
}

// A revival of a title readers know (owner, 2026-12-20: "Spring Awakening is
// the most well-known of all of these"). Facts only: earlier productions of the
// same title in our records, Broadway and West End first.
function earlierProductionsLine(s) {
  if (!s || !(s.isRevival || (s.tags || []).includes('revival'))) return null;
  const MK = { 'broadway': 'Broadway', 'west-end': 'the West End', 'off-broadway': 'Off-Broadway', 'off-west-end': 'Off West End' };
  // Broadway and West End runs only: an earlier small Off-Broadway run does not make a title famous.
  const prior = shows.filter(x => x && x.id !== s.id && x.title === s.title && ['broadway', 'west-end'].includes(x.category) && x.openingDate && x.openingDate < (s.openingDate || weekStartStr))
    .sort((a, b) => a.openingDate.localeCompare(b.openingDate))
    .slice(0, 3);
  if (!prior.length) return null;
  const list = prior.map(x => `${MK[x.category]} in ${x.openingDate.slice(0, 4)}`).join(', ');
  return `Well-known title: ${s.title} is a revival; earlier productions in our records include ${list}. A famous title is a good name to put in the subject next to the Lead opening.`;
}

function buildSubjectFacts({ receptionOf, receptionLine, closedFactLine, NOT_STILL_ON }) {
  const body = sectionOrder.join('');
  const inBody = (t) => !!t && (body.includes(t) || body.includes(t.replace(/&/g, '&amp;')));
  const DAY = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const MKT = { 'broadway': 'Broadway', 'off-broadway': 'Off-Broadway', 'west-end': 'West End', 'off-west-end': 'Off West End' };
  const lines = [], titles = new Map();
  const use = (s) => { titles.set(s.id, { id: s.id, slug: s.slug, title: s.title }); };
  // Score first, no tier label (owner, 2026-11-15): the writer echoed "(Recommended)"
  // into the opening paragraph ("is Recommended from 33 reviews"). The Critic
  // Score is the product; the label is a UI band and stays out of the facts.
  // BRO-8053: the email is read from the end of its week (Sunday) on, so a run that ended
  // before then is over by the time anyone reads it. Say so, or the writer tells readers a
  // closed show's "final performance is Saturday" (Top Gunchained, 2026-11-16 West End).
  const NOT_ON = NOT_STILL_ON;
  const closingNote = (s) => {
    const d = s.closingDate;
    if (!d) return s.status === 'closed' ? ` It has already closed.${NOT_ON}` : '';
    if (d > horizon7Str) return '';
    if (d < weekEndStr) return ` It has already closed: its final performance was ${DAY(d)}.${NOT_ON}`;
    // The email body treats a run ending on the send day as over (closingDate <= weekEndStr).
    if (d === weekEndStr) return ` Its final performance is ${DAY(d)}, the day this email goes out. Do not mention when it closes.${NOT_ON}`;
    return hasFinalClosingDate(s) ? ` Final performance ${DAY(d)}.` : ` Extended through ${DAY(d)}.`;
  };
  const scoreBit = (s, a) => `Critic Score ${Math.round(a.raw ?? a.avg)}/100 from ${a.count} critics`;
  lines.push(`The email covers the week of ${DAY(weekStartStr)} to ${DAY(weekEndStr)}.`);
  lines.push('Openings without enough reviews for a score are left out of this sheet, so never say a market had no openings, or that every opening was in one market.');
  lines.push(IS_WE
    ? 'Editorial: this is the London edition. Lead with this week\'s London openings (West End and Off West End). Opera and Broadway have their own sections lower down and should not lead.'
    : 'Editorial: this is the New York edition. Lead with this week\'s Broadway and Off-Broadway openings. London and opera have their own sections lower down and should not lead.');
  const editionSections = IS_WE ? ['london-openings', 'also-opened-recently', 'broadway-we', 'opera-openings']
    : ['broadway-openings', 'offbroadway-openings', 'out-of-town-openings', 'london-openings', 'opera-openings', 'new-tour-scores'];
  const seen = new Set();
  for (const r of _openingShowRefs) {
    if (!editionSections.includes(r.section) || _dropSet.has(r.section) || seen.has(r.id)) continue;
    const s = shows.find(x => x.id === r.id); const a = s && aggregateScore(s.id);
    if (!s || !a || !inBody(s.title)) continue;
    seen.add(s.id); use(s);
    const where = isOperaShow(s) ? 'opera (secondary section)' : (IS_WE ? ['west-end', 'off-west-end'] : ['broadway', 'off-broadway']).includes(s.category) ? MKT[s.category] : `${MKT[s.category] || s.category} (secondary section)`;
    const fresh = !isWeekNews(s) && _freshReturns.get(s.id);
    // oldCount 0: the earlier link was a pre-review mention, so nothing to say about it.
    const when = !s.openingDate ? 'opened recently'
      : isReturnRun(s) ? `a return of an earlier run${s.returnRun ? '' : ' at the same theatre'}, back since ${DAY(s.openingDate)} (say it returned or reopened, never that it opened)`
      : inWeek(s.openingDate) ? `opened this week, on ${DAY(s.openingDate)}`
      : isWeekNews(s) ? `opened on ${DAY(s.openingDate)}, too late for last week's email, so its reviews are this week's news and it counts as one of this week's openings`
      : `opened recently, on ${DAY(s.openingDate)}`;
    const freshBit = fresh && fresh.oldCount > 0 ? ` It was in an earlier email on ${fresh.oldCount} reviews; ${fresh.newCount} more came out since${fresh.tier1Outlets.length ? `, including ${fresh.tier1Outlets.join(' and ')}` : ''}. It is back for those reviews: supporting news, not one of this week's openings.` : '';
    if (_editorialOverrides.some(o => o.waiveFreshRunGate && o.showId === s.id)) {
      // Moved production (owner-approved override): never an "opening" to the writer.
      lines.push(`Transfer, not a new opening: ${s.title} is a transferred production. Do not call it an opening, do not lead with it, and do not name its theatres. The email adds its own sentence about the transfer, so do not repeat its score.`);
      continue;
    }
    lines.push(`Opening: ${s.title}, ${where}${s.type ? `, ${s.type}` : ''}${s.venue ? ` at ${s.venue}` : ''}, ${when}. ${scoreBit(s, a)}.${freshBit}${closingNote(s)}`);
    // Fame lines only for this edition's lead-eligible openings (primary market, enough critics to name).
    const fame = isWeekNews(s) && (IS_WE ? ['west-end', 'off-west-end'] : ['broadway', 'off-broadway']).includes(s.category) && !isOperaShow(s) && a.count >= 10 ? earlierProductionsLine(s) : null;
    if (fame) lines.push(fame);
  }
  const closing = shows.filter(s => isPrimaryMarket(s) && !isOperaShow(s) && s.status === 'open' && hasFinalClosingDate(s) && s.closingDate > weekEndStr && s.closingDate <= horizon7Str && !seen.has(s.id))
    .map(s => ({ s, a: aggregateScore(s.id) }))
    .filter(x => x.a && x.a.count >= minReviews(x.s) && x.a.avg >= 70 && inBody(x.s.title))
    .sort((x, y) => y.a.avg - x.a.avg).slice(0, 6);
  for (const { s, a } of closing) {
    use(s);
    lines.push(`Closing soon: ${s.title}, ${MKT[s.category]}${s.venue ? ` at ${s.venue}` : ''}${s.openingDate ? `, ${isReturnRun(s) ? 'returned' : 'opened'} ${DAY(s.openingDate)}` : ''}. Final performance ${DAY(s.closingDate)}. ${scoreBit(s, a)}.`);
  }
  if (ravepan) {
    const { rave, pan } = findWeekRavePan();
    for (const [kind, x] of [['Rave of the week', rave], ['Pan of the week', pan]]) {
      if (!x || !x.show || !inBody(x.show.title)) continue;
      use(x.show);
      lines.push(`${kind}: our score for ${x.review.criticName || 'a critic'}${x.review.outlet ? ` (${x.review.outlet})` : ''}'s review of ${x.show.title} is ${x.review.assignedScore} out of 100.`);
    }
  }
  // How critics felt as a group, for every show the sheet names (owner,
  // 2026-11-22: a 77 with one pan was written up as "splits the room").
  const reception = [];
  for (const t of titles.values()) {
    const scores = publishedReviewScores(t.id); // the same reviews as the Critic Score shown
    const r = receptionOf(scores);
    const line = receptionLine(t.title, scores);
    if (!r || !line) continue;
    reception.push({ title: t.title, verdict: r.verdict });
    lines.push(line);
  }
  if (upcoming && _upcomingLede && inBody(_upcomingLede.title)) {
    titles.set(_upcomingLede.id, { id: _upcomingLede.id, slug: _upcomingLede.slug, title: _upcomingLede.title });
    lines.push(`Coming up: ${_upcomingLede.title} ${_upcomingLede.eventLabel === 'Opens' ? 'opens' : 'starts previews'} ${DAY(_upcomingLede.eventDate)}.`);
  }
  const primaryCats = IS_WE ? ['west-end', 'off-west-end'] : ['broadway', 'off-broadway'];
  const scored = (s) => { const a = aggregateScore(s.id); return a && a.count >= minReviews(s); };
  // A return to the same theatre is news but never one of the week's new productions.
  const isNewThisWeek = (s) => isWeekNews(s) && !isReturnRun(s);
  // Count only the in-week openings this email shows, so the count matches
  // the cards the reader sees (review, 2026-11-08: sheet said 9, body had 7).
  const nNow = [...seen].map(id => shows.find(x => x.id === id))
    .filter(s => s && primaryCats.includes(s.category) && !isOperaShow(s) && isNewThisWeek(s) && !waivesFreshRunGate(_editorialOverrides, s.id)).length;
  const typical = _typicalWeekly(s => primaryCats.includes(s.category) && scored(s));
  if (typical > 0) lines.push(`Week size: ${nNow} new ${IS_WE ? 'London' : 'New York'} productions opened this week with enough reviews for a Critic Score; a typical recent week has about ${Math.round(typical)}.`);
  if (!IS_WE && box) {
    const b = _boxOfficeCtx();
    if (b) {
      lines.push(`Box office: ${b.text}`);
      // The box-office leader is named in the email too, so it is not "another show".
      if (b.showRef && b.showRef.id && inBody(b.showRef.title)) titles.set(b.showRef.id, { id: b.showRef.id, slug: b.showRef.slug, title: b.showRef.title });
    }
  }
  // Every show the sheet names whose run is over, whatever line named it
  // (rave, pan, transfer, opening): the writer may praise it, never sell it.
  for (const t of titles.values()) {
    const s = shows.find(x => x.id === t.id);
    if (s && (s.closingDate ? s.closingDate <= weekEndStr : s.status === 'closed')) lines.push(closedFactLine(t.title));
  }
  const knownTitles = shows.filter(s => ['open', 'previews'].includes(s.status) || (s.openingDate && s.openingDate >= _daysBefore(120)))
    .map(s => s.title).filter(Boolean);
  // This week's openings in this edition's own market: the roundup's lead story.
  const leadTitles = [...seen].map(id => shows.find(x => x.id === id))
    .filter(s => s && primaryCats.includes(s.category) && !isOperaShow(s) && isNewThisWeek(s)).map(s => s.title);
  // The edition's main market (Broadway / West End) outranks its off market:
  // when any of those opened, the lede leads with one (owner, 2026-11-15).
  const mainCat = IS_WE ? 'west-end' : 'broadway';
  const topLeadTitles = [...seen].map(id => shows.find(x => x.id === id))
    .filter(s => s && s.category === mainCat && !isOperaShow(s) && isNewThisWeek(s) && !waivesFreshRunGate(_editorialOverrides, s.id)).map(s => s.title);
  // Of those, the ones that opened last weekend (BRO-9681), so the stated count can say so.
  const lateLeadTitles = [...seen].map(id => shows.find(x => x.id === id))
    .filter(s => s && primaryCats.includes(s.category) && !isOperaShow(s) && isNewThisWeek(s) && !inWeek(s.openingDate)).map(s => s.title);
  return { edition: EDITION, lines, titles: [...titles.values()], knownTitles, leadTitles, lateLeadTitles, topLeadTitles, reception };
}

// The subject and opening paragraph on this issue's Resend draft where they
// differ from what this generator last wrote: the owner retyped them by hand.
// null for each one that was not touched.
async function ownerDraftEdits(prev) {
  if (!prev || !process.env.RESEND_API_KEY) return { subject: null, lede: null };
  const { draftBroadcast } = await import('./resend-subject-history.mjs');
  const cur = await draftBroadcast(process.env.RESEND_API_KEY, `${IS_WE ? 'West End' : 'Scorecard'} Weekly — ${weekStartStr}`);
  const edits = _sentEdits.draftEdits(prev, cur);
  for (const [k, v] of Object.entries(edits)) if (v) process.stderr.write(`[newsletter] keeping the ${k} typed into the Resend draft: ${v}\n`);
  return edits;
}

// Last four opening paragraphs, both editions, newest first: the writer must
// not open the same way again (BRO-8855: "X lands at a solid N/100" every week).
function recentLedes() {
  return (_priorState.issues || [])
    // Never a later week: a rerun of an old week must not dodge what came after.
    .filter(i => i && String(i.weekStart || '') <= weekStartStr && !(i.weekStart === weekStartStr && _issueEdition(i) === EDITION))
    .map(i => ({ w: String(i.weekStart || ''), l: i.sentLede || i.draftLede || (i.ai && i.ai.lede) || '' }))
    .filter(x => x.l)
    .sort((a, b) => b.w.localeCompare(a.w))
    .slice(0, 4).map(x => x.l);
}

// Last subjects sent or drafted, both editions, newest first. From the issue
// ledger; topped up from Resend when the ledger has few (first runs).
async function recentSubjects() {
  const mine = (_priorState.issues || [])
    .filter(i => i && (i.sentSubject || i.subject) && !(i.weekStart === weekStartStr && _issueEdition(i) === EDITION))
    .sort((a, b) => String(b.weekStart).localeCompare(String(a.weekStart)))
    .map(i => i.sentSubject || i.subject); // what readers actually got (BRO-8561)
  if (mine.length >= 6 || !process.env.RESEND_API_KEY) return mine.slice(0, 8);
  const { recentWeeklySubjects } = await import('./resend-subject-history.mjs');
  const subs = await recentWeeklySubjects(process.env.RESEND_API_KEY, weekStartStr);
  return [...new Set([...mine, ...subs])].slice(0, 8);
}

// Subject is plain text in every inbox — strip any *emphasis* markers an editor
// (or a future marker-aware scorer) left in, so they never render literally.
const subjectLine = stripEmphasisMarkers(_ownerWording.used.subject ? _ownerWording.subject
  : _ai ? _ai.subject : (!process.env.SUBJECT_OVERRIDE && _weekSubject) || _subjectRaw);
if (_ownerWording.used.subject) process.stderr.write(`[newsletter] subject: owner wording: ${subjectLine}\n`);

// Show titles to italicize in the editorial lede. Bounded to currently-running
// or recently-opened shows so a common-word title (Pride, Camping) can't match
// stray prose from an unrelated show. Includes the pre-colon short form
// ("Henry VI" from "Henry VI: A Trilogy in Two Parts") so the auto-generated
// lede italicizes whichever form it used.
const _ledeTitleSet = shows
  .filter(s => ['open', 'previews'].includes(s.status) || (s.openingDate && s.openingDate >= _daysBefore(45)))
  .flatMap(s => {
    const t = (s.title || '').trim();
    const pre = t.split(/[:(]/)[0].trim();
    return pre && pre !== t ? [t, pre] : [t];
  });
// Visible lede: honor *markers* AND auto-italicize exact titles. Preheader stays
// plain (it's hidden inbox-preview text — tags/markers must not leak into it).
const ledeHtml = italicizeLede(ledeText, _ledeTitleSet);
const ledeSecondaryHtml = ledeSecondaryText ? italicizeLede(ledeSecondaryText, _ledeTitleSet) : '';
const ledeBulletsHtml = ledeBullets.length ? ledeBullets.map(b =>
  `<div style="font-size:13px;color:#9ca3af;line-height:1.5;margin-top:5px;"><span style="color:#d4a574;font-weight:700;">${b.tag}</span><span style="color:#4b5563;">&nbsp;·&nbsp;</span>${italicizeLede(b.brief, _ledeTitleSet)}</div>`).join('') : '';
// Preheader = first two sentences only — inbox preview text must stay tight
// no matter how expanded the visible lede gets.
// LEDE_OVERRIDE previews its own first two sentences, never the scorer's
// unrelated news.
const _preheaderSentences = process.env.LEDE_OVERRIDE
  ? (ledeText || '').split(/(?<=[.!?])\s+/)
  : (_weekVoice ? _weekVoice.sentences : _ledeParts.sentences);
const ledePlain = _ownerWording.used.preheader ? stripEmphasisMarkers(_ownerWording.preheader)
  : _ai ? _ai.preheader : stripEmphasisMarkers(_preheaderSentences.slice(0, 2).join(' ') || ledeText);

const yearForFooter = weekEndDate.getFullYear();

const html = `<!DOCTYPE html>
<!-- SUBJECT: ${subjectLine} -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark only">
<meta name="supported-color-schemes" content="dark only">
<title></title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
  /* Color-scheme hints — Apple Mail and Outlook web respect these. */
  :root, body { color-scheme: dark only !important; supported-color-schemes: dark only !important; }
  body, html { background:#0f0f14 !important; }

  /* ---- Gmail iOS / Android dark-mode hardening ----
     Gmail re-paints dark emails on iOS by injecting CSS classes onto every
     element it recolors. Class names start with [data-ogsc] (Original Gmail
     Static Color) and [data-ogsb] (background). Selecting on those attributes
     lets us re-pin our intended colors AFTER Gmail's injection runs. We also
     pin via [bgcolor="…"] attribute selectors so any table cell carrying our
     dark surfaces is kept dark even when Gmail rewrites the inline style. */
  [data-ogsc] body, [data-ogsc] table, [data-ogsc] td,
  [data-ogsb] body, [data-ogsb] table, [data-ogsb] td {
    background-color: inherit !important;
    color: inherit !important;
  }
  [data-ogsc] [bgcolor="#0f0f14"], [data-ogsb] [bgcolor="#0f0f14"] { background-color: #0f0f14 !important; }
  [data-ogsc] [bgcolor="#1a1a24"], [data-ogsb] [bgcolor="#1a1a24"] { background-color: #1a1a24 !important; }
  [data-ogsc] [bgcolor="#2a1226"], [data-ogsb] [bgcolor="#2a1226"] { background-color: #2a1226 !important; }
  /* Plain (non-Gmail-injected) attribute selectors as a baseline. */
  [bgcolor="#0f0f14"] { background-color: #0f0f14 !important; }
  [bgcolor="#1a1a24"] { background-color: #1a1a24 !important; }
  ${BEYOND_NYC_CSS}

  /* Gmail Android proprietary: u + #body wraps content; force bg via class
     selectors Gmail won't strip. */
  u + #body, u + #body .gmail-dark-bg { background:#0f0f14 !important; }

  /* Apple Mail / iOS Mail responds to prefers-color-scheme; Gmail iOS now
     does too on newer versions. Pin our surfaces in BOTH directions so the
     email looks the same whether the client thinks the user is in light or
     dark mode. */
  @media (prefers-color-scheme: light) {
    body, html, table, td { background-color:#0f0f14 !important; color:#f3f4f6 !important; }
  }
  @media (prefers-color-scheme: dark) {
    body, html { background-color:#0f0f14 !important; }
  }

  /* High-frequency repeated patterns. Pulled out of inline styles to keep
     total HTML under Gmail's ~102KB clip threshold (full-message MIME, not
     raw HTML). Background + color stay inline so they survive Outlook 2007+
     stripping <style> blocks; structural CSS lives here. See feedback note
     on Gmail clipping in newsletter-drafts. */
  /* Unified pill box model — market (.mp) and format/production (.gp) pills
     render at identical height so REVIVAL never sits taller than OFF-BWAY. */
  .mp,.gp{display:inline-block;white-space:nowrap;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;letter-spacing:.05em;line-height:1.5;vertical-align:middle}
  .tdec{text-decoration:none;display:inline-block}
  .cardbg{background:#1a1a24;border-radius:16px;border:1px solid rgba(255,255,255,.05)}
  .showttl{margin:0;font-size:16px;font-weight:600;color:#fff;letter-spacing:-.01em}
</style>
</head>
<!-- The empty <u></u> immediately before <body> is the "u-tag wrapper trick":
     Gmail iOS uses CSS rules like "u + .body" to inject its dark-mode color
     overrides. The <u> outside <body> moves our content out of that selector
     scope, so Gmail's injector skips our wrapper. See Litmus dark-mode guide. -->
<u></u>
<body id="body" class="gmail-dark-bg" style="margin:0;padding:0;background:#0f0f14;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#f3f4f6;-webkit-font-smoothing:antialiased;">
<!-- Preheader: shown by inbox previews after the subject line. Hidden in the
     rendered email body. The empty span padding shoves any trailing "Broadway
     Scorecard"/header text out of the preview slot in Gmail/iOS. -->
<div style="display:none !important;max-height:0;overflow:hidden;visibility:hidden;mso-hide:all;font-size:1px;line-height:1px;color:transparent;opacity:0;">${ledePlain || 'This week on Broadway and beyond.'}<span style="display:none !important;color:transparent;">${'&zwnj; &nbsp; '.repeat(40)}</span></div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#0f0f14" class="gmail-dark-bg"><tr><td align="center" bgcolor="#0f0f14" style="padding:24px 10px;background-color:#0f0f14;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;">
<tr><td align="center" style="padding:0 4px 4px;">
  <a href="${SITE}${BRAND.primaryPath}" style="text-decoration:none;color:inherit;display:inline-block;"><span style="font-size:22px;font-weight:700;color:#fff;letter-spacing:-0.02em;">${BRAND.prefix}</span><span style="font-size:22px;font-weight:700;background:${BRAND.accentGrad};-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;color:${BRAND.accentSolid};letter-spacing:-0.02em;">Scorecard</span><span style="font-size:9px;color:#6b7280;font-weight:400;vertical-align:super;margin-left:1px;">™</span></a>
</td></tr>
<tr><td align="center" style="padding:0 4px 10px;">
  <div style="font-size:13px;color:#9ca3af;letter-spacing:0.01em;">Every show. Every review. One score.</div>
</td></tr>
<tr><td align="center" style="padding:0 4px 8px;">
  <div style="font-size:13px;color:#9ca3af;">Weekly Round-up · ${fmt(weekStartStr)} – ${fmt(weekEndStr)}, ${yearForFooter}</div>
</td></tr>
<tr><td align="center" style="padding:2px 4px 14px;">
  <div style="font-size:13px;line-height:1.5;color:#d1d5db;margin:0 0 8px;">Broadway Scorecard is now on iPhone.</div>
  ${buildAppStoreBadgeHtml('newsletter')}
</td></tr>
${ledeText ? `<tr><td style="padding:6px 4px 20px;">
  <div>
    <div style="font-size:14px;line-height:1.55;color:#d1d5db;"><!-- LEDE_STAMP:${_sentEdits.ledeStamp(ledeHtml)} --><!-- LEDE_START -->${ledeHtml}<!-- LEDE_END --></div>
    ${ledeSecondaryHtml ? `<div style="font-size:14px;line-height:1.55;color:#d1d5db;margin-top:10px;">${ledeSecondaryHtml}</div>` : ''}
    ${ledeBulletsHtml ? `<div style="margin-top:10px;">${ledeBulletsHtml}</div>` : ''}
  </div>
</td></tr>` : '<tr><td style="padding:0 4px 12px;"></td></tr>'}
<!-- BODY_SECTIONS_START: pre-send-check.mjs's lede-⊆-body gate splits on this
     marker so it only checks REAL body content — everything above (subject
     comment, hidden preheader, header/date row, lede paragraph) echoes lede
     text and would make the gate a no-op if included. -->
${sectionOrder.join('')}
<tr><td align="center" style="padding:40px 4px 8px;">
  <div style="border-top:1px solid rgba(255,255,255,0.05);padding-top:24px;">
    <div style="font-size:18px;font-weight:700;">
      <a href="${SITE}${BRAND.primaryPath}" style="text-decoration:none;color:inherit;"><span style="color:#fff;">${BRAND.prefix}</span><span style="background:${BRAND.accentGrad};-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;color:${BRAND.accentSolid};">Scorecard</span><span style="font-size:8px;color:#6b7280;font-weight:400;vertical-align:super;">™</span></a>
    </div>
    <div style="font-size:13px;color:#9ca3af;margin-top:10px;">Every show. Every review. One score.</div>
    <div style="font-size:13px;color:#d1d5db;margin-top:14px;">${buildAccountCtaHtml(IS_WE ? 'west-end' : 'broadway', 'newsletter', BRAND.accentSolid)}</div>
    <div style="font-size:11px;color:#6b7280;margin-top:18px;">
      <a href="${SITE}/about" style="color:#9ca3af;text-decoration:none;">About</a> &nbsp;·&nbsp;
      <a href="${SITE}${BRAND.primaryPath}/methodology" style="color:#9ca3af;text-decoration:none;">Methodology</a> &nbsp;·&nbsp;
      ${buildPreferenceLinksHtml('color:#9ca3af;text-decoration:none;')}
    </div>
    <div style="font-size:10px;color:#4b5563;margin-top:18px;">© ${yearForFooter} ${BRAND.primaryLabel}™ LLC</div>
  </div>
</td></tr>
</table>
</td></tr></table>
</body>
</html>`;

// Output dir: env override > user's iCloud-synced claude-outputs > repo-local.
// CI sets NEWSLETTER_OUT_DIR=$GITHUB_WORKSPACE/data/newsletter-drafts so the
// runner has a writable directory. Local runs keep their existing iCloud
// path so the user's saved drafts don't move.
const outDir = process.env.NEWSLETTER_OUT_DIR
  || (fs.existsSync(path.join(process.env.HOME || '', 'Documents/claude-outputs'))
    ? path.join(process.env.HOME, 'Documents/claude-outputs/newsletter-mocks')
    : path.join(repo, 'data/newsletter-drafts'));
fs.mkdirSync(outDir, { recursive: true });
const slug = `A-${argDate}`;
// Tag every first-party link with UTMs for GA4/PostHog attribution before
// writing the draft (idempotent — see scripts/lib/email-utm.js). Resend
// click-tracking preserves the query string, so these survive the redirect.
const { applyUtm } = cjsRequire('../lib/email-utm.js');
// compactEmailHtml: hoists repeated inline styles into classes so the email
// stays under Gmail's 102 KB clip (BRO-9314). Same look.
fs.writeFileSync(`${outDir}/${slug}.html`, compactEmailHtml(applyUtm(html, { source: 'newsletter', campaign: `${BRAND.utm}-${weekEndStr}`, listLink: true })));
// Reclassify credential-backed skips (e.g. most-read-pages when GA4 creds
// are absent) from 'no-data' to 'no-access: <var> missing' BEFORE the report
// is printed/written — see scripts/newsletter/section-credential-guard.mjs.
sections.reclassify(classifyEntry);

// Sidecar JSON with subject + section-by-section run report so the send
// script can pick up the subject without parsing HTML, and so we can detect
// silently-skipped sections in regression tests / CI.
sections.writeMeta(`${outDir}/${slug}.meta.json`, {
  subject: subjectLine,
  lede: ledeText,
  // Subject writer outcome (subject-writer.mjs). subjectAlternates are the
  // runners-up shown in the owner's [DRAFT] preview email.
  subjectWriter: _ai ? { writer: 'ai', angle: _ai.angle, why: _ai.why, attempts: _ai.attempts, rejected: _ai.rejected }
    : { writer: 'template', reason: _aiOff || 'no AI candidate passed the checks' },
  subjectAlternates: _ai ? _ai.alternates : [],
  // The A-<weekStart> slug is edition-agnostic, so the edition stamp is how
  // create-broadcast-draft.mjs detects a WE draft built on Broadway HTML
  // (or vice versa) when both editions share an out dir.
  edition: EDITION,
  weekStart: argDate,
  weekEnd: weekEndStr,
  htmlPath: `${outDir}/${slug}.html`,
  headerCounts,
  // Shows the lede paragraph AND subject line name, {id, slug, title} each —
  // pre-send-check.mjs hard-fails if any of these don't appear in the body
  // (Notion 3a9637c5: "lede ⊆ body" invariant, mechanically enforced instead
  // of per-input gating). Subject folded in here (not a separate field)
  // because it's the same invariant on the same visible-before-open text:
  // the subject line takes up to 4 unique-by-kind candidates while the lede
  // takes only 3, so a subject-only 4th show exists that ledeShowRefs alone
  // would miss (what-else finding, 2026-07-26).
  ledeShows: dedupeShowRefs([...ledeShowRefs, ..._subjectResult.showRefs]),
  // Score-verdict openings actually assembled in THIS edition, {id, slug,
  // title, category, image} each. pre-send-check.mjs hard-fails when one has
  // no image (🎭-placeholder hero, 2026-08-02 WE draft) or when the review-gap
  // audit shows uncollected reviews behind its displayed score (task #823).
  // Sections run for both editions as side effects (the Cyrano bug class), so
  // filter to the current edition's section set + honor NEWSLETTER_DROP_SECTIONS.
  openingShows: dedupeShowRefs(_openingShowRefs
    .filter(r => (IS_WE
      ? ['london-openings', 'also-opened-recently', 'broadway-we', 'opera-openings']
      // NB: also-opened-recently is WE-only — the Broadway sectionOrder has no
      // slot for it, so including it here would gate the BW draft on shows the
      // email never renders (ship-check finding, 2026-08-02).
      : ['broadway-openings', 'offbroadway-openings', 'out-of-town-openings', 'london-openings', 'opera-openings', 'new-tour-scores']
    ).includes(r.section))
    .filter(r => !_dropSet.has(r.section)))
    .map(({ section, ...rest }) => rest),
});

// Record this issue's subject in the ledger so next week's writer avoids
// repeating it (subject-writer.mjs recent list). Best-effort.
try {
  const _st = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  const _e = (_st.issues || []).find(i => i && i.weekStart === weekStartStr && _issueEdition(i) === EDITION);
  if (_e) {
    _e.subject = subjectLine;
    _e.subjectAngle = _ai ? _ai.angle : 'template';
    if (_ai) _e.ai = { subject: _ai.subject, writerSubject: _ai.writerSubject || _ai.subject, preheader: _ai.preheader, lede: _ai.lede, angle: _ai.angle, alternates: _ai.alternates || [] };
    // The opening paragraph as drafted, plain text: compared with the sent one (BRO-8561).
    _e.draftLede = _sentEdits.normalizeLede(ledeText);
    // What the generator would have opened with, so an owner opening still counts as an edit.
    if (_ownerWording.used.lede) _e.writerLede = _sentEdits.normalizeLede(_writerLede); else delete _e.writerLede;
    // Owner wording stays on the issue for later runs (BRO-9699).
    if (_ownerWording.next !== undefined) _e.ownerWording = _ownerWording.next;
    fs.writeFileSync(STATE_PATH, JSON.stringify(_st, null, 2) + '\n');
  }
} catch (e) { process.stderr.write('[newsletter] subject ledger write failed: ' + e.message + '\n'); }
sections.printSummary();
console.log(`Wrote ${outDir}/${slug}.html (${sectionOrder.length} sections, headerCounts="${headerCounts}")`);
