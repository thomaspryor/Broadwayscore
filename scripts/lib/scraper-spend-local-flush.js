#!/usr/bin/env node
'use strict';
/**
 * scraper-spend-local-flush.js — publish the Mac checkout's scraper-spend
 * ledger rows to origin/main (BRO-8511).
 *
 * Why: provider-telemetry.js appends one row per paid provider call to
 * data/audit/scraper-spend-ledger.jsonl in whatever checkout the script runs
 * from. Mac launchd jobs (gap-recovery-nightly, gap-url-find sweeps, the
 * outlet poller...) run in the shared ~/Broadwayscore checkout, where
 * sync-audit-checkout.sh only union-restores the dirty ledger across
 * fast-forwards and pushes it only after a diverged recovery. In steady state
 * nothing committed those rows, local trim dropped them after ~2 days, and the
 * daily attribution check (check-provider-spend.js) saw billed credits with no
 * ledger rows: 2026-12-11..13 the Mac spent ~88K ScrapingBee credits
 * (gap-recovery-driver.js, Wayback/CC proxy lane) and the committed rollup
 * held 0 of them, so "ledger explains only 0%" cards kept being filed
 * (BRO-8131/8132/8425/9184/9252).
 *
 * What: every checkout-sync tick (sync-audit-checkout.sh, EXIT trap) this
 * publishes the working-tree ledger's LOCAL ADDITIONS (lines the checkout's
 * HEAD copy does not have, so a row CI deliberately removed or trimmed is
 * never resurrected; same HEAD-relative delta sync-audit-checkout.sh's union
 * recovery uses) from the retained window (since 00:00Z two days back, the
 * window trimLedgerLines always keeps on origin) that origin's ledger lacks,
 * as one plumbing commit on top of origin/main
 * (gap-recovery-publish.publishComputed: no working-tree mutation, retried on
 * a moved tip). Append-only, not re-sorted or trimmed here: a rewrite of the
 * whole file would make concurrent merge=union CI appends keep duplicate
 * blocks (second opinion 2026-12-20). One exception (BRO-10088): when the
 * result would pass the ledger's byte cap it is trimmed like every other
 * write, and rows too old to survive that are not published. Idempotent by exact-line set difference,
 * so a rerun or a crash after push never doubles a row.
 *
 * Limit: a Mac offline for more than ~2 days loses rows older than the window.
 *
 * CLI: node scripts/lib/scraper-spend-local-flush.js flush [--repo=DIR] [--dry-run]
 */

const fs = require('fs');
const path = require('path');

const { MAX_LEDGER_BYTES } = require('./spend-ledger-trim');

const LEDGER_REL = 'data/audit/scraper-spend-ledger.jsonl';

/** 00:00Z two days before `now`: the start of the window every ledger trim keeps. */
function windowStart(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 2)).toISOString();
}

/** Pure: the local ledger lines (whole, JSON, ts inside the window) as text. */
function recentLocalText(localText, now = new Date()) {
  const from = windowStart(now);
  let t = String(localText || '');
  if (t && !t.endsWith('\n')) t = t.slice(0, t.lastIndexOf('\n') + 1); // torn mid-append line
  const keep = [];
  for (const l of t.split('\n')) {
    if (!l.trim()) continue;
    let r;
    try { r = JSON.parse(l); } catch { continue; }
    if (r && typeof r.ts === 'string' && r.ts >= from) keep.push(l);
  }
  return keep.length ? keep.join('\n') + '\n' : '';
}

/** Pure: lines of `localText` that `headText` does not contain (the checkout's own appends). */
function localAdditions(localText, headText) {
  const head = new Set(String(headText || '').split('\n'));
  let t = String(localText || '');
  if (t && !t.endsWith('\n')) t = t.slice(0, t.lastIndexOf('\n') + 1);
  const out = t.split('\n').filter((l) => l.trim() && !head.has(l));
  return out.length ? out.join('\n') + '\n' : '';
}

