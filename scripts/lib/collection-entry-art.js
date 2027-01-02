'use strict';
/**
 * Art for critics'-list entries that have no show page (BRO-9357).
 *
 * A year-end list names small Off-Off-Broadway shows we do not cover (Clubbed
 * Thumb's "Derangements", a dance piece at a festival). Those rows showed an
 * empty grey square (owner, Dec 14: "We really can't find show images for a bunch
 * of these shows?"). The discovery job now:
 *   1. re-matches every unmatched entry to our shows each run, so a show added to
 *      the site later picks up its poster and score on its own (The Family Dog was
 *      added after its list and never linked);
 *   2. for an entry still unmatched, finds the production's Playbill page by a
 *      search, accepts it only when the page's own title names the show and the
 *      year, and saves its poster as a small thumbnail under
 *      public/images/collections/<slug>/.
 * Matching reads the page title, never the URL (CLAUDE.md §3).
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { normalizeTitle } = require('./collection-tally');
const { collectionMarket } = require('./collection-market');

/** Set showId on entries a show now matches. Returns how many were linked. Mutates lists. */
function rematchEntries(lists, matchShowId, shows, year) {
  let linked = 0;
  for (const l of lists || []) {
    for (const e of l.entries || []) {
      if (e.showId) continue;
      const id = matchShowId(e.title, shows, year, l.publishedDate || l.addedAt);
      if (id) { e.showId = id; delete e.image; delete e.imageSource; linked++; }
    }
  }
  return linked;
}

/**
 * Is this page title the production page of this show in this year? Playbill
 * titles read "Derangements (Off-Broadway, Clubbed Thumb at Wild Project, 2026) | Playbill".
 * The show name must be the whole part before the parenthesis, and the
 * parenthesis must name the year and New York (Broadway or Off-Broadway).
 */
function isProductionPageFor(pageTitle, showTitle, year) {
  const m = String(pageTitle || '').match(/^\s*(.+?)\s*\(([^)]*)\)/);
  if (!m) return false;
  const name = normalizeTitle(m[1]);
  const want = normalizeTitle(showTitle);
  const bare = s => s.replace(/^(the|a|an)\s+/, '');
  if (!want || (name !== want && bare(name) !== bare(want))) return false;
  const meta = m[2];
  if (!new RegExp(`\\b${year}\\b`).test(meta)) return false;
  return /\b(off-?broadway|broadway)\b/i.test(meta);
}

function ogImage(html) {
  const m = String(html || '').match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
    || String(html || '').match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  return m ? m[1].replace(/&amp;/g, '&') : null;
}

function pageTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([^<]*)<\/title>/i);
  return m ? m[1].replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").trim() : '';
}

/** Visible text of a page, scripts and tags removed, cut to 4000 characters. */
function pageText(html) {
  return String(html || '').replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 4000);
}

function artFileName(title) {
  return `${normalizeTitle(title).replace(/\s+/g, '-').slice(0, 60) || 'show'}.jpg`;
}

