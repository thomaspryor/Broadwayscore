/**
 * social-followers.js: follower counts for the weekly social email (BRO-9741).
 *
 * Buffer's API has no follower counts, so this reads the numbers each network
 * shows on its public profile page: Bluesky through its public API, Instagram,
 * TikTok and YouTube from the profile page (free direct fetch through
 * fetchPage, no paid tier). Threads, Facebook and X show no count without a
 * sign-in, so they stay unknown. Every read fails soft: a network that does not
 * answer is simply missing that week, never a zero.
 */
const ACCOUNTS = {
  bluesky: 'bwayscorecard.bsky.social',
  instagram: 'https://www.instagram.com/bwayscorecard/',
  tiktok: 'https://www.tiktok.com/@bwayscorecard',
  youtube: 'https://www.youtube.com/channel/UCv91yA78bauwZaJ6L9wR-IQ/about',
};

/** "1,234" / "1.2K" / "3M" → number, or null. */
function parseCount(s) {
  if (s == null) return null;
  const m = String(s).trim().replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*([KkMm])?$/);
  if (!m) return null;
  const mult = { k: 1e3, m: 1e6 }[(m[2] || '').toLowerCase()] || 1;
  return Math.round(Number(m[1]) * mult);
}

/** Pure parsers: page HTML → follower count or null. */
const PARSERS = {
  // <meta content="378 Followers, 12 Following, 52 Posts - ..."
  instagram: (html) => { const m = html.match(/content="([\d.,]+[KkMm]?) Followers/); return m ? parseCount(m[1]) : null; },
  // "followerCount":24 in the page's embedded state; the first one is the profile's own.
  tiktok: (html) => { const m = html.match(/"followerCount":(\d+)/); return m ? Number(m[1]) : null; },
  // "2 subscribers" / "1.2K subscribers" in the channel header.
  youtube: (html) => { const m = html.match(/([\d.,]+[KkMm]?) subscribers?\b/); return m ? parseCount(m[1]) : null; },
};

async function readBluesky(handle) {
  const r = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(handle)}`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`Bluesky ${r.status}`);
  const d = await r.json();
  return Number.isFinite(d.followersCount) ? d.followersCount : null;
}

/** {network: count} for the networks that answered. Never throws. */
async function fetchFollowers({ log = console.log, retryMs = 8000 } = {}) {
  const out = {};
  try { const n = await readBluesky(ACCOUNTS.bluesky); if (n != null) out.bluesky = n; } catch (e) { log(`::warning::followers: bluesky unreadable (${e.message})`); }
  const { fetchPage } = require('./scraper');
  for (const net of ['instagram', 'tiktok', 'youtube']) {
    // Instagram answers 429 now and then; one retry after a pause usually gets it.
    for (let attempt = 0; attempt < 2 && out[net] == null; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, retryMs));
      try {
        const { content } = await fetchPage(ACCOUNTS[net], { directOnly: true, skipVerify: true });
        const n = PARSERS[net](content || '');
        if (n != null) out[net] = n; else if (attempt) log(`::warning::followers: no count on the ${net} page`);
      } catch (e) { if (attempt) log(`::warning::followers: ${net} unreadable (${e.message})`); }
    }
  }
  return out;
}

module.exports = { fetchFollowers, PARSERS, parseCount, ACCOUNTS };
