'use strict';
/**
 * BRO-8827: Wayback CDX query plan. Pure helpers (the fetching stays in gap-url-find.js).
 * Probed 2026-12-06: with IA auth a prefix query takes ~40s; nytimes.com 403s every prefix query (anon and auth);
 * anon requests after a burst get connection-refused. So: every query is bounded (from/to/limit), the method budget
 * covers 3 slow queries, each query gets a fair share (one slow query cannot starve the rest), and a host whose prefix
 * query 403s is remembered for the run and answered by exact-URL lookups of candidates other methods produced.
 */
const AC = require('./archive-cdx'); // the one place that knows IA auth/refusals (every CDX caller requires it)
const PREFIX_QUERY_MS = 60000;
const PREFIX_QUERIES_PER_REVIEW = 3;
const MAIN_PREFIX_QUERIES = 3;
const PACING_ALLOWANCE_MS = 60000;
/** Method budget: 3 prefix queries x 60s + pacing. */
const WAYBACK_BUDGET_MS = PREFIX_QUERIES_PER_REVIEW * PREFIX_QUERY_MS + PACING_ALLOWANCE_MS;
const EXACT_LOOKUPS_PER_REVIEW = 6;

function isPrefixQuery(q) { return AC.isArchiveIndexUrl(q) && /[?&]matchType=prefix(?:&|$)/.test(String(q)); }
function queryTarget(q) { try { return new URL(q).searchParams.get('url') || ''; } catch { return ''; } }
/** Host of a CDX query's url= target ("www." dropped). */
function queryHost(q) { return queryTarget(q).replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].toLowerCase(); }

/** Ensure a prefix query carries from/to/limit (adds the review year window and limit=200 when missing). Pure. */
function boundPrefixQuery(q, { from, to, limit = 200 } = {}) {
  if (!isPrefixQuery(q)) return q;
  const u = new URL(q);
  if (!u.searchParams.get('from') && from) u.searchParams.set('from', String(from));
  if (!u.searchParams.get('to') && to) u.searchParams.set('to', String(to));
  if (!u.searchParams.get('limit')) u.searchParams.set('limit', String(limit));
  return u.toString();
}

/** Exact-URL CDX lookups for candidate urls other methods produced, on hosts whose prefix queries are refused. */
function exactLookupQueries(cands, refusedHosts, { max = EXACT_LOOKUPS_PER_REVIEW } = {}) {
  const out = []; const seen = new Set();
  for (const c of cands || []) {
    let u; try { u = new URL(c.url); } catch { continue; }
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (!refusedHosts || !refusedHosts.has(host)) continue;
    const key = host + u.pathname.replace(/\/$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host, url: c.url, q: 'https://web.archive.org/cdx/search/cdx?' + new URLSearchParams({ url: c.url, fl: 'original,timestamp,statuscode', filter: 'statuscode:[23].*', limit: '1' }).toString() });
    if (out.length >= max) break;
  }
  return out;
}

/** Fair share of what is left of a method's budget for the next query; unused time rolls to the later queries. */
function queryShareMs(remainingMs, queriesLeft) {
  return Math.max(0, Math.floor(remainingMs / Math.max(1, queriesLeft)));
}

module.exports = { MAIN_PREFIX_QUERIES, PREFIX_QUERIES_PER_REVIEW, PREFIX_QUERY_MS, WAYBACK_BUDGET_MS, EXACT_LOOKUPS_PER_REVIEW, isPrefixQuery, queryTarget, queryHost, boundPrefixQuery, exactLookupQueries, queryShareMs };
