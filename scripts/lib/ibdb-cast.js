#!/usr/bin/env node
require('./llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
const https = require('https');

/**
 * IBDB Cast Scraper Module
 *
 * Extracts Opening Night Cast and Current Cast from IBDB production pages.
 * Reuses IBDB URL discovery from ibdb-dates.js.
 *
 * IBDB HTML structure for cast tabs:
 *   <div id="OpeningNightCast">
 *     <div class="row mobile-a-align">
 *       <div class="col m4 s12">
 *         <a href="/broadway-cast-staff/{slug}-{personId}">Actor Name</a>
 *         <div class="role_status">Broadway debut</div>  <!-- optional -->
 *       </div>
 *       <div class="col m4 s12">
 *         Role Name
 *         <div class="role_status"></div>
 *       </div>
 *       <div class="col m4 s12">
 *         <span class="role_dates">Jul 13, 2015 - Jul 09, 2016</span>
 *         <div class="role_status">Alternate</div>  <!-- optional -->
 *       </div>
 *     </div>
 *   </div>
 *
 * Status flags found: "Broadway debut", "at some performances", "Alternate"
 */

const { JSDOM } = require('jsdom');
const { fetchPage } = require('./scraper');
const { isBroadwayCategory } = require('./venue-classification');
const { hasCast, parseIbdbProductionYear, parseIbdbOpeningYear, parseIbdbOpeningDate, isProductionYearMismatch } = require('./cast-tombstone');
const { ibdbUrlRejectReason, openedOnAnotherRun } = require('./ibdb-year-guard');
const { GEMINI_FLASH, GPT4O_MINI } = require('./models');
const { openaiChatBody, geminiThinkingOff } = require('./llm-batch');

const RATE_LIMIT_MS = 1500;

/**
 * Fetch raw HTML from an IBDB production page via the shared fetchPage()
 * fallback chain. ibdb.com is a free Playwright-first public site in
 * scraper.js — no anti-bot, so a direct ScrapingBee premium_proxy=true call
 * here paid $2.48/1k for a page that doesn't need proxying at all (task #5).
 *
 * @param {string} url - IBDB production URL
 * @returns {Promise<string|null>} Raw HTML content or null
 */
async function fetchIBDBPageHTML(url) {
  let content = null;

  try {
    const pageResult = await fetchPage(url, { renderJs: true });
    content = pageResult.content;
  } catch (e) {
    console.log(`  ⚠️  Scraper fetch failed: ${e.message}`);
    return null;
  }

  return content;
}

/**
 * Extract IBDB person ID from a cast/staff href.
 * Pattern: /broadway-cast-staff/{name-slug}-{numericId}
 *
 * @param {string} href - e.g. "/broadway-cast-staff/lin-manuel-miranda-459893"
 * @returns {string|null} e.g. "459893"
 */
function extractPersonId(href) {
  if (!href) return null;
  const match = href.match(/broadway-cast-staff\/.*?-(\d+)$/);
  return match ? match[1] : null;
}

/**
 * Parse cast members from an IBDB cast section DOM element.
 *
 * @param {Element} sectionEl - The DOM element for a cast section (e.g., #OpeningNightCast)
 * @returns {Array<{name: string, role: string, ibdbPersonId?: string, flags?: string[]}>}
 */
function parseCastSection(sectionEl) {
  if (!sectionEl) return [];

  const cast = [];
  const rows = sectionEl.querySelectorAll('.row.mobile-a-align');

  for (const row of rows) {
    const cols = row.querySelectorAll('.col');
    if (cols.length < 2) continue;

    // Column 1: Actor name + optional status (Broadway debut, etc.)
    const nameLink = cols[0].querySelector('a[href*="broadway-cast-staff"]');
    if (!nameLink) continue;

    const name = nameLink.textContent.trim();
    if (!name) continue;

    const ibdbPersonId = extractPersonId(nameLink.getAttribute('href'));

    // Collect flags from role_status divs in all columns
    const flags = [];
    for (const col of cols) {
      const statusDivs = col.querySelectorAll('.role_status');
      for (const div of statusDivs) {
        const text = div.textContent.trim();
        if (text) flags.push(text);
      }
    }

    // Column 2: Role name (text content minus the role_status div)
    let role = '';
    if (cols[1]) {
      // Clone to avoid modifying DOM
      const roleCol = cols[1].cloneNode(true);
      // Remove role_status divs from clone to get clean role text
      const statusDivs = roleCol.querySelectorAll('.role_status');
      for (const div of statusDivs) div.remove();
      role = roleCol.textContent.trim();
    }

    if (!role) role = 'Ensemble'; // IBDB sometimes has blank roles for ensemble

    const member = { name, role };
    if (ibdbPersonId) member.ibdbPersonId = ibdbPersonId;
    if (flags.length > 0) member.flags = flags;

    cast.push(member);
  }

  return cast;
}

/**
 * Extract Opening Night Cast and Current Cast from an IBDB production page.
 *
 * @param {string} url - IBDB production URL
 * @returns {Promise<{openingNightCast: Array, currentCast: Array|null, ibdbUrl: string}>}
 */
/**
 * PURE. The production title an IBDB page prints. IBDB dropped h1.iblock for h3.title-label by Dec 2026, and every show
 * found by search then lost its cast unseen (BRO-10182), so the <title> ("Carmen Jones – Broadway Musical – Original |
 * IBDB") is the last resort.
 */
function ibdbPageTitle(doc) {
  const el = doc.querySelector('h1.iblock, h3.title-label');
  const printed = el ? el.textContent.trim() : '';
  if (printed) return printed;
  const m = /^\s*(.+?)\s+[\u2013\u2014-]\s+Broadway\b/.exec(doc.title || '');
  return m ? m[1].trim() : null;
}

async function extractCastFromIBDBPage(url) {
  console.log(`  📄 Fetching IBDB cast: ${url}`);

  const result = {
    openingNightCast: [],
    currentCast: null,
    replacements: null,
    ibdbUrl: url,
    // fetchFailed distinguishes a TRANSIENT scrape failure (page didn't load /
    // wasn't HTML / didn't parse) from a GENUINE empty (page loaded fine but the
    // production has no Opening Night Cast on IBDB). Callers must not tombstone a
    // transient failure as "0 cast" — that permanently blocks re-scraping (see
    // backfill-cast.js). Hamilton was emptied this way by one bad scrape 2026-06-24.
    fetchFailed: false
  };

  const content = await fetchIBDBPageHTML(url);
  if (!content) {
    console.log(`  ❌ Failed to fetch IBDB page`);
    result.fetchFailed = true;
    return result;
  }

  // Need HTML content for DOM parsing
  if (!content.includes('<html') && !content.includes('<div')) {
    console.log(`  ⚠️  Content is not HTML — cannot parse cast tabs`);
    result.fetchFailed = true;
    return result;
  }

  let dom;
  try {
    dom = new JSDOM(content);
  } catch (e) {
    console.log(`  ⚠️  Failed to parse HTML: ${e.message}`);
    result.fetchFailed = true;
    return result;
  }

  const doc = dom.window.document;

  // Check for homepage redirect (production not found). This is NOT a genuine
  // cast-less production (those load a real production page with no OBC section
  // further down) — it means the URL didn't resolve: a stale/wrong stored URL or
  // a transient IBDB redirect under load. Either way, retry rather than tombstone
  // it as "0 cast" — a recurring failure is more honest than a silent empty.
  const bodyText = doc.body.textContent || '';
  if (bodyText.includes('Opening Nights in History') && !bodyText.includes('Opening Date')) {
    console.log(`  ⚠️  IBDB page redirected to homepage (production not found)`);
    result.fetchFailed = true;
    return result;
  }

  // Extract production title for validation
  result.pageTitle = ibdbPageTitle(doc);
  // An original-run <title> has no "N Revival|Original" year, so fall back to the page's own
  // "Opening Date" (same label ibdb-dates.js trusts). Without it a 1928 play of the same title
  // recorded productionYear:null and the year guard waved it through (wanted-2022).
  result.productionYear = parseIbdbProductionYear(doc.title) || parseIbdbOpeningYear(bodyText);

  result.productionOpening = parseIbdbOpeningDate(bodyText);

  const oncSection = doc.getElementById('OpeningNightCast');

  // No page title AND no cast section: this is what a challenge/interstitial
  // page looks like (valid HTML, zero real content) — not a genuine
  // cast-less production (those still render the page shell with an empty
  // OpeningNightCast div, or lack the div but keep the title). scraper.js's
  // challenge detection is the primary guard; this is the parse-time
  // backstop for anything that slips past it (task #712).
  if (!result.pageTitle && !oncSection) {
    console.log(`  ⚠️  No page title and no cast section — likely a challenge/error page, not a genuine empty`);
    result.fetchFailed = true;
    return result;
  }

  // Parse Opening Night Cast
  if (oncSection) {
    result.openingNightCast = parseCastSection(oncSection);
    console.log(`  ✅ Opening Night Cast: ${result.openingNightCast.length} member(s)`);
  } else {
    console.log(`  ⚠️  No OpeningNightCast section found`);
  }

  // Parse Current Cast (may not exist for closed shows)
  const ccSection = doc.getElementById('CurrentCast');
  if (ccSection) {
    const currentCast = parseCastSection(ccSection);
    if (currentCast.length > 0) {
      result.currentCast = currentCast;
      console.log(`  ✅ Current Cast: ${result.currentCast.length} member(s)`);
    }
  }

  // Parse Replacements (actors who joined after opening night)
  const replSection = doc.getElementById('Replacements');
  if (replSection) {
    const replacements = parseCastSection(replSection);
    if (replacements.length > 0) {
      result.replacements = replacements;
      console.log(`  ✅ Replacements: ${result.replacements.length} member(s)`);
    }
  }

  // Safety check: warn on unusually large casts (>60 members likely parsing error)
  if (result.openingNightCast.length > 60) {
    console.log(`  ⚠️  WARNING: ${result.openingNightCast.length} OBC members — unusually large, check for parsing errors`);
  }

  return result;
}

/**
 * Use LLM to validate whether two show titles refer to the same production.
 * Uses Gemini Flash (cheapest) with fallback to OpenAI.
 * Returns null if no LLM is available.
 */
async function llmValidateTitleMatch(ourTitle, ibdbTitle) {
  const prompt = `Do these two titles refer to the same theater production? Answer ONLY "yes" or "no".

Title 1: "${ourTitle}"
Title 2: "${ibdbTitle}"`;

  // Try Gemini first (cheapest)
  if (process.env.GEMINI_API_KEY) {
    try {
      const result = await new Promise((resolve, reject) => {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_FLASH}:generateContent?key=${process.env.GEMINI_API_KEY}`;
        const body = JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 10, thinkingConfig: geminiThinkingOff(GEMINI_FLASH) }
        });
        const req = https.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('error', reject);
          res.on('end', () => {
            if (res.statusCode === 200) {
              try {
                const json = JSON.parse(data);
                resolve(json.candidates?.[0]?.content?.parts?.[0]?.text || '');
              } catch (e) { reject(e); }
            } else { reject(new Error(`Gemini HTTP ${res.statusCode}`)); }
          });
        });
        req.setTimeout(300000, () => req.destroy(new Error('request timed out after 300s idle')));
        req.on('error', reject);
        req.write(body);
        req.end();
      });
      const answer = String(result).trim().toLowerCase();
      if (answer.startsWith('yes')) return true;
      if (answer.startsWith('no')) return false;
    } catch (e) {
      // Fall through to next provider
    }
  }

  // Fallback to OpenAI
  if (process.env.OPENAI_API_KEY) {
    try {
      const result = await new Promise((resolve, reject) => {
        const body = JSON.stringify(openaiChatBody({
          model: GPT4O_MINI,
          messages: [{ role: 'user', content: prompt }],
          maxTokens: 10,
          temperature: 0
        }));
        const req = https.request('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.OPENAI_API_KEY}` }
        }, (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('error', reject);
          res.on('end', () => {
            if (res.statusCode === 200) {
              try {
                const json = JSON.parse(data);
                resolve(json.choices?.[0]?.message?.content || '');
              } catch (e) { reject(e); }
            } else { reject(new Error(`OpenAI HTTP ${res.statusCode}`)); }
          });
        });
        req.setTimeout(300000, () => req.destroy(new Error('request timed out after 300s idle')));
        req.on('error', reject);
        req.write(body);
        req.end();
      });
      const answer = String(result).trim().toLowerCase();
      if (answer.startsWith('yes')) return true;
      if (answer.startsWith('no')) return false;
    } catch (e) {
      // Fall through
    }
  }

  return null; // No LLM available
}

