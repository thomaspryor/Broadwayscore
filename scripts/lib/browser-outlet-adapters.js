'use strict';
/**
 * browser-outlet-adapters.js — per-outlet pieces of the subscriber-browser
 * recovery route (BROWSER_SESSION), lifted from the recover-*-browser.js
 * scripts so the gap-recovery driver and the manual scripts share one copy
 * (BRO-7171 Stage 2; the other five outlets lifted in Stage 4). An outlet with
 * no entry here gets `no_adapter` from the driver instead of a guess.
 *
 * Session rules (revised plan item 8): one persistent Chrome profile per
 * outlet OUTSIDE /tmp, the same one renew-cookies.js uses
 * (cookie-renew.profileDir), opened only while holding the cookie-renew lock
 * so the two never fight over the profile; the auth probe runs once per batch.
 */

const path = require('path');

/**
 * Navigate and report a hard "not found". A 404/410 from the outlet is evidence
 * about the stored url (Stage 4: sampled wsj and newyorker urls answered 404
 * with the session logged in; the old extractors read the 404 template and
 * called it "logged out"). Returns null when the page loaded.
 */
// BRO-9283: a bot/device check page that reloads itself into the article (The Times shows "Verifying Device" for ~2s
// when the saved cookies are injected). A read during it, or during its reload, is no evidence about the session.
const INTERSTITIAL_TITLE_RE = /^\s*(?:verifying device|just a moment|checking your browser|please wait)\b/i;
const NAVIGATING_RE = /page is navigating|execution context was destroyed|frame was detached/i;
const SETTLE_ROUNDS = 12; // x ~1s

const READ_TIMEOUT_MS = 15000; // page.title()/content() take no timeout of their own

/** Read through a reload: retries a call that fails only because the page is mid-navigation. */
async function readSettled(page, fn) {
  for (let n = 0; ; n++) {
    let timer;
    try {
      return await Promise.race([fn(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`page read timed out after ${READ_TIMEOUT_MS}ms`)), READ_TIMEOUT_MS); })]);
    } catch (e) {
      if (n >= SETTLE_ROUNDS || !NAVIGATING_RE.test(String(e && e.message))) throw e;
      await page.waitForTimeout(1000);
    } finally { clearTimeout(timer); }
  }
}

/** Waits out an interstitial; {cleared, waited}. */
async function settleInterstitial(page) {
  let waited = false;
  for (let n = 0; n < SETTLE_ROUNDS; n++) {
    const title = await readSettled(page, () => page.title());
    if (!INTERSTITIAL_TITLE_RE.test(title || '')) return { cleared: true, waited };
    waited = true;
    if (page.waitForLoadState) await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1000);
  }
  return { cleared: false, waited };
}

async function gotoOrNotFound(page, url, waitMs) {
  const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const status = res ? res.status() : 0;
  if (status === 404 || status === 410) return { error: `HTTP ${status} not found`, notFound: true, status };
  await page.waitForTimeout(waitMs);
  const st = await settleInterstitial(page);
  if (!st.cleared) return { error: 'bot/device-check interstitial never cleared (no evidence about the login)', interstitial: true, status };
  if (st.waited) await page.waitForTimeout(Math.max(waitMs, 3000)); // the reloaded article hydrates again
  return null;
}

/**
 * Server-HTML extractor (article-extractor's outlet rules on the rendered page).
 * The Stage and The Times; the bodies are the ones the manual scripts used.
 */
function htmlExtractor({ host, waitMs = 1500, label, wallRe = null }) {
  return async function extract(page, url) {
    const { extractArticleText } = require('./article-extractor');
    const nf = await gotoOrNotFound(page, url, waitMs);
    if (nf) return nf;
    const html = await readSettled(page, () => page.content());
    // BRO-10119: a reader's account page. Return neither its title nor its HTML.
    if (require('./archive-first').isStageAccountPage(url, html)) return { error: 'The Stage served an account page instead of the article', authWall: true };
    if (/verify you.re not a robot|access denied|too many requests/i.test(html)) {
      return { error: 'Bot-check challenge detected', html };
    }
    const text = extractArticleText(html, host);
    const title = await page.title();
    // A sign-in / registration wall in place of the body says the session
    // has no access to this page, never anything about the review (BRO-7171).
    // Checked on short bodies too: a walled page can still yield a headline/teaser.
    if ((!text || text.length < 500) && wallRe && wallRe.test(html)) return { error: 'access wall (sign-in/registration) in place of the body', authWall: true, title, html };
    if (!text) return { error: `No article body element found (${label} returned null — likely logged out)`, title, html };
    return { text, title, len: text.length, html };
  };
}

