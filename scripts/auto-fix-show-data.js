#!/usr/bin/env node
/**
 * auto-fix-show-data.js
 *
 * Automatically fixes show data issues - FULL automation:
 * - Missing images → triggers image fetch workflow
 * - Missing synopsis → fetches from TodayTix or generates via Claude
 * - Missing creative team → fetches from TodayTix or generates via Claude
 * - Missing/broken ticket links → hides them (not an error)
 *
 * Philosophy: Fix EVERYTHING automatically. Zero human intervention needed.
 * Cast is NOT tracked (changes too frequently).
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install'); // LLM spend meter, before any client is built (BRO-5043)

const fs = require('fs');
const path = require('path');
const https = require('https');
const { isValidSynopsis, classifyBadSynopsis, cutToLastSentence } = require('./lib/synopsis-validation');
const { isPlaceholderSynopsis } = require('./lib/opening-night-completeness');
const { setSynopsis } = require('./lib/synopsis-source');
const { clearNewWorkIbdbRevival } = require('./lib/revival-cross-reference'); // BRO-9364
const { loadReviewEvidence, copiesReviewText, sortReviewsFirst } = require('./lib/review-text-evidence'); // BRO-9414
const SYNOPSIS_SOURCE_BY_CALLER = { TodayTix: 'todaytix', LLM: 'llm', 'Venue page': 'venue-page' };
const { isTourShow } = require('./lib/tour-family');
const { imageOnDisk } = require('./lib/show-images');
const { verifyProductionMatch } = require('./lib/synopsis-production-match');
const { groundSynopsis } = require('./lib/synopsis-grounding');
const { fetchProductionPageText } = require('./lib/production-page-text');
const { gateScrapedSynopsis } = require('./lib/synopsis-fact-check');
const { isValidCreativeTeamName, lookupIBDBDates } = require('./lib/ibdb-dates');
const { isCreativeCreditAllowed } = require('./lib/creative-roles'); // BRO-8655
const { serpQuery } = require('./lib/url-discovery');
const { verifyCreativeTeamViaSerp: verifyCreativeTeamViaSerpLib } = require('./lib/creative-team-verify');
const { CLAUDE_HAIKU, CLAUDE_OPUS } = require('./lib/models');
const { buildMessagesBody } = require('./lib/anthropic-request');
const { finalResponseText } = require('./lib/anthropic-response-text');
const showsWriteGuard = require('./lib/shows-write-guard');
const { validateChangeStability } = require('./lib/change-stability-guard');
const { cleanup: cleanupScraper } = require('./lib/scraper');
const { serpCensusPreflight } = require('./lib/serp-census-preflight');

const { hasHelpFlag } = require('./lib/cli-help.js');
const { extractTodaytixPageIdentity, todaytixPageMatchesShow, cleanTodaytixAbout } = require('./lib/todaytix-page-identity');

const USAGE = `auto-fix-show-data.js — Automatically fixes show data issues - FULL automation:.

Usage:
  node scripts/auto-fix-show-data.js [options]
  node scripts/auto-fix-show-data.js --help, -h    print this usage and exit
  node scripts/auto-fix-show-data.js --force       bypass the daily-mode stability guard (>25 shows or >40% fixed in one run)
`;
// hygiene-help-flag-ok: audit-help-flag-safety.js's risky-call regex matches this file's own local saveShows(data) wrapper DECLARATION (`function saveShows(data) {`), not a call — the wrapper is only invoked from inside main(), well after the --help guard. Verified: node <this file> --help exits immediately with no fs/network side effects.
const SHOWS_FILE = path.join(__dirname, '..', 'data', 'shows.json');
const TODAYTIX_IDS_PATH = path.join(__dirname, '..', 'data', 'todaytix-ids.json');
const SCRAPINGBEE_API_KEY = process.env.SCRAPINGBEE_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
// BRO-4139: fixCreativeTeam's SERP-verification steps (verifyCreativeTeamViaSerp
// → serpQuery) accept EITHER SCRAPINGBEE_API_KEY or BRIGHTDATA_TOKEN, but the
// gates that guard those steps used to check SCRAPINGBEE_API_KEY only — a
// BD-only environment would silently skip creative-team fixes it could
// actually do. Gating on this instead is a pure widening: it never turns an
// already-skipped fix into a wrong write, since fixCreativeTeam still leaves
// the field unset (never a confident false empty) when serpQuery itself
// returns nothing to verify against.
const SERP_PREFLIGHT = serpCensusPreflight(process.env, {
  // No opt-out: this caller only skips when keyless, so a switch could
  // only unlock a keyless run that silently finds nothing.
  disableVar: null,
  consequence:
    'Creative-team IBDB/LLM fixes would be skipped entirely for every show '
    + 'this run (the field is left unset, never written as a confident '
    + 'empty) — a missed-fix opportunity, not a corrupted write.',
  workflowHint: '.github/workflows/check-show-freshness.yml or backfill-historical-metadata.yml (whichever invoked this run)',
});

// Results tracking
const results = {
  timestamp: new Date().toISOString(),
  fixed: [],
  revivalCleared: 0, // BRO-9364
  needsHumanAttention: [],
  triggeredWorkflows: [],
  errors: []
};

// BRO-3574: daily-mode circuit breaker. The daily run only touches open/preview
// shows and normally fixes 0-3 of them; a classifier/scraper regression that
// "fixes" most of the board would otherwise be saved and committed by CI.
// Operator-driven runs (--show=, --backfill-historical) are exempt by design.
const ABORT_SNAPSHOT_PATH = path.join(__dirname, '..', 'data', 'audit', 'auto-fix-show-data-aborted.json');
const STABILITY_THRESHOLDS = { absoluteChanges: 25, changePercent: 0.4 };

function checkDailyStability(changedShowIds, candidateCount, opts = {}) {
  return validateChangeStability({
    name: 'auto-fix-show-data',
    changes: [...changedShowIds].map(id => ({ id })),
    candidateCount,
    thresholds: STABILITY_THRESHOLDS,
    forceFlag: !!opts.force,
    snapshotPath: opts.snapshotPath === undefined ? ABORT_SNAPSHOT_PATH : opts.snapshotPath,
    log: opts.log || console,
  });
}

function loadShows() {
  return showsWriteGuard.loadShows();
}

function saveShows(data) {
  showsWriteGuard.saveShows(data);
}

function loadTodayTixIds() {
  try {
    return JSON.parse(fs.readFileSync(TODAYTIX_IDS_PATH, 'utf8'));
  } catch {
    return { shows: {} };
  }
}

// The show's TodayTix id: data/todaytix-ids.json first, then the id the record
// itself carries. Discovery writes show.todaytixId without always adding an
// ids-file row, so a lookup in the file alone never fetched TodayTix for those
// shows and their synopsis stayed empty (jenufa-off-broadway-2026 and 11 more,
// BRO-5755). fetch-show-images-auto.js already reads show.todaytixId the same way.
function resolveTodayTixInfo(show, todayTixIds) {
  const shows = (todayTixIds && todayTixIds.shows) || {};
  const fromFile = shows[show.id] || (show.slug && shows[show.slug]);
  if (fromFile && fromFile.id) return fromFile;
  if (show.todaytixId) return { id: show.todaytixId, slug: null };
  return fromFile || null;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Fetch via the shared BD→SB→Playwright fallback chain (todaytix.com is a
// PLAYWRIGHT_FIRST_DOMAIN in scraper.js, so this now costs $0 for the common case
// instead of always paying for a render_js=true ScrapingBee call).
async function fetchUrl(url) {
  const { fetchPage } = require('./lib/scraper');
  const result = await fetchPage(url, { renderJs: true });
  if (!result || !result.content) {
    throw new Error('fetchPage returned no content');
  }
  return result.content;
}

// isValidSynopsis is imported from ./lib/synopsis-validation
// (extracted so pre-deploy-check.js and tests can share the exact same rules,
// including the LLM-refusal guard that caught the Graham100 incident).

// Extract synopsis from TodayTix page HTML
function extractSynopsisFromHtml(html, title) {
  // Try to find synopsis in meta description
  const metaMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i);
  if (metaMatch && metaMatch[1].length > 50) {
    const candidate = metaMatch[1].trim();
    if (isValidSynopsis(candidate, { title })) return candidate;
  }

  // Try to find in JSON-LD
  const jsonLdMatch = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  if (jsonLdMatch) {
    try {
      const jsonLd = JSON.parse(jsonLdMatch[1]);
      if (jsonLd.description && jsonLd.description.length > 50) {
        const candidate = jsonLd.description.trim();
        if (isValidSynopsis(candidate, { title })) return candidate;
      }
    } catch {}
  }

  // Try to find in page content (common patterns)
  const aboutMatch = html.match(/about[^>]*>[\s\S]*?<p[^>]*>([^<]{100,500})/i);
  if (aboutMatch) {
    const candidate = aboutMatch[1].trim();
    if (isValidSynopsis(candidate, { title })) return candidate;
  }

  return null;
}

// Extract creative team from TodayTix page HTML
function extractCreativeTeamFromHtml(html) {
  const creativeTeam = [];

  // Try JSON-LD first (most reliable)
  const jsonLdMatch = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  if (jsonLdMatch) {
    for (const match of jsonLdMatch) {
      try {
        const content = match.match(/>([\s\S]*?)<\/script>/i)[1];
        const jsonLd = JSON.parse(content);

        // Check for director
        if (jsonLd.director) {
          const directors = Array.isArray(jsonLd.director) ? jsonLd.director : [jsonLd.director];
          for (const d of directors) {
            const name = typeof d === 'string' ? d : d.name;
            if (name) creativeTeam.push({ name, role: 'Director' });
          }
        }

        // Check for author/writer
        if (jsonLd.author) {
          const authors = Array.isArray(jsonLd.author) ? jsonLd.author : [jsonLd.author];
          for (const a of authors) {
            const name = typeof a === 'string' ? a : a.name;
            if (name) creativeTeam.push({ name, role: 'Book' });
          }
        }
      } catch {}
    }
  }

  // Loose regex extraction removed (2026-04-14): scanning entire page HTML with
  // patterns like /directed by ([A-Z][a-z]+ [A-Z][a-z]+)/ picked up credits from
  // related-shows sidebars and captured "Tony Award" from "directed by Tony Award
  // winner X". JSON-LD is the only reliable extraction path from TodayTix HTML.
  // See tests/unit/creative-team-validator.test.mjs for the junk-name lock-in.

  // Filter JSON-LD results through the shared validator to catch any residual junk
  const filtered = creativeTeam.filter(c => isValidCreativeTeamName(c.name) && isCreativeCreditAllowed(c));
  return filtered.length > 0 ? filtered : null;
}

// Build a TodayTix show URL for the correct location prefix.
// Prefer the stored todaytixUrl (always has the right /london/ or /nyc/ prefix);
// otherwise derive from show.category. Hardcoding /nyc/ caused WE/OWE shows to
// fail JSON-LD fetches and fall back to LLM creative-team generation, which
// hallucinated directors for same-title revivals (e.g. Into the Woods at the
// Bridge Theatre credited to Terry Johnson instead of Jordan Fein on 2026-04-22).
function todayTixUrl(show, todayTixInfo) {
  if (show?.todaytixUrl) return show.todaytixUrl;
  const slug = todayTixInfo.slug || show.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const cat = show?.category || '';
  const prefix = (cat === 'west-end' || cat === 'off-west-end') ? 'london' : 'nyc';
  return `https://www.todaytix.com/${prefix}/shows/${todayTixInfo.id}-${slug}`;
}

// Fetch synopsis from TodayTix
// Returns { text, trusted }: trusted when the page's own product record (id,
// title, venue, dates) is this production, see scripts/lib/todaytix-page-identity.js.
async function fetchSynopsisFromTodayTix(show, todayTixInfo) {
  if (!todayTixInfo?.id) return { text: null, trusted: false };

  const url = todayTixUrl(show, todayTixInfo);

  try {
    const html = await fetchUrl(url);
    // Trusted text comes ONLY from the page's own structured description; a
    // scraped paragraph (quote, age note, cast list) still needs the verifier.
    const identity = extractTodaytixPageIdentity(html);
    if (identity && identity.about && todaytixPageMatchesShow(identity, show, todayTixInfo.id)) {
      return { text: identity.about, trusted: true };
    }
    // The meta/JSON-LD description is the same producer copy as product.about
    // (pull quotes, "currently playing at", cut mid-sentence), so it goes
    // through the same story-sentence filter; '' means fall back to the LLM.
    return { text: cleanTodaytixAbout(extractSynopsisFromHtml(html, show.title), show.title) || null, trusted: false };
  } catch {
    return { text: null, trusted: false };
  }
}

// Fetch creative team from TodayTix
async function fetchCreativeTeamFromTodayTix(show, todayTixInfo) {
  if (!todayTixInfo?.id) return null;

  const url = todayTixUrl(show, todayTixInfo);

  try {
    const html = await fetchUrl(url);
    // A recycled TodayTix id serves another show's page; when the page names
    // its own production and it is not this one, its team is not ours.
    const identity = extractTodaytixPageIdentity(html);
    if (identity && !todaytixPageMatchesShow(identity, show, todayTixInfo.id)) {
      console.log(`    ✗ TodayTix page is "${identity.title}" at ${identity.venue || '?'}, not this production — skipping its creative team`);
      return null;
    }
    return extractCreativeTeamFromHtml(html);
  } catch {
    return null;
  }
}

// Generate synopsis via Claude API. Haiku first (cheap); on a null/refusal/
// invalid result, escalate to Opus, which knows the long tail (operas, older +
// regional plays). The wrong-show verification gate is applied by the caller
// (fixSynopsis) so it covers BOTH this and the TodayTix scrape path — see the
// note there. Here we only return a well-formed, non-refusal candidate.
// The prompt for one production. A revival has its work's plot, so the model
// must not answer UNKNOWN just because it knows nothing about this staging:
// WE historical 2023-24 rows (title + venue + year only) got UNKNOWN from both
// Haiku and Opus for Pygmalion, King Lear, Private Lives (run 37863714181,
// BRO-4884). The wrong-show verifier in fixSynopsis still checks every answer.
function buildSynopsisPrompt(show, page = null, reviews = []) {
  const year = (show.openingDate || show.previewsStartDate)?.slice(0, 4) || '';
  const castInfo = show.cast && show.cast.length > 0
    ? `Cast: ${show.cast.map(c => c.name).join(', ')}.` : '';
  const creativeInfo = show.creativeTeam && show.creativeTeam.length > 0
    ? `Creative team: ${show.creativeTeam.map(c => `${c.name} (${c.role})`).join(', ')}.` : '';
  const prompt = `Write a brief, factual synopsis (2-3 sentences, ~100 words) for this SPECIFIC theatrical production:
Title: "${show.title}"${year ? ` (${year})` : ''}
Type: ${show.type || 'play'}
Venue: ${show.venue || 'a Broadway theater'}
${castInfo}
${creativeInfo}
${page && page.text ? `Description from this production's own listing page (${page.url}):
"""${page.text}"""
This page is about this production: tell the story it describes, in your own words. Ignore any other show it mentions, ticket details and press quotes.
` : ''}${reviews.length ? `Excerpts from published reviews of this production (BRO-9414), as evidence of what the story is:
${reviews.map((r, i) => `${i + 1}. """${r.snippet}"""`).join('\n')}
Use them only to learn the plot and premise, then write it in your own words. Never quote or closely paraphrase a review, and ignore the critics' opinions.
` : ''}The cast, year, and venue identify the exact production — titles are often shared by unrelated shows, so use them to pin down WHICH show this is.
A revival or new staging of an existing work (a classic play, a known musical or opera, an adaptation of a known novel or film) has that work's plot: if you know which work this is, describe its story even when you know nothing about this staging.
Reply with exactly UNKNOWN only if you do not know the story, or cannot tell which same-titled work this is.
Do NOT guess or describe a different same-titled show.
The venue is where it is staged, not where the story is set. Name no performers or creatives unless they are listed above.
Write in present tense. Focus on the SPECIFIC plot/premise — what is it actually about?
Do NOT open with production history ("X is a play written by Y", "had its world premiere", "transferred to"). Start with the story, setting, or central premise.
No generic descriptions, marketing language, or ticket information.
Return only the synopsis text (or exactly UNKNOWN), nothing else.`;
  return prompt;
}

// BRO-7833: a new regional/fringe work is unknown to both models (UNKNOWN
// every day), but discovery stored the page that describes it. Its text goes
// into the prompt and, as one more piece of evidence, to the grounding judge.
async function fetchHtmlForSynopsis(url) {
  const { fetchPage } = require('./lib/scraper');
  const result = await fetchPage(url, {});
  return result && result.content ? result.content : null;
}

/** Why a model's synopsis reply is unusable, or null when it can go to grounding. */
function synopsisRejection(reply, show, { copies = null } = {}) {
  const raw = (reply || '').trim();
  const t = cutToLastSentence(raw, show.title);
  if (copies && copies(t, show)) return 'dropped, repeats review wording';
  if (!raw) return 'no text returned';
  // UNKNOWN has no sentence end, so test it before the cut (run 37868803406
  // logged bare UNKNOWN replies as "no text returned").
  if (/^UNKNOWN\.?$/i.test(raw)) return 'replied UNKNOWN';
  if (!t) return `no complete sentence: "${raw.slice(0, 120)}"`;
  if (!isValidSynopsis(t, { title: show.title })) return `fails isValidSynopsis: "${t.trim().slice(0, 120)}"`;
  return null;
}

