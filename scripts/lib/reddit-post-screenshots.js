/**
 * reddit-post-screenshots.js (BRO-4597)
 *
 * Phone-shaped screenshots of a show page for the owner's Reddit posts, so
 * they don't have to take them by hand. Their own desktop screenshots came out
 * wide, and the Reddit app crops a wide gallery image on both sides (the show
 * title and poster were cut off). These are taken at an iPhone-width viewport
 * and every image comes out exactly 4:5 (portrait): the Reddit app crops a
 * gallery to its first image's shape, so mixed shapes got cut oddly (owner
 * 2026-12-15). A short card is centered on the page background; a tall one
 * ends at a clean gap.
 *
 * Owner rules (2026-12-15): no AI-written text in a Reddit image (Critics'
 * Take, Audience Take lists), the header shows the Audience Grade when the
 * show has one, the pills across the top stay on one line, and the shots are
 * narrower than the first 430px ones.
 *
 *   scorecard.png  the top card: title, critic score, breakdown, audience grade
 *   reviews.png    the Critic Scorecard bar plus a compact list of reviews
 *                  (quotes and bylines hidden: score, outlet, date per row)
 *   audience.png   the Audience Scorecard: grade plus every audience source
 *                  (skipped when the show has no audience card yet)
 *
 * clipRect() is pure and tested; captureShowImages() drives Playwright and
 * never throws: a failed capture returns [] and the email goes out without
 * images.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const VIEWPORT = { width: 390, height: 844 }; // standard iPhone CSS pixels (owner: narrower than 430)
const SCALE = 3; // 1170px-wide PNGs, the iPhone's own screenshot width
const MAX_ASPECT = 1.25; // height / width; Reddit's feed shows up to 4:5 uncropped, and every image is made exactly this

// Hidden in every shot. AI-written summaries never go on Reddit (owner
// 2026-12-15): the hero's Critics' Take, the standalone consensus card, and
// the Audience Take lists (with the divider above them). The hero's buttons,
// rating and list caption sit below the Audience Grade; without them the card
// ends at the grade instead of being cut through a button.
const HIDE_ALWAYS = [
  '[data-testid="hero-critics-take"]',
  '[role="complementary"][aria-label="Critics\' Take"]',
  '[data-testid^="take-"]',
  'div.h-px:has(+ [data-testid^="take-"])',
  '[data-testid^="take-"] + div.h-px',
  '[data-testid="hero-action-cluster"]',
  '[data-testid="hero-list-caption"]',
  '[data-testid="your-rating"]',
];
const PAD = 12; // breathing room around the card, CSS px

// css: injected for that shot only, removed before the next one.
// optional: the card is often absent (previews, too few audience reviews), so
// a miss is skipped at once instead of waiting out the visibility timeout.
const SHOTS = [
  { name: 'scorecard.png', selector: '[data-testid="show-hero-redesign"], [data-testid="show-header-card"]', label: 'Score card',
    // The pills (MUSICAL, WEST END...) stay on one line: no wrap, and the row
    // shrinks to fit if the pills are wider than the column (fitPillRow).
    css: '[data-testid="hero-pill-row"] { flex-wrap: nowrap !important; white-space: nowrap !important; }' },
  {
    // :has(article): before press night the section is a "Reviews coming" placeholder.
    name: 'reviews.png', selector: '#critic-reviews:has(article)', label: 'Critic reviews',
    // Owner 2026-12-15 ("Why no pull quotes??"): each row keeps the critic's
    // own pull quote, clamped to the site's 3 lines (about three rows fit in
    // 4:5). Hidden: the quote's "more" toggle and fade, the summary fallback
    // (the dimmer text-gray-400 quote, shown when a review has no pull
    // quote), and the arrow link in the header row. The "earlier run" tag is a
    // sibling <span> outside that block and stays, so an old review never
    // reads as current. The Sort row is a page control, not content.
    // Whole rows only: rows that would not fit in 4:5 are hidden so the card
    // closes with its own bottom edge instead of being sliced (trimRows).
    trimRows: 'article',
    css: '#critic-reviews article [data-testid="review-quote"].text-gray-400, #critic-reviews article [data-testid="review-quote-toggle"], #critic-reviews article a[aria-label^="Read full review"], #critic-reviews div:has(> button):not(:has(article)):not(article *), '
      // Page furniture under the rows: "Show N more reviews", the tier key and
      // "How this score works" pushed rows out of the 4:5 frame.
      + '#critic-reviews button[aria-expanded]:not([data-testid="review-quote-toggle"]), #critic-reviews [data-testid="tier-scale"], #critic-reviews > p:has(> a[href="/methodology"]) { display: none !important; }'
      + ' #critic-reviews [data-testid="review-quote"] { -webkit-mask-image: none !important; mask-image: none !important; }'
      // A row without a real quote (summary-only, whose <p> also holds the
      // critic name, or one with no text at all) would show only outlet and
      // score. When any row has a real quote, every row without one drops
      // out, so each row shown leads with its critic and their quote. With
      // no real quotes at all, rows stay as outlet + score (the old look).
      + ' #critic-reviews:has(article [data-testid="review-quote"].text-gray-300) article:not(:has([data-testid="review-quote"].text-gray-300)) { display: none !important; }',
  },
  // The real card only (AudienceBuzzCard). In previews the same slot holds an
  // "Audience data will be added" placeholder, which is not worth posting.
  { name: 'audience.png', selector: 'section[aria-labelledby="audience-scorecard-heading"]', label: 'Audience grade', optional: true },
];

/**
 * Where to end a too-tall image: in the lowest clear gap between sections
 * that fits under maxBottom. blocks are the boxes ({top, bottom}) of the
 * card's text and image elements. A gap is a band at least minGap tall that no
 * block overlaps; cutting there never slices a line of text or a picture, and
 * never leaves a section label stranded above its cut-off content (labels sit
 * close to what they label). Returns the gap's midpoint, or null.
 */
