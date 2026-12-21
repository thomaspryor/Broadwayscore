#!/usr/bin/env node
'use strict';
/**
 * audit-person-holds.js (BRO-9400, owner rule 2026-12-15): nothing in the data and site pipelines waits for a person.
 * Disputes are settled by a model vote or by automation (scripts/lib/model-vote.js), never by a hold that asks a
 * person to look. This lists every place in scripts/ (.js/.ts/.sh, not tests) that hands work to a person through one of the machine routes:
 *   human-review-flag   requiresHumanReview set to true (a row held until someone releases it)
 *   manual-review-label the needs-manual-review GitHub label
 *   owner-decision      routeAlert({ decision: true }) (an owner decision in the digest / Call Sheet)
 *   decision-needed     a string that starts a "DECISION NEEDED:" ask (the owner is asked and emailed)
 *   needs-a-human-text  a log or report string that hands a case to a person ("needs a human", "for manual review",
 *                       "held for a person", "link manually"): nobody reads cron logs, so the case waits forever
 *                       (BRO-9549: the discovery breaker's "holding ... for manual review" held every patch 6 weeks)
 * The sites that existed on 2026-12-15 are in scripts/lib/person-holds-baseline.json; a NEW one (a new file, or more
 * of them in a file) fails tests/unit/person-holds-guard.test.mjs. Settle the case with a model vote instead, or, for a
 * genuine owner call (money, a login, an irreversible step, an email to real people, taste), or for a line that only
 * reads a hold to settle it automatically, mark the line
 *   // person-hold-ok: <why the owner must decide, or what settles it>
 * (a site inside prompt or usage text takes one file-level line instead: // person-hold-ok-file <kind>: <why>)
 * Rebaseline after removing holds: node scripts/audit-person-holds.js --write-baseline
 *
 * Usage: node scripts/audit-person-holds.js [--json] [--write-baseline]
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BASELINE = path.join(__dirname, 'lib', 'person-holds-baseline.json');
const RULES = [
  { kind: 'human-review-flag', re: /requiresHumanReview\s*[:=]\s*true\b/ },
  { kind: 'manual-review-label', re: /['"`]needs-manual-review['"`]/ },
  { kind: 'owner-decision', re: /\bdecision\s*:\s*true\b/ },
  // A string that starts an ask ("DECISION NEEDED: ..."). Regexes and prose that only read or route asks do not count
  // (BRO-9449: 104 of 104 old sites were that machinery, which the owner-escalation gate keeps to real owner calls).
  { kind: 'decision-needed', re: /[`'"](?:\*\*)?DECISION NEEDED(?:\*\*)?:/ },
  // Inside a string on the same line (BRO-9550). Say what settles the case instead, or settle it.
  { kind: 'needs-a-human-text', re: /[`'"][^`'"]*\b(?:needs? a human|for manual review|held for (?:a )?(?:person|human)|human call|link manually|needs? human review|manual review needed|for human review|reviews? manually|requires? manual review)/i },
];
const ANNOTATION = /person-hold-ok:\s*\S.{9,}/;
// For a site inside a prompt or usage text, where a comment line would change the text (BRO-9449):
//   // person-hold-ok-file <kind>: <why>   covers every <kind> site in that file.
const FILE_ANNOTATION = /person-hold-ok-file\s+([a-z-]+):\s*\S.{9,}/g;
const SKIP_DIR = new Set(['node_modules', 'tests', '__tests__', 'fixtures']);

function listScripts(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) listScripts(path.join(dir, e.name), out); continue; }
    if (/\.((c|m)?[jt]s|sh)$/.test(e.name) && !/\.(test|spec)\.(c|m)?[jt]s$/.test(e.name) && e.name !== 'audit-person-holds.js') out.push(path.join(dir, e.name));
  }
  return out;
}

/** Person-hold sites in one file's text: [{kind, line}]. Comment-only lines and annotated lines do not count. */
function sitesIn(text) {
  const out = [];
  const lines = String(text).split('\n');
  const fileOk = new Set([...String(text).matchAll(FILE_ANNOTATION)].map((m) => m[1]));
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('#')) return;
    if (ANNOTATION.test(line) || (i > 0 && ANNOTATION.test(lines[i - 1]) && lines[i - 1].trim().startsWith('//'))) return;
    for (const r of RULES) if (!fileOk.has(r.kind) && r.re.test(line)) out.push({ kind: r.kind, line: i + 1 });
  });
  return out;
}

/** Counts keyed "kind|relative/path.js". */
function collect(root = ROOT) {
  const counts = {};
  for (const f of listScripts(path.join(root, 'scripts'))) {
    const rel = path.relative(root, f).split(path.sep).join('/');
    for (const s of sitesIn(fs.readFileSync(f, 'utf8'))) {
      const k = `${s.kind}|${rel}`;
      counts[k] = (counts[k] || 0) + 1;
    }
  }
  return counts;
}

function loadBaseline(file = BASELINE) {
  // A missing baseline means every site is new (loud). A corrupt one throws: never pass or fail on a parse error.
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, 'utf8')).sites || {};
}

/** Keys with more sites than the baseline allows, as "kind|file (+n)". */
function freshSites(counts, baseline) {
  return Object.keys(counts).sort().filter((k) => counts[k] > (baseline[k] || 0)).map((k) => `${k} (+${counts[k] - (baseline[k] || 0)})`);
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 23).join('\n')); return; }
  const counts = collect();
  if (argv.includes('--write-baseline')) {
    const sorted = Object.fromEntries(Object.keys(counts).sort().map((k) => [k, counts[k]]));
    fs.writeFileSync(BASELINE, JSON.stringify({ _doc: 'Person-hold sites that existed when the guard landed (BRO-9400). Shrink it as holds are replaced by model votes; never grow it by hand.', sites: sorted }, null, 2) + '\n');
    console.log(`Baseline written: ${Object.keys(sorted).length} file/kind pairs.`);
    return;
  }
  const fresh = freshSites(counts, loadBaseline());
  if (fresh.length) process.exitCode = 1;
  if (argv.includes('--json')) { console.log(JSON.stringify({ counts, fresh }, null, 2)); return; }
  const byKind = {};
  for (const [k, n] of Object.entries(counts)) byKind[k.split('|')[0]] = (byKind[k.split('|')[0]] || 0) + n;
  console.log(`Person-hold sites in scripts/: ${Object.entries(byKind).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
  if (fresh.length) {
    console.log(`NEW person-holds (owner rule: settle by model vote, or mark a real owner call with // person-hold-ok: <why>):\n  ${fresh.join('\n  ')}`);
  }
}

if (require.main === module) main();
module.exports = { sitesIn, collect, loadBaseline, freshSites, RULES };