async function generateSynopsisWithLLM(show, { foundPage = null, fetchHtml = fetchHtmlForSynopsis, loadReviews = s => loadReviewEvidence(s.id, { title: s.title }), copies = (t, s) => copiesReviewText(t, s.id, { title: s.title }) } = {}) {
  if (!ANTHROPIC_API_KEY) return null;
  const page = await fetchProductionPageText(show, fetchHtml) || foundPage; // foundPage: from the venue-page search (BRO-9542)
  if (page) console.log(`    Using production page text (${page.text.length} chars) from ${page.url}`);
  // BRO-9414: the show's own reviews describe the plot when no listing page or SERP does (closed regional runs).
  const reviews = loadReviews(show);
  if (reviews.length) console.log(`    Using ${reviews.length} review excerpt(s) as evidence`);
  const prompt = buildSynopsisPrompt(show, page, reviews);

  // Say why a candidate is dropped: run 37857317226 left 20 of 27 rows empty
  // after a bare "Generating via Claude..." with no reason (BRO-4884).
  const usable = (t, model) => {
    const why = synopsisRejection(t, show, { copies: reviews.length ? copies : null });
    if (why) console.log(`    · ${model}: ${why}`);
    return why ? null : cutToLastSentence(t.trim(), show.title);
  };
  // Every model answer must be grounded: the wrong-show verifier confirms
  // the title, not the plot, so it cannot catch invented details. Keep a plot
  // only if web search results about this production describe the same story
  // (BRO-4884 for Opus; BRO-5080 found Haiku inventing too: Rockets and Blue
  // Lights' "Kent pub", Present Laughter's lead as a playwright).
  // Opus is tried after a Haiku plot only when search CONTRADICTED it: when
  // the results hold no plot (UNSUPPORTED, NO_RESULTS, e.g. a SERP outage) an
  // Opus answer would fail the same check, so it is not worth the call.
  let lastVerdict = null;
  const grounded = async (text, model) => {
    const g = await groundSynopsis(show, text, {
      search: async q => {
        // No page: behave exactly as before (a SERP error propagates). With a page, the page is still evidence.
        const own = page ? [{ title: `${show.title}: this production's own listing page`, snippet: page.text.slice(0, 1500) }] : [];
        const haveOwn = own.length > 0 || reviews.length > 0;
        const serp = haveOwn ? await serpQuery(q, { nbResults: 8 }).catch(() => null) : await serpQuery(q, { nbResults: 8 });
        return own.concat(reviews, serp || []);
      },
      judge: p => callClaudeAPI(p, 120, CLAUDE_HAIKU),
    });
    lastVerdict = g.verdict;
    if (g.supported) return text;
    console.log(`    · ${model}: dropped, search results ${g.verdict}: ${g.reason}`);
    return null;
  };
  const haiku = usable(await callClaudeAPI(prompt, 300, CLAUDE_HAIKU), CLAUDE_HAIKU);
  if (haiku) {
    if (await grounded(haiku, CLAUDE_HAIKU)) return haiku;
    if (lastVerdict !== 'CONTRADICTED') return null;
  }
  const opus = usable(await callClaudeAPI(prompt, 300, CLAUDE_OPUS), CLAUDE_OPUS);
  if (!opus) return null;
  return grounded(opus, CLAUDE_OPUS);
}

