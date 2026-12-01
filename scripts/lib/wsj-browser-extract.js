'use strict';
/**
 * wsj-browser-extract.js — the WSJ review body from a logged-in, rendered
 * article page (BRO-8629). Pure function of the page HTML so it is tested on
 * fixtures cut from real pages (wsj-browser-extract.test.mjs).
 *
 * Why not `article` innerText (the old adapter): on the 2026-11-30 re-pilot
 * the <article> element carried the byline card, "Gift unlocked article",
 * photo captions, the show info box, "More Reviews" teasers, the Copyright
 * line and "Appeared in the ... print edition", so a short Teachout capsule
 * (The Encounter, ~1,000 chars of review) came back as 1,629 chars of mostly
 * chrome and the acceptance gate could not tell review from furniture.
 *
 * The body on the current WSJ (Next.js) template is a run of
 * <p data-type="paragraph"> blocks, closed by an optional
 * <p data-type="tagline"> ("Mr. Isherwood is the Journal's theater critic.").
 * A paragraph may wrap a rich-text info box (<div data-test-id=
 * "rich-text-container">: venue, prices, run dates); only the text before
 * that box is the paragraph's own.
 */

const PARA_RE = /<p\b[^>]*\bdata-type="(paragraph|tagline)"[^>]*>([\s\S]*?)<\/p>/gi;

function codePoint(n) {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => codePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => codePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&'); // last, so "&amp;lt;" stays "&lt;"
}

function inlineText(html) {
  return decodeEntities(String(html)
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

// The tagline paragraph also renders the Copyright line on some pages.
const TAGLINE_TAIL_RE = /\s*Copyright\s*©[\s\S]*$/;
// A leading paragraph that is only a dateline ("New York", "London"): its own
// <p> on the 2016 template. Only before the first body paragraph and only
// without sentence punctuation, so a one-word verdict ("Brava.") is kept.
const DATELINE_RE = /^[A-Z][a-z]+(?: [A-Z][a-z]+){0,2}$/;

/**
 * @param {string} html rendered page HTML (page.content())
 * @returns {string|null} the review body, paragraphs joined by a blank line, or null
 */
function extractWsjBody(html) {
  const src = String(html || '');
  const m = /<article\b[\s\S]*<\/article>/i.exec(src);
  const scope = m ? m[0] : src;
  const out = [];
  let tagline = null;
  PARA_RE.lastIndex = 0;
  let p;
  while ((p = PARA_RE.exec(scope))) {
    const kind = p[1].toLowerCase();
    let inner = p[2];
    const box = inner.search(/<div\b/i);
    if (box >= 0) inner = inner.slice(0, box);
    let t = inlineText(inner);
    if (kind === 'tagline') { t = t.replace(TAGLINE_TAIL_RE, '').trim(); if (t) tagline = t; continue; }
    if (!t || (!out.length && DATELINE_RE.test(t))) continue;
    if (out.length && out[out.length - 1] === t) continue;
    out.push(t);
  }
  if (!out.length) return null;
  if (tagline) out.push(tagline);
  return out.join('\n\n');
}

/**
 * WSJ marks a page it served as a preview (no entitlement) with
 * window.__isSnippetView = true / "isSnippetView":true; a logged-in subscriber
 * page carries false (both seen on the 2026-12-01 pages). Pure.
 */
function isWsjSnippetView(html) {
  return /__isSnippetView\s*=\s*true|"isSnippetView"\s*:\s*true/.test(String(html || ''));
}

/** The page uses the paragraph-marked template at all (else the caller may fall back). Pure. */
function hasWsjParagraphMarkers(html) {
  return /<p\b[^>]*\bdata-type="paragraph"/i.test(String(html || ''));
}

// What the adapter waits for before reading the page (client-rendered body).
const WSJ_BODY_SELECTOR = 'article [data-type="paragraph"]';

module.exports = { extractWsjBody, isWsjSnippetView, hasWsjParagraphMarkers, WSJ_BODY_SELECTOR };
