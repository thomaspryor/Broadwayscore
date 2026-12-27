'use strict';
/**
 * Pure logic for the social traffic check (BRO-9187): do our Buffer posts get
 * real views, and do they send visitors and sign-ups to the site?
 * Input is already-fetched Buffer posts and PostHog rows; no network here.
 * Posts carry ?utm_source=<network>&utm_medium=social&utm_campaign=<campaign>
 * (scripts/social-autopost/captions.js), which is the join key to PostHog.
 */

const VIEW_NAMES = ['views', 'impressions', 'reach', 'video_views', 'plays'];
const CLICK_NAMES = ['clicks', 'link_clicks'];
const REAL_VIEWS_MIN = 25; // fewer views than this is not a real audience

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** Buffer post.metrics [{name,value}] -> {views, clicks, likes, hasMetrics}. Views = the largest view-like metric. */
function parseBufferMetrics(post) {
  const list = Array.isArray(post && post.metrics) ? post.metrics : [];
  const by = {};
  for (const m of list) {
    if (!m || !m.name) continue;
    const k = String(m.name).toLowerCase().replace(/[\s-]+/g, '_');
    by[k] = (by[k] || 0) + num(m.value);
  }
  const pick = (names) => Math.max(0, ...names.map((n) => by[n] || 0));
  return { views: pick(VIEW_NAMES), clicks: pick(CLICK_NAMES), likes: by.likes || by.reactions || 0, hasMetrics: list.some((m) => m && VIEW_NAMES.includes(String(m.name).toLowerCase().replace(/[\s-]+/g, '_'))) };
}

/** First site URL with a utm_source in a post's text -> {host, path, source, campaign} or null. */
function extractUtm(text) {
  const m = String(text || '').match(/https?:\/\/[^\s)]+/g);
  if (!m) return null;
  for (const raw of m) {
    let u;
    try { u = new URL(raw.replace(/[^A-Za-z0-9_\-/=%~]+$/, '')); } catch { continue; }
    const source = u.searchParams.get('utm_source');
    if (!source || !/(^|\.)(broadwayscorecard\.com|westendscorecard\.com)$/.test(u.hostname)) continue;
    return { host: u.host, path: u.pathname, source: source.toLowerCase(), campaign: (u.searchParams.get('utm_campaign') || '').toLowerCase() };
  }
  return null;
}

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b), h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};

/** Per network: posts, how many carry metrics, view/click totals, median views, posts with real views. */
function aggregateByNetwork(posts) {
  const out = {};
  for (const p of posts || []) {
    if (p.status && p.status !== 'sent') continue;
    const net = String(p.channelService || (p.channel && p.channel.service) || (extractUtm(p.text) || {}).source || 'unknown').toLowerCase();
    const m = parseBufferMetrics(p);
    const a = out[net] || (out[net] = { posts: 0, withMetrics: 0, views: 0, clicks: 0, realViewPosts: 0, _views: [] });
    a.posts++;
    if (m.hasMetrics) a.withMetrics++;
    a.views += m.views;
    a.clicks += m.clicks;
    if (m.views >= REAL_VIEWS_MIN) a.realViewPosts++;
    if (m.hasMetrics) a._views.push(m.views);
  }
  for (const a of Object.values(out)) { a.medianViews = median(a._views); delete a._views; }
  return out;
}

/**
 * Link posts to PostHog rows ({source, campaign, sessions, signups}) by utm source+campaign.
 * Returns per-network {posts, linkedPosts, sessions, signups}; each source+campaign row is
 * counted once (several posts share a campaign, so never sum the same row twice).
 */
function linkTraffic(posts, phRows) {
  const rows = new Map();
  for (const r of phRows || []) rows.set(`${String(r.source).toLowerCase()}|${String(r.campaign || '').toLowerCase()}`, r);
  const seen = new Set();
  const out = {};
  for (const p of posts || []) {
    const utm = extractUtm(p.text);
    if (!utm) continue;
    const a = out[utm.source] || (out[utm.source] = { posts: 0, sessions: 0, signups: 0, linkedPosts: 0 });
    a.posts++;
    const key = `${utm.source}|${utm.campaign}`;
    const row = rows.get(key);
    if (row) {
      a.linkedPosts++;
      if (!seen.has(key)) { seen.add(key); a.sessions += num(row.sessions); a.signups += num(row.signups); }
    }
  }
  return out;
}

/** One verdict per network: real views? real traffic? */
function verdicts(byNetwork, traffic) {
  const nets = new Set([...Object.keys(byNetwork || {}), ...Object.keys(traffic || {})]);
  const out = {};
  for (const n of nets) {
    const b = (byNetwork || {})[n] || { posts: 0, withMetrics: 0, views: 0, medianViews: 0, realViewPosts: 0 };
    const t = (traffic || {})[n] || { sessions: 0, signups: 0 };
    const realViews = b.posts > 0 && b.withMetrics > 0 && b.realViewPosts / b.posts >= 0.5;
    const driveTraffic = t.sessions > 0;
    let label = 'no data';
    if (b.posts && !b.withMetrics) label = 'views unknown (Buffer returned no metrics)';
    else if (realViews && driveTraffic) label = 'real views and site traffic';
    else if (realViews) label = 'views but no tracked site traffic';
    else if (driveTraffic) label = 'low views but some site traffic';
    else if (b.posts) label = 'neither real views nor site traffic';
    out[n] = { realViews, driveTraffic, label };
  }
  return out;
}

module.exports = { parseBufferMetrics, extractUtm, aggregateByNetwork, linkTraffic, verdicts, REAL_VIEWS_MIN };
