'use strict';
/**
 * paid-show-flag-scan.js — which scripts read a show filter AND can spend money (BRO-10199).
 *
 * Static scan behind tests/unit/paid-script-show-flag-guard.test.mjs. It looks for
 * "reads a show filter in any way", not for one spelling of the bug, so a new
 * parser style is caught too: such a script must call refuseBareShowFlag, or be
 * listed in HANDLES_BARE_FLAG with the reason.
 */
const fs = require('fs');
const path = require('path');

/** Scripts where a bare --show/--shows is read properly, so the guard would break them. */
const HANDLES_BARE_FLAG = {
  'scripts/admin/compute-composite.js': 'takes the first plain word as the show, so --show ID works; one show per run',
  'scripts/audit-show-review-gap.js': 'refuses every unknown or space-form argument itself (audit-gap-args.js)',
  'scripts/audit-we-reviews.js': 'reads --show ID',
  'scripts/codex/held-automation-patch.js': '--show is an on/off switch',
  'scripts/collect-outlet-reviews.js': 'reads --show ID and --shows A,B',
  'scripts/collect-west-end-reviews.js': 'reads --show ID',
  'scripts/diagnose-feedback-bug.js': 'reads --show NAME',
  'scripts/discover-dtli-slugs.js': 'reads --shows A,B and --shows=A,B',
  'scripts/enrich-stubhub-links.js': 'reads --show ID',
  'scripts/fetch-aggregator-pages.ts': 'reads --shows A,B',
  'scripts/fetch-images-fallback.js': 'reads --show ID and --shows A,B',
  'scripts/land-press-window-check.js': 'reads --shows PATH and --shows=PATH',
  'scripts/lane-code-freeze-check.js': 'reads --shows PATH and --shows=PATH',
  'scripts/migrate-reroute-backlog.js': 'reads --show ID',
  'scripts/opening-night-monitor-launch.js': 'reads --show ID',
};

// A provider that bills per call: scrapers, SERP, hosted browsers, LLMs.
const PAID_RE = /api\.scrapingdog\.com|app\.scrapingbee\.com|api\.brightdata\.com|browserbase\.com|@browserbasehq|serpapi|api\.openai\.com|api\.anthropic\.com|api\.perplexity\.ai|api\.x\.ai|generativelanguage\.googleapis|openrouter\.ai|@anthropic-ai\/sdk|@google\/generative-ai|require\(['"]openai['"]\)|from ['"]openai['"]/;

const READS_SHOW_FILTER = [
  /['"`]--shows?=?['"`]/, // startsWith('--show='), indexOf('--shows')
  /\/\^?--shows?=/, // /^--show=/
  /\b(?:arg|val|opt|flag|get)(?:s|v|Val|Value|Str|Arg|Flag|Opt|Of)?\(\s*(?:[\w.]+,\s*)?['"](?:--)?shows?['"]/i, // arg('show'), getArg(argv, 'show')
  /\bparseFlag\(\s*['"]shows?['"]/,
  /\b(?:args|flags|opts?|options|argv|cli|values)(?:\.shows?\b|\[['"]shows?['"]\])/, // args.show, flags['shows']
  /\bparseShowListArg\(/,
  /lifetime-sweep-runner/, // parses --show= for the audit-*-lifetime.js scripts
];

const GUARD_RE = /^(?:require\(['"][^'"]*\/refuse-bare-show-flag(?:\.js)?['"]\)\.)?refuseBareShowFlag\((?:module|import\.meta\.url)\);/m;

const stripCommentLines = (src) => src.replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '');

/** PURE. True when the source reads a --show/--shows filter, or its own usage text documents one. */
function readsShowFilter(src, file) {
  const code = stripCommentLines(src);
  if (READS_SHOW_FILTER.some((re) => re.test(code))) return true;
  const base = path.basename(file).replace(/\./g, '\\.');
  return new RegExp(`${base}[^\\n]*--shows?(?![\\w-])`).test(src);
}

/** PURE. True when the guard runs before anything but imports and requires: one in a comment, or after main(), protects nothing. */
function hasGuard(src) {
  const m = GUARD_RE.exec(src);
  if (!m) return false;
  const before = src.slice(0, m.index)
    .replace(/^#!.*$/m, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    .replace(/^['"]use strict['"];?/gm, '')
    .replace(/^import\s(?:[^;'"]*?from\s*)?['"][^'"]+['"];?.*$/gm, '')
    .replace(/^(?:const (?:\w+|\{[^}]*\}) = )?require\(['"][^'"]+['"]\)(?:\.\w+)?;.*$/gm, '')
    .replace(/^const \{[^}]*\} = \w+;$/gm, ''); // names taken off a default import
  return before.trim() === '';
}

function loadSources(root) {
  const sources = new Map();
  (function walk(dir) {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.isFile() && /\.(js|mjs|cjs|ts)$/.test(e.name) && !/\.test\./.test(e.name)) sources.set(rel, fs.readFileSync(path.join(root, rel), 'utf8'));
    }
  })('scripts');
  return sources;
}

const IMPORT_RE = /(?:require\(|from\s+|import\(|import\s+)\s*['"](\.[^'"]+)['"]/g;

/** PURE. True when `file`, or anything it requires, names a paid provider. */
function reachesPaidProvider(sources, file) {
  const seen = new Set([file]);
  const queue = [file];
  while (queue.length) {
    const cur = queue.pop();
    const src = sources.get(cur);
    if (PAID_RE.test(src)) return true;
    for (const m of src.matchAll(IMPORT_RE)) {
      const base = path.posix.join(path.posix.dirname(cur), m[1]);
      const hit = ['', '.js', '.mjs', '.cjs', '.ts', '/index.js', '/index.ts'].map((x) => base + x)
        .concat(base.replace(/\.js$/, '.ts')).find((p) => sources.has(p));
      if (hit && !seen.has(hit)) { seen.add(hit); queue.push(hit); }
    }
  }
  return false;
}

/** PURE. Command-line scripts (not scripts/lib or scripts/tests) that read a show filter and can spend money. */
function paidShowFilterScripts(sources) {
  return [...sources.keys()].filter((f) => !/^scripts\/(?:lib|tests)\//.test(f)
    && /process\.argv|require\.main|import\.meta\.url/.test(sources.get(f))
    && readsShowFilter(sources.get(f), f)
    && reachesPaidProvider(sources, f)).sort();
}

/** PURE. The offenders: in scope, no guard line, and not on the handled list. */
function unguardedPaidScripts(sources, handled = HANDLES_BARE_FLAG) {
  return paidShowFilterScripts(sources).filter((f) => !handled[f] && !hasGuard(sources.get(f)));
}

module.exports = { HANDLES_BARE_FLAG, GUARD_RE, readsShowFilter, hasGuard, loadSources, reachesPaidProvider, paidShowFilterScripts, unguardedPaidScripts };
