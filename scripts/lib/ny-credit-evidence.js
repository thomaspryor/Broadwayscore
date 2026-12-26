'use strict';

// BRO-9973. Private diagnostic only. A certificate issued to a production is
// not a cash payment. Nothing here feeds a calculator or the return ledger.
const { createHash } = require('node:crypto');
const { dateBounds } = require('./commercial-return-snapshot');
const { RECEIVED, TAX_CREDIT_MAX } = require('./ny-tax-credit');

// https://nysfocus.com/2026/03/19/new-york-broadway-tax-credit-flops/
// https://flo.uri.sh/visualisation/28143271/embed
// Keep the archive and production crosswalk outside Git. A new or amended
// source needs a separately reviewed edition, digest and verification day.
// The later of issuance, publication and verification limits historical use.
const FOCUS = Object.freeze({
  source: 'ny-focus-28143271', published: '2026-03-19', verified: '2026-12-26',
  archiveSha256: 'e44005c9d4391ccd7ee49b89623c43d28d556378a25117f15f4fd412bdb1a5c9',
  rowsSha256: 'ecd74d98c815091990ce2063f27983749860cd87f72e692772f8c13ef1d1f6c4',
});

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const day = s => typeof s === 'string' && s.length === 10 && dateBounds(s);
const key = s => typeof s === 'string' && /^[a-z0-9-]+$/.test(s);
const fields = ['row', 'id', 'slug', 'opening', 'closing', 'runDays', 'issued', 'certificateUSD'];
const dollars = x => Number.isFinite(x) && x >= 0 && x <= TAX_CREDIT_MAX;
function check(ok) {
  if (!ok) throw new Error('Invalid certificate, edition or snapshot');
}

function validate(r, published, snapshot) {
  check(r && Object.keys(r).length === fields.length && fields.every(k => Object.hasOwn(r, k)));
  // Original row positions, starting at one. Hold multiple engagements
  // and the single award covering two productions. Never apportion it.
  check(Number.isInteger(r.row) && r.row >= 1 && r.row <= 150 && ![48, 122].includes(r.row));
  check(key(r.id) && key(r.slug) && Number.isInteger(r.certificateUSD) && r.certificateUSD > 0 && dollars(r.certificateUSD));
  // dateBounds round-trips every UTC component. Use the same validated
  // midnight timestamps for elapsed days, including leap years.
  const open = day(r.opening), close = day(r.closing);
  check(open && close && day(r.issued) && r.opening <= r.issued && r.issued <= published);
  check(r.opening <= r.closing && r.closing <= snapshot);
  // One production was still playing at publication. Its actual closing
  // date is part of the reviewed identity, distinct from the source text.
  check(r.runDays === null ? r.closing >= published : r.runDays === (close.start - open.start) / 86400000);
}

function compare(r, entry, snapshot) {
  const modelDay = entry?.modelLastRun ?? null;
  check(modelDay === null || (day(modelDay) && modelDay <= snapshot));
  const x = entry?.modelTaxCreditCounted, excluded = entry?.modelTaxCreditExcluded;
  check((x == null || dollars(x)) && (excluded == null || dollars(excluded)));
  const out = { row: r.row, slug: r.slug, issued: r.issued, certificateUSD: r.certificateUSD, modelDay,
    status: 'unknown', countedCents: null, differenceCents: null };
  if (Object.hasOwn(RECEIVED, r.slug)) return { ...out, status: 'prior-report' };
  if (!modelDay || modelDay < r.closing || entry.modelMethod !== 'weekly-model' || x == null || excluded > 0) return out;
  // Round the non-negative decimal amount to cents once, including 100.005.
  const [mantissa, exponent = '0'] = String(x).split('e');
  const countedCents = Math.round(Number(mantissa + 'e' + (Number(exponent) + 2)));
  const differenceCents = r.certificateUSD * 100 - countedCents;
  return { ...out, status: differenceCents ? 'different' : 'same', countedCents, differenceCents };
}

/**
 * Compare the reviewed edition to one exact pair of raw catalog and
 * commercial files. Do not mix snapshots or substitute later estimates.
 * Results describe input differences only. They contain no investor amount,
 * payment status, minimum, calculated return or recoupment decision.
 */
function compareIssues({ ledger, knownOn, shows, commercial, edition = FOCUS }) {
  check(ledger?.version === 1 && ledger.source === edition.source && ledger.archiveSha256 === edition.archiveSha256);
  const header = ['version', 'source', 'published', 'verified', 'archiveSha256', 'rowsSha256',
    'snapshot', 'showsSha256', 'commercialSha256', 'records'];
  check(Object.keys(ledger).length === header.length && header.every(k => Object.hasOwn(ledger, k)));
  check(ledger.rowsSha256 === edition.rowsSha256);
  const { records, snapshot, published, verified } = ledger;
  check(day(knownOn) && day(snapshot) && day(published) && day(verified));
  check(published === edition.published && verified === edition.verified && published <= verified);
  check(verified <= knownOn && snapshot <= knownOn);
  check(digest(shows) === ledger.showsSha256 && digest(commercial) === ledger.commercialSha256);
  check(Array.isArray(records) && records.length && records.length <= 150);
  const ordered = [...records].sort((a, b) => a.row - b.row);
  const ids = new Set(), positions = new Set();
  for (const r of ordered) {
    validate(r, published, snapshot);
    check(!ids.has(r.id) && !ids.has(r.slug) && !positions.has(r.row));
    ids.add(r.id);
    ids.add(r.slug);
    positions.add(r.row);
  }
  // The archive digest identifies the source. Pin the *association* between
  // a verified source row and the precise engagement separately as well.
  check(digest(JSON.stringify(ordered.map(r => fields.map(k => r[k])))) === edition.rowsSha256);
  const decode = bytes => JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)).shows;
  const catalog = decode(shows), entries = decode(commercial);
  check(Array.isArray(catalog) && entries && typeof entries === 'object' && !Array.isArray(entries));
  const results = ordered.map(r => {
    const matches = catalog.filter(s => s.id === r.id || s.slug === r.slug || s.slug === r.id || s.id === r.slug);
    const s = matches[0];
    // Intentionally NOT isBroadwayCategory. Its fallback accepts a missing
    // category. A credit match requires explicit evidence for both fields.
    check(matches.length === 1 && s.id === r.id && s.slug === r.slug && s.category === 'broadway' && s.market === 'broadway');
    check(s.status === 'closed' && s.openingDate === r.opening && s.closingDate === r.closing);
    check(r.id === r.slug || !Object.hasOwn(entries, r.id));
    const entry = Object.hasOwn(entries, r.slug) ? entries[r.slug] : null;
    if (entry != null) {
      check(typeof entry === 'object' && !Array.isArray(entry));
      const identity = { id: s.id, showId: s.id, slug: s.slug, category: s.category,
        market: s.market, openingDate: s.openingDate, closingDate: s.closingDate };
      for (const [k, v] of Object.entries(identity)) check(!Object.hasOwn(entry, k) || entry[k] === v);
    }
    return compare(r, entry, snapshot);
  });
  const rank = r => r.differenceCents === null ? -1 : Math.abs(r.differenceCents);
  results.sort((a, b) => rank(b) - rank(a) || a.row - b.row);
  return { source: ledger.source, knownOn, snapshot, results };
}

module.exports = { compareIssues, FOCUS };