/**
 * Client-DOM extractor: first matching selector (or the longest, for WaPo,
 * whose .article-body wraps only the lede on some templates: 269 vs 6,693
 * chars, confirmed live 2026-08-02). Bodies lifted from recover-nyt/
 * newyorker/wapo/wsj-browser.js.
 */
function domExtractor({ selectors, botRe, pickLongest = false, stripGaa = true, waitMs = 1800, waitForSelector = null, botLabel = 'Bot-check challenge detected' }) {
  return async function extract(page, url) {
    const target = stripGaa ? url.split('?gaa_')[0] : url;
    const nf = await gotoOrNotFound(page, target, waitMs); // let client-side entitlement hydration resolve
    if (nf) return nf;
    // Client-rendered body (WSJ, Stage 4: <article> absent at 1.8s, 6,107
    // chars at 4s on the logged-in auth page): wait for it, bounded.
    if (waitForSelector) await page.waitForSelector(waitForSelector, { timeout: 10000 }).catch(() => {});
    const r = await page.evaluate(({ selectors: sels, botSrc, pickLongest: longest }) => {
      const bodyText = (document.body && document.body.innerText) || '';
      if (new RegExp(botSrc, 'i').test(bodyText)) return { bot: true };
      const els = sels.map((s) => document.querySelector(s)).filter(Boolean);
      const texts = els.map((el) => el.innerText || '');
      const text = longest ? texts.reduce((b, t) => (t.length > b.length ? t : b), '') : (texts[0] || '');
      return { text, title: document.title || '' };
    }, { selectors, botSrc: botRe.source, pickLongest });
    if (r.bot) return { error: botLabel };
    if (!r.text) return { error: 'No article body element found', title: r.title };
    const html = await page.content();
    return { text: r.text, title: r.title, len: r.text.length, html };
  };
}

/**
 * WSJ (BRO-8629): the review paragraphs only (wsj-browser-extract
 * extractWsjBody), not <article> innerText, which also carried the byline card,
 * captions, the show info box, teasers and the Copyright / print-edition lines.
 * Falls back to <article> innerText on a template without paragraph markers.
 */
const WSJ_BOT_RE = /verification required|slide right to secure/;
function extractWsj() {
  return async function extract(page, url) {
    const { extractWsjBody, isWsjSnippetView, hasWsjParagraphMarkers, WSJ_BODY_SELECTOR } = require('./wsj-browser-extract');
    const nf = await gotoOrNotFound(page, url.split('?gaa_')[0], 1800); // client-side entitlement hydration
    if (nf) return nf;
    // Client-rendered body (Stage 4: <article> absent at 1.8s, there at 4s): wait for it, bounded.
    await page.waitForSelector(WSJ_BODY_SELECTOR, { timeout: 10000 }).catch(() => {});
    const r = await page.evaluate(({ botSrc }) => {
      const bodyText = (document.body && document.body.innerText) || '';
      if (new RegExp(botSrc, 'i').test(bodyText)) return { bot: true };
      const a = document.querySelector('article');
      return { text: (a && a.innerText) || '', title: document.title || '' };
    }, { botSrc: WSJ_BOT_RE.source });
    if (r.bot) return { error: 'DataDome challenge detected' };
    const html = await page.content();
    // A preview page (no entitlement) is the session's problem, never evidence about the review.
    if (isWsjSnippetView(html)) return { error: 'access wall (WSJ snippet view) in place of the body', authWall: true, title: r.title, html };
    // <article> innerText only on a template with no paragraph markers at all.
    const text = hasWsjParagraphMarkers(html) ? extractWsjBody(html) : r.text;
    if (!text) return { error: 'No article body element found', title: r.title };
    return { text, title: r.title, len: text.length, html };
  };
}

