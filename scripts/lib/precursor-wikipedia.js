/**
 * Shared helpers for the 5 precursor-ceremony Wikipedia scrapers
 * (scrape-{drama-desk,outer-critics,drama-league,nydcc,pulitzer}.js).
 *
 * Why per-category page wikitext instead of JSDOM HTML (like scrape-tony-awards.js):
 *   - Drama Desk / OCC / Drama League each have stable per-category Wikipedia
 *     pages with one master table covering every ceremony year. One fetch per
 *     category beats fetching one HTML page per ceremony year.
 *   - Pulitzer Prize for Drama is a single master page.
 *   - NY Drama Critics' Circle is a single master page (winners only).
 *   - Wikitext is more stable than rendered HTML across re-skins.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { foldDiacritics } = require('./title-match');
const { mergeNominees } = require('./award-nomination-count');

const USER_AGENT = 'BroadwayScorecardBot/1.0 (broadway-scorecard project; precursor-awards-scraper)';
const RATE_LIMIT_MS = 600;
const PRECURSORS_DIR = path.join(__dirname, '..', '..', 'data', 'precursors');

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': USER_AGENT }, timeout: 15000 }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return fetchJson(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} on ${url}`));
      }
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error(`JSON parse error on ${url}: ${e.message}`)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

async function fetchWikitext(title) {
  const url = `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(title)}&prop=revisions&rvprop=content&rvslots=main&format=json&formatversion=2`;
  const data = await fetchJson(url);
  const page = data?.query?.pages?.[0];
  if (!page || page.missing) return null;
  return page?.revisions?.[0]?.slots?.main?.content || null;
}

/** Strip wikitext markup, return clean plaintext suitable for title comparison. */
function cleanWikiText(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '')
    .replace(/<ref[^>]*\/>/gi, '')
    .replace(/<\/?(?:br|small|nowiki|sup|sub|s|i|b|center|span)[^>]*>/gi, ' ')
    // Drop reference-only templates first
    .replace(/\{\{(?:efn|sfn|cite|citation|harvnb|nbsp)[^{}]*\}\}/gi, '')
    // [[link|text]] → text, [[link]] → link
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2')
    .replace(/'{2,5}/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&ndash;/g, '–')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Match a wikitable block: {| ... class="wikitable" ... |}.
 *  Returns array of table-body strings (without the outer {| ... |}). */
function extractTables(wikitext) {
  const tables = [];
  let i = 0;
  while (i < wikitext.length) {
    const open = wikitext.indexOf('{|', i);
    if (open === -1) break;
    let depth = 1;
    let j = open + 2;
    while (j < wikitext.length && depth > 0) {
      const nextOpen = wikitext.indexOf('{|', j);
      const nextClose = wikitext.indexOf('|}', j);
      if (nextClose === -1) { j = wikitext.length; break; }
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++;
        j = nextOpen + 2;
      } else {
        depth--;
        j = nextClose + 2;
      }
    }
    const block = wikitext.slice(open, j);
    if (/class="[^"]*wikitable/i.test(block.slice(0, 200))) {
      tables.push(block);
    }
    i = j;
  }
  return tables;
}

/** Split a wikitable into rows on `|-` separators. */
function splitRows(table) {
  return table.split(/\n\s*\|-+/);
}

/** True if a wikitext row carries a winner highlight: explicit background color,
 *  the {{nom}}/{{won}} templates, or a leading bold cell. */
