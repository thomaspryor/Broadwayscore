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
 *   reviews.png    the Critic Scorecard bar plus the reviews, each with the
 *                  critic's own pull quote. Every review is included: when
 *                  they don't fit one 4:5 image they continue on
 *                  reviews-2.png, reviews-3.png... (owner 2026-12-17: "only
 *                  showing three reviews when there are six on the site")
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
const SCALE = 4; // captured sharp enough that a 300px-wide layout still scales DOWN to OUT_WIDTH, never up (no blur)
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
const MAX_GALLERY = 20; // Reddit's gallery limit; review pages stop before it
// Each card is laid out at the page width that makes it fill the 4:5 frame
// (owner 2026-12-17: padding wasted space at the top and bottom, and the
// header card was cut above the Audience Grade because it was too tall for
// 4:5 at 390px). Narrower makes a card taller, wider makes it shorter; the
// result is scaled to OUT_WIDTH so every image comes out the same size.
const FIT_WIDTHS = { min: 300, max: 460 }; // 300: the narrowest phone-like layout (short cards like the audience one fill more)
const OUT_WIDTH = 1170; // the iPhone's own screenshot width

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
    // Whole rows only, and every row: the rows are split into pages that
    // each fit 4:5, one image per page, so a card is never sliced and no
    // review is left out (pageRows). The list is expanded first, since the
    // site shows only the first few rows until "Show N more" is tapped.
    pageRows: 'article',
    expand: '#critic-reviews button[aria-expanded="false"][aria-controls]:not([data-testid="review-quote-toggle"])',
    css: '#critic-reviews article [data-testid="review-quote"].text-gray-400, #critic-reviews article [data-testid="review-quote-toggle"], #critic-reviews article a[aria-label^="Read full review"], #critic-reviews div:has(> button):not(:has(article)):not(article *), '
      // Page furniture under the rows: "Show N more reviews", the tier key and
      // "How this score works" pushed rows out of the 4:5 frame.
      + '#critic-reviews button[aria-expanded]:not([data-testid="review-quote-toggle"]), #critic-reviews [data-testid="tier-scale"], #critic-reviews > p:has(> a[href="/methodology"]) { display: none !important; }'
      + ' #critic-reviews [data-testid="review-quote"] { -webkit-mask-image: none !important; mask-image: none !important; }',
      // A row without a real quote (summary-only, or no text) stays, as
      // outlet + score (its summary block, which also holds the byline on
      // phones, is hidden): dropping it made the images show fewer reviews
      // than the "N reviews" count above them (owner 2026-12-17).
  },
  // The real card only (AudienceBuzzCard). In previews the same slot holds an
  // "Audience data will be added" placeholder, which is not worth posting.
  // minWidth: narrower than this the card's heading and source tiles wrap
  // and crowd (independent review, Dec 17), so it is padded a little instead.
  { name: 'audience.png', selector: 'section[aria-labelledby="audience-scorecard-heading"]', label: 'Audience grade', optional: true, minWidth: 360 },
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
        await el.waitFor({ state: 'visible', timeout: 15_000 });
        // Before the shot's css hides it: open every row ("Show N more").
        // A miss is said in the email, so a partial set never reads as all.
        let note = '';
        if (shot.expand && !(await expandAll(page, shot.expand, log))) note = 'Only the first few reviews made it into these pictures (the rest did not load). Open the show page for the full list.';
        if (shot.css) style = await page.addStyleTag({ content: shot.css });
        await el.waitFor({ state: 'visible', timeout: 15_000 });
        await el.scrollIntoViewIfNeeded();
        await page.waitForTimeout(400);
        await page.evaluate(tidyForScreenshot);
        if (shot.name === 'scorecard.png') await page.evaluate(fitPillRow);
        // One image per page of rows; a shot without pages is one image.
        let pages = [null];
        if (shot.pageRows) {
          const planned = await el.evaluate(planRowPages, { rows: shot.pageRows, pad: PAD, maxAspect: MAX_ASPECT, pageWidth: VIEWPORT.width });
          if (Array.isArray(planned) && planned.length) pages = balanceLastPage(planned);
        }
        const room = Math.max(1, MAX_GALLERY - (SHOTS.length - 1));
        if (pages.length > room) {
          log(`  screenshot ${shot.name}: ${pages.length} pages, keeping the first ${room} (Reddit gallery limit)`);
          note = note || `Reddit allows ${MAX_GALLERY} pictures per post, so the review pictures stop after ${room} pages; the lowest-scored reviews are left out.`;
          pages = pages.slice(0, room);
        }
        // Pages are kept only together: a failure part way through drops the
        // shot's pages already taken, so labels never promise a missing one.
        const taken = [];
        for (let p = 0; p < pages.length; p++) {
          if (pages[p]) await el.evaluate(showRowPage, { keep: pages[p] });
          const name = p === 0 ? shot.name : pageFileName(shot.name, p + 1);
          const label = pages.length > 1 ? `${shot.label} (${p + 1} of ${pages.length})` : shot.label;
          const one = await shootOne(page, el, path.join(outDir, name), name, label, pageBg, log, { prepare: shot.name === 'scorecard.png' ? fitPillRow : null, minWidth: shot.minWidth });
          if (note) one.note = note;
          taken.push(one);
        }
        out.push(...taken);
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