// Generate creative team via Claude API (fallback)
// Pass synopsis + opening year + venue as production-specific context so the LLM
// doesn't confuse the requested show with a same-title production by a different
// team (e.g. Seagull: True Story vs Jamie Lloyd's 2025 WE Seagull).
async function generateCreativeTeamWithLLM(show) {
  if (!ANTHROPIC_API_KEY) return null;

  const year = (show.openingDate || show.previewsStartDate)?.slice(0, 4) || 'upcoming';
  const synopsis = (show.synopsis || '').slice(0, 500);
  const venueLine = show.venue ? `\nVenue: ${show.venue}` : '';
  const contextLine = synopsis ? `\nSynopsis: ${synopsis}` : '';

  const prompt = `List the main creative team for this specific theatrical production.

Title: ${show.title}
Type: ${show.type || 'play'}
Year: ${year}${venueLine}${contextLine}

Return ONLY a JSON array with objects containing "name" and "role" fields.
Include: Director, Book writer, Composer, Lyricist, Choreographer (if applicable).
If the synopsis names specific people and roles, you MUST use them.
Only include people you are certain about for THIS production (not same-title revivals).
If uncertain, return an empty array [] rather than guessing.
Example format: [{"name": "Lin-Manuel Miranda", "role": "Music & Lyrics"}, {"name": "Thomas Kail", "role": "Director"}]
Return ONLY the JSON array, no other text.`;

  const response = await callClaudeAPI(prompt, 300);
  if (!response) return null;

  try {
    // Extract JSON from response (in case there's extra text)
    const jsonMatch = response.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const team = JSON.parse(jsonMatch[0]);
      if (Array.isArray(team) && team.length > 0) {
        return team.filter(t => t.name && t.role);
      }
    }
  } catch {}

  return null;
}