function cleanCut(blocks, maxBottom, { minGap = 16 } = {}) {
  const sorted = blocks.filter(b => b.bottom > b.top).slice().sort((a, b) => a.top - b.top);
  let reach = -Infinity; // lowest bottom seen so far
  let best = null;
  for (const b of sorted) {
    if (reach > -Infinity && b.top - reach >= minGap) {
      const mid = Math.round((reach + b.top) / 2);
      if (mid <= maxBottom) best = mid;
    }
    reach = Math.max(reach, b.bottom);
  }
  return best;
}

/**
 * The clip for one element box: padded, inside the page width, and no taller
 * than MAX_ASPECT so the image never needs cropping on Reddit. A card taller
 * than that ends at the last clean edge (cleanCut) above the limit.
 */
function clipRect(box, pageWidth, { pad = PAD, maxAspect = MAX_ASPECT, blocks = [] } = {}) {
  const x = Math.max(0, Math.floor(box.x - pad));
  const right = Math.min(pageWidth, Math.ceil(box.x + box.width + pad));
  const width = right - x;
  const y = Math.max(0, Math.floor(box.y - pad));
  const maxHeight = Math.floor(width * maxAspect);
  let height = Math.ceil(box.height + 2 * pad);
  if (height > maxHeight) {
    const cut = cleanCut(blocks, y + maxHeight - pad);
    // The cut is a gap midpoint, so it already has breathing room: no pad.
    height = cut != null && cut - y > maxHeight / 2 ? Math.min(maxHeight, cut - y) : maxHeight;
  }
  return { x, y, width, height };
}

// Runs in the page, after each scroll: sticky headers appear on scroll and
// land on top of lower cards, and a logo that failed to load would show as a
// broken-image icon in an empty white badge.
/* istanbul ignore next */
function tidyForScreenshot() {
  for (const e of document.querySelectorAll('body *')) {
    const pos = getComputedStyle(e).position;
    if (pos === 'fixed' || pos === 'sticky') e.style.setProperty('display', 'none', 'important');
  }
  // Page links ("See all audience scores", "Load more") are not content.
  for (const a of document.querySelectorAll('a, button')) {
    if (/^(see all|load more|show more|show all)\b/i.test((a.textContent || '').trim())) a.style.setProperty('display', 'none', 'important');
  }
  for (const img of document.images) {
    if (!img.complete || img.naturalWidth > 0) continue;
    const badge = img.parentElement && img.parentElement.getBoundingClientRect().width <= 64 ? img.parentElement : img;
    badge.style.setProperty('visibility', 'hidden', 'important');
  }
}