function rowIsWinner(rowText) {
  if (/style\s*=\s*"[^"]*background\s*[:#][^"]*"/i.test(rowText)) {
    // Many tables use the SAME background for ALL data rows (alternating row
    // shading) — only treat it as a winner marker if the color is a known
    // highlight palette (light blue/gold/cream commonly used on Wikipedia).
    if (/background\s*[:#]\s*(?:#B0C4DE|#FAEB86|#FAE7B5|#EEDD82|#F5F5DC|#FFFACD|#FFF8DC|#FFFFCC|#FFE4B5|lightsteelblue|gold|khaki)/i.test(rowText)) {
      return true;
    }
  }
  if (/\{\{(?:won|winner)\b/i.test(rowText)) return true;
  return false;
}

/** Pull the year out of a row. Looks for a leading 4-digit cell. */
function extractYear(rowText) {
  // Match: |[[2024 in theatre|2024]] OR | 2024 OR | rowspan=2 | 2024
  const m = rowText.match(/^\s*\|\s*(?:rowspan\s*=\s*"?\d+"?\s*\|\s*)?(?:\[\[)?([12]\d{3})(?:[\s|\]a-z–-])/);
  if (m) return parseInt(m[1], 10);
  // Also catch ! 2024 (header-style)
  const m2 = rowText.match(/!\s*(?:scope\s*=\s*"row"\s*\|\s*)?(?:\[\[)?([12]\d{3})/);
  if (m2) return parseInt(m2[1], 10);
  return null;
}

/** Extract show titles from a row by italic markup ''Title''. Filters out
 *  obvious non-title tokens (Year, Production, etc). */
function extractItalicTitles(rowText) {
  const titles = [];
  const re = /''([^']{2,200}?)''/g;
  let m;
  while ((m = re.exec(rowText)) !== null) {
    const raw = m[1];
    const cleaned = cleanWikiText(raw)
      .replace(/\s*\((?:musical|play|opera|ballet|revival)\)\s*$/i, '')
      .trim();
    if (!cleaned || cleaned.length < 2) continue;
    if (/^(?:year|production|musical|play|nominee|winner|results?|note|ref)s?$/i.test(cleaned)) continue;
    titles.push(cleaned);
  }
  return titles;
}

/** Normalize titles for comparison/dedup. Mirrors the matcher in
 *  scripts/lib/title-match.js — lowercased, punctuation collapsed. */
function normalizeForCompare(title) {
  // foldDiacritics keeps the "mirrors title-match.js" promise honest — that
  // matcher has folded since 1987-era precursor titles ("Les Misérables")
  // needed to reach our unaccented shows.json rows. Task #648.
  return foldDiacritics(title || '')
    .toLowerCase()
    .replace(/[‘’`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Atomically write a precursor JSON file to data/precursors/{name}.json.
 *  Wraps payload in { _meta, data } envelope. Sorted/stable for git diffs.
 *
 *  Safety: if `currentEntryCount` is provided AND the new payload has fewer
 *  entries than the existing file by more than 5%, the write is rejected
 *  unless `force` is true. Parsing failures shouldn't silently wipe data. */
/**
 * Year-level merge of one scraped entry over the stored one (BRO-5817). The
 * year-page scrapers store winner=show + winnerPersonName/winnerEntries; the
 * per-category scrapers store winner=person and carry neither. A per-category
 * write must not replace a year-page entry with its person-keyed twin: that
 * dropped winnerPersonName from 33 Drama Desk rows on 2026-10-23 (the year-page
 * step had failed with "MISSING page" and its failure is swallowed in the
 * workflow), which turned main's Unit Tests red. Keep the stored entry and
 * add any nominees the new scrape found.
 */
function mergeYearEntry(stored, scraped) {
  // An explicit "no award" year is a finding, not a lost winner (NYDCC's 2026 musical).
  if (!stored || scraped.noAward) return scraped;
  const hasPerson = (e) => !!(e && (e.winnerPersonName || (e.winnerEntries && e.winnerEntries.length)));
  // A page that stopped marking its winners must not erase one we already hold
  // (Drama League's Best Play page lost 18 winners on a 1975 re-scrape).
  const lostWinner = !!stored.winner && !scraped.winner;
  const lostPerson = !!stored.winnerPersonName && !scraped.winnerPersonName;
  if (!lostWinner && !lostPerson && (!hasPerson(stored) || hasPerson(scraped))) {
    // Keep repeat counts for titles present in both observations. The new
    // scrape remains authoritative about which titles were nominated.
    const retained = (stored.nominees || []).filter(n => (scraped.nominees || []).some(s => s.toLowerCase() === n.toLowerCase()));
    const nominees = mergeNominees(scraped.nominees, retained);
    return nominees.length > (scraped.nominees || []).length ? { ...scraped, nominees } : scraped;
  }
  const nominees = mergeNominees(stored.nominees, scraped.nominees);
  const merged = { ...stored, nominees };
  if (!lostWinner && !merged.winnerEntries && scraped.winnerEntries) merged.winnerEntries = scraped.winnerEntries;
  return merged;
}

function writePrecursorJson(name, data, opts = {}) {
  const fp = path.join(PRECURSORS_DIR, `${name}.json`);
  let oldCount = 0;
  let existing = null;
  if (fs.existsSync(fp)) {
    try {
      existing = JSON.parse(fs.readFileSync(fp, 'utf8'));
      oldCount = countEntries(existing.data);
    } catch (e) {
      // A corrupt baseline must never silently cause merge to be skipped:
      // skipping merge → mergedData = raw partial scrape → shrink guard sees
      // oldCount=0 → 0% shrink → guard passes → pre-MIN_YEAR history wiped.
      throw new Error(`Cannot parse existing ${name}.json: ${e.message}. Fix or remove the file manually before re-running.`);
    }
  }

  // Merge with existing data to preserve both uncovered categories and
  // historical years outside the scraper's MIN_YEAR window.
  //
  // For object payloads (DD/OCC/DL): scrapers only cover 4 main categories but
  // baselines include hand-curated extras (Direction, Choreography, etc.).
  // Within each covered category, new years override existing ones and
  // pre-MIN_YEAR entries are preserved by merging at the year level —
  // a category-level spread (`{ ...existing, ...data }`) would wipe history.
  //
  // For array payloads (Pulitzer): preserve entries for years not in new write.
  let mergedData = data;
  if (existing && existing.data) {
    if (Array.isArray(data) && Array.isArray(existing.data)) {
      const newYears = new Set(data.map((e) => e.year));
      const preserved = existing.data.filter((e) => !newYears.has(e.year));
      mergedData = [...data, ...preserved].sort((a, b) => (a.year || 0) - (b.year || 0));
    } else if (!Array.isArray(data) && typeof data === 'object' && data !== null) {
      // Start from existing (preserves uncovered categories like Direction/Choreography).
      mergedData = { ...existing.data };
      for (const [cat, entries] of Object.entries(data)) {
        if (Array.isArray(entries) && Array.isArray(existing.data[cat])) {
          // Year-level merge: new entries override, old entries outside the
          // scraped window are preserved (prevents MIN_YEAR from wiping history).
          const newYears = new Set(entries.map((e) => e.year));
          // replaceFromYear: the page is the full record from that year on, so a
          // stored year it no longer lists was wrong, not merely unscraped.
          const replaceFrom = opts.replaceFromYear && entries.length > 0 ? opts.replaceFromYear : Infinity;
          const preserved = existing.data[cat].filter((e) => !newYears.has(e.year) && e.year < replaceFrom);
          const merged = entries.map((e) => mergeYearEntry(existing.data[cat].find((o) => o.year === e.year), e));
          mergedData[cat] = [...merged, ...preserved].sort((a, b) => (a.year || 0) - (b.year || 0));
        } else {
          mergedData[cat] = entries;
        }
      }
    }
  }

  // Second names for a category that is now stored under one name.
  for (const cat of opts.dropCategories || []) delete mergedData[cat];

  const newCount = countEntries(mergedData);
  const shrink = oldCount > 0 ? (oldCount - newCount) / oldCount : 0;
  if (shrink > 0.05 && !opts.force) {
    throw new Error(
      `Refusing to write ${name}.json: entry count would shrink ${oldCount} → ${newCount} ` +
      `(${(shrink * 100).toFixed(1)}% drop). Use --force to override.`
    );
  }
  const out = {
    _meta: {
      source: 'Wikipedia',
      scrapedAt: new Date().toISOString(),
      ...opts.meta,
    },
    data: mergedData,
  };
  if (opts.dryRun) {
    console.log(`[dry-run] would write ${fp} (${newCount} entries, was ${oldCount})`);
    return { fp, newCount, oldCount, written: false };
  }
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(out, null, 2) + '\n');
  return { fp, newCount, oldCount, written: true };
}

function countEntries(data) {
  if (Array.isArray(data)) return data.length;
  if (data && typeof data === 'object') {
    return Object.values(data).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
  }
  return 0;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = {
  fetchWikitext,
  mergeYearEntry,
  cleanWikiText,
  extractTables,
  splitRows,
  rowIsWinner,
  extractYear,
  extractItalicTitles,
  normalizeForCompare,
  writePrecursorJson,
  sleep,
  RATE_LIMIT_MS,
  PRECURSORS_DIR,
};