/** Read The Stage article from the live authenticated page. */
// THESTAGE_WALL_RE: the registration wall served when the session is not
// entitled ("Sign in below or create a free account to read 5 free articles";
// the live HTML puts a link between "account" and "to read", and the link
// carries utm_source=Reggate, checked on a logged-out page 2026-11-10).
const THESTAGE_WALL_RE = /create a free account(?:\s|<[^>]*>)*to read|utm_source=Reggate|THIS IS NOT A PAYWALL/i;
const extractThestage = htmlExtractor({ host: 'thestage.co.uk', label: 'extractStageBody', wallRe: THESTAGE_WALL_RE });

/**
 * The Telegraph (BRO-7171). The review body is split into several
 * `<div class="component article-body-text">` blocks with images, ad slots
 * and captions between them, and the "Recommended" teaser and comments after
 * the last one; only the article-body-text blocks are the review. Pure
 * function of the rendered HTML so it is tested on a saved fixture.
 * @param {string} html
 * @returns {string|null}
 */
function extractTelegraphBody(html) {
  const { extractAllBalancedDivsByClass, stripHtmlKeepParagraphs } = require('./article-extractor');
  const { stripPageFurniture } = require('./page-furniture');
  const parts = extractAllBalancedDivsByClass(String(html || ''), 'article-body-text').map(stripHtmlKeepParagraphs).filter(Boolean);
  if (!parts.length) return null;
  const text = stripPageFurniture(parts.join('\n\n'));
  return text && text.trim() ? text.trim() : null;
}

// TELEGRAPH_WALL_RE: the page a browser without an entitled session gets
// (rendered DOM, no cookies, 2026-11-10): the content column carries
// martech-paywall__blur and a <section data-js="martech-paywall"> (paywall or
// "regwall-express" register prompt) follows <main>. The teaser left in the
// body is one paragraph (168-230 chars on two reviews) ending in "…".
const TELEGRAPH_WALL_RE = /martech-paywall__blur|data-js="martech-paywall"|martech-regwall/i;
// Akamai's block page ("Access Issue Help ... unusual activity on this
// connection", TollBit token notice): plain fetch and headless Chrome get it.
const TELEGRAPH_BOT_RE = /Access Issue Help|unusual activity on this connection|valid TollBit Token|<title>\s*Access (?:Denied|Restricted)\s*<\/title>/i;
// Bodies under this many chars on a page that shows the wall are the teaser.
const TELEGRAPH_TEASER_MAX = 1200;

function extractTelegraph() {
  return async function extract(page, url) {
    const nf = await gotoOrNotFound(page, url, 3000); // the paywall/entitlement script runs after DOMContentLoaded
    if (nf) return nf;
    const html = await page.content();
    if (TELEGRAPH_BOT_RE.test(html)) return { error: 'Bot-check challenge detected (Akamai)', html };
    const title = await page.title();
    const text = extractTelegraphBody(html);
    // The blurred column is the logged-out page whatever the teaser length;
    // the paywall section with a short body is too. Neither is evidence.
    // Markup only: a class name inside an inline script/style bundle says
    // nothing about this viewer. A teaser ending in "…" under the wall is the
    // logged-out page whatever its length.
    const markup = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '');
    const wallShown = TELEGRAPH_WALL_RE.test(markup);
    const walled = /martech-paywall__blur/i.test(markup)
      || (wallShown && (!text || text.length < TELEGRAPH_TEASER_MAX || /[…]\s*$|\.\.\.\s*$/.test(text)));
    if (walled) return { error: 'access wall (paywall/registration) in place of the body', authWall: true, title, html };
    if (!text) return { error: 'No article body element found (extractTelegraphBody returned null)', title, html };
    return { text, title, len: text.length, html };
  };
}

/**
 * BRO-7171: what a recovery run may conclude from a page that gave no usable
 * body. Only a 404/410, or an empty/short body while the session still passes
 * its auth probe, is evidence about the review. A bot check is never evidence;
 * an access wall or a failed re-probe means the session is gone, so the run
 * stops instead of stamping files or counting "too short".
 *
 * @param {{error?:string, text?:string, notFound?:boolean, authWall?:boolean}} result  adapter.extract output
 * @param {{probe: () => Promise<object>, minAuthChars: number, refusalCode?: string|null}} o
 *   probe re-runs the adapter on its testUrl; refusalCode is the acceptance
 *   gate's code when a body was extracted but refused
 * @returns {Promise<{action:'evidence'|'skip'|'stop', reason:string}>}
 */
