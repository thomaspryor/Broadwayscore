#!/usr/bin/env node
/**
 * BRO-10447: file the Sunday Times reviews found on The Times' Sunday index
 * (sunday-times-backfill-fetch.js fills the cache). Each show's outcome is kept
 * in data/audit/sunday-times-backfill.json; a settled show is never searched again.
 * Usage: node scripts/sunday-times-backfill.js --cache=DIR --review-texts=DIR [--write]
 *        node scripts/sunday-times-backfill.js --coverage
 */
'use strict';
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const lib = require('./lib/sunday-times-backfill');
const { findStaleMergeFields } = require('./lib/stale-merge-check');
const { safeWriteReview, safeRenameReview, safeUnlinkReview } = require('./lib/review-write-guard');

if (require.main === module && process.argv.some((a) => a === '--help' || a === '-h')) {
  console.log('Usage: node scripts/sunday-times-backfill.js --cache=DIR --review-texts=DIR [--write] | --coverage');
  process.exit(0);
}

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || `=${d}`).split('=').slice(1).join('=');
const DATA = path.join(__dirname, '..', 'data');
const LEDGER = path.join(DATA, 'audit', 'sunday-times-backfill.json');
const load = (f, k) => { const j = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); return j[k] || j; };

/** A moved round-up page keeps only this show's part; scores read off the whole page go with the rest. */
function ownPart(d, show) {
  if (!d.fullText) return {};
  const sec = lib.sectionFor(show, { headline: '', text: d.fullText }, 'body');
  if (!sec || !sec.cut) return {};
  return {
    fullText: sec.text, textWordCount: sec.text.split(/\s+/).length, originalScore: sec.stars || undefined,
    assignedScore: undefined, llmScore: undefined, llmMetadata: undefined, ensembleData: undefined, allowCrossShowUrl: true,
  };
}

function moveMisfiled(show, textsDir, sundayLinks, write, touched) {
  const showId = show.id;
  const dir = path.join(textsDir, showId);
  if (!fs.existsSync(dir)) return null;
  for (const f of fs.readdirSync(dir).filter((n) => n.startsWith('times-uk--') && n.endsWith('.json'))) {
    const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (d.wrongShow || d.wrongProduction || d.duplicateOf) continue;
    if (!lib.isMisfiledSunday(d, sundayLinks.get(lib.articleKey(d.url)))) continue;
    const to = f.replace(/^times-uk--/, 'sunday-times--');
    if (fs.existsSync(path.join(dir, to))) continue;
    const moved = { ...d, outletId: 'sunday-times', outlet: 'The Sunday Times', ...ownPart(d, show) };
    if (write) {
      if (!safeRenameReview(path.join(dir, f), path.join(dir, to), { newData: moved }).wrote) continue;
      touched.written.push(path.join(dir, to));
      touched.deleted.push(path.join(dir, f));
    }
    return { file: to, critic: d.criticName, url: d.url };
  }
  return null;
}

function dropStubs(dir, write) {
  if (!fs.existsSync(dir)) return [];
  const stubs = fs.readdirSync(dir).filter((n) => n.startsWith('sunday-times--') && n.endsWith('.json')).map((n) => path.join(dir, n)).filter((p) => {
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    return !d.fullText && !d.originalScore && !d.wrongShow && !d.wrongProduction && !d.duplicateOf && !d.humanReviewScore
      && !Object.keys(d).some((k) => /excerpt|pullquote|aggregatorstars|assignedscore|thumb/i.test(k) && d[k]);
  });
  return stubs.map((file) => ({ file, body: fs.readFileSync(file, 'utf8') })).filter((s) => !write || safeUnlinkReview(s.file).wrote);
}

