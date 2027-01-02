#!/usr/bin/env node
'use strict';
/**
 * settle-cross-outlet-bylines.js (BRO-10359): reads the page of every review credited to another outlet's critic and
 * confirms or corrects the name. Rules: scripts/lib/cross-outlet-byline.js. The suspects come from the audit
 * itself (audit-cross-outlet-attributions.js, its three scans). Also reads, once each, pages of credits that were
 * accepted without anyone reading the page. BRO-9183 added three lists built from the published reviews: one link filed
 * under two critics, one critic at two outlets for the same show, and (a free read each) a critic's stray review for an
 * outlet in a year he wrote for another; also (free, 100 a run) a shown review whose own copy names someone else. Runs in enrich-reviews.yml before the Unknown-critic backfill.
 *
 *   node scripts/settle-cross-outlet-bylines.js [--apply] [--recheck=25] [--time-budget-min=N]
 *
 * Dry run by default. No model; direct fetches are free; a suspect whose page would not open that way gets one paid try.
 * Prints file names and critic names only, never review text (public CI logs). Exit 1 when a write was refused.
 */
const { hasHelpFlag } = require('./lib/cli-help.js');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const B = require('./lib/cross-outlet-byline');

const ROOT = path.join(__dirname, '..');
const REVIEW_DIR = path.join(ROOT, 'data', 'review-texts');
const TAG = '[cross-outlet-bylines]';
const COPY_MAX = 100; // free reads in one run of shown reviews whose copy names someone else
const PAID_MAX = 25; // paid page tries in one run; the rest wait for the next

/** Files the audit reports, over its three scans. Throws when a scan cannot run: silence would read as "no suspects". */
function auditSuspects() {
  const files = new Set();
  for (const mode of [[], ['--include-fulltext'], ['--playbill-bleed']]) {
    const r = spawnSync(process.execPath, [path.join(__dirname, 'audit-cross-outlet-attributions.js'), '--json', ...mode], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
    if (r.status !== 0 && r.status !== 1) throw new Error(`audit ${mode.join(' ')} could not run (exit ${r.status}): ${String(r.stderr).slice(0, 300)}`);
    const j = JSON.parse(r.stdout);
    for (const s of j.suspects || []) files.add(s.file);
    for (const g of j.groups || []) for (const f of g.files) files.add(f.file);
  }
  return files;
}

/** Published reviews whose critic is in doubt by what else is published (BRO-9183), as `<showId>/<file>`. */
function publishedDoubts(reviews, reviewDir = REVIEW_DIR) {
  const A = require('./audit-syndicated-critic-pairs');
  const { findSameUrlLiveGroups } = require('./lib/same-url-live-groups');
  const { criticFileSlug } = require('./lib/syndication-pairs');
  const files = new Set(B.sameLinkTwoCritics(findSameUrlLiveGroups(reviewDir, { heldCopies: true }).groups));
  const { unexplained } = A.findUnexplainedSameCriticPairs(reviews, A.readAllowlist(), A.provedSeparate(reviews, reviewDir));
  for (const p of unexplained) {
    const dir = path.join(reviewDir, p.showId);
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (!f.endsWith('.json')) continue;
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      if (p.outlets.includes(d.outletId) && !d.duplicateOf && criticFileSlug(d.criticName) === criticFileSlug(p.criticName)) files.add(`${p.showId}/${f}`);
    }
  }
  return files;
}

/**
 * Reads the page. Returns { page, why, blocked }: `page` is what namesOnPage read (its `only` is null when the page may
 * confirm and not correct), or null with the reason. A page about many shows names whoever compiled it, a link on
 * another outlet's site says nothing about this outlet, and a page that is not this review is no evidence at all: the
 * link of Cult of Love's Hollywood Reporter review opened a film still credited to a photo editor.
 */