// Helper function to call Claude API
function callClaudeAPI(prompt, maxTokens, model = CLAUDE_HAIKU, { onUsage } = {}) {
  return new Promise((resolve) => {
    const postData = JSON.stringify(buildMessagesBody({ model, maxTokens, prompt }));

    const options = {
      hostname: 'api.anthropic.com',
      port: 443,
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('error', (e) => { console.log(`    · Claude API ${model} request error: ${e.message}`); resolve(null); });
      res.on('end', () => {
        try {
          const response = JSON.parse(data);
          if (onUsage && response.usage) onUsage(response.usage, model);
          const text = finalResponseText(response.content);
          if (!text) console.log(`    · Claude API ${model} HTTP ${res.statusCode}: ${response.error ? `${response.error.type}: ${String(response.error.message).slice(0, 160)}` : `stop_reason=${response.stop_reason}`}`);
          resolve(text || null);
        } catch {
          console.log(`    · Claude API ${model} HTTP ${res.statusCode}: unparseable body`);
          resolve(null);
        }
      });
    });
    req.setTimeout(300000, () => req.destroy(new Error('request timed out after 300s idle')));

    req.on('error', (e) => { console.log(`    · Claude API ${model} request error: ${e.message}`); resolve(null); });
    req.write(postData);
    req.end();
  });
}

function needsSynopsis(show) {
  return classifyBadSynopsis(show).bad || isPlaceholderSynopsis(show.synopsis);
}

