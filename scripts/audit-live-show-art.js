#!/usr/bin/env node
// venue-write-guard-ok: venue is read from shows.json and passed to the vision verifier and the report row; nothing here writes shows.json
/**
 * audit-live-show-art.js (BRO-5744)
 *
 * Vision sweep of the thumbnail and poster actually served for every live show
 * (open / previews / upcoming / announced) and every show on a critics' list page
 * (data/collections.json), closed or not, plus one thirteenth of the other closed
 * shows, so each is checked once a quarter (BRO-10530). Closed shows are asked which
 * STAGING the picture belongs to (scripts/lib/closed-show-art.js). Reports art that shows another
 * work (wrong_show), a non-theatre work, or a generic image. ADVISORY ONLY:
 * it never nulls or deletes art (the pre-deploy orphan auto-fix would re-attach
 * the file anyway; a human or an approved-fix plan removes it).
 *
 * Usage:
 *   node scripts/audit-live-show-art.js                  # all live shows, 6 workers, 120 rpm (thumbnail + poster = ~1500 calls, fits the 40 min workflow timeout)
 *   node scripts/audit-live-show-art.js --show=ID        # one show
 *   node scripts/audit-live-show-art.js --limit=N        # first N shows (smoke test)
 *   node scripts/audit-live-show-art.js --closed=all     # every closed show, not just this week's share
 *   node scripts/audit-live-show-art.js --workers=N --no-write --no-alert
 *
 * A file is flagged only when two looks agree. Rows showing another work (wrong_show, non_theatre_work) fold
 * into ONE rollup alert card (stable key, 6-day cooldown); generic_image rows are listed in the report only.
 *
 * Output: tmp/live-art-audit.json (needs GEMINI_API_KEY). Each flagged row lists
 * the format(s) flagged; the poster was added after Rope served The Lost Boys'
 * poster that no thumbnail-only sweep could see (BRO-6995).
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `audit-live-show-art.js — vision sweep of live show thumbnails and posters (advisory).

Usage:
  node scripts/audit-live-show-art.js [--show=ID] [--closed=all|none] [--limit=N] [--workers=N] [--rpm=N] [--no-write] [--no-alert]
  node scripts/audit-live-show-art.js --help, -h    print this usage and exit
`;

if (hasHelpFlag(process.argv)) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const { verifyImage, createRateLimiter, creativesForVerify, resolveMarketSlug } = require('./lib/verify-image');
const { showsToAudit, artFilesToAudit, collapseRowsByShow, classifyResult, confirmVerdict, alertableRows, sweepProvesClean, isReviewedArt, buildReport, buildLiveArtAlert, LIVE_ART_ALERT_KEY } = require('./lib/live-art-audit');
const { closedIdsForWeek, otherRuns, lookAtStaging, judgeStaging } = require('./lib/closed-show-art');

const ROOT = path.join(__dirname, '..');
const OUTPUT = path.join(ROOT, 'tmp', 'live-art-audit.json');
const arg = (name) => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

function mimeFor(file) {
  const ext = path.extname(file).toLowerCase();
  return ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
}

/** Vision-check one served image file; null when the art is fine. */
// Shows one look rejected and the second cleared, this run.
const unconfirmedIds = new Set();
// Shows the open alert already names: a closed one is cleared only by the stronger model.
let openMembers = new Set();