async function resolveBrowserMiss(result, { probe, minAuthChars, refusalCode = null }) {
  const r = result || {};
  if (r.notFound) return { action: 'evidence', reason: r.error || 'not_found' };
  if (r.interstitial || /robot|denied|too many|bot-check|challenge/i.test(String(r.error || ''))) return { action: 'skip', reason: 'bot_check' };
  const textMiss = !!r.error || !r.text;
  if (!textMiss && refusalCode !== 'too_short') return { action: 'evidence', reason: refusalCode || 'refused' };
  const p = await Promise.resolve().then(probe).catch((e) => ({ error: e.message }));
  const live = p && !p.error && p.text && (p.len || p.text.length) >= minAuthChars;
  if (p && p.interstitial) return { action: 'skip', reason: 'bot_check' }; // BRO-9283: an interstitial says nothing about the login
  if (!live) return { action: 'stop', reason: `session_lost: ${(p && p.error) || `probe ${(p && p.len) || 0} chars`}` };
  if (r.authWall) return { action: 'skip', reason: 'access_wall' };
  return { action: 'evidence', reason: r.error || refusalCode || 'no_text' };
}

const ADAPTERS = Object.freeze({
  thestage: Object.freeze({
    outletIds: ['thestage'],
    cookieDomain: 'thestage.co.uk',
    testUrl: 'https://www.thestage.co.uk/reviews/a-midsummer-nights-dream-review-shakespeares-globe-london-emily-lim',
    minAuthChars: 500,
    extract: extractThestage,
    labels: {
      fetchMethod: 'thestage-subscriber-browser-session',
      sourceMethod: 'thestage-subscriber-recovery-login',
      contentTierReasonFallback: 'Recovered via authenticated The Stage browser session (gap-recovery driver)',
    },
  }),
  // Stage 4: the other five recover-*-browser.js outlets. Profile names
  // (the adapter key) match the persistent profiles renew-cookies.js keeps.
  nyt: Object.freeze({
    // Stage 4 live batch 2026-11-09: 4/20 accepted (20%, under the 30% bar).
    // Most rejects were not_longer (the stored text already is the whole
    // review: false truncation) or 404s on old urls; one accept was a
    // multi-show London column (fixed by hand).
    // BRO-8529 re-pilot 2026-11-30 (after the adapter_nightly_off label fix): 6/16 accepted live
    // (2/8 then 4/8, 37.5%; small sample). Over the 30% bar: ON for the nightly.
    nightly: true,
    outletIds: ['nytimes'],
    cookieDomain: 'nytimes.com',
    testUrl: 'https://www.nytimes.com/2022/10/06/theater/1776-review-broadway.html',
    minAuthChars: 1500,
    extract: domExtractor({ selectors: ['section[name="articleBody"]', '[itemprop="articleBody"]', 'article'], botRe: /unusual activity|verify you.re not a robot/ }),
    labels: {
      fetchMethod: 'nyt-subscriber-browser-session',
      sourceMethod: 'nyt-subscriber-recovery-otp-login',
      contentTierReasonFallback: 'Recovered via authenticated NYT browser session (gap-recovery driver)',
    },
  }),
  newyorker: Object.freeze({
    // BRO-8529 re-pilot 2026-11-30: 0/8 accepted live (4 dead urls -> URL_DEAD, 3 not_longer). Still off.
    // Stage 4 live batch 2026-11-09: 0/20 accepted. 12 stored urls answer a
    // real 404 (mostly web-search rows with template urls), 7 not_longer
    // (the stored text is already the whole piece). Off for the nightly.
    nightly: false,
    outletIds: ['newyorker'],
    cookieDomain: 'newyorker.com',
    testUrl: 'https://www.newyorker.com/magazine/2023/03/20/dolls-house-review-broadway-jessica-chastain',
    minAuthChars: 1500,
    extract: domExtractor({ selectors: ['[data-testid="BodyWrapper"]', '[data-testid="ArticleBodyWrapper"]', '.body__inner-container', 'article'], botRe: /access denied|verify you.re not a robot/ }),
    labels: {
      fetchMethod: 'newyorker-subscriber-browser-session',
      sourceMethod: 'newyorker-subscriber-recovery-otp-login',
      contentTierReasonFallback: 'Recovered via authenticated New Yorker browser session (gap-recovery driver)',
    },
  }),
  wapo: Object.freeze({
    // BRO-8529 re-pilot 2026-11-30: 0/6 accepted live (wrong pages, show_not_mentioned, too_short). Still off.
    // Stage 4 live batches 2026-11-09: 0/40 accepted. 31 stored urls answer a
    // real 404 ("Page Not Found", confirmed in a fresh browser too); those
    // rows are dead urls for ARCHIVE, not a session problem. Off for the nightly.
    nightly: false,
    outletIds: ['washpost'],
    cookieDomain: 'washingtonpost.com',
    testUrl: 'https://www.washingtonpost.com/entertainment/theater/2025/09/29/masquerade-phantom-review/',
    minAuthChars: 1000,
    extract: domExtractor({ selectors: ['article[data-qa="article-body"]', '[itemprop="articleBody"]', '.article-body', 'article'], botRe: /unusual activity|verify you.re not a robot|access denied/, pickLongest: true, stripGaa: false }),
    labels: {
      fetchMethod: 'wapo-subscriber-browser-session',
      sourceMethod: 'wapo-subscriber-recovery-login',
      contentTierReasonFallback: 'Recovered via authenticated WaPo browser session (gap-recovery driver)',
    },
  }),
  wsj: Object.freeze({
    // BRO-8529 re-pilot 2026-11-30: 4/16 accepted live (4/8 then 0/8, all 404s: dead urls -> URL_DEAD then URL_FIND). 25%, still off.
    // BRO-8629 (2026-12-01): 3 of those 4 accepts were WSJ news/features at wrong stored urls (flagged isNonReview):
    // 1/16 real. 10 of the 12 misses were invented-slug urls; URL_FIND now hands a 401-walled found link to
    // this browser (login_required). Same 16 after: 4/16 real reviews (+1 found, waiting on retry backoff).
    // 25%: still under the 30% bar, stays off.
    // Stage 4 live batch 2026-11-09: 1/20 accepted. 16 stored urls answer a
    // real 404 ("Page Not Found", confirmed in a fresh browser): wrong urls,
    // work for url rediscovery, not the session. Off for the nightly.
    // BRO-7943 re-pilot 2026-11-21: 2/8 = 25% (3 not_longer + 1
    // not_materially_longer: the stored text already is the whole review;
    // 2 real 404s). Top-up run the same day: 3/16 = 19% overall. Still under
    // the 30% bar: stays off.
    nightly: false,
    outletIds: ['wsj'],
    cookieDomain: 'wsj.com',
    testUrl: 'https://www.wsj.com/articles/smash-review-an-inside-broadway-musical-bdcafc62',
    minAuthChars: 1500,
    extract: extractWsj(),
    labels: {
      fetchMethod: 'wsj-subscriber-browser-session',
      sourceMethod: 'wsj-subscriber-recovery-otp-login',
      contentTierReasonFallback: 'Recovered via authenticated WSJ browser session (gap-recovery driver)',
    },
  }),
  thetimes: Object.freeze({
    // Stage 4 live batch 2026-11-09 (times-uk): 0/20 accepted. 12 not_longer:
    // the stored text already was the whole review, read as truncated because
    // of the listing footer + promo line (fixed in trailer-signatures
    // stripTimesFooter: 39 files flip to complete on the next rebuild); 6
    // extractor_null. Off for the nightly.
    // BRO-7943 re-pilot 2026-11-21 (after the stripTimesFooter fix): times-uk
    // 5/8, sunday-times 4/8 -> 9/16 = 56% (one sunday-times accept was an
    // interview at a wrong stored url, flagged isNonReview by hand: 8/16 = 50%).
    // Over the 30% bar: ON for the nightly.
    nightly: true,
    outletIds: ['times-uk', 'sunday-times'],
    cookieDomain: 'thetimes.co.uk',
    testUrl: 'https://www.thetimes.com/culture/theatre-dance/article/1536-review-theatre-henry-viii-anne-boleyn-v6hg7frjb',
    minAuthChars: 500,
    extract: htmlExtractor({ host: 'thetimes.com', label: 'extractTimesBody' }),
    labels: {
      fetchMethod: 'thetimes-subscriber-browser-session',
      sourceMethod: 'thetimes-subscriber-recovery-login',
      contentTierReasonFallback: 'Recovered via authenticated Times UK browser session (gap-recovery driver)',
    },
  }),
  // BRO-7943: financialtimes had no adapter (67 gaps, "no_adapter"), though the
  // ft profile + cookies are kept logged in by renew-cookies.js. Probed live
  // 2026-11-21: a subscriber page renders the review in #article-body (3,416
  // chars on the Rent review; <article> adds the standfirst/byline chrome).
  // Live pilot 2026-11-21: 7/8 = 88% accepted (1 show_not_mentioned). FT
  // columns often hold 2-3 reviews; scoring picks this show's own verdict
  // (multi-verdict-sections.js, MULTI_VERDICT_OUTLETS).
  ft: Object.freeze({
    nightly: true,
    outletIds: ['financialtimes'],
    cookieDomain: 'ft.com',
    testUrl: 'https://www.ft.com/content/793deb01-35f9-40f5-9ac4-36bcd4354dfa',
    minAuthChars: 2000,
    extract: domExtractor({ selectors: ['#article-body', '[data-trackable="article-body"]', 'article'], waitForSelector: '#article-body', botRe: /verify you.re not a robot|access denied|unusual activity/ }),
    labels: {
      fetchMethod: 'ft-subscriber-browser-session',
      sourceMethod: 'ft-subscriber-recovery-login',
      contentTierReasonFallback: 'Recovered via authenticated FT browser session (gap-recovery driver)',
    },
  }),
  telegraph: Object.freeze({
    // BRO-7171: 96 open PAYWALL_TRUNCATED rows. The subscription was
    // cancelled but stays active to the end of the billing month; the owner
    // logs in by hand once (renew-cookies.js --outlet=telegraph --manual).
    // Re-subscribed 2026-11-11 and kept by the owner. BRO-7943 live pilot
    // 2026-11-21: 4/8 = 50% accepted (2 not_longer, 2 navigation_error
    // non-evidence). Over the 30% bar: ON for the nightly.
    nightly: true,
    outletIds: ['telegraph', 'sunday-telegraph'],
    cookieDomain: 'telegraph.co.uk',
    // Walled for a browser with no session (168-char teaser + paywall,
    // 2026-11-10); the full review is ~2,600 chars (earliest Wayback copy).
    testUrl: 'https://www.telegraph.co.uk/theatre/what-to-see/romeo-and-juliet-review-sadie-sink-noah-jupe/',
    minAuthChars: 1500,
    extract: extractTelegraph(),
    labels: {
      fetchMethod: 'telegraph-subscriber-browser-session',
      sourceMethod: 'telegraph-subscriber-recovery-login',
      contentTierReasonFallback: 'Recovered via authenticated Telegraph browser session (gap-recovery driver)',
    },
  }),
  mailplus: Object.freeze({
    // BRO-9525: the Mail+ e-edition (Daily Mail print reviews since ~Nov 2026),
    // logged in with the owner's Editions account. Its reviews come in through
    // discover-mailplus-reviews.js, so no gap outlet routes here yet (outletIds
    // empty): daily-mail / mail-on-sunday gaps are mostly free dailymail.co.uk
    // URLs this session cannot help with. Kept so the renew-cookies login has
    // a session probe and a route can name it later. Not measured: nightly off.
    nightly: false,
    outletIds: [],
    cookieDomain: 'dailymail.com',
    // Logged out or on a plan without the e-paper: a 132-char teaser; signed in
    // with Editions: ~2,200 chars (Dec 17 2026).
    testUrl: 'https://newspaper.dailymail.com/edition/showbiz/theatre/472292/nicely-ripped-josh-swaps-the-crown-for-swing-at-boxing',
    minAuthChars: 1500,
    extract: htmlExtractor({ host: 'newspaper.dailymail.com', label: 'extractDailyMailBody', wallRe: /data-user-is-authorised="false"|dmg-registration__wrapper/ }),
    labels: {
      fetchMethod: 'mailplus-subscriber-browser-session',
      sourceMethod: 'mailplus-subscriber-recovery-login',
      contentTierReasonFallback: 'Recovered via authenticated Mail+ e-edition browser session',
    },
  }),
});

