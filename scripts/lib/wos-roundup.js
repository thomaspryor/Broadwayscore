'use strict';

/**
 * WhatsOnStage "Review Round-up" posts (WP category 69, 2010 onward): parse the
 * critics each post lists and turn them into free candidate URLs for the West
 * End historical recovery (we-major-recovery.js `wos`, merged into its output).
 *
 * Why: 2010-13 West End historical shows averaged 3-4 reviews per show
 * (2016+: 12-20). The round-ups name 5-7 critics per press night with links,
 * and nothing read them (fetchWosReviews keeps only rated review posts).
 * Research: project file we-history-reviews/claude-agent-report.md.
 *
 * Two body layouts, both a <b> per critic:
 *   2011-14: <b>Critic<br/><a href=URL><i>Outlet</i></a><br/><font>★★★</font></b>
 *   2010:    <li><b>Critic in the <i><a href=URL>Outlet</a></i> <font>★★★</font></b> - "quote"
 * The quotes are never kept: only critic, outlet, link and star count.
 */

const cheerio = require('cheerio');
const { decodeHtmlEntities } = require('./text-cleaning');

const text = s => decodeHtmlEntities(String(s || '')).replace(/\s+/g, ' ').trim();

// Outlet name (as WOS printed it) -> we-major-recovery slot. Order matters: the Observer
// and Sunday papers share hosts with their dailies, so names are checked first.
const NAME_SLOTS = [
  [/\bobserver\b/i, 'observer'],
  [/\bsunday (?:times|telegraph|express)\b|\bmail on sunday\b|\bindependent on sunday\b/i, null],
  [/\bfinancial times\b|^ft$/i, 'ft'],
  [/\btelegraph\b/i, 'telegraph'],
  [/\bguardian\b/i, 'guardian'],
  [/\b(?:evening )?standard\b|\bthis ?is ?london\b/i, 'standard'],
  [/\bdaily mail\b|^mail$/i, 'daily-mail'],
  [/\bindependent\b/i, 'independent'],
  [/\btime ?out\b/i, 'timeout'],
  [/\bthe times\b|^times$/i, 'times'],
  [/\bthe stage\b|^stage$/i, 'stage'],
  [/\barts ?desk\b/i, 'artsdesk'],
];

/** The slot for a critic's outlet, or null (WhatsOnStage itself, regional papers, blogs). */
function roundupSlot(outletName, url) {
  const name = text(outletName);
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { host = ''; }
  // A generic "Times" label on a Sunday Times link is the Sunday paper, a different outlet.
  if (/(^|\.)thesundaytimes\.co\.uk$/.test(host)) return null;
  // The slot comes from the outlet name WOS printed, never from the link (CLAUDE.md section 3);
  // the link host only vetoes (here) or confirms (roundupUrlFitsSlot).
  for (const [re, slot] of NAME_SLOTS) if (re.test(name)) return slot;
  return null;
}

/**
 * Absolute http(s) link, upgraded to https, guardian.co.uk moved to theguardian.com
 * (the old host 403s) and feed tracking (?ito=) dropped. Relative WOS legacy links -> null.
 */