async function auditFile(show, art, rateLimiter, allShows) {
  const rel = art.path.replace(/^\//, '');
  const file = path.join(ROOT, 'public', rel.replace(/^public\//, ''));
  if (!fs.existsSync(file)) {
    return { id: show.id, title: show.title, format: art.format, errored: true, kind: 'error', description: `${art.format} file missing: ${art.path}` };
  }
  const bytes = fs.readFileSync(file);
  // A closed show is asked which staging the picture shows; the live prompt accepts any staging on purpose.
  if (show.status === 'closed') {
    const runs = otherRuns(show, allShows);
    const ask = (n) => lookAtStaging(bytes, mimeFor(file), show, runs, { rateLimiter, look: n });
    const { row: cls, unconfirmed } = await judgeStaging(ask, { open: openMembers.has(show.id) });
    if (unconfirmed) unconfirmedIds.add(show.id);
    if (!cls) return null;
    return { id: show.id, title: show.title, status: show.status, venue: show.venue, format: art.format, file: art.path, thumbnail: show.images.thumbnail, kind: cls.kind, errored: cls.errored, description: cls.why };
  }
  const look = () => verifyImage(bytes, show.title, {
    year: show.openingDate ? show.openingDate.slice(0, 4) : undefined,
    openingDate: show.openingDate,
    closingDate: show.status === 'closed' ? show.closingDate || null : null,
    market: resolveMarketSlug(show.category, show.market),
    venue: show.venue,
    creatives: creativesForVerify(show),
    mimeType: mimeFor(file),
    rateLimiter,
  });
  const classify = (r) => classifyResult(r, { format: art.format, showType: show.type });
  let result = await look();
  let cls = classify(result);
  // A flag counts only when a second look agrees; one look flips between runs (BRO-6836).
  if (cls && !cls.errored) {
    const secondResult = await look();
    const second = classify(secondResult);
    const confirmed = confirmVerdict(cls, second);
    if (!confirmed && alertableRows([cls]).length) unconfirmedIds.add(show.id);
    if (!confirmed) console.log(`  unconfirmed: ${show.id} [${art.format}] ${cls.kind} on the first look only`);
    if (confirmed === second) result = secondResult;
    cls = confirmed;
  }
  if (!cls) return null;
  return {
    id: show.id, title: show.title, status: show.status, venue: show.venue,
    format: art.format, file: art.path,
    thumbnail: show.images.thumbnail,
    kind: cls.kind, errored: cls.errored,
    confidence: result.confidence, imageType: result.imageType,
    issues: result.issues, description: result.description,
  };
}

/** Rows for every served format of a show (thumbnail, then poster unless it is the same file). */
async function auditShow(show, rateLimiter, allShows) {
  const rows = [];
  const seenBytes = new Set();
  for (const art of artFilesToAudit(show)) {
    // A poster that is a byte copy of the thumbnail is one check, not two.
    try {
      const full = path.join(ROOT, 'public', art.path.replace(/^\//, '').replace(/^public\//, ''));
      const md5 = fs.existsSync(full) ? require('crypto').createHash('md5').update(fs.readFileSync(full)).digest('hex') : null;
      if (md5 && seenBytes.has(md5)) continue;
      if (md5) seenBytes.add(md5);
      if (isReviewedArt(show.id, md5)) continue; // a human already confirmed this exact file (BRO-6836)
    } catch { /* hash failure: audit the file anyway */ }
    const row = await auditFile(show, art, rateLimiter, allShows);
    if (row) rows.push(row);
  }
  return rows;
}

async function main() {
  if (!process.env.GEMINI_API_KEY) {
    console.error('GEMINI_API_KEY not set; nothing audited.');
    process.exit(2);
  }
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  // Shows on the critics' list pages are checked after they close too (BRO-10525).
  const collections = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'collections.json'), 'utf8'));
  const allShows = Array.isArray(raw) ? raw : raw.shows;
  const closedMode = arg('show') || arg('closed') === 'all' ? 'all' : arg('closed') || 'week';
  const closedIds = closedMode === 'none' ? new Set() : closedIdsForWeek(allShows, closedMode === 'all' ? { weeks: 1 } : {});
  openMembers = new Set(process.argv.includes('--no-alert') ? [] : require('./lib/rollup-alert').snapshotRollupMembers(LIVE_ART_ALERT_KEY));
  let shows = showsToAudit(allShows, collections, { showId: arg('show'), closedIds, openMembers: [...openMembers] });
  if (arg('limit')) {
    const n = parseInt(arg('limit'), 10);
    if (!(n > 0)) { console.error('--limit needs a positive number'); process.exit(2); }
    shows = shows.slice(0, n);
  }
  const workers = Math.max(1, parseInt(arg('workers') || '6', 10));
  const rateLimiter = createRateLimiter(parseInt(arg('rpm') || '120', 10));
  console.log(`Auditing the thumbnail and poster of ${shows.length} shows (${shows.filter(s => s.status === 'closed').length} closed) with ${workers} workers...`);

  const rows = [];
  let next = 0, done = 0;
  async function worker() {
    while (next < shows.length) {
      const show = shows[next++];
      try {
        rows.push(...await auditShow(show, rateLimiter, allShows));
      } catch (err) {
        rows.push({ id: show.id, title: show.title, errored: true, kind: 'error', description: err.message });
      }
      if (++done % 50 === 0) console.log(`  ${done}/${shows.length}`);
    }
  }
  await Promise.all(Array.from({ length: workers }, worker));

  const collapsed = collapseRowsByShow(rows).sort((a, b) => a.id.localeCompare(b.id));
  const report = buildReport(collapsed, { totalChecked: shows.length, uncheckedIds: [...new Set(rows.filter(r => r.errored).map(r => r.id))] });
  console.log(`Checked ${report.totalChecked}: flagged ${report.flaggedCount} (${report.alertCount} another work) ${JSON.stringify(report.byKind)}, errors ${report.errorCount}`);
  for (const r of report.flagged.slice(0, 40)) console.log(`  ${r.kind.padEnd(16)} ${r.id} [${(r.formats || []).join(',')}]: ${String(r.description).slice(0, 90)}`);

  if (!process.argv.includes('--no-write')) {
    fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
    fs.writeFileSync(OUTPUT, JSON.stringify(report, null, 2) + '\n');
    console.log(`Wrote ${path.relative(ROOT, OUTPUT)}`);
  }
  // One rollup card per week (stable key); nothing is nulled or blocked.
  // A --show/--limit run is a partial sample: it must not rewrite or resolve the weekly card.
  const partial = Boolean(arg('show') || arg('limit') || arg('closed'));
  if (!process.argv.includes('--no-alert') && !partial) {
    const { routeAlert, resolveQuietConditions } = require('./lib/owner-alert-router.js');
    const { syncRollup, snapshotRollupMembers } = require('./lib/rollup-alert');
    try {
      const opts = buildLiveArtAlert(report.flagged);
      if (!opts) {
        // A full, near error-free sweep where nothing was confirmed is an explicit green, so no quiet period (BRO-6836).
        if (sweepProvesClean(report, { openMembers: snapshotRollupMembers(LIVE_ART_ALERT_KEY), unconfirmedIds: [...unconfirmedIds] })) resolveQuietConditions([LIVE_ART_ALERT_KEY], { quietHours: 0, reason: 'full sweep found no show with art of another work' });
        else console.log(`Nothing flagged, but ${report.uncheckedIds.length} of ${report.totalChecked} shows had a check that errored: the alert is left as it is.`);
      } else {
        const items = alertableRows(report.flagged);
        const priorMembers = snapshotRollupMembers(LIVE_ART_ALERT_KEY);
        const routed = await routeAlert(opts);
        await syncRollup({
          // A named show this run could not settle stays on the list when a new card is filed.
          keepMembers: priorMembers.filter(id => unconfirmedIds.has(id) || report.uncheckedIds.includes(id)),
          priorMembers, key: LIVE_ART_ALERT_KEY, items, itemId: (r) => r.id,
          itemBlock: (r) => `- ${r.title || r.id} (${r.id}) [${r.kind}]`,
          header: (added) => `More shows flagged (${added.length} new):`,
        }, routed);
      }
    } catch (err) {
      console.error(`routeAlert (${LIVE_ART_ALERT_KEY}) failed: ${err.message}`);
    }
  }
  // Advisory: a flagged row never fails the run. Only a run where most checks errored does.
  if (shows.length > 0 && report.errorCount * 2 > shows.length) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