// Fix synopsis - fetch from TodayTix or generate
// BRO-8138: the production's own venue/producer page (regional, fringe, small tours: TodayTix and IBDB do not
// cover them). Not trusted: the wrong-show verifier in fixSynopsis still checks the text.
async function fetchSynopsisFromVenuePage(show, { fetchHtml = fetchUrl, search = serpQuery, canVerify = true } = {}) {
  // Untrusted text is discarded without a verifier (accept() in fixSynopsis), so do not pay to fetch it.
  if (!canVerify) return { text: null, trusted: false };
  const { venuePageUrls, extractVenueSynopsis, extractVenueEvidence, siteWideDescriptions, isOwnPageUrl, productionPageQuery } = require('./lib/venue-page-synopsis');
  const homes = new Map();
  const homeDescriptions = async (origin) => {
    if (!homes.has(origin)) homes.set(origin, fetchHtml(`${origin}/`).then(siteWideDescriptions, () => null));
    return homes.get(origin);
  };
  // Up to 2 distinct candidates, so a bad first meta description cannot hide a good later page: the caller verifies each.
  // BRO-9542: what the show's own pages say beyond the declared description, for the writer when no candidate is
  // accepted (one-line descriptions fail the 120-char floor). Two pages at most: the first can be all venue notices.
  const evidence = [];
  const seen = new Set(); // a search hit often repeats a page already read from ticketLinks
  const tryUrls = async (urls, texts) => {
    for (const url of urls) {
      if (texts.length >= 2) return;
      const pageKey = url.replace(/#.*$/, '').replace(/\/+$/, '');
      if (seen.has(pageKey)) continue;
      seen.add(pageKey);
      try {
        const html = await fetchHtml(url); // one fetch per page: the text checked is the text kept
        let text = extractVenueSynopsis(html, show);
        let own = extractVenueEvidence(html, show, { url });
        if (!text && !own) continue;
        // A description the venue's home page repeats is site boilerplate, not this show's story.
        const origin = new URL(url).origin;
        if (url.replace(/\/+$/, '') !== origin) {
          const exclude = await homeDescriptions(origin); // home page unreadable: keep the candidate
          if (exclude) text = extractVenueSynopsis(html, show, { exclude });
          // Evidence is not kept then: nothing could tell the venue's own boilerplate from the story.
          own = exclude ? extractVenueEvidence(html, show, { url, exclude }) : null;
        }
        if (own && evidence.length < 2) evidence.push({ url, text: own });
        if (text && !texts.includes(text)) texts.push(text);
      } catch { /* next url */ }
    }
  };
  const texts = [];
  await tryUrls(venuePageUrls(show), texts);
  // No usable link on file: one search for its own production page. The page must still name the show
  // (extractVenueSynopsis) and the text still goes through the wrong-show verifier.
  const query = texts.length ? null : productionPageQuery(show);
  if (query) {
    try {
      const results = (await search(query, { nbResults: 5 })) || [];
      await tryUrls(results.map(r => r && r.url).filter(isOwnPageUrl).slice(0, 3), texts);
    } catch { /* no search provider: leave the field empty */ }
  }
  const page = evidence.length ? { url: evidence.map(e => e.url).join(' + '), text: evidence.map(e => e.text).join('\n') } : null;
  return { text: texts[0] || null, texts, trusted: false, ...(page ? { page } : {}) };
}

async function fixSynopsis(show, todayTixIds, { fetchTodayTix = fetchSynopsisFromTodayTix, fetchVenue = fetchSynopsisFromVenuePage, generate = generateSynopsisWithLLM, venuePages = false } = {}) {
  // Regenerate if the synopsis is missing OR bad (refusal / generic
  // production-history placeholder / stale future-tense / invalid). A 50-char
  // length check alone let the 1536 placeholder survive (2026-06-21).
  if (!needsSynopsis(show)) {
    return null; // Already has a good synopsis
  }

  console.log(`  📝 Synopsis missing or low-quality, attempting to fetch...`);

  // Wrong-show gate for EVERY candidate before it can be saved. Both sources
  // emit confident wrong-show content that isValidSynopsis can't catch:
  //   - TodayTix recycles numeric IDs, so a stale ID serves a DIFFERENT show
  //     (rabbit-hole-2006's ID → a "Radiolab/Selected Shorts" event, 2026-06-21).
  //   - LLMs write a same-titled show's plot ("All About Me" 2010 → "All of Me"
  //     2024). Verifier (Opus) validated 4/4 on that golden set.
  // No API key → no verifier → DON'T persist anything. TodayTix recycles IDs
  // (serves a different show), so an unverified TodayTix synopsis is exactly the
  // wrong-show risk; "never fake data" beats filling it. Without a key the LLM
  // path is moot anyway (generateSynopsisWithLLM returns null), so this just
  // leaves the field null in keyless local runs. The cron always has the key.
  const verifier = ANTHROPIC_API_KEY ? (p => callClaudeAPI(p, 200, CLAUDE_OPUS)) : null;
  const accept = async (text, source, { trusted = false } = {}) => {
    if (!text || !isValidSynopsis(text, { title: show.title })) return false;
    // Same badness test that selected this row (stale future tense etc.), so a
    // saved candidate is not flagged bad again on the next run.
    if (needsSynopsis({ ...show, synopsis: text })) {
      console.log(`    ✗ rejected ${source} synopsis (fails synopsis quality checks)`);
      return false;
    }
    // Award claims must agree with awards.json (LLMs and producer copy both invent them, BRO-4853).
    const factGate = gateScrapedSynopsis(show, text, { showsById: {}, checkAuthor: !trusted });
    if (!factGate.ok) {
      console.log(`    ✗ rejected ${source} synopsis (${factGate.reason})`);
      return false;
    }
    // The page itself says it is this production (id + title + venue + dates);
    // the LLM verifier rejects every record too sparse to confirm, which is
    // every new historical row (BRO-4851).
    if (trusted) {
      console.log(`    ✓ ${source} page identity matches this production — verifier not needed`);
      setSynopsis(show, text, SYNOPSIS_SOURCE_BY_CALLER[source]);
      return true;
    }
    if (!verifier) {
      console.log(`    ✗ skipped ${source} synopsis — no verifier (ANTHROPIC_API_KEY) to confirm right show`);
      return false;
    }
    const { match, reason } = await verifyProductionMatch(show, text, verifier);
    if (!match) {
      console.log(`    ✗ rejected ${source} synopsis (wrong show): ${reason}`);
      return false;
    }
    setSynopsis(show, text, SYNOPSIS_SOURCE_BY_CALLER[source]);
    return true;
  };

  // Try TodayTix first
  const todayTixInfo = resolveTodayTixInfo(show, todayTixIds);
  const tt = await fetchTodayTix(show, todayTixInfo);
  if (await accept(tt.text, 'TodayTix', { trusted: tt.trusted })) {
    return `Fetched synopsis from TodayTix for ${show.title}`;
  }

  // Venue / producer page (BRO-8138)
  // Skipped when nothing could accept the result (no verifier), for closed shows (rarely have a page; their search
  // hits are databases and reviews) and in the historical backfill: it costs up to 7 rendered fetches per show.
  const venue = venuePages && show.status !== 'closed' ? await fetchVenue(show, { canVerify: !!verifier }) : { text: null, trusted: false };
  for (const text of venue.texts || [venue.text]) {
    if (await accept(text, 'Venue page', { trusted: venue.trusted })) {
      return `Fetched synopsis from the venue page for ${show.title}`;
    }
  }

  // Try LLM generation
  if (ANTHROPIC_API_KEY) {
    console.log(`    Generating via Claude...`);
    if (await accept(await generate(show, { foundPage: venue.page || null }), 'LLM')) {
      return `Generated synopsis via Claude for ${show.title}`;
    }
  }

  return null;
}

function buildCreativeTeamPrompt(show) {
  const year = (show.openingDate || show.previewsStartDate)?.slice(0, 4) || 'upcoming';
  const synopsis = (show.synopsis || '').slice(0, 500);
  const marketHint = show.ibdbUrl ? '' : (show.slug?.includes('west-end') || show.venue?.toLowerCase().includes('london') ? 'West End' : 'off-Broadway');

  return `List the main creative team for this specific theatrical production.

Title: ${show.title}
Type: ${show.type || 'play'}
Year: ${year}
Market: ${marketHint || 'off-Broadway'}${show.venue ? `\nVenue: ${show.venue}` : ''}${synopsis ? `\nSynopsis: ${synopsis}` : ''}

Return ONLY a JSON array with objects containing "name" and "role" fields.
Include: Director, and Playwright/Book/Composer/Lyricist if applicable.
Only include people you are certain about for THIS specific production.
If uncertain about any person, omit them rather than guessing.
Return ONLY the JSON array, no other text. Example:
[{"name": "Sam Gold", "role": "Director"}, {"name": "Suzan-Lori Parks", "role": "Playwright"}]`;
}

/** The credits a reply proposes, or null when it holds no readable list. */
function parseCreativeTeamReply(response) {
  if (!response) return null;
  try {
    const jsonMatch = response.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return null;
    return JSON.parse(jsonMatch[0]).filter(t => t.name && t.role && isValidCreativeTeamName(t.name) && isCreativeCreditAllowed(t));
  } catch {
    return null;
  }
}

// SERP-verified LLM creative team generation (off-Broadway / West End only)
// Step 1: LLM proposes director (and optionally playwright/composer)
// Step 2: For each proposed member, verify via SERP before accepting
// Only accepts a member if a SERP snippet confirms "directed by [name]" or equivalent.
async function generateCreativeTeamWithSerpVerification(show) {
  const year = (show.openingDate || show.previewsStartDate)?.slice(0, 4) || 'upcoming';
  const prompt = buildCreativeTeamPrompt(show);
  const proposed = parseCreativeTeamReply(await callClaudeAPI(prompt, 300));
  if (!proposed || proposed.length === 0) return null;

  // Step 2: SERP-verify each proposed member. Shared with the IBDB scrape
  // path (see verifyCreativeTeamViaSerp below) — BRO-102.
  // The model names people from memory of ANY production of the title, so a
  // director or choreographer must also be tied to this venue (BRO-4884).
  const verified = await verifyCreativeTeamViaSerp(show, proposed, year, 'serp-verified-llm', {
    productionAnchor: true,
    // ...and every proposed name, writers included, must be named in that
    // role by search results about this production (lib/credit-grounding.js).
    ground: { search: q => serpQuery(q, { nbResults: 8 }), judge: p => callClaudeAPI(p, 120, CLAUDE_HAIKU) },
  });

  return verified.length > 0 ? verified : null;
}

// Shared SERP-verification gate for creative-team writes.
//
// 2026-05-26: previously non-director roles proposed by the LLM were accepted
// without verification. Result: LLM hallucinated "Martyna Majok (Book Writer)"
// for Liberation (correct: Bess Wohl, Playwright) and reached production. Now
// ALL roles require SERP confirmation; unrecognized roles (design/tech
// credits with no reliable "<verb> <name>" attribution phrase — Scenic
// Design, Orchestrations, etc.) are rejected rather than trusted verbatim.
//
// BRO-102: the IBDB scrape path (Step 2 in fixCreativeTeam) previously took
// ibdb.creativeTeam verbatim — a wrong table cell or stale IBDB entry would
// repeat the same wrong-attribution pattern for any Broadway show with an
// ibdbUrl. It now routes through this same gate before writing.
//
// Decision logic (roleVerb/ROLE_CANON/serpTextConfirms) lives in
// lib/creative-team-verify.js, shared with audit-creative-team-serp.js,
// which retro-verifies pre-guard entries.
//
// Cost: this adds up to ~7 SERP calls (one per verifiable role) where the
// IBDB path previously made zero. Bounded by check-show-freshness.yml's
// open/previews-only scope for the daily cron; a large --backfill-historical
// or targeted --show= batch run is the case to watch if SB SERP credit burn
// spikes.
//
// Scope note: this SERP check confirms "<verb> <name>" for the show's TITLE,
// not its specific production year — it can't tell a 2026 revival's director
// from a same-titled 1990s production's director if both are attributable
// online. For the IBDB caller that's covered upstream: lookupIBDBDates()'s
// production-year gate (lib/ibdb-dates.js) already rejects ibdb.creativeTeam
// entirely when the IBDB page's year doesn't match the show's openingYear, so
// only same-production entries ever reach this function. Callers without an
// equivalent upstream year gate pass { productionAnchor: true }, which makes
// director/choreographer evidence name the venue too (the LLM path does,
// BRO-4884); writer roles are the same across productions.
//
// The gate itself lives in lib/creative-team-verify.js (shared with
// discover-new-shows.js, enrich-ibdb-dates.js, backfill-playwright-credits.js);
// this wrapper binds the serpQuery imported above so tests can mock it.
function verifyCreativeTeamViaSerp(show, proposed, year, sourceTag, opts = {}) {
  return verifyCreativeTeamViaSerpLib(show, proposed, year, sourceTag, { serpQuery, sleep, ...opts });
}

// Fix creative team - fetch from TodayTix, IBDB (Broadway), or SERP-verified LLM (OB/WE)
async function fixCreativeTeam(show, todayTixIds) {
  if (show.creativeTeam && show.creativeTeam.length >= 2) {
    return null; // Already has creative team
  }

  console.log(`  🎬 Missing creative team, attempting to fetch...`);

  // Step 1: TodayTix JSON-LD
  const todayTixInfo = resolveTodayTixInfo(show, todayTixIds);
  let creativeTeam = await fetchCreativeTeamFromTodayTix(show, todayTixInfo);

  if (creativeTeam && creativeTeam.length >= 2) {
    creativeTeam = creativeTeam.filter(m => isValidCreativeTeamName(m.name) && isCreativeCreditAllowed(m));
    if (creativeTeam.length >= 2) {
      show.creativeTeam = creativeTeam;
      return `Fetched creative team from TodayTix for ${show.title} (${creativeTeam.length} members)`;
    }
  }

  // Step 2: IBDB (Broadway shows only — IBDB is Broadway-authoritative)
  // ibdbUrl is pre-stored on Broadway shows by discover-new-shows.js
  // Note: lookupIBDBDates runs a production-year gate. If show.openingDate is
  // missing, the gate trips and creativeTeam comes back empty. That's by
  // design — same-title revivals can collide without a year anchor.
  if (show.ibdbUrl && SERP_PREFLIGHT.ok) {
    console.log(`    Fetching from IBDB...`);
    try {
      const openingYear = show.openingDate ? parseInt(show.openingDate.slice(0, 4)) : undefined;
      const ibdb = await lookupIBDBDates(show.title, { ibdbUrl: show.ibdbUrl, openingYear });
      if (ibdb.creativeTeam && ibdb.creativeTeam.length >= 1) {
        // BRO-102: IBDB regex extraction can grab the wrong table cell or
        // carry stale data — route through the same SERP-verification gate
        // as the LLM path (verifyCreativeTeamViaSerp) rather than trusting
        // ibdb.creativeTeam verbatim. Design/tech-credit roles with no
        // verifiable attribution phrase (Scenic Design, Orchestrations, etc.)
        // are dropped, same as the LLM path.
        const year = openingYear || show.openingDate?.slice(0, 4) || 'upcoming';
        console.log(`    Verifying ${ibdb.creativeTeam.length} IBDB creative-team member(s) via SERP...`);
        const verified = await verifyCreativeTeamViaSerp(show, ibdb.creativeTeam, year, 'serp-verified-ibdb');
        if (verified.length > 0) {
          // Defensive: never overwrite an existing non-empty creativeTeam from IBDB
          // without a louder signal. The guard at line 413 already returns early if
          // show.creativeTeam.length >= 2, so we only reach here when it's empty
          // or has 1 entry — log the latter so regressions are auditable.
          if (show.creativeTeam && show.creativeTeam.length > 0) {
            console.log(`    ⚠️  IBDB replacing existing creativeTeam[${show.creativeTeam.length}] on ${show.id}`);
          }
          show.creativeTeam = verified;
          return `Fetched creative team from IBDB for ${show.title} (${verified.length} member(s), SERP-verified)`;
        }
        console.log(`    ⚠️  No IBDB creative-team members passed SERP verification — leaving unset`);
      }
    } catch (e) {
      console.log(`    ⚠️  IBDB fetch failed: ${e.message}`);
    }
  }

  // Step 3: SERP-verified LLM (off-Broadway and West End — no IBDB coverage)
  // Only runs when show has no ibdbUrl (OB/WE) and both API keys are available.
  // Two-step: LLM proposes a director, SERP verifies it exists before accepting.
  // This prevents the hallucination pattern (film directors, original-production
  // directors, actors assigned to shows they're not connected to).
  if (!show.ibdbUrl && ANTHROPIC_API_KEY && SERP_PREFLIGHT.ok) {
    console.log(`    Generating via SERP-verified LLM...`);
    creativeTeam = await generateCreativeTeamWithSerpVerification(show);
    if (creativeTeam && creativeTeam.length >= 1) {
      show.creativeTeam = creativeTeam;
      return `Generated creative team (SERP-verified) for ${show.title} (${creativeTeam.length} members)`;
    }
  }

  console.log(`    ⚠️  No creative team source available — leaving blank.`);
  return null;
}

// Returns false only if synopsis explicitly names a director AND the team's
// director contradicts it. No synopsis mention → pass (can't verify). No team
// director → pass (nothing to contradict).
function creativeTeamMatchesSynopsis(team, synopsis) {
  if (!synopsis) return true;
  const m = synopsis.match(/directed\s+by\s+([A-Z][a-zA-Z'’\-]+(?:\s+[A-Z][a-zA-Z'’\-]+){1,3})/);
  if (!m) return true;
  const synopsisDir = m[1].toLowerCase();
  const teamDirs = team.filter(c => /(^|\s|&\s*)Director(\s|$|&)/i.test(c.role || ''));
  if (!teamDirs.length) return true;
  return teamDirs.some(d => {
    const n = d.name.toLowerCase();
    const lastSyn = synopsisDir.split(/\s+/).pop();
    const lastTeam = n.split(/\s+/).pop();
    return n.includes(synopsisDir) || synopsisDir.includes(n) || (lastSyn && lastSyn === lastTeam);
  });
}

