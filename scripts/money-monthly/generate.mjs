// BRO-6773: generate the monthly Profitability Scorecard email PREVIEW.
// Writes <out>/money-monthly-<key>.html + .meta.json. Sends nothing.
// Flags: --data=DIR (default repo data/)  --today=YYYY-MM-DD  --month=YYYY-MM  --since=YYYY-MM-DD (catch-up)
//        --out=DIR  --baseline=FILE (commercial.json as of the window start: the "was" side of
//        estimate and cost moves)  --baseline-sha=SHA  --baseline-as-of=ISO (recorded in meta)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { hasHelpFlag } = require('../lib/cli-help.js');
const L = require('./lib.js');
const { renderHtml } = require('./render.js');

if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage: node scripts/money-monthly/generate.mjs [--today=D] [--month=YYYY-MM] [--since=D] [--out=DIR] [--data=DIR] [--baseline=FILE] [--baseline-sha=SHA] [--baseline-as-of=ISO]\nPreview only. Never sends.');
  process.exit(0);
}
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3) || undefined;
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const today = arg('today') || new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const outDir = arg('out') || path.join(repo, 'data/money-monthly/drafts');
const dataDir = arg('data') || path.join(repo, 'data');

const commercial = JSON.parse(fs.readFileSync(path.join(dataDir, 'commercial.json'), 'utf8')).shows;
const shows = JSON.parse(fs.readFileSync(path.join(dataDir, 'shows.json'), 'utf8')).shows;
let grossesWeeks = null;
try { grossesWeeks = JSON.parse(fs.readFileSync(path.join(dataDir, 'grosses-history.json'), 'utf8')).weeks; } catch (e) { if (e.code !== 'ENOENT') throw e; }
// BRO-9015: the baseline is commercial.json as it stood at the window start, fetched from the
// private data repo's history by the workflow (the old Actions-cache snapshot was evicted after
// 7 days, so no issue ever had one). A missing baseline is loud, never silent.
const baselineFile = arg('baseline');
const snapshot = baselineFile ? L.snapshotOf(JSON.parse(fs.readFileSync(baselineFile, 'utf8')).shows) : null;

// BRO-9171: rows show the site's own profitability display (ranges, tiles), loaded the same way
// generate-mobile-show-details.js loads it. It reads the data/ files at import time.
// That helper always reads the repo's data/, so with --data pointing elsewhere the ranges would come from
// a different snapshot than the rows: leave them out (loudly) rather than mix two datasets.
const sameData = path.resolve(dataDir) === path.resolve(repo, 'data');
if (!sameData) console.log(`WARN: --data=${dataDir} is not the repo data/; site ranges left out of this preview`);
const { buildMobileProfitability } = sameData ? require('tsx/cjs/api').require('../lib/mobile-show-commercial.ts', import.meta.url) : { buildMobileProfitability: () => null };
const profitOf = (show) => { try { return buildMobileProfitability(show); } catch (e) { console.log(`WARN: no site profitability for ${show && show.slug}: ${e.message}`); return null; } };

