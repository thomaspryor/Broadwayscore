'use strict';

// The owner's own recent public Reddit posts, read through Bright Data's
// Reddit dataset (BRO-10135). The free archive draft-reddit-opening-posts.js
// used was blocked by Reddit in December 2026, and without it nobody can tell
// which drafts are already posted. The owner approved this for their own account
// only, through 2027-01-31: reddit.ownerReader in config/retired-sources.json
// holds the switch and the end date.
const { decodeHTML } = require('entities');
const { runDatasetJob } = require('./analyst-posts');
const { isOwnerReaderEnabled } = require('./reddit-status');

const OWNER = 'thomaspryor';
// Billed per record returned ($1.50 per 1,000). How often it runs is bounded by
// ownerReadDue in reddit-detection-alert.js.
const RECORD_LIMIT = 14; // about 2 cents, and five weeks of posts
const JOB_TIMEOUT_MS = 480_000; // the approved test read took 235 seconds
// Two of the first four live jobs came back empty within a minute, and an
// empty job costs nothing (no records), so ask again.
const EMPTY_TRIES = 3;
const CANARY_DAYS = 21;
const QUERY = `&type=discover_new&discover_by=author_url&limit_per_input=${RECORD_LIMIT}`;
const INPUT = [{ url: `https://www.reddit.com/user/${OWNER}/`, sort_by: 'New' }];

/** One dataset record in the archive's post shape, or null when it is not the owner's. */
function normalizeOwnerPost(record) {
  if (!record || record.error || typeof record.title !== 'string') return null;
  if (String(record.user_posted || '').toLowerCase() !== OWNER) return null;
  const at = /^https:\/\/www\.reddit\.com(\/r\/([^/]+)\/comments\/([a-z0-9]+)\/[^?#\s]*)/i.exec(record.url || '');
  const ms = Date.parse(record.date_posted);
  if (!at || !Number.isFinite(ms)) return null;
  const clean = (text) => decodeHTML(String(text || '')).split('\n').map((line) => line.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return {
    id: at[3],
    author: OWNER,
    title: clean(record.title),
    // The markdown keeps the link targets that posted detection looks for.
    selftext: clean(record.description_markdown || record.description),
    url: record.url,
    permalink: at[1],
    subreddit: at[2],
    created_utc: Math.floor(ms / 1000),
    score: Number(record.num_upvotes) || 0,
  };
}

/** Recent threads we know are up: a read reaching back that far must show at least one. */
function knownThreads(drafts, nowMs = Date.now()) {
  return Object.values(drafts || {})
    .filter((d) => d.status === 'posted' && nowMs - Date.parse(d.postedAt) < CANARY_DAYS * 86400_000)
    .map((d) => ({ id: /\/comments\/([a-z0-9]+)/i.exec(d.postedUrl || '')?.[1], at: Date.parse(d.postedAt) }))
    .filter((t) => t.id);
}

/** The owner's newest posts, or null when the read failed. Never throws. */
async function readOwnerPosts({ token = process.env.BRIGHTDATA_TOKEN, known = [], isEnabled = isOwnerReaderEnabled, runJob = runDatasetJob } = {}) {
  if (!token) return null;
  let records = [];
  try {
    for (let i = 0; i < EMPTY_TRIES && records.every((r) => r?.error) && isEnabled(); i++) records = await runJob(token, QUERY, INPUT, JOB_TIMEOUT_MS);
  } catch { return null; }
  const posts = records.map(normalizeOwnerPost).filter(Boolean);
  const oldest = Math.min(...posts.map((p) => p.created_utc * 1000));
  const expected = known.filter((t) => t.at >= oldest);
  if (!posts.length || (expected.length && !expected.some((t) => posts.some((p) => p.id === t.id)))) {
    console.warn('  owner posts: the read came back without any thread we know is up');
    return null;
  }
  return posts;
}

module.exports = { normalizeOwnerPost, knownThreads, readOwnerPosts };
