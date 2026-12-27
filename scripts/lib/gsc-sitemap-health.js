'use strict';

// GSC reports submissions and downloads. The public list in robots.txt defines which
// shards we expect. Neither the presence of a row nor a download proves indexing.
const { DEFAULT_SITE, parseSitemapLines } = require('./sitemap-urls');
const ROOT = DEFAULT_SITE + '/sitemap.xml';
const SHARD = /^https:\/\/broadwayscorecard\.com\/sitemap\/(0|[1-9][0-9]*)\.xml$/;

function readSitemaps(data) {
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (object(data) && Object.keys(data).length === 0) return []; // absent repeated field
  if (!object(data) || Object.hasOwn(data, 'error') || !Array.isArray(data.sitemap) || !data.sitemap.every(object)) {
    throw new Error('Invalid Search Console sitemap response');
  }
  return data.sitemap;
}

function inventory(text) {
  if (text === null) return { reason: 'unavailable' };
  if (typeof text !== 'string' || text.includes('<') || text.includes('\0')) return { reason: 'invalid_body' };
  const lines = text.split(/\r\n?|\n/).filter(line => /^\s*sitemap\b/i.test(line));
  if (!lines.length || !lines.every(line => /^[ \t]*sitemap:[ \t]*\S+[ \t]*(?:#.*)?$/i.test(line))) return { reason: 'invalid_directives' };
  const urls = parseSitemapLines(text);
  if (urls.length !== lines.length || !urls.every(url => SHARD.test(url))) return { reason: 'noncanonical' };
  const actual = new Set(urls);
  if (actual.size !== urls.length) return { reason: 'duplicate' };
  // Compare exact sets in any order, then return ascending numerical order.
  const expected = urls.map((_, n) => DEFAULT_SITE + '/sitemap/' + n + '.xml');
  return expected.every(url => actual.has(url)) ? { urls: expected } : { reason: 'gap' };
}

async function loadRobots(site, property) {
  // This report covers only the production domain. Never invent a denominator
  // for a different property or send a request to a configurable URL.
  if (site !== DEFAULT_SITE || property !== 'sc-domain:broadwayscorecard.com') return null;
  try {
    // Deliberately separate from Google auth and the more permissive discovery fetcher.
    const res = await fetch(DEFAULT_SITE + '/robots.txt', {
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (res.status !== 200 || !/^text\/plain(?:;|$)/i.test(res.headers.get('content-type') || '')) return null;
    return await res.text();
  } catch {
    return null;
  }
}

// Preserve valid int64 strings exactly, including values above MAX_SAFE_INTEGER.
function counter(v) {
  if (Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^(?:0|[1-9]\d{0,18})$/.test(v) && BigInt(v) <= 9223372036854775807n) return v;
  return null;
}

// RFC3339 instants, 0–9 fractional digits. Reject rollover dates before Date.parse.
// Compare at nanosecond precision so a resubmission in the same millisecond counts.
function instant(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4}-\d\d-\d\d)T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(v);
  if (!m) return null;
  const date = new Date(m[1] + 'T00:00:00Z');
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== m[1]) return null;
  const ms = Date.parse(m[1] + 'T' + m[2] + m[4].toUpperCase());
  return Number.isFinite(ms) ? BigInt(ms) * 1000000n + BigInt((m[3] || '').padEnd(9, '0')) : null;
}

function evidence(matches, now) {
  if (!matches.length) return 'missing_record';
  if (matches.length > 1) return 'duplicate_record';
  const [sm] = matches;
  if (sm.isPending === true) return 'pending';
  if (sm.isPending !== undefined && sm.isPending !== false) return 'invalid_record';
  if (sm.lastSubmitted == null && sm.lastDownloaded != null) return 'no_submission';
  if (sm.lastDownloaded == null) return 'no_download';
  const read = instant(sm.lastDownloaded);
  if (read === null || read > now) return 'invalid_date';
  const sent = instant(sm.lastSubmitted);
  if (sent === null || sent > now) return 'invalid_date';
  return read < sent ? 'older_download' : 'downloaded';
}

function sitemapReport(rows, robotsText, nowMs = Date.now()) {
  readSitemaps({ sitemap: rows });
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError('Invalid clock');
  const { urls, reason } = inventory(robotsText);
  const now = BigInt(nowMs) * 1000000n; // no clock tolerance, future means unconfirmed
  const byUrl = new Map((urls || []).map(url => [url, []]));
  const sitemaps = rows.map(sm => {
    byUrl.get(sm.path)?.push(sm); // match raw exact URLs, never group redacted values
    return {
      path: typeof sm.path === 'string' && (sm.path === ROOT || SHARD.test(sm.path)) ? sm.path : null,
      errors: counter(sm.errors),
      warnings: counter(sm.warnings),
      lastSubmitted: instant(sm.lastSubmitted) === null ? null : sm.lastSubmitted,
      lastDownloaded: instant(sm.lastDownloaded) === null ? null : sm.lastDownloaded,
      ...(sm.isPending === undefined ? {} : { isPending: typeof sm.isPending === 'boolean' ? sm.isPending : null }),
    };
  });
  const shards = (urls || []).map((url, id) => ({ id, state: evidence(byUrl.get(url), now) }));
  const positive = count => count !== null && BigInt(count) > 0n;
  const downloadEvidence = {
    inventory: urls ? 'verified' : 'unverified',
    incomplete: !urls || shards.some(s => s.state !== 'downloaded'),
    reason: reason || null,
    expected: urls ? urls.length : null,
    downloaded: urls ? shards.filter(s => s.state === 'downloaded').length : null,
    pending: urls ? shards.filter(s => s.state === 'pending').length : null,
    unlisted: urls ? rows.filter(sm => !byUrl.has(sm.path)).length : null,
    errorRecords: sitemaps.filter(s => positive(s.errors)).length,
    warningRecords: sitemaps.filter(s => positive(s.warnings)).length,
    unknownCounters: sitemaps.filter(s => s.errors === null || s.warnings === null).length,
    shards,
  };
  return {
    staleOrphanSitemap: sitemaps.some(s => s.path === ROOT && positive(s.errors)),
    count: sitemaps.length, sitemaps, downloadEvidence,
  };
}

function describeDownloads(d) {
  const counts = '. GSC records with errors: ' + d.errorRecords + ', warnings: ' + d.warningRecords +
    ', missing or invalid counts: ' + d.unknownCounters + '.';
  if (d.inventory !== 'verified') return 'inventory unverified (' + d.reason + '), coverage unknown' + counts;
  const unknown = d.shards.filter(s => s.state !== 'downloaded' && s.state !== 'pending').length;
  return d.downloaded + '/' + d.expected + ' downloads confirmed since submission, ' +
    d.pending + ' pending, ' + unknown + ' unconfirmed, ' + d.unlisted + ' unlisted records' + counts;
}

module.exports = { readSitemaps, loadRobots, sitemapReport, describeDownloads };