// Fix ticket links - just ensure valid ones exist, hide broken ones
function fixTicketLinks(show) {
  if (show.status === 'closed') return null;

  // Remove any links marked as broken
  if (show.ticketLinks) {
    const validLinks = show.ticketLinks.filter(link => !link.broken && link.url);
    if (validLinks.length !== show.ticketLinks.length) {
      show.ticketLinks = validLinks;
      return `Removed ${show.ticketLinks.length - validLinks.length} broken ticket links for ${show.title}`;
    }
  }

  // If no ticket links at all for an open show, that's OK - we just won't show any
  // Don't flag it as an error - the show page will gracefully hide the ticket section

  return null;
}

// imageOnDisk(), not truthiness. This is the one that actually TRIGGERS
// remediation (its result becomes needs_images → the image-fetch job in
// check-show-freshness.yml), so a phantom /images/ path here doesn't just
// mis-report — it withholds the re-fetch that would have fixed the show.
// the-gin-game-2026 sat live with a placeholder for two weeks this way.
function checkMissingImages(show) {
  const missing = [];
  if (!imageOnDisk(show.images?.poster)) missing.push('poster');
  if (!imageOnDisk(show.images?.thumbnail)) missing.push('thumbnail');
  if (!imageOnDisk(show.images?.hero)) missing.push('hero');
  return missing;
}

/**
 * The daily run's targets: open/preview shows, plus any not-yet-closed
 * national tour whose synopsis is missing or bad and that cannot inherit one
 * (standalone, or its tourOf parent has no good synopsis either). Inheritance
 * (tour-family.js tourInheritance) fills the rest, and Wikipedia enrichment
 * skips tours (BRO-4262), so these tours had no synopsis path at all: five
 * hand-added standalone tours (BRO-4931) sat empty and reddened
 * check-corpus-drift (BRO-447).
 */
function isOpenOrPreviews(s) {
  return s.status === 'open' || s.status === 'previews';
}

// BRO-9542: the opening-night checklist flags an empty synopsis within +-2 days of
// openingDate, but this run only fixed open/previews shows. A not-yet-open show
// (upcoming/announced; Off-Broadway, Off-West-End and regional rows are mostly
// discovered with no description) was never tried until the alert fired, which
// filed a "Placeholder synopsis" card each time (BRO-8729, BRO-9203, BRO-9503).
// Look-ahead must exceed the checker's window; 21 days leaves ~3 weeks of daily tries.
const SYNOPSIS_LOOKAHEAD_DAYS = 21;
function isOpeningSoon(s, now = Date.now()) {
  if (!s || (s.status !== 'upcoming' && s.status !== 'announced')) return false;
  const t = Date.parse(s.openingDate);
  return Number.isFinite(t) && t - now <= SYNOPSIS_LOOKAHEAD_DAYS * 86400000 && now - t <= 3 * 86400000;
}

// BRO-10073: the tour-schedule job (BRO-4262) also adds past tours, already closed. Excluding every closed tour
// left those with no synopsis path at all, so tour-runtime-coverage.test.mjs stayed red until a person wrote one.
function isScheduleAddedClosedTour(s) {
  return isTourShow(s) && s.status === 'closed' && /^tour-schedule:/.test(String(s.discoverySource || ''));
}