function download(url, redirects = 3) {
  return new Promise((resolve, reject) => {
    try {
      const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 20000 }, res => {
        res.on('error', reject);
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          res.resume();
          let next;
          try { next = new URL(res.headers.location, url).toString(); } catch (e) { reject(e); return; }
          if (!/^https:\/\//.test(next)) { reject(new Error('redirect off https')); return; }
          download(next, redirects - 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) { res.resume(); reject(new Error(`image HTTP ${res.statusCode}`)); return; }
        const type = String(res.headers['content-type'] || '');
        if (type && !/^image\//i.test(type)) { res.resume(); reject(new Error(`not an image: ${type}`)); return; }
        const chunks = [];
        let size = 0;
        res.on('data', c => { size += c.length; if (size > 10 * 1024 * 1024) { res.destroy(new Error('image over 10 MB')); return; } chunks.push(c); });
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('timeout', () => { req.destroy(new Error('image timeout')); });
      req.on('error', reject);
    } catch (e) { reject(e); }
  });
}

// Pages that name many shows or are not about one production.
const NOT_A_SHOW_PAGE = /(^|\.)(instagram\.com|facebook\.com|twitter\.com|x\.com|threads\.net|tiktok\.com|youtube\.com|reddit\.com|wikipedia\.org|broadwayscorecard\.com|westendscorecard\.com|google\.com|amazon\.com|pinterest\.com)$/;

/**
 * Does a page title name this show? The show's words must appear as a whole
 * phrase ("Guac" in "GUAC | Ars Nova", not in "Guacamole Night"). A one-word
 * title also needs the page to be about it alone: the title starts with it.
 */
function titleNamesShow(pageTitleText, showTitle) {
  const hay = ` ${normalizeTitle(pageTitleText)} `;
  const want = normalizeTitle(showTitle).replace(/^(the|a|an)\s+/, '');
  if (!want) return false;
  if (!hay.includes(` ${want} `)) return false;
  if (want.includes(' ')) return true;
  return hay.trim().replace(/^(the|a|an)\s+/, '').startsWith(`${want} `) || hay.trim() === want;
}

async function fetchHtml(fetchPage, url) {
  const got = await fetchPage(url, {});
  return typeof got === 'string' ? got : (got && (got.content || got.html)) || '';
}

async function saveThumb(buf, { title, slug, root }) {
  const sharp = require('sharp');
  const meta = await sharp(buf).metadata();
  if (!meta.width || meta.width < 120 || !meta.height || meta.height < 120) return null;
  const rel = path.posix.join('images', 'collections', slug, artFileName(title));
  const out = path.join(root, 'public', rel);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await sharp(buf).rotate().flatten({ background: '#1a1a24' }).resize(160, 160, { fit: 'cover', position: 'attention' }).jpeg({ quality: 82 }).toFile(out);
  return `/${rel}`;
}

const hostOf = r => { try { return new URL(r.url || r.link).hostname.replace(/^www\./, ''); } catch { return ''; } };

/**
 * Find and save art for one unmatched entry. Returns { image, imageSource },
 * { reason } for a checked miss, or { error } when a service was down (search
 * gave no answer, no image check configured): the caller retries an error next
 * run instead of waiting a week. Every image, Playbill's too, must pass the
 * vision check (verify: async (buf, title, year) => boolean), since a page can
 * carry a generic site image. Playbill: the page title must be this show's New
 * York production that year. Any other page: its title must name the show, its
 * text the year, and checkPage (async (text, title, year) => boolean) must say it
 * is about a New York run that year. One bad candidate never stops the rest.
 * I/O: two searches, at most 3 + 3 page fetches, the images.
 */
async function findEntryArt({ title, year, slug, root, serpQuery, fetchPage, verify, checkPage, market }) {
  if (!verify || !checkPage) return { error: 'no page or image check available' };
  // A bad image is this candidate's problem; a check that errors (Gemini, Claude
  // down) means the answer is unknown, so the title is retried next run, not in a week.
  let serviceError = null;
  const why = []; // one note per rejected candidate, so a miss in the job log says why
  const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return String(u); } };
  const tryImage = async (img, url) => {
    if (!img || !/^https:\/\//.test(img)) { why.push(`${host(url)}: no image`); return null; }
    let buf;
    try { buf = await download(img); } catch (e) { why.push(`${host(url)}: image ${e.message}`); return null; }
    let ok = false;
    try { ok = await verify(buf, title, year, collectionMarket(market).categories[1]); } catch (e) { serviceError = `image check: ${e.message}`; return null; }
    if (!ok) { why.push(`${host(url)}: image check said no`); return null; }
    const image = await saveThumb(buf, { title, slug, root }).catch(() => null);
    return image ? { image, imageSource: url } : null;
  };
  const { place } = collectionMarket(market);
  // Playbill's production pages are New York only; a London collection goes straight to the open search.
  const london = place === 'London';
  const playbillRaw = london ? null : await serpQuery(`"${title}" ${year} Playbill production`, { nbResults: 10, log: () => {} });
  const playbill = (playbillRaw || []).filter(r => /(^|\.)playbill\.com$/.test(hostOf(r)));
  for (const r of playbill.slice(0, 3)) {
    const url = r.url || r.link;
    let html = '';
    try { html = await fetchHtml(fetchPage, url); } catch (e) { why.push(`${host(url)}: fetch ${e.message}`); continue; }
    if (!isProductionPageFor(pageTitle(html), title, year)) { why.push(`${host(url)}: not this production (${pageTitle(html).slice(0, 60)})`); continue; }
    const got = await tryImage(ogImage(html), url);
    if (got) return got;
  }
  const othersRaw = await serpQuery(`"${title}" ${year} ${london ? 'theatre London' : 'theater'}`, { nbResults: 10, log: () => {} });
  if (playbillRaw == null && othersRaw == null) return { error: 'search gave no answer' };
  const others = (othersRaw || [])
    .filter(r => { const h = hostOf(r); return h && !NOT_A_SHOW_PAGE.test(h) && !/(^|\.)playbill\.com$/.test(h); })
    .filter(r => titleNamesShow(r.title || '', title));
  for (const r of others.slice(0, 3)) {
    const url = r.url || r.link;
    let html = '';
    try { html = await fetchHtml(fetchPage, url); } catch (e) { why.push(`${host(url)}: fetch ${e.message}`); continue; }
    if (!titleNamesShow(pageTitle(html), title) || !String(html).includes(String(year))) { why.push(`${host(url)}: title or year missing (${pageTitle(html).slice(0, 60)})`); continue; }
    if (!ogImage(html)) { why.push(`${host(url)}: no image`); continue; }
    // The same work can play elsewhere (LA Opera's "Hildegard" reached the search
    // for a New York list): the page itself must be about a New York run that year.
    let nyc = false;
    try { nyc = await checkPage(pageText(html), title, year); } catch (e) { serviceError = `page check: ${e.message}`; continue; }
    if (!nyc) { why.push(`${host(url)}: not a ${place} run`); continue; }
    const got = await tryImage(ogImage(html), url);
    if (got) return got;
  }
  if (serviceError) return { error: serviceError };
  return { reason: playbill.length || others.length ? `no checked art${why.length ? `: ${why.join('; ')}` : ''}` : 'no search results' };
}

/** The vision check used in production: Gemini must say it is this show's art, with some confidence. */
async function geminiVerify(buf, title, year, market = 'off-broadway') {
  const { verifyImage } = require('./verify-image');
  const r = await verifyImage(buf, title, { year: String(year), market });
  return !!(r && r.match && !r.skipped && r.confidence !== 'low');
}

module.exports = { rematchEntries, isProductionPageFor, titleNamesShow, ogImage, pageTitle, pageText, artFileName, findEntryArt, geminiVerify };
