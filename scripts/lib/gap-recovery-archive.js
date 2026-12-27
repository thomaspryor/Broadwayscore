'use strict';
/**
 * gap-recovery-archive.js — keeps the published gap-recovery attempt ledger
 * (data/audit/gap-recovery-attempts.jsonl) under GitHub's 100 MiB per-file push
 * limit without dropping a row (BRO-10090; it was 66 MB on 2026-12-27).
 *
 * The ledger is STATE: retry caps, cooldowns and abandonment are derived from
 * every row a review ever had, so an oldest-first trim (spend-ledger-trim.js)
 * would make the engine redo paid work. Instead, when the active file passes
 * ACTIVE_MAX_BYTES its oldest rows move into write-once shard files in the
 * sibling directory archiveDirOf(ledger), and readers (gap-recovery-ledger
 * readRows) read shards + active file. Same rows in, same decisions out.
 *
 * Only the published copy is split. The Mac's working ledger
 * (~/.broadwayscore-state/gap-recovery/attempts.jsonl) is never pushed, stays
 * whole and has no shard directory; gap-recovery-publish.js subtracts the
 * archived rows when it merges that file back, or they would all return.
 *
 * To undo the split, append every shard to the active file BEFORE reverting
 * this code: readers from before it see only the active file.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ATTEMPTS_REL = 'data/audit/gap-recovery-attempts.jsonl';

// The active file is rewritten by every publish, so smaller is also cheaper in
// git. KEEP is well under MAX so an archive pass happens every few weeks, not
// every night. The busiest day so far (2026-11-25) wrote about 9 MB.
const ACTIVE_MAX_BYTES = 20 * 1000 * 1000;
const ACTIVE_KEEP_BYTES = 10 * 1000 * 1000;
const SHARD_MAX_BYTES = 30 * 1000 * 1000;

const lineBytes = (l) => Buffer.byteLength(l) + 1; // + newline
const splitLines = (t) => String(t || '').split('\n').filter((l) => l.trim());
const joinLines = (lines) => (lines.length ? lines.join('\n') + '\n' : '');

/** '<dir>/x.jsonl' -> '<dir>/x-archive' */
function archiveDirOf(ledgerPath) {
  return `${String(ledgerPath).replace(/\.jsonl$/, '')}-archive`;
}

function tsOf(line) {
  let ts = null;
  try { ts = JSON.parse(line).ts; } catch { /* not JSON: undated */ }
  const ms = Date.parse(ts || '');
  return Number.isFinite(ms) ? ms : null;
}

// 20261127T081530Z: no colons, which artifact uploads and some filesystems refuse.
const stamp = (ms) => (ms === null ? 'undated' : new Date(ms).toISOString().replace(/[-:]|\.\d+/g, ''));

const shortSha = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);

function makeShard(entries) {
  const text = joinLines(entries.map((e) => e.line));
  return { name: `${stamp(entries[0].ms)}-${stamp(entries[entries.length - 1].ms)}-${shortSha(text)}.jsonl`, text, rows: entries.length };
}

/**
 * Pure: which rows stay in the active file and which move to new shards.
 * Nothing moves until `lines` pass maxBytes; then the newest rows by ts up to
 * keepBytes stay (in file order) and everything older is sharded. Undated rows
 * sort oldest. Every input line ends up in exactly one place.
 * @param {string[]} lines active rows, exact duplicates already removed
 * @returns {{active:string[], shards:Array<{name:string,text:string,rows:number}>}}
 */
function splitForArchive(lines, { maxBytes = ACTIVE_MAX_BYTES, keepBytes = ACTIVE_KEEP_BYTES, shardBytes = SHARD_MAX_BYTES } = {}) {
  let total = 0;
  for (const l of lines) total += lineBytes(l);
  if (total <= maxBytes) return { active: lines, shards: [] };
  const sorted = lines.map((line, i) => ({ line, i, ms: tsOf(line), bytes: lineBytes(line) }))
    .map((e) => ({ ...e, key: e.ms === null ? -Infinity : e.ms }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.i - b.i));
  let start = sorted.length;
  let kept = 0;
  while (start > 0 && kept + sorted[start - 1].bytes <= keepBytes) kept += sorted[--start].bytes;
  const shards = [];
  let cur = [];
  let curBytes = 0;
  for (const e of sorted.slice(0, start)) {
    if (cur.length && curBytes + e.bytes > shardBytes) { shards.push(makeShard(cur)); cur = []; curBytes = 0; }
    cur.push(e);
    curBytes += e.bytes;
  }
  if (cur.length) shards.push(makeShard(cur));
  return { active: sorted.slice(start).sort((a, b) => a.i - b.i).map((e) => e.line), shards };
}

/** The shard's text, or a throw when it is not the content its name was made from (cut short, edited). */
function checkedShard(name, text) {
  if (!path.basename(name).endsWith(`-${shortSha(text)}.jsonl`)) throw new Error(`gap-recovery archive shard ${name} does not match its content hash`);
  return text;
}

/**
 * Text of every shard next to a ledger file on disk, [] when it has none. An
 * unreadable shard throws: a partial history reads as "never tried", which
 * spends money on finished reviews.
 */
function readShardTexts(ledgerPath) {
  const dir = archiveDirOf(ledgerPath);
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return names.filter((n) => n.endsWith('.jsonl')).sort().map((n) => checkedShard(n, fs.readFileSync(path.join(dir, n), 'utf8')));
}

module.exports = { ATTEMPTS_REL, ACTIVE_MAX_BYTES, ACTIVE_KEEP_BYTES, SHARD_MAX_BYTES, archiveDirOf, splitLines, joinLines, splitForArchive, checkedShard, readShardTexts };