/**
 * A last page holding one row behind a full one is mostly empty frame
 * (Hamilton: 3 rows, 3 rows... then 1). Move rows back from the page before
 * until the two differ by at most one; each still holds no more rows than
 * the page before did, and fitViewport widens a page that came out tall.
 */
function balanceLastPage(pages) {
  if (pages.length < 2) return pages;
  const out = pages.map(p => p.slice());
  const last = out[out.length - 1], prev = out[out.length - 2];
  while (prev.length - last.length > 1) last.unshift(prev.pop());
  return out;
}

// reviews.png, page 2 -> reviews-2.png
function pageFileName(name, n) {
  return name.replace(/(\.[a-z]+)$/i, `-${n}$1`);
}

// Tap "Show N more" and wait for the extra rows (fetched after hydration).
// Never throws: on a miss the first rows are still captured.
async function expandAll(page, selector, log) {
  try {
    const btn = page.locator(selector).first();
    if ((await btn.count()) === 0) return false;
    await btn.click({ timeout: 5_000 });
    // The pointer stays where it clicked; once the rows move it would rest on
    // one and paint it in its hover colour (an orange outlet name).
    await page.mouse?.move(0, 0).catch(() => {});
    await page.waitForSelector(selector.replace('aria-expanded="false"', 'aria-expanded="true"'), { timeout: 10_000 });
    return true;
  } catch (e) {
    log(`  could not open every review (${e.message.split('\n')[0]}); capturing the rows shown`);
    return false;
  }
}

/**
 * The page width to lay a card out at: the narrowest whose padded card fits
 * in maxAspect (so it fills the frame with the least padding), or the widest
 * tried when none fits (clipRect then ends it at a clean gap). samples are
 * [{ width, ratio }], ratio = padded height / padded width.
 */
function pickFitWidth(samples, maxAspect = MAX_ASPECT) {
  const ok = samples.filter(s => s.ratio <= maxAspect + 1e-9);
  if (ok.length) return Math.min(...ok.map(s => s.width));
  return samples.length ? Math.max(...samples.map(s => s.width)) : VIEWPORT.width;
}

// Runs in the page: the card's padded height over its padded width, as clipRect will cut it.
/* istanbul ignore next */
function cardRatio(n, { pad }) {
  const r = n.getBoundingClientRect();
  const width = Math.min(innerWidth, Math.ceil(r.right + pad)) - Math.max(0, Math.floor(r.left - pad));
  return Math.ceil(r.height + 2 * pad) / width;
}

// Lay the page out at the width that makes this card fill 4:5. Returns the
// width used; a browser without setViewportSize keeps the standard one.
async function fitViewport(page, el, { prepare = null, minWidth = FIT_WIDTHS.min } = {}) {
  if (typeof page.setViewportSize !== 'function') return VIEWPORT.width;
  const layout = async (width, wait) => {
    await page.setViewportSize({ width, height: VIEWPORT.height });
    await page.waitForTimeout(wait);
    if (prepare) await page.evaluate(prepare);
  };
  const samples = [];
  const at = async (width) => {
    if (samples.some(s => s.width === width)) return;
    await layout(width, 120);
    samples.push({ width, ratio: await el.evaluate(cardRatio, { pad: PAD }) });
  };
  for (let w = minWidth; w <= FIT_WIDTHS.max; w += 20) await at(w);
  const coarse = pickFitWidth(samples);
  for (let w = Math.max(minWidth, coarse - 16); w < coarse; w += 4) await at(w);
  let width = pickFitWidth(samples);
  await layout(width, 250);
  await page.evaluate(tidyForScreenshot);
  // Settled (late images, fonts) taller than sampled: step wider until it fits.
  while (width < FIT_WIDTHS.max && (await el.evaluate(cardRatio, { pad: PAD })) > MAX_ASPECT + 1e-9) {
    width = Math.min(FIT_WIDTHS.max, width + 8);
    await layout(width, 250);
    await page.evaluate(tidyForScreenshot);
  }
  return width;
}

