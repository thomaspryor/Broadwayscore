'use strict';

// BRO-10010: manual recovery of a missing first preview week. There is
// no earlier row to bracket this gap. Never run a general history repair here.
const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { isBroadway, sameWork, productionForWeek } = require('./grosses-run-window');
const { findTheater } = require('./broadway-theaters');
const {
  validatePlaybillGrosses, toHistoryEntry, isPlausibleRow, weekTotalMismatch, findHistoryKey,
} = require('./parse-playbill-grosses');

const DAY = 86400000;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const sunday = value => date(value) && new Date(value).getUTCDay() === 0;
const record = obj => !!obj && typeof obj === 'object' && !Array.isArray(obj);

function parsePreviewRequest(args) {
  if (!args.some(arg => arg.startsWith('--preview'))) return null;
  const week = args[0].match(/^--preview-week=(.+)$/)?.[1];
  const digest = args[1]?.match(/^--preview-digest=([0-9a-f]{64})$/)?.[1];
  if (!sunday(week) || args.length > 2 || (args.length === 2 && !digest)) {
    throw new Error('Use --preview-week=YYYY-MM-DD (Sunday) alone or with --preview-digest=<64 lowercase hex digits>');
  }
  return { week, digest: digest ?? null };
}

// Work backwards one week from the first known sale. A complete following
// week identifies the productions, but is never used to estimate any amounts.
function previewCandidates(history, shows, week, nowMs = Date.now()) {
  const weeks = history?.weeks;
  if (!sunday(week) || !record(weeks) || !record(history._meta)) return [];
  const nextMs = Date.parse(week) + 7 * DAY;
  if (nextMs + DAY > nowMs) return [];
  const next = new Date(nextMs).toISOString().slice(0, 10);
  const { weekTotals = {} } = history._meta;
  const parked = history._unplacedRows ?? {};
  if (!record(weekTotals) || !record(parked) || Object.hasOwn(weekTotals, week)) return [];
  const keys = [...new Set([...Object.keys(weeks), ...Object.keys(weekTotals), ...Object.keys(parked)])];
  for (const d of [week, next]) {
    if (!record(weeks[d]) || !Object.keys(weeks[d]).length ||
        (Object.hasOwn(parked, d) && (!record(parked[d]) || Object.keys(parked[d]).length)) ||
        findHistoryKey(keys.filter(k => k !== d), d)) return [];
  }

  const catalog = new Map();
  for (const show of shows) {
    for (const key of new Set([show?.id, show?.slug])) {
      if (key) catalog.set(key, catalog.has(key) ? null : show);
    }
  }
  const stored = Object.keys(weeks[week]);
  if (stored.some(key => catalog.get(key)?.slug !== key)) return [];
  const earlier = Object.keys(weeks).filter(d => d < next);
  const missing = [];
  for (const [slug, row] of Object.entries(weeks[next])) {
    if (Object.hasOwn(weeks[week], slug)) continue;
    const show = catalog.get(slug);
    if (!show || show.slug !== slug || !show.title || !isBroadway(show) ||
        (show.id && (catalog.get(show.id) !== show ||
          (show.id !== slug && Object.hasOwn(weeks[next], show.id)))) ||
        !Number.isFinite(row?.gross) || row.gross <= 0) continue;
    const { previewsStartDate: start, openingDate: open, closingDate: close } = show;
    if (!date(start) || !date(open) || start > week || open <= week ||
        nextMs - Date.parse(start) >= 35 * DAY ||
        (close && (!date(close) || close < open))) continue;
    if (earlier.some(d => !record(weeks[d]) || Object.hasOwn(weeks[d], slug) ||
          (show.id && Object.hasOwn(weeks[d], show.id))) ||
        stored.some(key => sameWork(show, catalog.get(key))) ||
        productionForWeek(show, week, shows, nowMs) !== show ||
        productionForWeek(show, next, shows, nowMs) !== show) continue;
    missing.push(slug);
  }
  return missing.sort();
}

/**
 * Return a proposal only. Reconcile the complete source against the old
 * rows plus the proposed rows, never replacing stored figures or metadata.
 */