/**
 * A page already stored for this show that opened on the same night, and whose title is part of ours (or ours of it), is
 * this production. Dec 30 2026: IBDB's "MJ" and "860" were refused for "MJ The Musical" and "Billy Crystal 860", and both
 * casts were wiped. Two shows can open on one night, so the date alone is not enough.
 */
function isStoredPageOfSameNight(options, productionOpening, title, pageTitle) {
  if (!options.ibdbUrl || !options.openingDate || productionOpening !== options.openingDate) return false;
  const words = (v) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]+/g) || [];
  const [short, long] = [words(title), words(pageTitle)].sort((a, b) => a.length - b.length);
  return short.length > 0 && short.every((w) => long.includes(w));
}

/**
 * Look up cast for a single show from IBDB.
 * Uses searchIBDB + findBestProduction from ibdb-dates.js for URL discovery,
 * then extracts cast from the page.
 *
 * @param {string} title - Show title
 * @param {Object} options
 * @param {number} [options.openingYear] - Approximate opening year
 * @param {string} [options.venue] - Theatre venue name
 * @param {string} [options.ibdbUrl] - Pre-known IBDB URL (skips search)
 * @returns {Promise<{openingNightCast: Array, currentCast: Array|null, ibdbUrl: string|null, found: boolean}>}
 */