// Owner (Dec 15): At Risk and Closing Watch, exactly as /biz lists them (same data/ rule as above).
let watch = null;
if (sameData) {
  try {
    const dc = require('tsx/cjs/api').require('../../src/lib/data-commercial.ts', import.meta.url);
    // The /biz page's own section pick (getHealthSectionLabels): a struggling show that announced its
    // closing is "Closing Before Recouping", never At Risk (owner Dec 15: Stranger Things, Galileo).
    const sectionOf = dc.getHealthSectionLabels();
    const struggling = dc.getShowsAtRisk();
    watch = L.watchFromSections({ struggling, closingWatch: dc.getClosingWatch(), sectionOf });
    // A struggling show with no section would vanish from the email without a word: say so (ship-check).
    const unplaced = struggling.filter((x) => !['At Risk', 'Closing Before Recouping', 'Closing Watch'].includes(sectionOf.get(x.slug)));
    if (unplaced.length) console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'WARN: '}struggling shows with no /biz section, left out: ${unplaced.map((x) => x.slug).join(', ')}`);
  } catch (e) { console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'WARN: '}At Risk / Closing Watch left out: ${e.message}`); }
} else console.log('WARN: --data is not the repo data/; At Risk and Closing Watch left out of this preview');
// Owner (Dec 16): capital raised and paid back per season, the site's own per-show figures
// (season-profile.ts: a disclosed capitalization, else our own estimate, else the comparables
// estimate from cap-comparables.js; paid back via returnedCapitalShare).
let capitalOf = null;
if (sameData) {
  try {
    const sp = require('tsx/cjs/api').require('../../src/lib/season-profile.ts', import.meta.url);
    const estimator = require('../lib/cap-comparables.js').makeCapEstimator(shows, commercial);
    capitalOf = L.makeCapitalOf(sp, estimator);
  } catch (e) { console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'WARN: '}season capital rows left out: ${e.message}`); }
}
// Owner (Dec 18): last season's paid back as of the same date a year ago: the live model on the grosses
// up to that date (the backtest's asOf run), never today's estimate. A show it cannot run leaves it n/a.
let returnedAsOf = null;
if (sameData) {
  try {
    const { liveModelRun } = require('../lib/model-drift.js');
    const { ALL_LIVE_OPTS } = require('../lib/recoupment-model.js');
    const lookup = require('../lib/grosses-lookup.js').makeGrossesLookup(JSON.parse(fs.readFileSync(path.join(dataDir, 'grosses.json'), 'utf8')), JSON.parse(fs.readFileSync(path.join(dataDir, 'grosses-history.json'), 'utf8')));
    returnedAsOf = (show, c, asOf) => {
      let r;
      // One show the model cannot replay reads n/a; it never stops the whole email (Dec 18 review).
      try { r = liveModelRun(show, c, lookup, { ...ALL_LIVE_OPTS, asOf, ignoreReportedOutcome: true }); } catch (e) { console.log(`WARN: paid back as of ${asOf} left out for ${show.slug || show.id}: ${e.message}`); return null; }
      const pct = r.result && Number.isFinite(r.result.recoupmentPctCentral) ? r.result.recoupmentPctCentral : null;
      return pct == null ? null : Math.min(99, Math.max(0, pct)) / 100;
    };
  } catch (e) { console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'WARN: '}last season's paid back as of a year ago left out: ${e.message}`); }
}
const window = L.resolveWindow({ today, month: arg('month'), since: arg('since') });
// Tours Tours To You lists with no dates yet (create-tour-entries.js keeps them, owner Dec 15).
let announcedTours = [];
try { announcedTours = (JSON.parse(fs.readFileSync(path.join(dataDir, 'audit', 'tour-autocreate.json'), 'utf8')).discovery || {}).announced || []; } catch (e) { if (e.code !== 'ENOENT') throw e; }
// Square tiles (owner Dec 16): each Broadway show's thumbnail, only when it is really square.
const { squareThumbUrl } = require('../lib/email-poster.js');
const squares = new Map();
for (const s of shows) if (s.market === 'broadway' && s.slug && commercial[s.slug]) squares.set(s.slug, await squareThumbUrl(s));
const issue = L.buildIssue({ commercial, shows, snapshot, window, grossesWeeks, profitOf, watch, announcedTours, capitalOf, returnedAsOf, squareOf: (slug) => squares.get(slug) || null });
const subject = L.buildSubject(issue);
const html = renderHtml(issue);
// A carded show with no square thumbnail gets the grey "Image coming soon" box: say which, so it gets fixed.
{
  const carded = [...html.matchAll(/\/show\/([^?"]+)\?[^"]*" style="color:[^"]*;text-decoration:none;font-weight:600;font-size:16px/g)].map((m) => m[1]);
  const blank = [...new Set(carded)].filter((slug) => squares.has(slug) && !squares.get(slug));
  if (blank.length) console.warn(`WARN: no square thumbnail, shown as "Image coming soon": ${blank.join(', ')} (fix: node scripts/build-email-posters.js --square)`);
}
if (/—/.test(html) || /—/.test(subject)) throw new Error('em dash in email copy');
// Tom's standing rules (owner-rules.js): no draft is written that breaks one.
const ownerProblems = require('./owner-rules.js').checkEmail(html, issue, { commercial });
if (ownerProblems.length) {
  for (const p of ownerProblems) console.error(`OWNER RULE ${p.id}: ${p.problem}`);
  throw new Error(`${ownerProblems.length} owner rule(s) broken; see scripts/money-monthly/OWNER-RULES.md`);
}

fs.mkdirSync(outDir, { recursive: true });
const slug = `money-monthly-${window.monthKey}`;
fs.writeFileSync(path.join(outDir, `${slug}.html`), html);
fs.writeFileSync(path.join(outDir, `${slug}.meta.json`), JSON.stringify({ subject, window, quiet: issue.quiet, hasBaseline: issue.hasBaseline, baselineSha: arg('baseline-sha') || null, baselineAsOf: arg('baseline-as-of') || null, boxOffice: !!issue.boxOffice, counts: { ...Object.fromEntries(Object.entries(issue.sections).map(([k, v]) => [k, v.length])), atRisk: issue.atRisk.length, closingUnrecouped: issue.closingUnrecouped.length, closingWatch: issue.closingWatch.length }, watchLoaded: !!watch, ownerRules: { passed: true, sha256: require('node:crypto').createHash('sha256').update(html).digest('hex') } }, null, 2));
console.log(`subject: ${subject}`);
console.log(`file: ${path.join(outDir, `${slug}.html`)}`);
console.log(`counts: ${JSON.stringify(Object.fromEntries(Object.entries(issue.sections).map(([k, v]) => [k, v.length])))} boxOffice=${!!issue.boxOffice} baseline=${issue.hasBaseline}`);
if (!issue.hasBaseline) console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'WARN: '}no estimate baseline (--baseline): estimate moves and "we had" running costs are left out of this issue`);
if (issue.unexplainedMoves.length) console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'WARN: '}estimate moves held back (cost relabel with no new figure, or a model-wide shift): ${issue.unexplainedMoves.join(', ')}`);
if (!issue.boxOffice) console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'WARN: '}no grosses weeks in the window: the box office section is left out`);
if (issue.undatedCapitalization.length) console.log(`WARN: capitalization added this window with an undated citation, left out (add the publication date to capitalizationSource): ${issue.undatedCapitalization.join(", ")}`);