function stageLeadingPreviews(history, shows, week, parsed, matchSlug, nowMs = Date.now()) {
  const missing = previewCandidates(history, shows, week, nowMs);
  if (!missing.length) throw new Error('No eligible preview starts for this week');
  const problems = validatePlaybillGrosses(parsed, { expectedWeek: week });
  if (problems.length) throw new Error('Invalid or inconsistent Playbill week');
  const stored = history.weeks[week];
  const expected = new Set([...Object.keys(stored), ...missing]);
  if (!(Number.isFinite(parsed.weekTotalGross) && parsed.weekTotalGross > 0) ||
      parsed.rows.length !== expected.size) throw new Error('Missing total or unexpected row count');
  const bySlug = new Map(shows.filter(s => s?.slug).map(s => [s.slug, s]));
  const additions = {};
  const positive = n => Number.isSafeInteger(n) && n > 0;
  for (const row of parsed.rows) {
    const slug = matchSlug(row.show, week);
    const show = bySlug.get(slug);
    if (!show || !expected.delete(slug) || Object.hasOwn(Object.prototype, slug) ||
        productionForWeek(show, week, shows, nowMs) !== show) {
      throw new Error('Duplicate, ambiguous or unexpected production');
    }
    if (!positive(row.gross) || !positive(row.attendance) || !positive(row.performances)) {
      throw new Error('Missing or invalid actuals');
    }
    if (Object.hasOwn(stored, slug)) {
      const old = stored[slug];
      if (!Number.isFinite(old?.gross) || Math.abs(old.gross - row.gross) > 1 ||
          old.attendance !== row.attendance || old.performances !== row.performances) {
        throw new Error('Published row conflicts with stored figures');
      }
      continue;
    }
    const venue = findTheater(show.venue)?.key;
    if (!venue || venue !== findTheater(row.theater)?.key || !sameWork(show, { title: row.show }) ||
        row.perfs !== 0 || row.previews !== row.performances || !isPlausibleRow(row) ||
        !positive(row.seatsInTheatre) || row.seatsInTheatre * row.performances !== row.seatsOffered ||
        !positive(row.seatsOffered) || !Number.isFinite(row.atp) || !Number.isFinite(row.capacityPct) ||
        Math.abs(row.gross / row.attendance - row.atp) > 0.011 ||
        Math.abs(row.attendance * 100 / row.seatsOffered - row.capacityPct) >= 0.05) {
      throw new Error('Unconfirmed preview, venue or ticket figures');
    }
    additions[slug] = toHistoryEntry(row);
  }
  const union = Object.values({ ...stored, ...additions });
  if (expected.size || union.length !== parsed.rows.length ||
      weekTotalMismatch({ ...parsed, rows: union })) throw new Error('Proposed week does not reconcile');
  return additions;
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// Operators can compute the same fingerprint offline from independent
// figures. Any change to the original history invalidates the proposal.
function previewDigest(before, week, additions) {
  const rows = Object.keys(additions).sort().map(slug => {
    const r = additions[slug];
    return [slug, r.gross, r.capacity, r.atp, r.attendance, r.seatsOffered, r.performances];
  });
  return sha(JSON.stringify(['preview-v1', week, sha(before), rows]));
}

function savePreviews(file, before, additions, { week, digest }) {
  if (!digest || !Object.keys(additions).length || digest !== previewDigest(before, week, additions)) {
    throw new Error('Missing or stale preview digest');
  }
  const history = JSON.parse(before);
  if (!sunday(week) || !record(history?.weeks) || !record(history.weeks[week]) ||
      !Object.keys(history.weeks[week]).length) {
    throw new Error('Expected a nonempty existing history week');
  }
  for (const [slug, row] of Object.entries(additions)) {
    if (slug in history.weeks[week]) throw new Error('Refusing to replace an existing row');
    history.weeks[week][slug] = row;
  }
  const output = Buffer.from(JSON.stringify(history, null, 2) + '\n');
  const restored = JSON.parse(output);
  for (const [slug, row] of Object.entries(additions)) {
    if (!isDeepStrictEqual(restored.weeks[week][slug], row)) throw new Error('Invalid preview row');
    delete restored.weeks[week][slug];
  }
  if (!isDeepStrictEqual(restored, JSON.parse(before))) throw new Error('Unexpected history change');

  const tmp = file + '.preview-' + randomUUID();
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error('Expected a regular history file');
  const fd = fs.openSync(tmp, 'wx', stat.mode & 0o777);
  try {
    try {
      fs.writeFileSync(fd, output);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!fs.readFileSync(file).equals(before)) throw new Error('History changed during preview review');
    fs.renameSync(tmp, file);
    if (process.platform === 'linux') {
      const dir = fs.openSync(require('node:path').dirname(file), 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
    if (!fs.readFileSync(file).equals(output)) throw new Error('History failed readback');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

module.exports = { parsePreviewRequest, previewCandidates, stageLeadingPreviews, previewDigest, savePreviews };