function adapterFor(outletId) {
  for (const [name, a] of Object.entries(ADAPTERS)) if (a.outletIds.includes(outletId)) return { name, ...a };
  return null;
}

/**
 * Stage 4 30% rule, per adapter: an adapter whose measured live yield is under
 * 30% sets `nightly: false` and the unattended run plans no BROWSER_SESSION
 * for it. A manual run that names the outlet (--outlet=nytimes) still may.
 * @param {string} outletId
 * @param {{explicitOutlets?: Set<string>|string[]|null}} [o]
 */
function adapterUsable(outletId, { explicitOutlets = null } = {}) {
  const a = adapterFor(outletId);
  if (!a) return false;
  if (a.nightly !== false) return true;
  return !!explicitOutlets && [...explicitOutlets].includes(outletId);
}

// One definition, shared with renew-cookies.js and the login/recover scripts.
const { renewLockPath } = require('./cookie-renew');

/**
 * Open the outlet's persistent profile with its cookies and run the auth probe.
 * @returns {Promise<{ok:true, session:{extract:Function, close:Function}}|{ok:false, outcome:'auth_failed'|'browser_unavailable', reason:string}>}
 */
async function openSession(adapter) {
  const { acquireLock, profileDir } = require('./cookie-renew');
  // BRO-8841: install a missing pinned chromium before taking the shared cookie lock (it can take minutes).
  try { require('./playwright-exe').ensureBundledChromium(require('playwright').chromium); } catch (e) { console.log(`  -> chromium install check failed: ${String(e.message).slice(0, 200)}`); }
  const release = acquireLock(renewLockPath());
  if (!release) return { ok: false, outcome: 'browser_unavailable', reason: 'cookie_renew_lock_held' };
  let context;
  try {
    const { loadCookiesForDomain } = require('./cookie-loader');
    const cookies = loadCookiesForDomain(adapter.cookieDomain);
    if (!cookies || !cookies.length) { release(); return { ok: false, outcome: 'auth_failed', reason: 'no_cookies' }; }
    const { launchOtpBrowser } = require('./otp-login-helpers');
    context = await launchOtpBrowser(profileDir(adapter.name), { headless: false });
    await context.addCookies(cookies.map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
      expires: c.expires && c.expires > 0 ? c.expires : undefined,
      httpOnly: !!c.httpOnly, secure: !!c.secure,
      sameSite: ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite : 'Lax',
    })));
    const page = context.pages()[0] || (await context.newPage());
    const probe = await adapter.extract(page, adapter.testUrl).catch((e) => ({ error: e.message }));
    const close = async () => { try { await context.close(); } finally { release(); } };
    if (probe.interstitial) { await close(); return { ok: false, outcome: 'browser_unavailable', reason: `auth_probe: ${probe.error}` }; } // BRO-9283: not an auth claim
    if (probe.error || !probe.text || probe.len < adapter.minAuthChars) {
      await close();
      return { ok: false, outcome: 'auth_failed', reason: `auth_probe: ${probe.error || `${probe.len || 0} chars`}` };
    }
    return { ok: true, session: { page, extract: (url) => adapter.extract(page, url), probe: () => adapter.extract(page, adapter.testUrl), minAuthChars: adapter.minAuthChars, close } };
  } catch (e) {
    try { if (context) await context.close(); } catch { /* ignore */ }
    release();
    return { ok: false, outcome: 'browser_unavailable', reason: `launch_failed: ${e.message.split('\n')[0]}` };
  }
}

/**
 * Close every open (not failed) session except `keepName` and drop it from the
 * map, releasing the shared cookie-renew lock so another outlet can open.
 * Failed entries stay, so a failed outlet is not retried in the same run.
 * @param {Map<string, object>} sessions adapter name -> session | {failed}
 * @param {string} keepName
 * @returns {Promise<string[]>} names closed
 */
async function closeOtherSessions(sessions, keepName) {
  const closed = [];
  for (const [name, s] of [...sessions.entries()]) {
    if (name === keepName || !s || s.failed || typeof s.close !== 'function') continue;
    await s.close().catch(() => {});
    sessions.delete(name);
    closed.push(name);
  }
  return closed;
}

module.exports = { extractWsj, closeOtherSessions, ADAPTERS, adapterFor, adapterUsable, openSession, extractThestage, extractTelegraphBody, gotoOrNotFound, htmlExtractor, resolveBrowserMiss, THESTAGE_WALL_RE, TELEGRAPH_WALL_RE };
