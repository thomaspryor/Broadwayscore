// Page evidence, never AI confidence, determines whether a figure is reported.
const { TRUSTED_RECOUPMENT_HOSTS } = require('./trusted-recoupment-domains');
const { normalizeSources } = require('./commercial-sources');
const { foldDiacritics } = require('./title-match');
const { buildShowTitleVariants } = require('./show-title-variants');
const { archiveSnapshotFetchUrl } = require('./archive-snapshot-url');
const { confirmFormD, pageLinksIssuerToShow, isLinkPageHost } = require('./sec-form-d-page');
const { placeholderSourceKind } = require('./commercial-sources');


function pageText(page) {
  return String(page || '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(totalAmountSold|totalOfferingAmount)>/gi, ' $1 ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
}

// Characters either side of a figure searched for the production's opening year and title.
const YEAR_WINDOW = 300;
const TITLE_WINDOW = 400;

const key = (v) => foldDiacritics(String(v || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Text of the page's <title> and <h1> tags: a page about this show names it there.
function headText(page) {
  const out = [];
  for (const m of String(page || '').matchAll(/<(title|h1)\b[^>]*>([\s\S]*?)<\/\1>/gi)) out.push(m[2].replace(/<[^>]+>/g, ' '));
  return key(out.join(' '));
}

// A quote for public display: whole words only, no tag or nav debris at the edges.
function tidyQuote(text, from, to) {
  let q = text.slice(Math.max(0, from), to);
  if (from > 0) q = q.replace(/^\S*\s+/, '');
  if (to < text.length) q = q.replace(/\s+\S*$/, '');
  return q.trim();
}

/**
 * True when the figure's year is `year`: the last year earlier in the figure's own sentence ("The 2012
 * production ... was capitalized at $12.5 million, before the 2025 revival" is 2012's), else the year nearest
 * the figure within YEAR_WINDOW. A byline date ("October 3, 2024 | By Staff") is cut off by its bar.
 */
function nearestYearIs(text, start, end, year) {
  const lo = Math.max(0, start - YEAR_WINDOW);
  const slice = text.slice(lo, end + YEAR_WINDOW);
  let best = null;
  for (const m of slice.matchAll(/\b(?:19|20)\d{2}\b/g)) {
    const at = lo + m.index;
    const dist = at < start ? start - (at + 4) : at - end;
    if (!best || dist < best.dist) best = { year: m[0], dist };
  }
  // Sentence start: the last ". " / "! " / "? " / " | " before the figure (a decimal point has no space after it;
  // bylines and nav are joined by bars).
  const sentenceStart = Math.max(lo, ...[...text.slice(lo, start).matchAll(/[.!?|]\s+/g)].map(m => lo + m.index + m[0].length));
  const before = [...text.slice(sentenceStart, start).matchAll(/\b(?:19|20)\d{2}\b/g)];
  if (before.length) return before[before.length - 1][0] === year;
  return best !== null && best.year === year;
}

/** Every form a page may name the show by: the full title first, then buildShowTitleVariants' shorter forms. */
function showTitleForms(title) {
  return [...new Set([key(title), ...buildShowTitleVariants(title).map(key)].filter(Boolean))];
}

function verifyFigure(figure, page, context = {}) {
  const text = pageText(page);
  let pattern;
  if (typeof figure === 'number' && Number.isFinite(figure) && figure > 0) {
    pattern = /(?<![\w.,])\$?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(million|billion|[mb]\b)?(?!\w|[.,]\d)/gi;
  } else if (typeof figure === 'string' && /^\d{4}(-(?:0[1-9]|1[0-2]))?$/.test(figure)) {
    const [year, month] = figure.split('-');
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    pattern = month ? new RegExp(`\\b(?:${months[Number(month) - 1]}|${months[Number(month) - 1].slice(0, 3)}\\.?)\\s+(?:\\d{1,2}(?:st|nd|rd|th)?,?\\s+)?${year}\\b`, 'gi') : new RegExp(`\\b${year}\\b`, 'g');
  } else return { found: false, quote: null };

  // context.titles: every form the page may name the show by, full title first (showTitleForms); context.title: one.
  // Only the full title counts in the page's <title>/<h1>: a short form there ("Beaches") may be another work.
  const titles = (Array.isArray(context.titles) ? context.titles : [context.title]).map(key).filter(Boolean);
  const headKey = ` ${headText(page)} `;
  for (const match of text.matchAll(pattern)) {
    if (typeof figure === 'number') {
      const scale = (match[2] || '').toLowerCase();
      const value = Number(match[1].replace(/,/g, '')) * (scale.startsWith('m') ? 1e6 : scale.startsWith('b') ? 1e9 : 1);
      if (Math.abs(value - figure) > 0.01) continue;
    }
    // Another currency is not this figure.
    if (/[£€]\s*$/.test(text.slice(Math.max(0, match.index - 3), match.index))) continue;
    const end = match.index + match[0].length;
    const quote = tidyQuote(text, match.index - 180, end + 180);
    if (typeof figure === 'number' && !match[0].includes('$') && !match[2] && !/totalAmountSold|totalOfferingAmount/i.test(quote)) continue;
    // Same production: the title is in the page's own <title>/<h1> or close to the figure (a roundup
    // page naming other shows does not count just because the title appears in its nav), and the opening
    // year is the nearest year to the figure (an earlier production's year closer by fails closed).
    if (titles.length) {
      const around = ` ${key(text.slice(Math.max(0, match.index - TITLE_WINDOW), end + TITLE_WINDOW))} `;
      if (!headKey.includes(` ${titles[0]} `) && !titles.some(title => around.includes(` ${title} `))) continue;
    }
    if (context.year && !nearestYearIs(text, match.index, end, context.year)) continue;
    if (context.field === 'capitalization' && !/capitaliz|budget|investment|cost to (?:mount|produce)|\braised\b|offering|amount sold|totalAmountSold|totalOfferingAmount/i.test(quote)) continue;
    if (context.field === 'weeklyRunningCost' && (!/running costs?|operating costs?|weekly (?:nut|budget|expenses?|costs?)|costs? [^.]{0,40}(?:per|a) week/i.test(quote) || /gross/i.test(quote))) continue;
    return { found: true, quote };
  }
  return { found: false, quote: null };
}

// A page shorter than this is a block page or a redirect to the homepage, not the article (BRO-6392).
const SHORT_PAGE_CHARS = 1500;

async function defaultWaybackLookup(url) {
  // BRO-8099: archive-cdx types the IA auth refusal (throws e.kind === 'archive_auth_required');
  // any other HTTP failure stays "no snapshot" (null) as before.
  const AC = require('./archive-cdx');
  const q = `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`;
  const r = await AC.fetchArchiveIndex(q, { timeoutMs: 20000 });
  if (r.ok) return JSON.parse(r.text);
  if (r.kind === AC.ARCHIVE_AUTH_REQUIRED) throw AC.authRequiredError(q);
  return null;
}

/** The raw (toolbar-free) web.archive.org snapshot URL closest to `url`, or null when none is archived. */
async function waybackSnapshotUrl(url, lookup = defaultWaybackLookup) {
  const closest = (await lookup(url))?.archived_snapshots?.closest;
  if (!closest?.available || String(closest.status) !== '200' || !/^\d{14}$/.test(String(closest.timestamp || ''))) return null;
  return archiveSnapshotFetchUrl(url, closest.timestamp);
}

function createSourceVerifier({ fetchPage = (...args) => require('./scraper').fetchPage(...args), waybackLookup, maxFetches = 60, secIssuerLinks } = {}, budget = null) {
  const linkedCiks = secIssuerLinks || {}; // CIK -> show slug links known up front (tests); cited pages link the rest
  const cache = new Map();
  let fetchesUsed = 0; // live reads plus archive reads: the maxFetches cap counts both
  // Cited pages that refuse every fetch provider (or answer with a homepage / stub) are read from web.archive.org.
  const readPage = async (url) => {
    fetchesUsed++;
    const live = await Promise.resolve().then(() => fetchPage(url)).then(
      (r) => ({ content: r?.content || '', failed: !r || !r.content }),
      () => ({ content: '', failed: true }),
    );
    if (!live.failed && pageText(live.content).length >= SHORT_PAGE_CHARS) return live;
    if (fetchesUsed >= maxFetches || (budget && budget.exceeded())) return live;
    try {
      const snapshot = await waybackSnapshotUrl(url, waybackLookup);
      if (!snapshot) return live;
      fetchesUsed++;
      const r = await fetchPage(snapshot);
      // failed stays the live result's: an archived block page that lacks the figure must not cancel the retry.
      if (r?.content) return { content: r.content, failed: live.failed, via: 'wayback', archiveUrl: snapshot, live };
    } catch { /* the archive is a fallback: its failure leaves the live result standing */ }
    return live;
  };
  return async function verifyEntry(entry, show) {
    const evidence = {};
    // Set when a cited page was not read because the per-run fetch cap was reached: the caller
    // leaves that entry pending for the next run instead of landing it as an unverified estimate.
    let capped = false;
    let fieldCapped = false;
    let fetchFailed = false;
    let sawFetchFailure = false;
    const sources = normalizeSources(entry.sources);
    for (const field of ['capitalization', 'weeklyRunningCost']) {
      if (entry[field] == null) continue;
      fieldCapped = false;
      sawFetchFailure = false;
      const secUnlinked = []; // Form D pages that state the figure but name a company, not the show
      for (const source of sources) {
        let host;
        try { const url = new URL(source.url); if (url.protocol !== 'https:') continue; host = url.hostname.replace(/^www\./, ''); } catch { continue; }
        const sec = host === 'sec.gov' || host.endsWith('.sec.gov');
        if (!sec && !TRUSTED_RECOUPMENT_HOSTS.has(host)) continue;
        // No usable production context means no promotion to fact.
        const year = (show?.openingDate || show?.previewsStartDate || '').slice(0, 4);
        if (!show?.title || !/^\d{4}$/.test(year)) continue;
        if (!cache.has(source.url)) {
          // Out of fetches or out of wall-clock budget (scripts/lib/run-budget.js): do not start another page read.
          if (fetchesUsed >= maxFetches || (budget && budget.exceeded())) { fieldCapped = true; continue; }
          // A fetch that THROWS (network, 403, 429, missing credentials) is not the same as a page that loaded
          // and does not state the figure: record it so the caller can leave the entry pending instead of
          // downgrading a figure nobody actually checked.
          cache.set(source.url, readPage(source.url));
        }
        const page = await cache.get(source.url);
        let result = verifyFigure(entry[field], page.content, { titles: showTitleForms(show.title), year, field });
        let via = page.via;
        // A short live page that did load may still hold the figure; only an archive copy that lacks it falls back to it.
        if (!result.found && page.live && page.live.content) { result = verifyFigure(entry[field], page.live.content, { titles: showTitleForms(show.title), year, field }); via = undefined; }
        // A Form D names the producing company, not the show, and is filed before opening: it confirms a
        // capitalization when the figure is its own offering/sold amount, it was filed in the production's window,
        // and the company's name (or a proven company-to-show link) ties it to this show (sec-form-d-page.js).
        if (!result.found && sec && field === 'capitalization') {
          const ctx = { url: source.url, titleForms: showTitleForms(show.title), year, linkedCiks, showId: show.slug || show.id };
          let formD = confirmFormD(entry[field], page.content, ctx);
          via = page.via;
          if (!formD.found && page.live && page.live.content) {
            // The live copy (often a short block page) wins only if it confirms; otherwise keep whichever read the
            // filing as by an unlinked company, so a cited page can still link it below.
            const liveD = confirmFormD(entry[field], page.live.content, ctx);
            if (liveD.found || (!formD.unlinked && liveD.unlinked)) { formD = liveD; via = undefined; }
          }
          if (formD.found) result = { found: true, quote: formD.quote, secIssuer: formD.issuer, cik: formD.cik, linkedBy: formD.linkedBy };
          else if (formD.unlinked) secUnlinked.push({ formD, page, via, source, ctx });
        }
        if (result.found) { evidence[field] = { ...result, source, ...(via ? { verifiedVia: via, archiveUrl: page.archiveUrl } : {}) }; fieldCapped = false; sawFetchFailure = false; break; }
        if (page.failed) sawFetchFailure = true;
      }
      // A Form D by a code-named company ("Make Way Broadway LLC" for Wanted) counts once another cited page names that company
      // next to the show (an Equity audition notice, a producer announcement): page evidence for the link too.
      if (!evidence[field] && secUnlinked.length) {
        let linkCapped = false; // a link page left unread because of the fetch cap: retry only if nothing linked
        let linkFailed = false; // a link page that could not be read: retry rather than reject
        for (const cand of secUnlinked) {
          for (const other of sources) {
            if (evidence[field] || other.url === cand.source.url) continue;
            let host;
            try { const u = new URL(other.url); if (u.protocol !== 'https:') continue; host = u.hostname.replace(/^www\./, ''); } catch { continue; }
            if (host === 'broadwayscorecard.com' || host.endsWith('.broadwayscorecard.com') || host === 'vertexaisearch.cloud.google.com') continue;
            if (host === 'sec.gov' || host.endsWith('.sec.gov') || !isLinkPageHost(host) || placeholderSourceKind(other.url)) continue;
            if (!cache.has(other.url)) {
              if (fetchesUsed >= maxFetches || (budget && budget.exceeded())) { linkCapped = true; continue; }
              cache.set(other.url, readPage(other.url));
            }
            const linkPage = await cache.get(other.url);
            const said = [linkPage.content, linkPage.live && linkPage.live.content].some((c) => c && pageLinksIssuerToShow(c, cand.formD.issuer, cand.ctx.titleForms));
            if (!said) { if (linkPage.failed) linkFailed = true; continue; }
            const linkCtx = { ...cand.ctx, linkedCiks: { [cand.formD.cik]: cand.ctx.showId } };
            const linked = confirmFormD(entry[field], cand.page.content, linkCtx);
            const res = linked.found ? linked : (cand.page.live && cand.page.live.content ? confirmFormD(entry[field], cand.page.live.content, linkCtx) : linked);
            if (res.found) {
              const linkVia = linked.found ? cand.page.via : undefined;
              evidence[field] = { found: true, quote: res.quote, secIssuer: res.issuer, cik: res.cik, linkedBy: 'page', linkSource: other.url, source: cand.source, ...(linkVia ? { verifiedVia: linkVia, archiveUrl: cand.page.archiveUrl } : {}) };
              sawFetchFailure = false;
              fieldCapped = false;
            }
          }
        }
        if (!evidence[field]) {
          if (linkCapped) fieldCapped = true;
          if (linkFailed) sawFetchFailure = true;
        }
      }
      if (fieldCapped) capped = true;
      if (sawFetchFailure && !evidence[field]) fetchFailed = true;
    }
    if (capped) evidence.capped = true;
    if (fetchFailed) evidence.fetchFailed = true;
    return evidence;
  };
}

// A pending entry whose cited pages could not be fetched is left pending and retried on the next run, but only
// this many times: an entry whose page is permanently unreachable must not burn scraper credits every week
// forever (the BRO-4765 shape). After the last attempt it applies as an estimate.
const SOURCE_VERIFY_MAX_ATTEMPTS = 3;

/** Pure: given a pending entry whose fetch failed, say whether to leave it pending and what to record. */
function nextVerifyAttempt(entry, max = SOURCE_VERIFY_MAX_ATTEMPTS) {
  const attempts = (Number.isInteger(entry && entry.sourceVerifyAttempts) ? entry.sourceVerifyAttempts : 0) + 1;
  return { attempts, leavePending: attempts < max };
}

module.exports = { waybackSnapshotUrl, SHORT_PAGE_CHARS, pageText, verifyFigure, showTitleForms, createSourceVerifier, nextVerifyAttempt, SOURCE_VERIFY_MAX_ATTEMPTS };