async function shootOne(page, el, file, name, label, pageBg, log, { prepare = null, minWidth } = {}) {
  let pageWidth = VIEWPORT.width;
  try {
    pageWidth = await fitViewport(page, el, { prepare, ...(minWidth ? { minWidth } : {}) });
    await shootAt(page, el, file, pageWidth);
  } finally {
    // Back to the standard width, where the next card (or page of rows) is
    // planned, even when this shot failed.
    if (typeof page.setViewportSize === 'function') await page.setViewportSize(VIEWPORT);
    if (prepare) await page.evaluate(prepare).catch(() => {});
  }
  // Same shape and size for every image, or the Reddit gallery crops the rest.
  await padFileToAspect(file, { background: pageBg, width: OUT_WIDTH }).catch(e => log(`  screenshot ${name} kept unpadded (${e.message.split('\n')[0]})`));
  return { file, name, label };
}

async function shootAt(page, el, file, pageWidth) {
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
  await page.screenshot({ path: file, clip: clipRect(box, pageWidth, { blocks }), fullPage: true });
}

// Runs in the page, on the card: split its rows into pages, in order, each
// as many whole rows as fit with the card's header in a padded 4:5 frame
// (at least one row per page). Returns the row indexes of each page; rows
// are left shown. Every row lands on some page, so none is dropped.
/* istanbul ignore next */
function planRowPages(card, { rows, pad, maxAspect, pageWidth }) {
  const list = [...card.querySelectorAll(rows)].filter(r => r.getBoundingClientRect().height > 0);
  if (!list.length) return [];
  // Same width clipRect will use (padded, clamped to the page).
  const tooTall = () => {
    const r = card.getBoundingClientRect();
    const width = Math.min(pageWidth, Math.ceil(r.right + pad)) - Math.max(0, Math.floor(r.left - pad));
    return Math.ceil(r.height + 2 * pad) > Math.floor(width * maxAspect);
  };
  const hide = r => r.style.setProperty('display', 'none', 'important');
  list.forEach(hide);
  const pages = [];
  let cur = [];
  list.forEach((r, i) => {
    r.style.removeProperty('display');
    if (cur.length && tooTall()) {
      hide(r);
      pages.push(cur);
      for (const j of cur) hide(list[j]);
      r.style.removeProperty('display');
      cur = [];
    }
    cur.push(i);
  });
  if (cur.length) pages.push(cur);
  list.forEach((r, i) => { r.style.removeProperty('display'); r.dataset.pageRow = String(i); });
  return pages;
}

// Runs in the page: show only the rows of one page (indexes from planRowPages).
/* istanbul ignore next */
function showRowPage(card, { keep }) {
  const want = new Set(keep);
  for (const r of card.querySelectorAll('[data-page-row]')) {
    if (want.has(Number(r.dataset.pageRow))) r.style.removeProperty('display');
    else r.style.setProperty('display', 'none', 'important');
  }
}

// Runs in the page: shrink the hero's pill row until it fits on one line.
/* istanbul ignore next */
function fitPillRow() {
  const row = document.querySelector('[data-testid="hero-pill-row"]');
  if (!row) return 1;
  row.style.removeProperty('zoom');
  // Re-run at each layout width: undo what a narrower width needed.
  const st = row.querySelector('[data-testid="hero-status-pill"]');
  if (st) st.style.removeProperty('display');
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
async function padFileToAspect(file, { background = null, sharpLib = null, width: outWidth = null } = {}) {
  const sharp = sharpLib || require('sharp');
  const { width, height } = await sharp(file).metadata();
  const { top, bottom, trim } = padToAspect(width, height);
  let buf = null;
  let exact = true; // the buffer is exactly maxAspect, so it can be scaled to the output size as is
  if (trim > 8) exact = false; // a real overshoot is clipRect's job; leave it uncut
  else if (trim > 0) buf = await sharp(file).extract({ left: 0, top: 0, width, height: height - trim }).png().toBuffer();
  else if (top || bottom) {
    let bg = background;
    if (!bg) {
      const { data, info } = await sharp(file).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
      bg = info.channels >= 3 ? { r: data[0], g: data[1], b: data[2] } : { r: data[0], g: data[0], b: data[0] };
    }
    buf = await sharp(file).extend({ top, bottom, left: 0, right: 0, background: { ...bg, alpha: 1 } }).png().toBuffer();
  }
  // One output size, whatever width the card was laid out at.
  if (outWidth && outWidth !== width) {
    const src = buf || fs.readFileSync(file);
    buf = await sharp(src).resize(exact ? { width: outWidth, height: Math.round(outWidth * MAX_ASPECT), fit: 'fill' } : { width: outWidth }).png().toBuffer();
  }
  if (!buf) return;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
}

module.exports = { clipRect, cleanCut, pageFileName, balanceLastPage, pickFitWidth, FIT_WIDTHS, OUT_WIDTH, MAX_GALLERY, padToAspect, padFileToAspect, parseRgb, captureShowImages, SHOTS, HIDE_ALWAYS, VIEWPORT, SCALE, MAX_ASPECT };