function selectDailyTargets(shows, now = Date.now()) {
  const byId = new Map((shows || []).map(s => [s.id, s]));
  const cannotInherit = s => !s.tourOf || !byId.has(s.tourOf) || needsSynopsis(byId.get(s.tourOf));
  return (shows || []).filter(s =>
    isOpenOrPreviews(s) ||
    (isOpeningSoon(s, now) && needsSynopsis(s)) ||
    (isTourShow(s) && (s.status !== 'closed' || isScheduleAddedClosedTour(s)) && needsSynopsis(s) && cannotInherit(s)));
}

/**
 * BRO-5455: the daily run's per-run fix budget. The stability guard below is
 * all-or-nothing: once the backlog of fixable shows passed its 25-show
 * threshold (46-49 shows/day from 2026-10-30), every daily run generated the
 * fixes, then threw ALL of them away, so the backlog could never drain and
 * the freshness digest's "missing synopsis" row stayed red. The daily run now
 * stops fixing once this many shows have changed, and the next day's run
 * picks up the rest. The guard stays as the backstop for a run that somehow
 * exceeds the budget; the budget caps a classifier regression to this many
 * shows a day instead of the whole board.
 */
const DAILY_FIX_BUDGET = 20;

/** Shows the daily run may change: never enough to trip the stability guard. */
function dailyFixBudget(candidateCount, thresholds = STABILITY_THRESHOLDS, budget = DAILY_FIX_BUDGET) {
  const byPercent = Math.floor(Math.max(0, candidateCount) * thresholds.changePercent);
  return Math.max(0, Math.min(budget, thresholds.absoluteChanges, byPercent));
}

/**
 * Bad/missing synopsis first (it is the high-severity freshness gap the
 * morning digest reports; creative team is medium), source order otherwise,
 * so the budget is spent on the gap that matters before it runs out.
 */
function prioritizeDailyTargets(targets) {
  const bad = [];
  const rest = [];
  for (const s of targets || []) (needsSynopsis(s) ? bad : rest).push(s);
  return bad.concat(rest);
}

/**
 * A not-yet-open tour (or a past tour the schedule job added) gets only the synopsis step, in every mode (daily and
 * --show): tours have their own art pipeline, and the LLM creative-team path
 * would credit a tour with another production's director.
 */
function isSynopsisOnlyTarget(show, now = Date.now()) {
  return (isTourShow(show) || isOpeningSoon(show, now)) && !isOpenOrPreviews(show)
    && (show.status !== 'closed' || isScheduleAddedClosedTour(show));
}

/** Ids of a --show= list. Empty entries ("a,,b") are dropped; an all-empty list targets nothing, never everything. */
function parseShowIds(list) {
  return new Set(String(list || '').split(',').map(s => s.trim()).filter(Boolean));
}

/**
 * Venue/producer pages cost up to 7 rendered fetches per show, so the bulk
 * historical drain skips them. A run aimed at named shows uses them: that is
 * how the opening-night checklist asks for one missing synopsis, and venue
 * pages are what fills most of those rows (BRO-9542).
 */
function readsVenuePages({ backfillHistorical, showIds }) {
  return !backfillHistorical || !!(showIds && showIds.size);
}

