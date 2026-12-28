/**
 * One paged WordPress REST request, with a way in when the site blocks us.
 *
 * scrape-wp-theater-blogs.js and scrape-nysr-reviews.js each carried a copy of
 * a plain https request and nothing else. Front Row Center answers GitHub's
 * servers with a captcha page (HTTP 202) and Theater Life times out, so the
 * weekly job failed on every run while both sites were up (BRO-9840, BRO-9781).
 *
 * Order: free direct request, then the shared fetchJSON() chain (Scrapingdog,
 * Bright Data). Once an endpoint has refused the direct request, later pages
 * of the same run skip it: Theater Life costs a full timeout each time. A closed
 * /users list says nothing about /posts, so each endpoint is remembered apart, and a
 * passing server error (5xx) is not remembered at all.
 *
 * The paid chain returns the body only, so there is no x-wp-totalpages header.
 * A full page then means "there may be another"; a short one is the last. The
 * number of paid pages is capped, because posts come newest first and a weekly
 * run needs only the recent ones.
 */

const https = require('https');

const MAX_FALLBACK_PAGES = 6;
const blockedEndpoints = new Set();

function directRequest(url, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'BroadwayScorecard/1.0 (review aggregator)',
        'Accept': 'application/json',
      },
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

/** Direct response → page, or a throw that sends the caller to the fallback. */
function parseDirect({ status, headers, body }) {
  if (status === 400 && body.includes('rest_post_invalid_page_number')) {
    return { data: [], totalPages: 0, totalPosts: 0 };
  }
  if (status !== 200) throw new Error(`HTTP ${status}: ${body.slice(0, 200)}`);
  let data;
  try { data = JSON.parse(body); } catch (e) { throw new Error(`JSON parse error: ${e.message}`); }
  if (!Array.isArray(data)) throw new Error('response is not a list');
  return {
    data,
    totalPages: parseInt(headers['x-wp-totalpages'] || '1', 10),
    totalPosts: parseInt(headers['x-wp-total'] || '0', 10),
  };
}

/**
 * @param {string} url  a wp-json/wp/v2 list url with per_page (and page)
 * @returns {Promise<{data: object[], totalPages: number, totalPosts: number, via: 'direct'|'fallback'}>}
 */
async function fetchWpList(url, {
  direct = directRequest,
  fallback = (u) => require('./scraper').fetchJSON(u, { skipDirect: true }),
  maxFallbackPages = MAX_FALLBACK_PAGES,
  blocked = blockedEndpoints,
  log = console.log,
} = {}) {
  const u = new URL(url);
  const endpoint = u.hostname + u.pathname;
  let directError = 'blocked earlier in this run';
  if (!blocked.has(endpoint)) {
    try {
      return { ...parseDirect(await direct(url)), via: 'direct' };
    } catch (err) {
      directError = err.message;
      if (!/^HTTP 5\d\d/.test(directError)) blocked.add(endpoint);
      log(`    Direct request to ${u.hostname} failed (${directError.slice(0, 80)}); using the paid route`);
    }
  }

  const page = parseInt(u.searchParams.get('page') || '1', 10);
  const pastTheEnd = { data: [], totalPages: page - 1, totalPosts: 0, via: 'fallback' };
  let data;
  try {
    data = await fallback(url);
  } catch (err) {
    if (/rest_post_invalid_page_number/.test(err.message)) return pastTheEnd;
    throw new Error(`direct: ${directError.slice(0, 120)}; fallback: ${err.message}`);
  }
  if (data && data.code === 'rest_post_invalid_page_number') return pastTheEnd;
  if (!Array.isArray(data)) throw new Error(`direct: ${directError.slice(0, 120)}; fallback: response is not a list`);

  const perPage = parseInt(u.searchParams.get('per_page') || '10', 10);
  const full = data.length >= perPage;
  if (full && page >= maxFallbackPages) {
    log(`    Stopping at page ${page}: older pages are not fetched over the paid route`);
  }
  return {
    data,
    totalPages: full && page < maxFallbackPages ? page + 1 : page,
    totalPosts: 0,
    via: 'fallback',
  };
}

module.exports = { fetchWpList, parseDirect, MAX_FALLBACK_PAGES };
