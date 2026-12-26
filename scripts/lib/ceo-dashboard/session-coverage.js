'use strict';

// Private dashboard only. Count work rather than billing events. A cloud
// session can land many commits, and the provider's usage is cumulative.
const fs = require('node:fs');
const path = require('node:path');
const { parseLedger, summarizeCost } = require('../claude-session-cost');
const { addDays } = require('./dates');

const day = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
  && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const session = value => typeof value === 'string' && /^(?:https:\/\/claude\.ai\/code\/)?(session_[A-Za-z0-9]{8,64})$/.exec(value)?.[1];

function sessionCoverage(changes, prices, to, days = 7) {
  if (!day(to) || !Number.isInteger(days) || days < 1 || days > 366) throw new Error('Invalid usage window');
  const from = addDays(to, 1 - days);
  const revisions = new Map();
  const merged = new Map();
  const seen = new Set();
  let unlinked = 0;
  for (const line of changes.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.marker === 'audit-ran' && day(row.auditDay)) seen.add(addDays(row.auditDay, -1));
    if (row.source !== 'cloud') continue;
    if (!day(row.landedDay)) throw new Error('Invalid merge day');
    if (row.landedDay < from || row.landedDay > to) continue;
    const id = session(row.session) || null;
    if (typeof row.sha !== 'string' || !/^[\da-f]{40}$/.test(row.sha)) throw new Error('Invalid merge reference');
    if (revisions.has(row.sha)) {
      const prior = revisions.get(row.sha);
      if (prior.id !== id || prior.day !== row.landedDay) throw new Error('Conflicting merge record');
      continue;
    }
    revisions.set(row.sha, { id, day: row.landedDay });
    if (!id) { unlinked++; continue; }
    if (!merged.has(id) || merged.get(id) < row.landedDay) merged.set(id, row.landedDay);
  }
  const { rows, errors } = parseLedger(prices);
  if (errors.length || rows.some(r => !day(r.date) || !session(r.session))) throw new Error('Invalid cost history');
  const readings = rows.filter(r => merged.has(r.session) && r.date <= to);
  const latest = new Map();
  for (const r of readings) {
    if (!latest.has(r.session) || latest.get(r.session) < r.date) latest.set(r.session, r.date);
  }
  // The cost helper uses an inclusive end date and an exclusive start.
  const cost = summarizeCost(readings, { nowMs: Date.parse(to), days });
  const older = [...merged].filter(([id, d]) => latest.has(id) && latest.get(id) < d).length;
  return {
    from, to,
    daysWithAudit: [...seen].filter(d => d >= from && d <= to).length,
    changes: revisions.size, unlinked, sessions: merged.size,
    priced: cost.sessions, never: merged.size - latest.size, older,
    usd: cost.sessions ? cost.totalUsd : null,
  };
}

function readSessionCoverage(auditDir, to) {
  try {
    if (!fs.lstatSync(auditDir).isDirectory()) return { unavailable: true };
    const read = name => {
      const file = path.join(auditDir, name + '.jsonl');
      if (!fs.lstatSync(file).isFile()) throw new Error('Missing session ledger');
      return fs.readFileSync(file, 'utf8');
    };
    return sessionCoverage(read('landed-change-proof'), read('claude-session-cost'), to);
  } catch (error) {
    // Neither raw ledger text nor a parser error belongs in logs or emails.
    if (error.message === 'Conflicting merge record') return { unavailable: true, conflict: true };
    return { unavailable: true };
  }
}

module.exports = { sessionCoverage, readSessionCoverage };
