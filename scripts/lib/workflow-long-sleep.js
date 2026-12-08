'use strict';
// scripts/lib/workflow-long-sleep.js — BRO-8908: find workflow steps that park a hosted runner in a long `sleep`.
//
// Why: GitHub-hosted runners are a shared pool (about 40 slots). On 2026-12-07 a deploy retry job that slept up to
// 50 minutes, plus per-show probe and watchdog jobs, held 20+ slots at once on press night and starved real work.
// A job that only waits should be clock-driven (wake, check, exit) like press-night-clock.yml.
//
// What counts:
//   LITERAL  `sleep 3000`            a literal wait over MAX_LITERAL_SEC (600). `sleep 600` after a self-cancel is a
//                                    "let the cancel land" guard, so it stays allowed.
//   VARIABLE `sleep "$RETRY_AFTER"`  a wait whose length comes from a variable named like a long wait. Short retry
//                                    backoff (`sleep $((i * 3 + RANDOM % 5))`, `sleep $DELAY`) is not listed.
// Exemption: a line `# hygiene-long-sleep-ok: <reason>` anywhere in the file (reason required; not the run-budget marker,
// which means something else: bounded API budget).
const fs = require('fs');
const path = require('path');

const MAX_LITERAL_SEC = 600;
const LONG_VAR = /(?:RETRY_AFTER|SLEEP_MIN|SLEEP_MINUTES|WAIT_MIN|WAIT_UNTIL|SLEEP_SEC|SLEEP_UNTIL|UNTIL_SEC|SECONDS_TO|\$\{?WAIT\}?\b)/;
const OK_MARKER = /#[ \t]*hygiene-long-sleep-ok:[ \t]*(\S.*)$/m;

/** Pure: findings for one workflow's text. [{ line, kind, text }] ; empty when the file carries a reasoned marker. */
function findLongSleeps(text) {
  if (OK_MARKER.test(text)) return [];
  const out = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/^\s+/, '');
    if (line.startsWith('#')) return;
    const m = line.match(/(?:^|[;&|(]\s*|\bdo\s+|\bthen\s+|\brun:\s+)sleep\s+(\S+)/);
    if (!m) return;
    const arg = m[1].replace(/^["']+|["';)]+$/g, '');
    const lit = arg.match(/^(\d+(?:\.\d+)?)([smhd]?)$/);
    if (lit) {
      const sec = Number(lit[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 })[lit[2]];
      if (sec > MAX_LITERAL_SEC) out.push({ line: i + 1, kind: 'literal', text: line.trim() });
      return;
    }
    if (LONG_VAR.test(m[1] + ' ' + line)) out.push({ line: i + 1, kind: 'variable', text: line.trim() });
  });
  return out;
}

function auditDir(dir) {
  const res = {};
  for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x))) {
    const hits = findLongSleeps(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (hits.length) res[f] = hits;
  }
  return res;
}

if (require.main === module) {
  const dir = path.resolve(__dirname, '../../.github/workflows');
  const res = auditDir(dir);
  const files = Object.keys(res);
  for (const f of files) for (const h of res[f]) console.log(`[long-sleep] ${f}:${h.line} ${h.kind}: ${h.text}`);
  console.log(`[long-sleep] ${files.length} workflow file(s) with a long sleep and no "# hygiene-long-sleep-ok: <reason>" marker`);
  // Advisory first (CLAUDE.md rule 19): exit 0 unless --strict.
  process.exit(process.argv.includes('--strict') && files.length ? 1 : 0);
}

module.exports = { findLongSleeps, auditDir, MAX_LITERAL_SEC };