async function main() {
  const args = process.argv.slice(2);
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(args)) { console.log(USAGE); return; }
  const backfillHistorical = args.includes('--backfill-historical');
  const force = args.includes('--force');
  const limitArg = args.find(a => a.startsWith('--limit='));
  const limit = limitArg ? parseInt(limitArg.split('=')[1], 10) : 0;
  const showArg = args.find(a => a.startsWith('--show='));
  const showIds = showArg ? parseShowIds(showArg.split('=')[1]) : null;

  // BRO-7976: without the review texts every regional synopsis comes back
  // UNKNOWN (BRO-9414 evidence is empty), silently, every day. Say so.
  if (!fs.existsSync(path.join(__dirname, '..', 'data', 'review-texts'))) {
    console.log('::warning::auto-fix-show-data: data/review-texts is missing, so synopses cannot use review evidence (check out review texts in this workflow)');
  }
  console.log('='.repeat(60));
  console.log('AUTO-FIX SHOW DATA');
  if (backfillHistorical) console.log('MODE: Backfill historical shows (synopsis + creative team)');
  console.log('='.repeat(60));
  console.log(`Started: ${new Date().toISOString()}`);
  console.log(`Synopsis fetching: ${SCRAPINGBEE_API_KEY ? '✓ enabled' : '✗ disabled (no SCRAPINGBEE_API_KEY)'}`);
  console.log(`Synopsis generation: ${ANTHROPIC_API_KEY ? '✓ enabled' : '✗ disabled (no ANTHROPIC_API_KEY)'}`);
  // BRO-4139: creative-team IBDB/LLM fixes route every proposed member
  // through a SERP verification gate before writing — without a key, those
  // steps are skipped entirely (the field is left unset, never written as a
  // confident empty) rather than silently degrading to unverified writes.
  console.log(`Creative-team SERP verification: ${SERP_PREFLIGHT.ok ? '✓ enabled' : '✗ disabled — ' + SERP_PREFLIGHT.reason.split('\n')[0]}\n`);

  const data = loadShows();
  const todayTixIds = loadTodayTixIds();

  // Select which shows to process
  let targetShows;
  if (showIds) {
    // Targeted backfill of specific show IDs (e.g. re-fixing known placeholders)
    targetShows = data.shows.filter(s => showIds.has(s.id));
    console.log(`Targeting ${targetShows.length} show(s) by id...\n`);
  } else if (backfillHistorical) {
    // All shows with a missing OR bad synopsis, regardless of status
    // BRO-9414: shows with reviews first (readers see those pages), so a small daily limit drains them first.
    // Rotation: a show tried in the last 7 days (and still empty) waits, so hard cases cannot hold the queue head.
    const cutoff = Date.now() - 7 * 86400000;
    targetShows = sortReviewsFirst(data.shows.filter(needsSynopsis).filter(s => !(Date.parse(s.synopsisBackfillAttemptAt) > cutoff)));
    if (limit > 0) {
      targetShows = targetShows.slice(0, limit);
    }
    console.log(`Found ${targetShows.length} shows with missing/bad synopsis${limit > 0 ? ` (limited to ${limit})` : ''}...\n`);
  } else {
    targetShows = prioritizeDailyTargets(selectDailyTargets(data.shows));
    console.log(`Checking ${targetShows.length} open/preview shows (+ standalone tours missing a synopsis)...\n`);
  }

  const dailyMode = !backfillHistorical && !showIds;
  const fixBudget = dailyMode ? dailyFixBudget(targetShows.length) : Infinity;
  let budgetDeferred = 0;

  let showsWithMissingImages = [];
  let changesMade = false;
  const changedShowIds = new Set();
  let checkpointCount = 0;

  // BRO-9364: a title-only IBDB revival flag whose show copy (often filled in
  // after discovery) says "new musical"/"world premiere" is wrong. Pure, no
  // network: runs over every show (closed ones too), before the per-show fix
  // budget, with its own cap so a loose phrase match can't trip the stability
  // guard and drop the whole day's save.
  const REVIVAL_CLEAR_CAP = Math.min(10, fixBudget); // never more than the daily budget, so it cannot trip the 40% guard alone
  // Not in --backfill-historical runs: --limit there bounds what a run touches.
  const revivalScope = showIds ? data.shows.filter(s => showIds.has(s.id)) : (backfillHistorical ? [] : data.shows);
  for (const show of revivalScope) {
    if (results.revivalCleared >= REVIVAL_CLEAR_CAP) {
      console.log(`  ⚠ Revival clear cap (${REVIVAL_CLEAR_CAP}) reached; the rest wait for the next run`);
      break;
    }
    if (clearNewWorkIbdbRevival(show)) {
      results.revivalCleared++;
      changedShowIds.add(show.id); // counted by the stability guard
      results.fixed.push(`${show.title}: cleared title-only IBDB revival flag (copy describes a new work)`);
      console.log(`    ✓ ${show.title} (${show.id}): not a revival, copy describes a new work`);
      changesMade = true;
    }
  }

  for (let i = 0; i < targetShows.length; i++) {
    const show = targetShows[i];
    if (backfillHistorical) {
      console.log(`[${i + 1}/${targetShows.length}] ${show.title} (${show.id})`);
    } else {
      console.log(`Checking: ${show.title}`);
    }

    // BRO-5455: budget spent, so leave this show's fixes to tomorrow's run
    // (the image check below still runs: it only reports, never writes).
    if (changedShowIds.size >= fixBudget) {
      budgetDeferred++;
      const missingImages = checkMissingImages(show);
      if (missingImages.length > 0) showsWithMissingImages.push({ id: show.id, title: show.title, missing: missingImages });
      continue;
    }

    // 1. Fix synopsis
    const synopsisFix = await fixSynopsis(show, todayTixIds, { venuePages: readsVenuePages({ backfillHistorical, showIds }) });
    if (backfillHistorical && !showIds && synopsisFix) delete show.synopsisBackfillAttemptAt;
    else if (backfillHistorical && !showIds && ANTHROPIC_API_KEY) { show.synopsisBackfillAttemptAt = new Date().toISOString(); changesMade = true; }
    if (synopsisFix) {
      results.fixed.push(synopsisFix);
      console.log(`    ✓ ${synopsisFix}`);
      changesMade = true;
      changedShowIds.add(show.id);
      await sleep(1000); // Rate limit
    }

    if (isSynopsisOnlyTarget(show)) continue;

    // 2. Fix creative team (auto-fetched or LLM-generated)
    const creativeFix = await fixCreativeTeam(show, todayTixIds);
    if (creativeFix) {
      results.fixed.push(creativeFix);
      console.log(`    ✓ ${creativeFix}`);
      changesMade = true;
      changedShowIds.add(show.id);
      await sleep(1000); // Rate limit
    }

    // 3. Fix ticket links (skip for historical/targeted backfill — focus on synopsis)
    if (!backfillHistorical && !showIds) {
      const ticketFix = fixTicketLinks(show);
      if (ticketFix) {
        results.fixed.push(ticketFix);
        console.log(`    ✓ ${ticketFix}`);
        changesMade = true;
        changedShowIds.add(show.id);
      }
    }

    // 4. Check for missing images (skip during historical backfill — handled by image workflow)
    if (!backfillHistorical) {
      const missingImages = checkMissingImages(show);
      if (missingImages.length > 0) {
        showsWithMissingImages.push({
          id: show.id,
          title: show.title,
          missing: missingImages
        });
        console.log(`    ⚠ Missing images: ${missingImages.join(', ')}`);
      }
    }

    // Checkpoint every 50 shows during historical backfill (saves progress on timeout)
    if (backfillHistorical && changesMade && (i + 1) % 50 === 0) {
      saveShows(data);
      checkpointCount++;
      console.log(`\n--- Checkpoint ${checkpointCount}: saved ${results.fixed.length} fixes ---\n`);
    }
  }

  // Daily mode only: refuse to save a run that rewrote an implausible share of
  // the board (in-memory data is simply dropped; nothing was written yet).
  if (changesMade && !backfillHistorical && !showIds) {
    const guard = checkDailyStability(changedShowIds, targetShows.length, { force });
    if (!guard.ok) {
      console.error(`\n❌ Stability guard aborted the save (${guard.reason}). shows.json NOT modified. Snapshot: ${guard.snapshotPath || ABORT_SNAPSHOT_PATH}`);
      results.errors.push(`stability-guard-abort: ${guard.reason}`);
      // The aborted fixes were never saved: don't report them as fixed (would trigger a 'fixed N' commit with no shows.json change).
      results.aborted = results.fixed.splice(0);
      results.revivalCleared = 0;
      changesMade = false;
      process.exitCode = 1;
    }
  }

  // Save updated shows data
  if (changesMade) {
    saveShows(data);
    console.log(`\n✅ Saved changes to shows.json`);
  }

  // Flag shows needing images (not during historical backfill)
  if (!backfillHistorical && showsWithMissingImages.length > 0) {
    results.triggeredWorkflows.push('fetch-show-images-auto');
    console.log(`\n🖼️  ${showsWithMissingImages.length} shows need images - will trigger fetch workflow`);

    fs.writeFileSync(
      path.join(__dirname, '..', 'data', 'shows-needing-images.json'),
      JSON.stringify(showsWithMissingImages, null, 2)
    );
  }

  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('SUMMARY');
  console.log('='.repeat(60));
  console.log(`Auto-fixed: ${results.fixed.length} issues`);
  if (budgetDeferred > 0) {
    console.log(`Deferred to the next run: ${budgetDeferred} shows (daily fix budget of ${fixBudget} shows reached)`);
    console.log(`::notice::auto-fix-show-data: daily fix budget (${fixBudget}) reached, ${budgetDeferred} shows deferred to the next run`);
  }
  if (!backfillHistorical) {
    console.log(`Needs images: ${showsWithMissingImages.length} shows`);
    console.log(`Workflows to trigger: ${results.triggeredWorkflows.join(', ') || 'none'}`);
  }

  // Write results
  fs.writeFileSync(
    path.join(__dirname, '..', 'data', 'auto-fix-results.json'),
    JSON.stringify(results, null, 2)
  );

  // GitHub Actions outputs
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    fs.appendFileSync(outputFile, `fixed_count=${results.fixed.length}\n`);
    fs.appendFileSync(outputFile, `needs_images=${showsWithMissingImages.length > 0}\n`);
    fs.appendFileSync(outputFile, `needs_human=0\n`);
    fs.appendFileSync(outputFile, `shows_needing_attention=\n`);
  }

  return results;
}

if (require.main === module) {
  main()
    .catch(err => {
      console.error('Fatal error:', err);
      process.exitCode = 1;
    })
    .finally(() => {
      // fetchUrl()'s Playwright fallback leaves Chromium open on success —
      // cleanup() closes it with a timeout guard. Without this, any run that
      // touches even one Playwright-fetched URL hangs forever (#438/#914 class).
      cleanupScraper().catch(() => {}).finally(() => process.exit(process.exitCode || 0));
    });
}

// Exports for unit tests (BRO-102) — the IBDB and LLM creative-team write
// paths both route through verifyCreativeTeamViaSerp before touching
// show.creativeTeam; tests exercise that gate directly against a fake
// serpQuery rather than re-implementing its decision logic.
module.exports = {
  fetchSynopsisFromVenuePage,
  fixSynopsis,
  needsSynopsis,
  fixCreativeTeam,
  verifyCreativeTeamViaSerp,
  generateCreativeTeamWithSerpVerification,
  fetchSynopsisFromTodayTix,
  resolveTodayTixInfo,
  extractSynopsisFromHtml,
  generateSynopsisWithLLM,
  buildSynopsisPrompt,
  // For scripts/evals/haiku-callers-compare.js (BRO-9875).
  callClaudeAPI,
  synopsisRejection,
  buildCreativeTeamPrompt,
  parseCreativeTeamReply,
  selectDailyTargets,
  prioritizeDailyTargets,
  dailyFixBudget,
  DAILY_FIX_BUDGET,
  isSynopsisOnlyTarget,
  readsVenuePages,
  parseShowIds,
  isOpeningSoon,
  SYNOPSIS_LOOKAHEAD_DAYS,
  checkDailyStability,
  STABILITY_THRESHOLDS,
};
