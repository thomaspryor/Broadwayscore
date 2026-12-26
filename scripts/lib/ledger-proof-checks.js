'use strict';

// BRO-9897: acceptance checks read tracked evidence only. Collection stays with the existing writers.
const fs = require('node:fs');
const path = require('node:path');
const { signalRollup } = require('./session-retro.js');
const ROOT = path.resolve(__dirname, '../..');
const PROVEN = new Set(['proven', 'deployed', 'waiting']); // Same verdicts as the audit's --expect-proven.

function readRows(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(line => line.trim()).map((line, i) => {
    let row;
    try { row = JSON.parse(line); } catch { throw new Error(`Invalid ledger JSON at row ${i + 1}`); }
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`Invalid ledger row ${i + 1}`);
    return row;
  });
}

function options(args, allowed) {
  const out = {};
  for (const arg of args) {
    const match = /^--([a-z-]+)=(.+)$/.exec(arg);
    if (!match || !allowed.includes(match[1]) || Object.hasOwn(out, match[1])) throw new Error(`Invalid argument: ${arg}`);
    out[match[1]] = match[2];
  }
  return out;
}

function landedProof(rows, sha) {
  const requested = String(sha || '').split(',');
  if (requested.some(s => !/^[0-9a-f]{7,40}$/.test(s))) throw new Error('--sha requires comma-separated commit SHAs (7 to 40 hex characters)');
  const latest = new Map();
  for (const row of rows) {
    if (row.marker || typeof row.sha !== 'string') continue;
    const previous = latest.get(row.sha);
    // A late append from an older audit must not undo newer evidence. Last row wins within a day.
    if (!previous || String(row.auditDay || '') >= String(previous.auditDay || '')) latest.set(row.sha, row);
  }
  return [...new Set(requested)].map(prefix => {
    const matches = [...latest.values()].filter(row => row.sha.startsWith(prefix));
    const verdict = matches.length === 1 ? matches[0].verdict : matches.length ? 'ambiguous' : 'missing';
    return { sha: prefix, verdict, ok: PROVEN.has(verdict) };
  });
}

function sessionSignal(rows, hex, days = 7, now = Date.now()) {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(hex)) throw new Error('--signal-hex requires a UTF-8 signal encoded as hex');
  const signal = Buffer.from(hex, 'hex').toString('utf8');
  if (!signal.trim() || Buffer.from(signal, 'utf8').toString('hex') !== hex) throw new Error('--signal-hex is not a valid UTF-8 signal');
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new Error('--days must be an integer from 1 to 366');
  const summary = signalRollup(rows, days, now);
  if (summary.rows.length < 2 || summary.rows.some(row => !Array.isArray(row.signals))) {
    throw new Error('Need at least two recent sessions with measured signals in the tracked ledger');
  }
  const count = summary.count.get(signal) || 0;
  return { signal, count, sessions: summary.rows.length, days, ok: count < 2 };
}

function landedMain(args = process.argv.slice(2), { read = readRows, log = console.log } = {}) {
  try {
    const opt = options(args, ['sha']);
    const results = landedProof(read(path.join(ROOT, 'data/audit/landed-change-proof.jsonl')), opt.sha);
    for (const result of results) log(`${result.ok ? 'PASS' : 'FAIL'} ${result.sha}: ${result.verdict}`);
    return results.every(result => result.ok) ? 0 : 1;
  } catch (error) { log(`UNKNOWN: ${error.message}`); return 2; }
}

function retroMain(args = process.argv.slice(2), { read = readRows, log = console.log, now = Date.now() } = {}) {
  try {
    const opt = options(args, ['signal-hex', 'days']);
    const result = sessionSignal(read(path.join(ROOT, 'data/audit/session-retro.jsonl')), opt['signal-hex'], opt.days === undefined ? 7 : Number(opt.days), now);
    log(`${result.ok ? 'PASS' : 'FAIL'} ${result.signal}: ${result.count} of ${result.sessions} sessions in the last ${result.days} days (must be fewer than 2)`);
    return result.ok ? 0 : 1;
  } catch (error) { log(`UNKNOWN: ${error.message}`); return 2; }
}

module.exports = { readRows, landedProof, sessionSignal, landedMain, retroMain };