async function readPage(d, show, { paid = false, fetchPage = require('./lib/scraper').fetchPage, registry = REGISTRY() } = {}) {
  const { isAggregatorPageUrl } = require('./lib/review-slot-guards');
  const none = (why, blocked = false) => ({ page: null, why, blocked });
  if (!d.url) return none('no link');
  if (isAggregatorPageUrl(d.url)) return none('the link is a roundup');
  const own = require('./lib/outlet-domain-validation').hostMatchesOutletDomain(d.url, d.outletId, registry);
  if (own === false) return none("the link is on another outlet's site");
  let html;
  try { html = (await fetchPage(d.url, { directOnly: !paid, source: 'settle-cross-outlet-bylines' })).content; } catch { /* below */ }
  if (!html) return none('the page did not open', true);
  const text = require('./lib/article-extractor').extractArticleTextFromUrl(html, d.url) || '';
  if (!text) return none('the page opened without its article', true);
  const match = B.pageIsReview(d, text, show && show.title);
  if (!match) return none('the page is not this review');
  const team = [...((show && show.cast) || []), ...((show && show.creativeTeam) || [])].map((p) => p && p.name).filter(Boolean);
  const read = require('./lib/page-byline-for-show').readPageBylineForShow({ html, text, url: d.url, outletId: d.outletId, excludeNames: team, publishDate: d.publishDate });
  const page = B.namesOnPage(read, require('./lib/page-critic-mismatch').pageAuthors(html), team);
  if (!page.names.length) return none('the page names nobody');
  if (page.only && !['outlet-rule', 'printed-credit'].includes(read.source) && B.printsCredit(d, text)) return { page: { ...page, only: null }, why: 'the article prints the credited name too' };
  const mayCorrect = match === 'text' && own === true;
  return { page: mayCorrect ? page : { ...page, only: null }, why: mayCorrect ? 'the page names several people' : `the page names ${page.names[0]}, and ${match === 'text' ? 'the outlet has no known site' : 'no stored text proves it is this review'}` };
}
let registryDoc = null;
const REGISTRY = () => (registryDoc ||= JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'outlet-registry.json'), 'utf8')));

/**
 * BRO-9183: before any page is read for a name, take back links the search moved onto a reprint of another outlet's review.
 * Otherwise the page's name (the other outlet's critic) would be put on this outlet's own review, as it was on Rocky (2014).
 * @returns {{undone: string[], refused: number}} `<showId>/<file>` of each link put back (or to put back, in a dry run)
 */
function undoReprints({ apply, shows, reviewDir = REVIEW_DIR, say = () => {} }) {
  const R = require('./lib/reprint-adoption');
  const { updateFileUrlWithInvariant, urlChangeRefusal } = require('./lib/url-change-invariant');
  const { AGGREGATOR_FIELDS } = require('./lib/rediscovery-candidate');
  const { safeRenameReview, safeWriteReview } = require('./lib/review-write-guard');
  const { generateReviewFilename } = require('./lib/review-normalization');
  const byShow = new Map();
  for (const dir of fs.readdirSync(reviewDir, { withFileTypes: true })) {
    if (!dir.isDirectory() || !shows.has(dir.name)) continue;
    byShow.set(dir.name, fs.readdirSync(path.join(reviewDir, dir.name)).filter((n) => n.endsWith('.json')).map((n) => {
      try { return [n, JSON.parse(fs.readFileSync(path.join(reviewDir, dir.name, n), 'utf8'))]; } catch { return [n, null]; }
    }));
  }
  const all = [...byShow.values()].flat().map(([, d]) => d).filter(Boolean);
  const count = R.creditCounts(all);
  const links = R.linkHolders(all);
  const undone = [];
  let refused = 0;
  for (const [showId, files] of byShow) {
    for (const hit of R.findReprintAdoptions(files, count, links)) {
      const rel = `${showId}/${hit.file}`;
      const stored = files.find(([n]) => n === hit.file)[1];
      const from = path.join(reviewDir, showId, hit.file);
      const to = path.join(path.dirname(from), generateReviewFilename(stored.outletId, hit.critic));
      const rename = stored.criticName !== hit.critic && to !== from;
      const opts = { preserveFields: new Set(AGGREGATOR_FIELDS) };
      const no = urlChangeRefusal(from, { ...stored, criticName: hit.critic }, hit.url, opts);
      const why = no ? no.reason : rename && fs.existsSync(to) ? 'that name has a file' : null;
      if (why) { say(rel, `a reprint of ${hit.twin}, link not put back: ${why}`); continue; }
      if (apply) {
        // The copies first: a rename would point them at the new name.
        const freed = R.freedCopies(files, hit.file).every(([n, rec]) => safeWriteReview(path.join(path.dirname(from), n), rec, { force: true })?.wrote !== false);
        // The roundup's credit, not a page's: applyPageByline would ask the reprint for proof.
        const moved = freed && (!rename || safeRenameReview(from, to, { newData: { ...stored, criticName: hit.critic } })?.wrote);
        if (!moved || !updateFileUrlWithInvariant(rename ? to : from, hit.url, R.undoStamp(stored, hit), opts)) { refused++; say(rel, 'link not put back: write refused'); continue; }
      }
      say(rel, `a reprint of ${hit.twin}; ${hit.critic}'s own link put back`);
      undone.push(rel);
    }
  }
  return { undone, refused };
}

