'use strict';

// BRO-9518. Read-only member-star analysis, invoked by account-metrics --user-ratings.
// Reviews also contain unrated diary entries and repeat viewings. Keep the latter,
// exclude the former, and never infer a closed production from a missing show ID.
const { classifyAccount } = require('./account-metrics');
const DAY = 86400000;
const REVIEWS_QUERY = '/rest/v1/reviews?select=id,user_id,show_id,rating,created_at&rating=gt.0&order=id';

function classifyShow(show) {
  if (!show || !show.status) return 'unknown';
  if (show.status === 'open' || show.status === 'previews') return 'open';
  if (show.status === 'closed') return 'closed';
  return 'other';
}

function checkOwners(ownerEmails) {
  if (!Array.isArray(ownerEmails) || !ownerEmails.some((e) => typeof e === 'string' && e.includes('@'))) {
    throw new Error('User-rating analysis requires OWNER_EMAIL or a private OWNER_EMAILS_FILE exclusion list');
  }
}

function accountKind(user, ownerEmails) {
  const kind = classifyAccount(user.email, ownerEmails);
  if (kind === 'owner') return kind;
  if (String(user.email || '').trim().toLowerCase().endsWith('@broadwayscorecard.com')) return 'internal';
  return kind;
}

function summarize(rows, now) {
  const raters = new Set();
  const shows = new Set();
  const pairs = new Set();
  const starDistribution = {};
  let sum = 0, last7Days = 0, last30Days = 0;
  for (const r of rows) {
    raters.add(r.user_id);
    shows.add(r.show_id);
    pairs.add(JSON.stringify([r.user_id, r.show_id]));
    sum += r.rating;
    starDistribution[r.rating] = (starDistribution[r.rating] || 0) + 1;
    const age = now - Date.parse(r.created_at);
    if (age >= 0 && age <= 7 * DAY) last7Days++;
    if (age >= 0 && age <= 30 * DAY) last30Days++;
  }
  return {
    ratings: rows.length, raters: raters.size, shows: shows.size,
    averageStars: rows.length ? Math.round(sum / rows.length * 100) / 100 : null,
    starDistribution, last7Days, last30Days,
    uniqueUserShowPairs: pairs.size, repeatViewingRatings: rows.length - pairs.size,
  };
}

function uniqueRows(rows, seen, label) {
  if (!Array.isArray(rows)) throw new Error(`${label} response must be an array`);
  for (const r of rows) {
    if (!r || typeof r.id !== 'string' || !r.id) throw new Error(`${label} row has no ID`);
    if (seen.has(r.id)) throw new Error(`Duplicate ${label} ID; refusing an incomplete or repeated page`);
    seen.add(r.id);
  }
}

/** Only aggregate counts and show IDs leave this function, never account IDs or emails. */
function analyzeUserRatings({ reviews, users, shows, diaryShows = [], ownerEmails, now = Date.now() }) {
  checkOwners(ownerEmails);
  if (!Number.isFinite(now)) throw new Error('Analysis time must be a timestamp');
  uniqueRows(reviews, new Set(), 'review');
  uniqueRows(users, new Set(), 'account');
  const kinds = new Map(users.map((u) => [u.id, accountKind(u, ownerEmails)]));
  // Core catalog takes precedence over an older diary-only copy.
  const catalog = new Map([...diaryShows, ...shows].map((s) => [s.id, s]));
  const excludedRatings = { owner: 0, internal: 0, test: 0, 'ci-test': 0, unknownAccount: 0 };
  const groups = { open: [], closed: [], other: [], unknown: [] };
  const markets = new Map();
  const perShow = new Map();
  const included = [];
  let unratedRows = 0, invalidRatingRows = 0;
  for (const row of reviews) {
    if (row.rating == null || row.rating === 0 || row.rating === '0') { unratedRows++; continue; }
    const rating = typeof row.rating === 'number' || typeof row.rating === 'string' ? Number(row.rating) : NaN;
    if (!Number.isFinite(rating) || rating < 0.5 || rating > 5) { invalidRatingRows++; continue; }
    if (typeof row.user_id !== 'string' || typeof row.show_id !== 'string' || !row.show_id) {
      throw new Error('Review row lacks its account or show ID');
    }
    const kind = kinds.get(row.user_id) || 'unknownAccount';
    if (kind !== 'person') { excludedRatings[kind]++; continue; }
    const r = { ...row, rating };
    const show = catalog.get(r.show_id);
    const status = classifyShow(show);
    const market = show?.category || 'unknown';
    included.push(r);
    groups[status].push(r);
    if (!markets.has(market)) markets.set(market, []);
    markets.get(market).push(r);
    if (!perShow.has(r.show_id)) perShow.set(r.show_id, []);
    perShow.get(r.show_id).push(r);
  }
  return {
    asOf: new Date(now).toISOString(), fetchedRows: reviews.length,
    excludedRatings, unratedRows, invalidRatingRows,
    total: summarize(included, now),
    byStatus: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, summarize(v, now)])),
    byMarket: Object.fromEntries([...markets].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, summarize(v, now)])),
    perShow: [...perShow].sort(([a], [b]) => a.localeCompare(b)).map(([showId, rows]) => ({
      showId, status: classifyShow(catalog.get(showId)),
      market: catalog.get(showId)?.category || 'unknown', ...summarize(rows, now),
    })),
  };
}

/** `get` is the existing Supabase GET transport. No writes or RPCs are used. */
async function collectUserRatings({ get, shows, diaryShows = [], ownerEmails, now = Date.now() }) {
  checkOwners(ownerEmails);
  const users = [], reviews = [], userIds = new Set(), reviewIds = new Set();
  for (let page = 1; ; page++) {
    if (page > 1000) throw new Error('Account page cap reached; refusing partial analysis');
    const response = await get(`/auth/v1/admin/users?page=${page}&per_page=200`);
    const batch = Array.isArray(response) ? response : response?.users;
    if (!Array.isArray(batch)) throw new Error('Users response must be an array');
    uniqueRows(batch, userIds, 'account');
    if (!batch.length) break;
    // Discard auth metadata, identities and other fields we do not need.
    users.push(...batch.map(({ id, email }) => ({ id, email })));
  }
  for (let page = 0, from = 0; ; page++) {
    if (page >= 2000) throw new Error('Review page cap reached; refusing partial analysis');
    const batch = await get(REVIEWS_QUERY, { range: `${from}-${from + 999}` });
    if (!Array.isArray(batch)) throw new Error('Reviews response must be an array');
    uniqueRows(batch, reviewIds, 'review');
    if (!batch.length) break;
    reviews.push(...batch);
    // Supabase may cap a page below 1000. Advance by actual rows, to an empty page.
    from += batch.length;
  }
  return analyzeUserRatings({ reviews, users, shows, diaryShows, ownerEmails, now });
}

module.exports = { analyzeUserRatings, collectUserRatings, classifyShow };