async function captureShowImages(url, outDir, { chromium = null, executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined, log = console.log } = {}) {
  let browser;
  try {
    const pw = chromium || require('playwright').chromium;
    fs.mkdirSync(outDir, { recursive: true });
    browser = await pw.launch({ executablePath });
    const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: SCALE, colorScheme: 'dark', isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    // 'load', then wait for the card itself: analytics keep a page from ever
    // going network-idle, which would burn the timeout for no images.
    await page.goto(url, { waitUntil: 'load', timeout: 45_000 });
    // Cookie/consent banners and sticky bars would sit on top of the card.
    await page.addStyleTag({ content: '[role="dialog"], [data-testid*="cookie" i], [data-testid*="consent" i], [aria-label$="To See"], [aria-label$="To See list"], [aria-label^="Remove from To See"], [aria-label^="Your rating"] { display: none !important; }' });
    await page.addStyleTag({ content: `${HIDE_ALWAYS.join(', ')} { display: none !important; }` });
    await page.waitForTimeout(800);
    // The page's own background fills the padding (not a sampled pixel: a
    // card near the page edge would lend its colour to the whole band).
    const pageBg = parseRgb(await page.evaluate(() => getComputedStyle(document.body).backgroundColor).catch(() => ''));
    const out = [];
    for (const shot of SHOTS) {
      const el = page.locator(shot.selector).first();
      let style = null;
      try {
        if (shot.optional && (await el.count()) === 0) {
          log(`  screenshot ${shot.name} skipped (not on this page)`);
          continue;
        }
        if (shot.css) style = await page.addStyleTag({ content: shot.css });
        await el.waitFor({ state: 'visible', timeout: 15_000 });
        await el.scrollIntoViewIfNeeded();
        await page.waitForTimeout(400);
        await page.evaluate(tidyForScreenshot);
        if (shot.name === 'scorecard.png') await page.evaluate(fitPillRow);
        if (shot.trimRows) await el.evaluate(trimRowsToFit, { rows: shot.trimRows, pad: PAD, maxAspect: MAX_ASPECT, pageWidth: VIEWPORT.width });
        // Page coordinates, so the clip works however far down the card sits.
        const { box, blocks } = await el.evaluate(n => {
          const abs = r => ({ top: r.top + scrollY, bottom: r.bottom + scrollY });
          const r = n.getBoundingClientRect();
          // Text-bearing and image elements: a cut through one shows half a line.
          const leaves = [...n.querySelectorAll('*')].filter(e => {
            const cr = e.getBoundingClientRect();
            if (!cr.height || !cr.width) return false;
            if (/^(IMG|SVG|PICTURE|VIDEO|CANVAS|BUTTON)$/i.test(e.tagName)) return true;
            return [...e.childNodes].some(c => c.nodeType === 3 && c.textContent.trim());
          });
          return { box: { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }, blocks: leaves.map(e => abs(e.getBoundingClientRect())) };
        });
        const file = path.join(outDir, shot.name);
        await page.screenshot({ path: file, clip: clipRect(box, VIEWPORT.width, { blocks }), fullPage: true });
        // Same shape for every image, or the Reddit gallery crops the rest.
        await padFileToAspect(file, { background: pageBg }).catch(e => log(`  screenshot ${shot.name} kept unpadded (${e.message.split('\n')[0]})`));
        out.push({ file, name: shot.name, label: shot.label });
      } catch (e) {
        log(`  screenshot ${shot.name} skipped (${e.message.split('\n')[0]})`);
      } finally {
        if (style) await style.evaluate(n => n.remove()).catch(() => {});
      }
    }
    return out;
  } catch (e) {
    log(`  screenshots skipped (${e.message.split('\n')[0]})`);
    return [];
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

// Runs in the page, on the card: hide its last rows until the padded card is
// no taller than maxAspect, keeping at least one row. The card then ends with
// its own border, so nothing is cut mid-row.
/* istanbul ignore next */
function trimRowsToFit(card, { rows, pad, maxAspect, pageWidth }) {
  const list = [...card.querySelectorAll(rows)].filter(r => r.getBoundingClientRect().height > 0);
  // Same width clipRect will use (padded, clamped to the page).
  const tooTall = () => {
    const r = card.getBoundingClientRect();
    const width = Math.min(pageWidth, Math.ceil(r.right + pad)) - Math.max(0, Math.floor(r.left - pad));
    return Math.ceil(r.height + 2 * pad) > Math.floor(width * maxAspect);
  };
  let hidden = 0;
  while (list.length > 1 && tooTall()) { list.pop().style.setProperty('display', 'none', 'important'); hidden++; }
  return hidden;
}

// Runs in the page: shrink the hero's pill row until it fits on one line.
/* istanbul ignore next */
function fitPillRow() {
  const row = document.querySelector('[data-testid="hero-pill-row"]');
  if (!row) return 1;
  row.style.removeProperty('zoom');
  const fits = () => row.scrollWidth <= row.clientWidth || !row.clientWidth;
  if (fits()) return 1;
  // Too wide: the status pill (Now Playing, Closing Soon) goes first, since
  // the meta line under the title already gives the dates; then shrink.
  const status = row.querySelector('[data-testid="hero-status-pill"]');
  if (status) { status.style.setProperty('display', 'none', 'important'); if (fits()) return 1; }
  const need = row.scrollWidth, have = row.clientWidth;
  const z = Math.max(0.6, Math.floor((have / need) * 100) / 100);
  row.style.setProperty('zoom', String(z), 'important');
  return z;
}

/**
 * How much page background to add above and below an image so it comes out
 * exactly maxAspect tall. Centered; the odd pixel goes below.
 */
function padToAspect(width, height, maxAspect = MAX_ASPECT) {
  const target = Math.round(width * maxAspect);
  if (height >= target) return { top: 0, bottom: 0, trim: height - target };
  const extra = target - height;
  const top = Math.floor(extra / 2);
  return { top, bottom: extra - top, trim: 0 };
}

// "rgb(15, 15, 20)" -> {r,g,b}; anything else -> null (sample a pixel instead).
function parseRgb(css) {
  const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(css || '');
  return m ? { r: +m[1], g: +m[2], b: +m[3] } : null;
}

// Makes a PNG exactly MAX_ASPECT in place: pads a short one with the page
// background (falls back to its top-left pixel), and trims the few pixels a
// clipped tall one can run over (CSS rounding times SCALE), so every image in
// a post has the same pixel size.
async function padFileToAspect(file, { background = null, sharpLib = null } = {}) {
  const sharp = sharpLib || require('sharp');
  const { width, height } = await sharp(file).metadata();
  const { top, bottom, trim } = padToAspect(width, height);
  let buf;
  if (trim > 0) {
    if (trim > 8) return; // a real overshoot is clipRect's job; leave it
    buf = await sharp(file).extract({ left: 0, top: 0, width, height: height - trim }).png().toBuffer();
  } else if (top || bottom) {
    let bg = background;
    if (!bg) {
      const { data, info } = await sharp(file).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
      bg = info.channels >= 3 ? { r: data[0], g: data[1], b: data[2] } : { r: data[0], g: data[0], b: data[0] };
    }
    buf = await sharp(file).extend({ top, bottom, left: 0, right: 0, background: { ...bg, alpha: 1 } }).png().toBuffer();
  } else return;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
}

module.exports = { clipRect, cleanCut, padToAspect, padFileToAspect, parseRgb, captureShowImages, SHOTS, HIDE_ALWAYS, VIEWPORT, SCALE, MAX_ASPECT };
