#!/usr/bin/env node
/**
 * check-freeze-night.js: did a real press-night freeze happen and come all the way back? (BRO-8902)
 *
 *   node scripts/check-freeze-night.js --since=2026-12-09T22:00:00Z [--repo=owner/name] [--allow-manual]
 *
 * Reads the automation-freeze-ledger branch and the live workflow states. Exit 0 only when:
 *   1. a "freeze done: N disabled, 0 failed" ledger commit exists since --since, written by the clock
 *      (source "clock"; a hand drill is source "manual" and counts only with --allow-manual);
 *   2. the ledger now is released (frozen with an expiry ahead exits 3, PENDING: the release is not proven yet);
 *   3. no workflow the last freeze disabled is still disabled after release.
 * Exit 1 with the reasons otherwise; exit 2 when git or gh itself fails. Read-only: fetches a branch, calls the GitHub API, changes nothing.
 * Used as the RECHECK-AFTER acceptance command for the first live clock freezes (the 2026-12-08 drill
 * proved the mechanism by hand; this proves the unattended night).
 */
'use strict';
const { execFileSync } = require('child_process');

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('usage: node scripts/check-freeze-night.js --since=ISO [--repo=owner/name] [--allow-manual]\nexit 0 pass, 1 fail, 2 tooling error, 3 pending (still frozen)');
  process.exit(0);
}
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const since = arg('since');
const repo = arg('repo', process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore'); // must be the repo `origin` points at (the ledger is read from origin)
const allowManual = process.argv.includes('--allow-manual');
if (!since || !Number.isFinite(Date.parse(since))) { console.error('usage: --since=ISO time required'); process.exit(2); }

const tool = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {
    console.error(`ERROR: ${cmd} ${args.slice(0, 2).join(' ')} failed: ${String((e.stderr || e.message || '')).trim().split('\n')[0]}`);
    process.exit(2); // a tooling failure is not a verdict
  }
};
const git = (args) => tool('git', args);
const problems = [];

git(['fetch', '-q', 'origin', 'automation-freeze-ledger']);
const commits = git(['log', 'FETCH_HEAD', `--since=${since}`, '--format=%H %s']).split('\n').filter(Boolean);
// A commit without a readable ledger.json reads as null (reported as a problem below), not a tooling failure: `git` exits 2 on any error, so this
// calls execFileSync itself (the review-skill test of 2026-12-08 found the old try/catch could never fire).
const ledgerAt = (sha) => {
  try { return JSON.parse(execFileSync('git', ['show', `${sha}:ledger.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })); } catch { return null; }
};

const cleanCommits = commits
  .filter((l) => { const m = l.match(/^\w+ freeze done: (\d+) disabled, 0 failed/); return m && Number(m[1]) > 0; })
  .map((l) => ({ sha: l.split(' ')[0], subject: l.slice(41), ledger: ledgerAt(l.split(' ')[0]) }));
// Fail closed: a freeze whose ledger cannot be read is a problem, never silently skipped (skipping it would let an
// older freeze's disabled list stand in for it and pass the "nothing left disabled" check).
const unreadable = cleanCommits.filter((c) => !c.ledger);
if (unreadable.length) problems.push(`freeze commit(s) with no readable ledger.json: ${unreadable.map((c) => c.sha.slice(0, 10)).join(', ')}`);
const freezes = cleanCommits.filter((c) => c.ledger && (c.ledger.source === 'clock' || (allowManual && c.ledger.source === 'manual')));
// Only failures newer than the newest clean freeze count: a later clean freeze superseded them.
const newestClean = freezes.length ? commits.findIndex((l) => l.startsWith(freezes[0].sha)) : commits.length;
const failedFreezes = commits.slice(0, newestClean).filter((l) => /^\w+ freeze done: \d+ disabled, [1-9]\d* failed/.test(l));
if (!freezes.length) problems.push(`no clean ${allowManual ? '' : 'clock '}freeze on the ledger since ${since} (${commits.length} ledger commits seen)`);
if (failedFreezes.length) problems.push(`freeze commits with failures: ${failedFreezes.map((l) => l.slice(41)).join(' | ')}`);

const now = ledgerAt('FETCH_HEAD') || {};
if (now.status === 'frozen' && !Number.isFinite(Date.parse(now.expiresAt))) problems.push(`ledger frozen with an unreadable expiry "${now.expiresAt}"`);
if (now.status === 'frozen' && Date.parse(now.expiresAt) < Date.now()) problems.push(`ledger still frozen past its expiry ${now.expiresAt} (release never ran)`);
if (now.status !== 'frozen' && now.status !== 'released') problems.push(`ledger status is "${now.status}"`);
if (Array.isArray(now.pending) && now.pending.length) problems.push(`${now.pending.length} workflow(s) left pending in the ledger`);

if (now.status === 'released' && freezes.length) {
  const lastDisabled = new Set(freezes[0].ledger.disabled || []);
  const stillOff = [];
  for (let page = 1; page <= 6; page++) {
    const out = tool('gh', ['api', `repos/${repo}/actions/workflows?per_page=100&page=${page}`, '--jq', '.workflows[] | "\\(.path) \\(.state)"']);
    const rows = out.split('\n').filter(Boolean);
    for (const r of rows) { const [p, state] = r.split(' '); const f = p.split('/').pop(); if (state !== 'active' && lastDisabled.has(f)) stillOff.push(f); }
    if (rows.length < 100) break;
  }
  if (stillOff.length) problems.push(`still disabled after release: ${stillOff.join(', ')}`);
}

const summary = freezes.length ? `${freezes[0].subject} (source ${freezes[0].ledger.source}); ledger now ${now.status}` : `ledger now ${now.status}`;
if (problems.length) { console.log(`FAIL: ${summary}`); for (const p of problems) console.log(`  - ${p}`); process.exit(1); }
// Still inside the freeze window: the release is not proven yet, so this is not a pass (exit 3 = check again later).
if (now.status !== 'released') { console.log(`PENDING: ${summary}; expiry ${now.expiresAt} not reached, release not yet verified`); process.exit(3); }
console.log(`PASS: ${summary}; nothing left disabled`);