function normalizeRoundupUrl(href) {
  let u;
  try { u = new URL(String(href || '').trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  u.protocol = 'https:';
  if (/(^|\.)guardian\.co\.uk$/.test(u.hostname)) u.hostname = 'www.theguardian.com';
  for (const k of [...u.searchParams.keys()]) if (/^(?:ito|cmp|utm_\w+|CMP)$/.test(k)) u.searchParams.delete(k);
  return u.toString();
}

const starCount = s => (String(s).match(/★|&#9733;/g) || []).length;

const WORD_STARS = { one: 1, two: 2, three: 3, four: 4, five: 5 };

/** Critics a round-up body lists: [{critic, outlet, url|null, stars|null, slot|null}]. */
function parseRoundupEntries(bodyHtml) {
  const $ = cheerio.load(String(bodyHtml || ''));
  const out = [];
  const seen = new Set();
  $('b, strong').each((_, el) => {
    const b = $(el);
    if (b.parents('b, strong').length) return;
    // 2013+: <p><strong>Critic</strong><br/><strong><a>Outlet</a></strong><br/>★★</p>; the
    // header paragraph holds the link and stars. Earlier layouts keep them inside the bold.
    let block = b;
    const parent = b.parent();
    if (parent.is('p') && text(parent.text()).length < 200 && !(b.find('a[href]').length && starCount(b.html()))) block = parent;
    const node = block.get(0);
    if (seen.has(node)) return;
    seen.add(node);
    const inner = block.html() || '';
    const a = block.find('a[href]').first();
    const href = a.attr('href') || '';
    let stars = starCount(inner) || null;
    let critic = '';
    let outlet = '';
    if (/<br\s*\/?>/i.test(inner)) {
      const lines = inner.split(/<br\s*\/?>/i).map(l => text(cheerio.load(l).text())).filter(Boolean);
      critic = lines[0] || '';
      outlet = (a.length ? text(a.text()) : lines[1]) || '';
    } else {
      const flat = text(block.text()).replace(/[★☆]+/g, '').trim();
      const m = flat.match(/^(.+?)\s+(?:on|in|for|at)\s+(?:the\s+)?(.+)$/i);
      if (!m) return;
      critic = m[1];
      outlet = a.length ? text(a.text()) : m[2];
    }
    // "Times (three stars)": the star count written out, no link.
    const worded = outlet.match(/\((one|two|three|four|five) stars?\)/i);
    if (worded) { stars = stars || WORD_STARS[worded[1].toLowerCase()]; outlet = outlet.replace(worded[0], ''); }
    critic = critic.replace(/[★☆]+/g, '').trim();
    outlet = outlet.replace(/[★☆]+/g, '').replace(/^the\s+/i, '').trim();
    // A critic line is a person's name: 2-5 words, no sentence punctuation.
    if (!critic || !outlet || critic.split(' ').length > 5 || /[.?!"“”:;…]/.test(critic.replace(/\b[A-Z]\./g, ''))) return;
    const url = normalizeRoundupUrl(href);
    out.push({ critic, outlet, url, stars, slot: roundupSlot(outlet, url) });
  });
  return out;
}

/**
 * Show-title candidates for a round-up: the italic titles in the post title,
 * then the italic or legacy-listing link texts near the top of the body.
 * (2013+ headlines use <em>; some name the show in plain text, see roundupHeadline.)
 */
function roundupTitles(post) {
  const titles = [];
  const t = String(post?.title?.rendered || post?.title || '');
  for (const m of t.matchAll(/<(i|em)>([\s\S]*?)<\/\1>/gi)) titles.push(text(m[2].replace(/<[^>]+>/g, '')));
  const body = String(post?.acf?.body || post?.body || '').slice(0, 1500);
  for (const m of body.matchAll(/<a [^>]*href="\/legacy\/redirect\/L[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) titles.push(text(m[1].replace(/<[^>]+>/g, '')));
  return [...new Set(titles.filter(Boolean))];
}

/** The post headline as plain text (2013+ headlines may name the show without italics). */
function roundupHeadline(post) {
  return text(String(post?.title?.rendered || post?.title || '').replace(/<[^>]+>/g, ' '));
}

/**
 * True when a candidate link is on the slot's own site. m is the slot's MAJOR entry
 * (lib/we-major-recovery.js). Old hosts: thisislondon.co.uk was the Evening Standard's
 * site until 2011; Observer reviews live on the Guardian's host.
 */
function roundupUrlFitsSlot(url, slot, m) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return false; }
  if (slot === 'standard' && /(^|\.)thisislondon\.co\.uk$/.test(host)) return true;
  if (slot === 'observer' && /(^|\.)(?:theguardian\.com|observer\.co\.uk)$/.test(host)) return true;
  const hosts = (m && (m.hosts || [m.domain])) || [];
  return hosts.some(d => host === d || host.endsWith('.' + d));
}

module.exports = { parseRoundupEntries, roundupTitles, roundupHeadline, roundupUrlFitsSlot, roundupSlot, normalizeRoundupUrl };