function main() {
  const shows = load('shows.json', 'shows');
  const reviews = load('reviews.json', 'reviews');
  if (process.argv.includes('--coverage')) {
    for (const [y, c] of Object.entries(lib.coverageByYear(shows, reviews))) {
      console.log(`${y}: ${c.held}/${c.shows} (${Math.round((100 * c.held) / c.shows)}%)`);
    }
    return;
  }
  const cache = arg('cache', '');
  const textsDir = arg('review-texts', '');
  if (!cache || !textsDir) throw new Error('--cache=DIR and --review-texts=DIR are required');
  const write = process.argv.includes('--write');
  const readCache = (f) => JSON.parse(fs.readFileSync(path.join(cache, f), 'utf8'));
  const index = readCache('sundays.json');
  const byUrl = readCache('articles.json');
  const articles = Object.entries(byUrl).map(([url, a]) => ({ url, ...a }));
  const missing = lib.missingShows(shows, reviews);
  let ledger = {};
  let unpushed = { written: [], deleted: [] }; // files of a run whose push failed: they are pushed by the next one
  try { const l = JSON.parse(fs.readFileSync(LEDGER, 'utf8')); ledger = l.shows; unpushed = l.unpushed || unpushed; } catch { /* first run */ }
  const saveLedger = (left) => { if (write) fs.writeFileSync(LEDGER, `${JSON.stringify({ shows: ledger, ...(left ? { unpushed: left } : {}) }, null, 2)}\n`); };

  const titles = new Map();
  for (const s of missing) for (const d of lib.sundaysFor(s.openingDate)) titles.set(d, [...(titles.get(d) || []), s.title]);
  const unread = [];
  for (const [d, links] of Object.entries(index)) {
    for (const l of links) if (!byUrl[l.url] && lib.isCandidateLink(l, titles.get(d) || [])) unread.push({ ...l, date: d });
  }
  const readSundays = new Set(Object.keys(index));

  const { createOrMergeReviewFile } = require('./lib/review-file-writer');
  const { criticForInitials, signOff } = require('./lib/times-round-up');
  const counts = {};
  const full = (l) => l.map((rel) => path.join(textsDir, rel));
  const touched = write ? { written: full(unpushed.written), deleted: full(unpushed.deleted) } : { written: [], deleted: [] };
  const sundayLinks = new Map(Object.values(index).flat().map((l) => [lib.articleKey(l.url), l]));
  for (const show of missing) {
    if (['found', 'moved', 'none'].includes(ledger[show.id]?.outcome)) continue;
    // Already on file under the daily's name: move it rather than look for another.
    const misfiled = moveMisfiled(show, textsDir, sundayLinks, write, touched);
    if (misfiled) {
      ledger[show.id] = { outcome: 'moved', searchedOn: new Date().toISOString().slice(0, 10), ...misfiled };
      counts.moved = (counts.moved || 0) + 1;
      console.log(`RESULT ${show.id} | MOVED ${misfiled.file} | ${misfiled.critic} | ${misfiled.url}`);
      continue;
    }
    const held = reviews.filter((r) => r.showId === show.id && r.outletId === 'times-uk').map((r) => r.url);
    const hit = lib.pickArticle(show, articles, held);
    const entry = { outcome: lib.outcomeFor(show, hit, readSundays, unread), searchedOn: new Date().toISOString().slice(0, 10) };
    if (hit && hit.section) {
      const { text, stars, cut } = hit.section;
      const signed = signOff(text.trim().split('\n').pop());
      const byline = /,| and |times/i.test(hit.byline || '') ? '' : hit.byline;
      const critic = (signed && (signed.name || criticForInitials(signed.initials, byline))) || byline || 'Unknown';
      // A textless stub would absorb the merge and keep its own url and byline: replace it.
      const stubs = dropStubs(path.join(textsDir, show.id), write);
      const res = createOrMergeReviewFile(show.id, {
        outlet: 'The Sunday Times', outletId: 'sunday-times', criticName: critic, url: hit.url, source: 'sunday-times-backfill',
        // One column URL is shared by the shows it reviews, each filing only its own part.
        fields: { fullText: text, textFetchedAt: new Date().toISOString(), publishDate: hit.date, ...(stars ? { originalScore: stars } : {}), ...(cut ? { allowCrossShowUrl: true } : {}) },
      }, { dryRun: !write, reviewTextsDir: textsDir });
      Object.assign(entry, { url: hit.url, date: hit.date, critic, match: hit.how, write: res.action, ...(res.reason ? { reason: res.reason } : {}), ...(res.heldOutRule ? { heldOutRule: res.heldOutRule } : {}) });
      // Nothing was filed in its place: the stub goes back.
      if (res.action === 'skipped') { if (write) for (const s of stubs) safeWriteReview(s.file, JSON.parse(s.body), { force: true }); }
      else if (write) for (const s of stubs) if (s.file !== res.filepath) touched.deleted.push(s.file);
      if (write && res.filepath && res.action !== 'skipped') touched.written.push(res.filepath);
      // A refused or suppressed write is not a held review: leave it to be looked at again.
      if (res.action === 'skipped') entry.outcome = 'refused';
      else if (res.heldOutRule) entry.outcome = 'held-out';
      // A merge fills blanks only: a file that kept its own link or text does not hold this review.
      else if (write && res.action === 'updated' && findStaleMergeFields({ url: hit.url, fullText: text }, JSON.parse(fs.readFileSync(res.filepath, 'utf8'))).length) entry.outcome = 'refused';
      console.log(`RESULT ${show.id} | ${critic} | ${hit.date} | ${hit.how}${cut ? ' cut' : ''} ${stars || ''} ${text.length}c | ${res.action} ${res.reason || ''} ${res.heldOutRule || ''} | ${hit.headline}`);
    } else if (hit) {
      Object.assign(entry, { url: hit.url, date: hit.date });
      console.log(`RESULT ${show.id} | NEEDS-SPLIT | ${hit.url}`);
    }
    counts[entry.outcome] = (counts[entry.outcome] || 0) + 1;
    ledger[show.id] = entry;
  }
  console.log(JSON.stringify(counts));
  const rels = (l) => l.map((f) => path.relative(textsDir, f));
  if (write && touched.written.length) {
    saveLedger({ written: rels(touched.written), deleted: rels(touched.deleted) }); // before the push, which throws when it fails
    // The recovery scripts' own commit-and-push: it throws unless the files reach the data repo.
    const { checkpointReviewTexts } = require('./lib/review-texts-checkpoint');
    const res = checkpointReviewTexts({ repoDir: textsDir, paths: touched.written, deleted: touched.deleted, message: 'data: file Sunday Times reviews found on The Times date index (BRO-10447)' });
    console.log(`checkpoint: pushed=${res.pushed} landed=${res.landed.length} notLanded=${res.notLanded.length}`);
    for (const n of res.notLanded) console.log(`  not landed: ${n.rel} (${n.why || ''})`);
  }
  saveLedger();
}

if (require.main === module) main();
