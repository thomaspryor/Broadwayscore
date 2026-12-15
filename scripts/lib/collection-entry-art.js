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

/** Set showId on entries a show now matches. Returns how many were linked. Mutates lists. */
function rematchEntries(lists, matchShowId, shows, year) {
  let linked = 0;
  for (const l of lists || []) {
    for (const e of l.entries || []) {
      if (e.showId) continue;
      const id = matchShowId(e.title, shows, year);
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
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 20000 }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).toString(), redirects - 1));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`image HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject).on('timeout', function onTimeout() { this.destroy(new Error('image timeout')); });
  });
}

// Pages that name many shows or are not about one production.
const NOT_A_SHOW_PAGE = /(^|\.)(instagram\.com|facebook\.com|twitter\.com|x\.com|threads\.net|tiktok\.com|youtube\.com|reddit\.com|wikipedia\.org|broadwayscorecard\.com|google\.com|amazon\.com|pinterest\.com)$/;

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
 * Find and save art for one unmatched entry. Returns { image, imageSource } or
 * { reason }. First the production's Playbill page (title format checked, its
 * poster trusted). Failing that, the producer's or venue's own page: its title
 * must name the show, its text the year, and a vision check must say the image is
 * this show's art (verify: async (buf, title, year) => boolean), and checkPage
 * (async (text, title, year) => boolean) must say the page is about a New York
 * run in that year. I/O: two
 * searches, at most 3 + 3 page fetches, the images.
 */
async function findEntryArt({ title, year, slug, root, serpQuery, fetchPage, verify, checkPage }) {
  const playbill = (await serpQuery(`"${title}" ${year} Playbill production`, { nbResults: 10, log: () => {} }) || [])
    .filter(r => /(^|\.)playbill\.com$/.test(hostOf(r)));
  for (const r of playbill.slice(0, 3)) {
    const url = r.url || r.link;
    let html = '';
    try { html = await fetchHtml(fetchPage, url); } catch { continue; }
    if (!isProductionPageFor(pageTitle(html), title, year)) continue;
    const img = ogImage(html);
    if (!img || !/^https:\/\//.test(img)) continue;
    const image = await saveThumb(await download(img), { title, slug, root });
    if (image) return { image, imageSource: url };
  }
  if (!verify || !checkPage) return { reason: 'no Playbill production page, and no page or image check available' };
  const others = (await serpQuery(`"${title}" ${year} theater`, { nbResults: 10, log: () => {} }) || [])
    .filter(r => { const h = hostOf(r); return h && !NOT_A_SHOW_PAGE.test(h) && !/(^|\.)playbill\.com$/.test(h); })
    .filter(r => titleNamesShow(r.title || '', title));
  for (const r of others.slice(0, 3)) {
    const url = r.url || r.link;
    let html = '';
    try { html = await fetchHtml(fetchPage, url); } catch { continue; }
    if (!titleNamesShow(pageTitle(html), title) || !String(html).includes(String(year))) continue;
    const img = ogImage(html);
    if (!img || !/^https:\/\//.test(img)) continue;
    // The same work can play elsewhere (LA Opera's "Hildegard" reached the search
    // for a New York list): the page itself must be about a New York run that year.
    if (!(await checkPage(pageText(html), title, year))) continue;
    let buf;
    try { buf = await download(img); } catch { continue; }
    if (!(await verify(buf, title, year))) continue;
    const image = await saveThumb(buf, { title, slug, root });
    if (image) return { image, imageSource: url };
  }
  return { reason: playbill.length || others.length ? 'no page matched the title and year with checked art' : 'no search results' };
}

/** The vision check used in production: Gemini must say it is this show's art, with some confidence. */
async function geminiVerify(buf, title, year) {
  if (!process.env.GEMINI_API_KEY) return false;
  const { verifyImage } = require('./verify-image');
  const r = await verifyImage(buf, title, { year: String(year), market: 'off-broadway' });
  return !!(r && r.match && !r.skipped && r.confidence !== 'low');
}

module.exports = { rematchEntries, isProductionPageFor, titleNamesShow, ogImage, pageTitle, pageText, artFileName, findEntryArt, geminiVerify };
