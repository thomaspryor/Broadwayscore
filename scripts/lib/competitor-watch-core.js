'use strict';
/**
 * competitor-watch-core.js (BRO-9009): pure helpers for scripts/competitor-watch.js.
 *
 * A competitor page changes every day because shows open and close. What the owner
 * wants to hear about is the product around them: navigation, features, how scores
 * are labelled, calls to action, apps, memberships, pricing. So we reduce each page
 * to its "structure" (title, meta description, nav/header/footer links, headings,
 * buttons, short score/pricing/feature phrases), drop anything that names a show we
 * track, and diff the two structures.
 */
const cheerio = require('cheerio');

const MAX_ITEM_LEN = 140;
const PRODUCT_WORDS = /\b(score|rating|rated|critic|audience|member|membership|premium|subscribe|subscription|app|download|pricing|price|\$\d|free trial|sign up|log ?in|newsletter|ai\b|personali[sz]ed|recommend|lottery|rush|discount|tickets?)\b/i;

function norm(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function key(s) {
  return norm(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9$% ]+/g, '').trim();
}

/** Strip the Wayback Machine toolbar/rewrites if the HTML came from web.archive.org. */
function stripWayback(html) {
  return String(html || '')
    .replace(/<!-- BEGIN WAYBACK TOOLBAR INSERT -->[\s\S]*?<!-- END WAYBACK TOOLBAR INSERT -->/g, '')
    .replace(/https?:\/\/web\.archive\.org\/web\/\d+(?:[a-z_]+)?\//g, '');
}

/** Reduce a page to the product-level items we diff, by section. */
function extractStructure(html) {
  const $ = cheerio.load(stripWayback(html));
  $('script,style,noscript,svg,iframe').remove();
  const out = { title: [], meta: [], nav: [], headings: [], buttons: [], phrases: [] };
  const push = (bucket, t) => {
    const v = norm(t);
    if (v && v.length >= 2 && v.length <= MAX_ITEM_LEN) out[bucket].push(v);
  };
  push('title', $('title').first().text());
  push('meta', $('meta[name="description"]').attr('content'));
  push('meta', $('meta[property="og:description"]').attr('content'));
  $('nav a, header a, footer a, [role="navigation"] a').each((_, el) => push('nav', $(el).text()));
  $('h1,h2,h3').each((_, el) => push('headings', $(el).text()));
  $('button, a.btn, a.button, [class*="cta"] a, input[type="submit"]').each((_, el) => push('buttons', $(el).text() || $(el).attr('value')));
  $('p, li, span, div').each((_, el) => {
    if ($(el).children().length > 2) return;
    const t = norm($(el).text());
    if (t.length >= 8 && t.length <= MAX_ITEM_LEN && PRODUCT_WORDS.test(t)) push('phrases', t);
  });
  for (const k of Object.keys(out)) out[k] = [...new Set(out[k])];
  return out;
}

/** Build a matcher that says whether an item is about a specific show (daily churn). */
// A show title counts as churn only when the item IS about the show: the title fills most of
// the item. A substring match would drop "Chicago tickets" or a "Company membership" page.
function buildChurnFilter(showTitles) {
  const titles = new Set((showTitles || []).map(key).filter((t) => t.length >= 3));
  return (item) => {
    const k = key(item);
    if (!k) return false;
    if (titles.has(k)) return true;
    const words = k.split(' ');
    for (let i = 0; i < words.length; i++) {
      for (let j = words.length; j > i; j--) {
        const sub = words.slice(i, j).join(' ');
        if (titles.has(sub) && sub.length >= k.length * 0.5) return true;
      }
    }
    return false;
  };
}

/** A page that rendered as a challenge, JS shell or empty page has almost no structure. */
function looksBroken(s) {
  return !s || !(s.title || []).length || ((s.nav || []).length + (s.headings || []).length) < 5;
}

/** Diff two structures, section by section, after dropping churn. */
function diffStructures(before, after, isChurn = () => false) {
  const changes = {};
  let total = 0;
  for (const section of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    // Only list sections are compared; scalar fields (fetchedVia) are run metadata.
    if (!Array.isArray(before?.[section]) && !Array.isArray(after?.[section])) continue;
    const b = new Map((before?.[section] || []).filter((x) => !isChurn(x)).map((x) => [key(x), x]));
    const a = new Map((after?.[section] || []).filter((x) => !isChurn(x)).map((x) => [key(x), x]));
    const added = [...a.keys()].filter((k) => !b.has(k)).map((k) => a.get(k));
    const removed = [...b.keys()].filter((k) => !a.has(k)).map((k) => b.get(k));
    if (added.length || removed.length) {
      changes[section] = { added, removed };
      total += added.length + removed.length;
    }
  }
  return { changes, total };
}

module.exports = { extractStructure, buildChurnFilter, diffStructures, looksBroken, stripWayback, norm, key };