async function main() {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const { createRunBudget, parseTimeBudgetMin } = require('./lib/run-budget');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const { applyPageByline } = require('./lib/review-file-writer');
  const { isHeldCopy } = require('./lib/same-url-live-groups');
  const { hasApprovedCriticName } = require('./lib/cross-outlet-triage');
  const { isIncludableForRebuild, hasValidScore } = require('./lib/review-guards');
  const budget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const shows = new Map((Array.isArray(raw) ? raw : raw.shows).map((s) => [s.id, s]));
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(REVIEW_DIR, rel), 'utf8'));

  const reprints = undoReprints({ apply: APPLY, shows, say: (rel, msg) => console.log(`${TAG} ${rel}: ${msg}`) });
  const suspects = auditSuspects();
  const published = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'reviews.json'), 'utf8'));
  const reviews = Array.isArray(published) ? published : published.reviews;
  for (const rel of publishedDoubts(reviews)) {
    const d = read(rel);
    if (!B.settled(d) && !hasApprovedCriticName(d) && isIncludableForRebuild(d, shows.get(rel.split('/')[0]), path.join(REVIEW_DIR, rel))) suspects.add(rel);
  }
  const lone = B.loneCredits(reviews);
  const loneShows = new Set([...lone].map((k) => k.split('|')[0]));
  const work = [...suspects].map((rel) => ({ rel, suspect: true }));
  const recheck = Number(arg('recheck') ?? 25);
  let left = 0;
  const strays = [];
  let disputed = 0;
  const twoWay = [];
  for (const dir of recheck > 0 ? fs.readdirSync(REVIEW_DIR, { withFileTypes: true }) : []) {
    if (!dir.isDirectory() || !shows.has(dir.name)) continue;
    const texts = fs.readdirSync(path.join(REVIEW_DIR, dir.name)).filter((n) => n.endsWith('.json')).map((n) => [n, fs.readFileSync(path.join(REVIEW_DIR, dir.name, n), 'utf8')]);
    const queued = new Set();
    if (texts.some(([, t]) => /"duplicate(Text)?Of":\s*"/.test(t))) {
      const records = texts.map(([n, t]) => { try { return [n, JSON.parse(t)]; } catch { return [n, null]; } });
      for (const [n, rec] of B.bothWays(records)) twoWay.push([`${dir.name}/${n}`, rec]);
      for (const n of B.copyDisputes(records)) {
        const rel = `${dir.name}/${n}`;
        const d = records.find(([x]) => x === n)[1];
        if (suspects.has(rel) || hasApprovedCriticName(d) || !isIncludableForRebuild(d, shows.get(dir.name), path.join(REVIEW_DIR, rel))) continue;
        queued.add(n);
        if (disputed++ < COPY_MAX) work.push({ rel, suspect: false }); // a paid try opened 1 page in 8 and took 20s
      }
    }
    for (const [name, text] of texts) {
      if (queued.has(name)) continue;
      const rel = `${dir.name}/${name}`;
      if (!text.includes('"crossOutletVerified"') && !loneShows.has(dir.name)) continue;
      let d;
      try { d = JSON.parse(text); } catch { continue; }
      if (suspects.has(rel) || !(B.verifiedUnread(d) || B.loneUnread(d, dir.name, lone)) || hasApprovedCriticName(d) || !isIncludableForRebuild(d, shows.get(dir.name), path.join(REVIEW_DIR, rel))) continue;
      if (left++ < recheck) strays.push({ rel, suspect: false });
    }
  }
  work.push(...strays);
  console.log(`${TAG} ${suspects.size} suspect(s), ${disputed} shown review(s) whose copy names someone else, ${left} accepted or stray credit(s) whose page was never read; ${APPLY ? 'APPLY' : 'dry run'}`);

  const tally = {};
  const count = (k) => { tally[k] = (tally[k] || 0) + 1; };
  let refused = reprints.refused;
  if (reprints.undone.length) tally['reprint of another outlet undone'] = reprints.undone.length;
  const named = new Set(); // shows where a review got another name
  let paidLeft = PAID_MAX;
  const say = (rel, msg) => console.log(`${TAG} ${rel}: ${msg}`);
  for (const [rel, rec] of twoWay) {
    count('kept file freed from its copy');
    say(rel, 'pointed back at its own copy');
    if (!APPLY) continue;
    const w = safeWriteReview(path.join(REVIEW_DIR, rel), rec, { force: true });
    if (!w || w.wrote === false) { refused++; say(rel, `write refused: ${(w && w.skipped) || 'unknown'}`); }
  }
  for (const { rel, suspect } of work) {
    if (budget.exceeded()) { count('left for the next run'); continue; }
    const filePath = path.join(REVIEW_DIR, rel);
    const showId = rel.split('/')[0];
    const show = shows.get(showId);
    const d = read(rel);
    if (B.handSet(d)) { count('set by hand, left alone'); say(rel, `${d.criticName} was set by hand`); continue; }
    if (suspect && B.tooSoon(d, Date.now())) { count('waiting for another day'); continue; }
    let got = await readPage(d, show);
    if (got.blocked && suspect) {
      if (paidLeft-- <= 0) { count('left for the next run'); continue; } // no stamp: it has not had its try
      got = await readPage(d, show, { paid: true });
    }
    const what = B.decide(d, got.page, suspect);
    const write = (rec, to = filePath) => {
      if (!APPLY) return true;
      const w = safeWriteReview(to, rec, { force: true });
      if (!w || w.wrote === false) { refused++; say(rel, `write refused: ${(w && w.skipped) || 'unknown'}`); return false; }
      return true;
    };
    if (what === 'correct') {
      const name = got.page.only;
      const others = fs.readdirSync(path.dirname(filePath)).filter((n) => n.endsWith('.json') && n !== path.basename(filePath)).map((n) => { try { return [n, read(`${showId}/${n}`)]; } catch { return [n, null]; } });
      const twin = B.copyOf(d, name, others, (rec, file) => hasValidScore(rec) && isIncludableForRebuild(rec, show, path.join(path.dirname(filePath), file)));
      if (twin) {
        const writes = B.retire(d, path.basename(filePath), twin, others.find(([n]) => n === twin)[1], name);
        if (!writes.length) {
          count('not corrected (kept file set by hand)');
          say(rel, `the page names ${name}, but ${twin} was set by hand and points back here: both left alone`);
          write(B.apply(d, 'refused', undefined, `the page names ${name}; ${twin} was set by hand`));
          continue;
        }
        count('copy of a review already on file');
        say(rel, `the page names ${name}; ${twin} already holds that review`);
        writes.every(([n, rec]) => write(rec, path.join(path.dirname(filePath), n)));
        continue;
      }
      const taken = B.takeName(d, path.basename(filePath), name, others, isHeldCopy);
      if (taken) {
        count('corrected');
        say(rel, `${d.criticName} -> ${name}; ${taken.twin} was held as its copy`);
        // The held file is only retired once the shown one carries the right name.
        if (write(taken.shown)) { named.add(showId); write(taken.twinRecord, path.join(path.dirname(filePath), taken.twin)); }
        continue;
      }
      const r = applyPageByline(filePath, B.corrected(d, name), { showId, criticName: name, source: 'settle-cross-outlet', placeholderNamed: true, dryRun: !APPLY });
      if (!r.applied && r.reason === 'named-file-exists') {
        const rec = B.nameInPlace(d, name, others);
        if (rec) { count('corrected'); say(rel, `${d.criticName} -> ${name} (name set, file name kept)`); if (write(rec)) named.add(showId); continue; }
      }
      if (r.applied) named.add(showId);
      count(r.applied ? 'corrected' : `not corrected (${r.reason})`);
      say(rel, r.applied ? `${d.criticName} -> ${name}` : `the page names ${name}, not applied: ${r.reason}`);
      // Still listed by the audit: the page contradicts the name on show. Read again tomorrow, not every run.
      if (!r.applied) write(B.apply(d, 'refused', undefined, `the page names ${name}: ${r.reason}`));
      continue;
    }
    count({ confirm: 'confirmed', retry: 'unread, one more try another day', unverifiable: 'cannot be checked, name kept', keep: 'kept' }[what]);
    if (suspect && what !== 'confirm') say(rel, `${d.criticName}: ${got.why}`);
    write(B.apply(d, what, undefined, got.why));
  }
  if (APPLY) require('./lib/flag-copies-after-naming').flagCopiesAfterNaming(named);
  const line = Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing to read';
  console.log(`${TAG} ${line}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Doubtful critic credits checked on the page (BRO-10359)\n${line}\n`); } catch { /* cosmetic */ }
  }
  if (refused) { console.error(`${TAG} ${refused} write(s) refused`); process.exitCode = 1; }
}

module.exports = { undoReprints, readPage, auditSuspects, publishedDoubts };

if (require.main === module) {
  main().catch((err) => { console.error(`${TAG} ${err.stack || err.message}`); process.exitCode = 1; });
}