async function lookupIBDBCast(title, options = {}) {
  const { searchIBDB, findBestProduction } = require('./ibdb-dates');

  const notFound = {
    openingNightCast: [],
    currentCast: null,
    ibdbUrl: null,
    found: false,
    fetchFailed: false
  };

  // IBDB is Broadway-only — skip for off-broadway and west-end shows.
  // skipped:true tells the caller this is "not applicable," not a genuine
  // empty — a market skip must never tombstone independently-sourced
  // (manual/web-search) cast data for a non-Broadway show (task #712).
  if (options.category && !isBroadwayCategory({ category: options.category })) {
    console.log(`  ⏭️  Skipping IBDB lookup for ${options.category} show "${title}" (IBDB is Broadway-only)`);
    return { ...notFound, skipped: true };
  }

  try {
    let bestMatch;

    // Use stored IBDB URL if available (skip search)
    if (options.ibdbUrl) {
      console.log(`  📎 Using stored IBDB URL: ${options.ibdbUrl}`);
      bestMatch = { url: options.ibdbUrl, title, year: null };
    } else {
      // Search for IBDB production page.
      // KNOWN GAP: searchIBDB() swallows SERP API errors and returns [] (same as
      // a genuine "not on IBDB"), so a transient SERP outage here is treated as a
      // genuine empty and tombstoned. Narrow in practice — only hits shows with
      // no stored ibdbUrl (new shows), and a genuinely-not-on-IBDB show SHOULD
      // tombstone. Fixing properly means making searchIBDB distinguish API-error
      // from no-results without breaking its other callers (ibdb-dates,
      // backfill-ibdb-urls) — deferred. Established shows carry a stored URL and
      // take the fetchFailed-aware path above.
      const searchResults = await searchIBDB(title, options);

      if (searchResults.length === 0) {
        console.log(`  ❌ No IBDB results found for "${title}"`);
        return notFound;
      }

      bestMatch = findBestProduction(searchResults, { ...options, title });
    }

    if (!bestMatch) {
      console.log(`  ❌ No suitable IBDB production found for "${title}"`);
      return notFound;
    }

    // Production-id guard, before spending a page fetch: a url whose id predates the show's era
    // (or has no id) is another production of the same title, never this one's cast.
    const idReject = ibdbUrlRejectReason(options.openingYear ? Number(options.openingYear) : null, bestMatch.url);
    if (idReject) {
      console.log(`  ⚠️  IBDB url ${bestMatch.url} rejected (${idReject}) for a ${options.openingYear} show — wrong production, skipping`);
      return { ...notFound, ibdbUrl: null, titleMismatch: true, productionMismatch: true, rejectReason: idReject, rejectedUrl: bestMatch.url };
    }

    // Extract cast from the page
    const castData = await extractCastFromIBDBPage(bestMatch.url);

    // Before the empty check: another run's castless page must not be stamped as this show's answer.
    if (openedOnAnotherRun(options, castData.productionOpening)) {
      console.log(`::warning::IBDB page ${bestMatch.url} opened ${castData.productionOpening}, but "${title}" opened ${options.openingDate}: another run, cast not used`);
      return { ...notFound, ibdbUrl: null, titleMismatch: true, productionMismatch: true, rejectReason: 'opened-on-another-date', rejectedUrl: bestMatch.url };
    }

    if (!hasCast(castData)) { // a page may list only its current cast (BRO-7504)
      console.log(`  ❌ No OBC extracted from IBDB page for "${title}"`);
      // Propagate fetchFailed so the caller can tell a transient scrape miss
      // (don't tombstone) from a genuinely cast-less production (tombstone OK).
      return { ...notFound, ibdbUrl: bestMatch.url, fetchFailed: castData.fetchFailed };
    }

    // Production-year validation: a stored/searched URL for an earlier run of
    // the same title (1967 revival vs 2026 revival) must not supply the cast.
    if (isProductionYearMismatch(castData.productionYear, options.openingYear)) {
      console.log(`  ⚠️  IBDB production year ${castData.productionYear} != show opening year ${options.openingYear} — wrong production, skipping`);
      return { ...notFound, ibdbUrl: null, titleMismatch: true, productionMismatch: true };
    }

    // Title validation
    const usingStoredUrl = !!options.ibdbUrl;
    if (!castData.pageTitle) {
      if (!usingStoredUrl) {
        // The page has a cast, so this is our parser missing the title: retry later, never stamp the show as castless.
        console.log(`::error::IBDB page ${bestMatch.url} has a cast but no readable title (page layout changed?); cast not used`);
        return { ...notFound, ibdbUrl: bestMatch.url, fetchFailed: true };
      }
      console.log(`  ℹ️  Could not extract page title — skipping title check (pre-known URL)`);
    }
    if (castData.pageTitle && !isStoredPageOfSameNight(options, castData.productionOpening, title, castData.pageTitle)) {
      const normalize = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, '').trim();
      const ourTitle = normalize(title);
      const ibdbTitle = normalize(castData.pageTitle);
      // Fast path: substring match → accept, but only if shorter title is ≥50% of longer
      // (avoids "Nine" matching "Nine to Five", "Once" matching "Once Upon a Time")
      const shorter = ourTitle.length < ibdbTitle.length ? ourTitle : ibdbTitle;
      const longer = ourTitle.length < ibdbTitle.length ? ibdbTitle : ourTitle;
      const isSubstringMatch = longer.includes(shorter) && shorter.length >= longer.length * 0.5;
      if (!isSubstringMatch) {
        // Check word overlap for fast reject/accept
        const ourWords = new Set(ourTitle.match(/[a-z]{3,}/g) || []);
        const ibdbWords = new Set(ibdbTitle.match(/[a-z]{3,}/g) || []);
        const overlap = Array.from(ourWords).filter(w => ibdbWords.has(w)).length;
        const maxWords = Math.max(ourWords.size, ibdbWords.size);
        const overlapRatio = maxWords > 0 ? overlap / maxWords : 0;

        if (overlapRatio >= 0.7) {
          // High overlap — accept without LLM
        } else if (overlapRatio < 0.1) {
          // Very low overlap — reject without LLM
          console.log(`  ⚠️  IBDB title mismatch: "${castData.pageTitle}" vs "${title}" — skipping`);
          return { ...notFound, ibdbUrl: bestMatch.url, titleMismatch: true };
        } else {
          // Ambiguous range — use LLM to decide
          const llmResult = await llmValidateTitleMatch(title, castData.pageTitle);
          if (llmResult === false) {
            console.log(`  ⚠️  LLM rejected title match: "${castData.pageTitle}" vs "${title}" — skipping`);
            return { ...notFound, ibdbUrl: bestMatch.url, titleMismatch: true };
          } else if (llmResult === true) {
            console.log(`  ✅ LLM confirmed title match: "${castData.pageTitle}" ≈ "${title}"`);
          } else {
            // No LLM available — fall back to conservative heuristic (reject if <30%)
            if (overlapRatio < 0.3) {
              console.log(`  ⚠️  IBDB title mismatch (no LLM): "${castData.pageTitle}" vs "${title}" — skipping`);
              return { ...notFound, ibdbUrl: bestMatch.url, titleMismatch: true };
            }
          }
        }
      }
    }

    return {
      openingNightCast: castData.openingNightCast,
      currentCast: castData.currentCast,
      replacements: castData.replacements,
      ibdbUrl: bestMatch.url,
      productionYear: castData.productionYear || null,
      found: true
    };

  } catch (e) {
    console.log(`  ⚠️  IBDB cast lookup failed for "${title}": ${e.message}`);
    // A thrown error (network, search API, scraper) is transient by nature.
    return { ...notFound, fetchFailed: true };
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
  isStoredPageOfSameNight,
  fetchIBDBPageHTML,
  extractPersonId,
  parseCastSection,
  extractCastFromIBDBPage,
  lookupIBDBCast,
  ibdbPageTitle,
  RATE_LIMIT_MS
};
