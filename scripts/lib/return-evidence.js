'use strict';

// Research only. Never writes data, chooses a public designation or replaces
// reported-return.js. Each pct is cumulative, including principal. Cash,
// a reported recoupment milestone and a credit-inclusive return need different
// treatment. A tip can inform an estimate but cannot become a reported result.
const { dateBounds } = require('./commercial-return-snapshot');
const { slugFromUrl, citedSlugs } = require('./broadway-journal');

const text = value => typeof value === 'string' && value.trim().length > 0 && value.trim() === value;
const day = value => text(value) && value.length === 10 && dateBounds(value);
const positiveOrZero = n => Number.isFinite(n) && n >= 0;
const stableId = id => text(id) && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(id);
const reportedCash = row => row.basis === 'cash' && ['reported', 'above'].includes(row.type);

function publicCitation(value) {
  if (!text(value) || value.length > 2048 || !/^https:\/\/[^/]+\//.test(value)
      || /[\s\\?#@]/.test(value)) return false;
  try {
    const u = new URL(value);
    if (u.username || u.password || u.port || !/\.[a-z][a-z0-9-]+$/.test(u.hostname)
        || /\.(?:localhost|local|internal)$/.test(u.hostname)
        || !u.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
        || !/[^/]/.test(u.pathname)) return false;
    if (/(^|\.)broadwayjournal\.com$/.test(u.hostname)) {
      const slug = slugFromUrl(value);
      return !!slug && slug !== 'p';
    }
    // Format only. No request here can verify an article or its contents.
    return true;
  } catch { return false; }
}

function matchesReturnProduction(expected, show) {
  // The same play can open twice in one year in the same city.
  return !!(text(expected?.id) && text(expected.category) && day(expected.openingDate)
    && show?.id === expected.id && show.category === expected.category && show.openingDate === expected.openingDate);
}

function validate(row) {
  const publication = day(row?.published);
  const span = row?.period === null ? null : text(row?.period) && dateBounds(row.period);
  if (!publication || (row.period !== null && (!span || span.start > publication.start))) {
    throw new Error('Invalid publication or reporting period');
  }
  if (![row.id, row.production, row.vehicle, row.investors, row.source].every(text)
    || !['cash', 'capital', 'including-credit'].includes(row.basis)
    || !['reported', 'estimate', 'recouped', 'above', 'context'].includes(row.type)
    || !['producer', 'press', 'filing', 'analyst', 'tip'].includes(row.attribution)
    || (['analyst', 'tip'].includes(row.attribution) && !['estimate', 'context'].includes(row.type))) {
    throw new Error('Missing scope or unsupported evidence type');
  }
  const range = Array.isArray(row.pct) && row.pct.length === 2 && positiveOrZero(row.pct[0]);
  const open = row.type === 'above' || row.type === 'recouped';
  if (row.type === 'context' ? row.pct !== null : !range || (open
    ? row.pct[1] !== null || (row.type === 'recouped' && row.pct[0] !== 100)
    : !Number.isFinite(row.pct[1]) || row.pct[1] < row.pct[0])) {
    throw new Error('Expected cumulative percentages or an explicit lower bound');
  }
  // A report dated halfway through a month cannot establish anything later.
  return span && { start: span.start, end: Math.min(span.end, publication.end) };
}

const lowerExceeds = (a, b) => b.pct[1] !== null && (a.pct[0] > b.pct[1]
  || (a.type === 'above' && a.pct[0] === b.pct[1]));

function summarize(items) {
  const { vehicle, investors, basis, denominator } = items[0].row;
  // Pairwise contradictions should be inexpensive even for a broken export.
  if (items.length > 512) throw new Error('Split large series for review');
  items.sort((a, b) => (a.end ?? Infinity) - (b.end ?? Infinity)
    || a.row.published.localeCompare(b.row.published) || a.row.id.localeCompare(b.row.id));
  const history = items.map(item => item.row);
  const reports = items.filter(item => item.end != null && !['context', 'estimate'].includes(item.row.type));
  const conflicts = [];
  // A lower cumulative payment needs investigation (scope, error, clawback).
  // Do not silently replace an earlier payment, or suppress unrelated series.
  for (const [i, earlier] of reports.entries()) {
    for (const later of reports.slice(i + 1)) {
      const same = earlier.start === later.start && earlier.end === later.end;
      if ((same || earlier.end < later.start) && lowerExceeds(earlier.row, later.row)
        || same && lowerExceeds(later.row, earlier.row)) {
        conflicts.push([earlier.row.id, later.row.id]);
      }
    }
  }
  const lastStart = reports.reduce((v, r) => Math.max(v, r.start), -Infinity);
  const possible = reports.filter(r => r.end >= lastStart);
  const strongest = reports.reduce((best, { row }) => {
    // Prefer the later report when its lower bound is equally informative.
    // "More than 50%" carries more information than "at least 50%".
    if (!best || row.pct[0] > best.pct[0] ||
        (row.pct[0] === best.pct[0] && (best.type !== 'above' || row.type === 'above'))) return row;
    return best;
  }, null);
  return {
    vehicle, investors, basis, denominator, history, conflicts,
    ambiguous: possible.length > 1 ? possible.map(x => x.row.id) : [],
    latest: !conflicts.length && possible.length === 1 ? possible[0].row : null,
    strongestMinimum: conflicts.length ? null : strongest,
    estimates: history.filter(r => r.type === 'estimate'),
    context: history.filter(r => r.type === 'context'),
    undated: history.filter(r => r.period === null),
  };
}

// knownOn asks what was public at the time. through asks how far into the
// production to look, potentially with the benefit of later publications.
// No date means no placement on a historical timeline, even after closing.
function returnEvidenceAt(rows, { production, knownOn, through = knownOn }) {
  if (!text(production) || !day(knownOn) || !day(through) || through > knownOn) {
    throw new Error('Supply a production and calendar cutoffs with through <= knownOn');
  }
  const end = day(through).end;
  const seen = new Set();
  const groups = new Map();
  for (const row of rows) {
    if (row?.production !== production) continue;
    if (!day(row.published)) throw new Error('Invalid publication date');
    if (row.published > knownOn) continue;
    const period = validate(row);
    if (period ? period.end > end : through < knownOn) continue;
    if (seen.has(row.id)) throw new Error('Duplicate evidence ID');
    seen.add(row.id);
    const key = JSON.stringify([row.vehicle, row.investors, row.basis, row.denominator]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ row, ...period });
  }
  return Array.from(groups.keys()).sort().map(key => summarize(groups.get(key)));
}

// A discrepancy is a lead for research. Never mutate a return, add two
// cumulative percentages or infer how much arrived after the last report.
function compareMinimum(entry, minimum, through) {
  if (!minimum || !day(entry?.modelLastRun) || entry.modelLastRun < minimum.published
      || entry.modelLastRun > through) return null;
  const values = entry.modelInvestorMultiple;
  if (!Array.isArray(values) || values.length !== 3
      || !values.every((v, i) => positiveOrZero(v) && Number.isFinite(v * 100) && (!i || values[i - 1] <= v))) return null;
  const [low, middlePct, high] = values.map(v => Number((v * 100).toFixed(6)));
  const short = v => minimum.type === 'above' ? minimum.pct[0] >= v : minimum.pct[0] > v;
  // An earlier report is a floor, never a lifetime ceiling. A result at or
  // above it says nothing about unreported payments since that date.
  const status = short(high) ? 'range-below-report' : short(middlePct) ? 'middle-below-report'
    : short(low) ? 'low-below-report' : 'no-shortfall';
  const trial = {
    asOf: entry.modelLastRun,
    middlePct,
    gapToMinimum: Number(Math.max(0, minimum.pct[0] - middlePct).toFixed(6)),
    aboveHigh: short(high),
  };
  return { status, trial };
}

// The caller supplies a privately held list of checked claims. A Journal
// article can cover several productions. Check links per production without
// revisiting any URL or treating the presence of a link as proof of payment.
function reviewReturns({ ledger, shows, commercial, knownOn, through = knownOn }) {
  if (ledger?.schemaVersion !== 1 || !Array.isArray(ledger.productions) || !ledger.productions.length
      || ledger.productions.length > 1000 || !Array.isArray(ledger.observations) || ledger.observations.length > 5000
      || !Array.isArray(shows) || !commercial || typeof commercial !== 'object' || Array.isArray(commercial)) {
    throw new Error('Expected a ledger, show catalog and commercial records');
  }
  const catalog = new Map();
  for (const ref of ledger.productions) {
    if (!stableId(ref?.id) || !stableId(ref.slug)) throw new Error('Invalid production key');
    // merge-model-recoupment can resolve a commercial key through either
    // field. A different production owning the other alias is ambiguous.
    const keys = new Set([ref.id, ref.slug]);
    const matches = shows.filter(s => keys.has(s?.id) || keys.has(s?.slug));
    if (matches.length !== 1 || !matchesReturnProduction(ref, matches[0]) || ref.category !== 'broadway'
        || ref.slug !== matches[0].slug || catalog.has(ref.id)
        || !Object.hasOwn(commercial, ref.slug) || !commercial[ref.slug]
        || typeof commercial[ref.slug] !== 'object' || Array.isArray(commercial[ref.slug])) {
      throw new Error('Verify production identity and commercial entry');
    }
    const entry = commercial[ref.slug];
    const identity = { id: ref.id, showId: ref.id, slug: ref.slug, category: ref.category, openingDate: ref.openingDate };
    if (Object.entries(identity).some(([key, v]) => Object.hasOwn(entry, key) && entry[key] !== v)) {
      throw new Error('Contradictory commercial identity');
    }
    catalog.set(ref.id, ref);
  }
  const ids = new Set();
  for (const r of ledger.observations) {
    const ref = catalog.get(r?.production);
    const span = validate(r);
    if (!ref || (r.slug != null && r.slug !== ref.slug) || !stableId(r.id)
        || ids.has(r.id) || (r.type === 'recouped' && r.basis !== 'capital')
        || !['paid-capital', 'budget', 'unknown'].includes(r.denominator)
        || !['original', 'tour', 'licensing', 'rights proposal'].includes(r.vehicle)
        || !['all', 'one example', 'subset', 'unknown'].includes(r.investors)
        || (r.attribution !== 'tip' && !publicCitation(r.source))
        || (reportedCash(r) && r.vehicle === 'original' && span && span.end < day(ref.openingDate).start)) {
      throw new Error('Verify the evidence identity, scope and source');
    }
    ids.add(r.id);
  }
  const globalLinks = citedSlugs(JSON.stringify(commercial));
  const results = [];
  for (const { id, slug } of catalog.values()) {
    const groups = returnEvidenceAt(ledger.observations, { production: id, knownOn, through });
    const entry = commercial[slug];
    const ownLinks = citedSlugs(JSON.stringify(entry));
    const cash = groups.find(g => g.vehicle === 'original' && g.investors === 'all'
      && g.basis === 'cash' && g.denominator === 'paid-capital');
    const hold = cash?.conflicts.length ? 'conflict' : cash?.ambiguous.length ? 'overlap' : null;
    const minimum = hold ? null : cash?.strongestMinimum;
    const journal = [];
    let privateLeads = 0;
    for (const row of groups.flatMap(g => g.history)) {
      if (row.attribution === 'tip') { privateLeads++; continue; }
      const article = slugFromUrl(row.source);
      if (article) journal.push({ id: row.id, status: ownLinks.has(article) ? 'linked'
        : globalLinks.has(article) ? 'other-show-only' : 'unlinked' });
    }
    // Only checked IDs and the comparison are returned. No raw source,
    // confidence commentary, private tips, investor notes or ledger exports.
    const comparison = compareMinimum(entry, minimum, through);
    const undatedCash = (cash?.undated || []).filter(reportedCash).map(r => r.id);
    const status = hold || comparison?.status || (minimum ? 'no-dated-model'
      : undatedCash.length ? 'undated' : 'no-comparable-report');
    results.push({
      production: id, status, hold, journal, privateLeads,
      latestCashId: cash?.latest?.id || null,
      undatedCash,
      minimum: minimum ? { id: minimum.id, pct: minimum.pct[0], exclusive: minimum.type === 'above' } : null,
      report: minimum ? { period: minimum.period, published: minimum.published, pct: minimum.pct,
        attribution: minimum.attribution } : null,
      trial: comparison?.trial || null,
    });
  }
  return { schemaVersion: 1, knownOn, through, results };
}

module.exports = { matchesReturnProduction, returnEvidenceAt, reviewReturns };
