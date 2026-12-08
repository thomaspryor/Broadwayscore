#!/usr/bin/env node
/**
 * check-freeze-night.js: did a real press-night freeze happen and come all the way back? (BRO-8902)
 *
 *   node scripts/check-freeze-night.js --since=2026-12-09T22:00:00Z [--repo=owner/name] [--allow-manual]
 *
 * Reads the automation-freeze-ledger branch and the live workflow states. Exit 0 only when:
 *   1. a "freeze done: N disabled, 0 failed" ledger commit exists since --since, written by the clock
 *      (source "clock"; a hand drill is source "manual" and counts only with --allow-manual);
 *   2. the ledger now is released, or frozen with an expiry still ahead (night not over yet);
 *   3. no workflow the last freeze disabled is still disabled after release.
 * Exit 1 with the reasons otherwise. Read-only: fetches a branch, calls the GitHub API, changes nothing.
 * Used as the RECHECK-AFTER acceptance command for the first live clock freezes (the 2026-12-08 drill
 * proved the mechanism by hand; this proves the unattended night).
 */
'use strict';
const { execFileSync } = require('child_process');

const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const since = arg('since');
const repo = arg('repo', process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore');
const allowManual = process.argv.includes('--allow-manual');
if (!since || !Number.isFinite(Date.parse(since))) { console.error('usage: --since=ISO time required'); process.exit(2); }

const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const problems = [];

git(['fetch', '-q', 'origin', 'automation-freeze-ledger']);
const commits = git(['log', 'FETCH_HEAD', `--since=${since}`, '--format=%H %s']).split('\n').filter(Boolean);
const ledgerAt = (sha) => { try { return JSON.parse(git(['show', `${sha}:ledger.json`])); } catch { return null; } };

const freezes = commits
  .filter((l) => /^\w+ freeze done: \d+ disabled, 0 failed/.test(l))
  .map((l) => ({ sha: l.split(' ')[0], subject: l.slice(41), ledger: ledgerAt(l.split(' ')[0]) }))
  .filter((c) => c.ledger && (allowManual || c.ledger.source !== 'manual'));
const failedFreezes = commits.filter((l) => /freeze done: \d+ disabled, [1-9]\d* failed/.test(l));
if (!freezes.length) problems.push(`no clean ${allowManual ? '' : 'clock '}freeze on the ledger since ${since} (${commits.length} ledger commits seen)`);
if (failedFreezes.length) problems.push(`freeze commits with failures: ${failedFreezes.map((l) => l.slice(41)).join(' | ')}`);

const now = ledgerAt('FETCH_HEAD') || {};
if (now.status === 'frozen' && Date.parse(now.expiresAt) < Date.now()) problems.push(`ledger still frozen past its expiry ${now.expiresAt} (release never ran)`);
if (now.status !== 'frozen' && now.status !== 'released') problems.push(`ledger status is "${now.status}"`);
if (Array.isArray(now.pending) && now.pending.length) problems.push(`${now.pending.length} workflow(s) left pending in the ledger`);

if (now.status === 'released' && freezes.length) {
  const lastDisabled = new Set(freezes[0].ledger.disabled || []);
  const stillOff = [];
  for (let page = 1; page <= 6; page++) {
    const out = execFileSync('gh', ['api', `repos/${repo}/actions/workflows?per_page=100&page=${page}`, '--jq', '.workflows[] | "\\(.path) \\(.state)"'], { encoding: 'utf8' });
    const rows = out.split('\n').filter(Boolean);
    for (const r of rows) { const [p, state] = r.split(' '); const f = p.split('/').pop(); if (state !== 'active' && lastDisabled.has(f)) stillOff.push(f); }
    if (rows.length < 100) break;
  }
  if (stillOff.length) problems.push(`still disabled after release: ${stillOff.join(', ')}`);
}

const summary = freezes.length ? `${freezes[0].subject} (source ${freezes[0].ledger.source}); ledger now ${now.status}` : `ledger now ${now.status}`;
if (problems.length) { console.log(`FAIL: ${summary}`); for (const p of problems) console.log(`  - ${p}`); process.exit(1); }
console.log(`PASS: ${summary}; nothing left disabled`);