/**
 * Pure: origin's ledger text plus the recent local additions it lacks.
 * @returns {{text:string, added:number}}
 */
function mergeForOrigin(originText, localText, now = new Date(), headText = '', maxBytes = MAX_LEDGER_BYTES) {
  const { unionLines } = require('./gap-recovery-publish');
  const u = unionLines(originText, recentLocalText(localAdditions(localText, headText), now));
  if (!u.added || Buffer.byteLength(u.text) <= maxBytes) return { text: u.text, added: u.added };
  const { trimLedgerLines } = require('./spend-ledger-trim');
  const kept = trimLedgerLines(u.text.split('\n').filter(Boolean), undefined, now, undefined, maxBytes);
  const origin = new Set(String(originText || '').split('\n'));
  const added = kept.reduce((n, l) => n + (origin.has(l) ? 0 : 1), 0);
  return added ? { text: kept.join('\n') + '\n', added } : { text: String(originText || ''), added: 0 };
}

function gitShow(repoDir, rev) {
  const { runGitOrThrow } = require('./git-proc-guard.js');
  try {
    return runGitOrThrow(['show', `${rev}:${LEDGER_REL}`], { cwd: repoDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    // Only "path not in that commit" means an empty copy; any other git failure must surface.
    if (/does not exist in|exists on disk, but not in/.test(String(e.stderr || e.message || ''))) return '';
    throw e;
  }
}

/**
 * @returns {{pushed:boolean, upToDate?:boolean, commit?:string, added:number}}
 */
function flush({ repoDir, remote = 'origin', branch = 'main', log = () => {}, attempts = 2, dryRun = false, now = () => new Date() } = {}) {
  let localText = '';
  try { localText = fs.readFileSync(path.join(repoDir, LEDGER_REL), 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { pushed: false, upToDate: true, added: 0 };
    throw e;
  }
  const headText = gitShow(repoDir, 'HEAD');
  if (!recentLocalText(localAdditions(localText, headText), now())) return { pushed: false, upToDate: true, added: 0 };
  let added = 0;
  const compute = (originText) => {
    const m = mergeForOrigin(originText(LEDGER_REL), localText, now(), headText);
    added = m.added;
    return m.added ? [{ rel: LEDGER_REL, text: m.text }] : [];
  };
  if (dryRun) {
    // Compares against the last-fetched remote-tracking ref (no fetch: a dry run changes nothing).
    const origin = gitShow(repoDir, `${remote}/${branch}`);
    compute(() => origin);
    return { pushed: false, dryRun: true, added };
  }
  const pub = require('./gap-recovery-publish');
  const r = pub.publishComputed({
    repoDir, remote, branch, attempts, log, label: 'Mac scraper-spend rows',
    message: 'audit: Mac scraper-spend ledger rows (BRO-8511) [skip ci]',
    compute,
  });
  return { ...r, added: r.pushed ? added : 0 };
}

module.exports = { LEDGER_REL, windowStart, recentLocalText, localAdditions, mergeForOrigin, flush };

if (require.main === module) {
  const cmd = process.argv[2] || '';
  const repoArg = process.argv.find((a) => a.startsWith('--repo='));
  const repoDir = repoArg ? repoArg.slice(7) : path.join(__dirname, '..', '..');
  if (cmd !== 'flush') {
    console.error('usage: scraper-spend-local-flush.js flush [--repo=DIR] [--dry-run]');
    process.exitCode = 2;
  } else {
    try {
      const r = flush({ repoDir, dryRun: process.argv.includes('--dry-run'), log: (m) => console.log(`[scraper-spend-flush] ${m}`) });
      if (r.dryRun) console.log(`[scraper-spend-flush] dry run: ${r.added} row(s) origin lacks`);
      else console.log(`[scraper-spend-flush] ${r.pushed ? `published ${r.added} row(s) as ${r.commit.slice(0, 10)}` : 'nothing to publish'}`);
    } catch (e) {
      console.error(`[scraper-spend-flush] flush failed: ${e.message}`);
      process.exitCode = 1;
    }
  }
}
