#!/usr/bin/env node
'use strict';
/**
 * How many KB of pictures key pages send to a sharp-screen phone (390px, 3x).
 *
 * The normal Lighthouse run emulates a 1.75x screen, which picks the small poster
 * copies, and scores how soon the page appears. It stayed at 94-96 while real iPhones
 * went from about 0.8 MB to 1.4 MB of pictures on the home page (Nov 23 to Dec 22
 * 2026, BRO-9800/9805). lighthouse-post-deploy.yml runs this once a day.
 *
 * Only picture weight is judged: it barely changes between runs. Finish time is printed
 * for reading, never judged, because it swings on shared runners.
 * Build-output HTML and <img> counts are budgeted separately in scripts/lib/page-weight.js.
 *
 * Usage: node scripts/lib/phone-picture-weight.js [--base=URL] [--report=FILE]
 * Needs the `lighthouse` command. Exit: 0 ok · 10 over the limit · 1 not measured.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// Read by this script: Dec 16 (before the fix) 1353 / 1617 / 1209 KB, Dec 23 (after) 677 / 661 / 558.
const LIMIT_KB = 900;
const PAGES = Object.freeze(['/', '/off-broadway', '/west-end']);

/** PURE. Lighthouse JSON -> { pictureKB, finishedMs, heaviest } or null when unusable. */
function readReport(report) {
  if (!report || report.runtimeError) return null;
  const items = report.audits?.['network-requests']?.details?.items;
  if (!Array.isArray(items)) return null;
  const document = items.find((i) => i.resourceType === 'Document');
  const pictures = items.filter((i) => i.resourceType === 'Image' && i.transferSize > 0);
  if (!document || document.statusCode !== 200 || !pictures.length) return null;
  const kb = (n) => Math.round(n / 1024);
  return {
    pictureKB: kb(pictures.reduce((sum, i) => sum + i.transferSize, 0)),
    finishedMs: Math.round(report.audits.metrics?.details?.items?.[0]?.observedLoad || 0),
    heaviest: [...pictures].sort((a, b) => b.transferSize - a.transferSize).slice(0, 3)
      .map((i) => `${i.url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '')} (${kb(i.transferSize)} KB)`),
  };
}

/** PURE. measured: { [page]: readReport() result }. A page without a reading is never a pass. */
function judge(measured, limitKB = LIMIT_KB) {
  const rows = Object.entries(measured).map(([page, m]) => ({
    page, ...m, verdict: !m ? 'unmeasured' : m.pictureKB > limitKB ? 'over' : 'ok',
  }));
  return {
    rows,
    over: rows.some((r) => r.verdict === 'over'),
    unmeasured: !rows.length || rows.some((r) => r.verdict === 'unmeasured'),
  };
}

function toMarkdown({ rows }, limitKB = LIMIT_KB) {
  return [
    '## Picture weight on a sharp-screen phone (390px, 3x)', '',
    '| Page | Pictures | Finished | Verdict | Heaviest |', '| --- | --- | --- | --- | --- |',
    ...rows.map((r) => (r.verdict === 'unmeasured'
      ? `| ${r.page} | - | - | not measured | |`
      : `| ${r.page} | ${r.pictureKB} KB | ${(r.finishedMs / 1000).toFixed(1)} s | ${r.verdict} | ${r.heaviest.join(', ')} |`)),
    '', `Limit: ${limitKB} KB of pictures per page. Finish time is for reading only.`,
    'Usual cause: an image slot without its small copy (sm/ srcset), a full-size preload, or missing sm/ files (node scripts/resize-show-images.js --variants --missing-only).',
  ].join('\n');
}

function measure(url, attempts = 2) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-pictures-'));
  const out = path.join(dir, 'report.json');
  for (let i = 1; i <= attempts; i++) {
    try {
      execFileSync('lighthouse', [
        url, '--output=json', `--output-path=${out}`, '--quiet', '--only-audits=network-requests,metrics',
        '--throttling-method=devtools', '--screenEmulation.mobile', '--screenEmulation.width=390',
        '--screenEmulation.height=844', '--screenEmulation.deviceScaleFactor=3',
        `--chrome-flags=${process.env.LIGHTHOUSE_CHROME_FLAGS || '--headless --no-sandbox'}`,
      ], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 90000, killSignal: 'SIGKILL' });
      const reading = readReport(JSON.parse(fs.readFileSync(out, 'utf8')));
      if (reading) return reading;
      console.log(`  ${url} attempt ${i}: no usable reading`);
    } catch (err) {
      console.log(`  ${url} attempt ${i} failed: ${String(err.message).split('\n')[0]}`);
    }
  }
  return null;
}

function main(argv = process.argv.slice(2)) {
  const arg = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const base = (arg('base') || 'https://broadwayscorecard.com').replace(/\/$/, '');
  // ?noads=1: an ad impression from a robot visit is invalid traffic (BRO-5893).
  const verdict = judge(Object.fromEntries(PAGES.map((p) => [p, measure(`${base}${p}?noads=1`)])));
  const report = toMarkdown(verdict);
  console.log(report);
  if (arg('report')) fs.writeFileSync(arg('report'), `${report}\n`);
  if (verdict.over) return 10;
  return verdict.unmeasured ? 1 : 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { LIMIT_KB, PAGES, readReport, judge, toMarkdown };
