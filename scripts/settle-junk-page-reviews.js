#!/usr/bin/env node
'use strict';
/**
 * settle-junk-page-reviews.js (BRO-10085): brings back reviews that a listing site quotes and that we hid because the
 * page we stored for them was some other page. Rules: scripts/lib/junk-page-settlement.js. Runs in enrich-reviews.yml
 * every 6h, before the review-texts push.
 *
 *   node scripts/settle-junk-page-reviews.js [--apply] [--show=ID] [--limit=60] [--max-usd=2] [--json=PATH] [--list]
 *
 * Dry run by default (votes are still cast; nothing is written). --list prints the candidates without voting. Prints
 * file names, rules, actions and vote counts only, never review text (public CI logs). Exit 1 only when a write was
 * refused or reverted.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
const { hasHelpFlag } = require('./lib/cli-help.js');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exit(0);
}
const fs = require('fs');
const path = require('path');
const J = require('./lib/junk-page-settlement');
const { isTwoToOne, splitEvidence } = require('./lib/junk-page-split-evidence');

const ROOT = path.join(__dirname, '..');
const REVIEW_DIR = path.join(ROOT, 'data', 'review-texts');
const SHARED_SHOWS = 3; // the same text under this many differently titled shows is nobody's review
const NEIGHBOUR_DAYS = 45;

/** Every hidden review with a listed quote its stored page does not hold. */
function collectCandidates({ shows, reviewDir = REVIEW_DIR, only = null }) {
  const { explainExclusion } = require('./lib/review-guards');
  const { explainWithMarketGate } = require('./lib/own-run-holds'); // explainExclusion plus the rebuild's market gate
  const { listShowDirs } = require('./lib/list-show-dirs');
  const { isReviewTextSidecar } = require('./lib/review-text-sidecars');
  const byId = Object.fromEntries(shows.map((s) => [s.id, s]));
  const quoted = [];
  const titlesByBody = new Map();
  const criticShows = new Map(); // "outlet|critic" -> shows with a file: does this critic write for this outlet?
  let scanned = 0;
  for (const id of listShowDirs(reviewDir, { silent: true })) {
    const show = byId[id];
    if (!show) continue;
    for (const f of fs.readdirSync(path.join(reviewDir, id))) {
      if (!f.endsWith('.json') || isReviewTextSidecar(f)) continue;
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(reviewDir, id, f), 'utf8')); } catch { continue; }
      scanned++;
      const ck = criticKey(d);
      if (ck && !d.fabricatedEntry && !d.wrongAttribution) (criticShows.get(ck) || criticShows.set(ck, new Set()).get(ck)).add(id);
      const h = d.fullText && d.fullText.length > 200 ? J.textHash(d.fullText) : null;
      if (h) {
        if (!titlesByBody.has(h)) titlesByBody.set(h, new Set());
        titlesByBody.get(h).add(String(show.title || id).toLowerCase());
      }
      if ((only && id !== only) || !J.listedQuotes(d).length) continue;
      quoted.push({ show, file: `${id}/${f}`, hash: h });
    }
  }
  const rows = [];
  const blocked = {};
  for (const q of quoted) {
    const filePath = path.join(reviewDir, q.file);
    const d = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const rule = explainExclusion(d, q.show, filePath) || (J.junkPageReturned(d, q.show) ? J.RETURNED_RULE : null);
    // Combined reviews (one article on two or three shows) carry their own marks and are left alone.
    const sharedBody = !!q.hash && !d.isCombinedReview && !d.allowCrossShowDuplicate && titlesByBody.get(q.hash).size >= SHARED_SHOWS;
    if (!rule && !sharedBody) continue;
    const c = J.junkPageCase(d, { rule, sharedBody, show: q.show });
    if (!c.ok) continue;
    if (!wayOut(d, q.show, () => evidenceFor({ reviewDir, show: q.show, file: q.file }, d, { shows, criticShows }))) continue;
    if (quotedByLiveTwin(reviewDir, q, d, explainExclusion)) continue;
    // Another rule would still hide it after a yes: no vote is paid for, and it is looked at again once that rule lifts.
    const { still } = releaseRecord(d, q.show, filePath, { rule: rule || 'sharedBody', votes: null, explain: explainWithMarketGate });
    if (still) { blocked[still] = (blocked[still] || 0) + 1; continue; }
    rows.push({ show: q.show, file: q.file, rule: rule || 'sharedBody', failures: (d[J.STAMP] && d[J.STAMP].failures) || 0 });
  }
  return { rows, scanned, titlesByBody, criticShows, blocked };
}

/**
 * What this run may do with the record as it stands now: 'vote', 'replay' (the stored unanimous yes still holds), 'split'
 * (the stored 2-to-1 vote, settled by the record) or null (nothing: it stays as it is).
 * A review the models did not all accept comes back only while its own record backs it, checked afresh each time: a
 * corrected date or link can change it, and so can another review of the outlet being counted. That holds for a second
 * vote too (taken once, when the first was cast without the venue's old names): asking again on the quote alone let
 * through reviews of other runs (Giant, Indecent).
 * @param {() => {ok:boolean, why:string}} evidence
 */
function wayOut(d, show, evidence) {
  if (!J.settled(d)) return { how: 'vote' };
  const split = isTwoToOne((d[J.STAMP] || {}).votes);
  const released = J.releasedBefore(d);
  if (released && !split) return { how: 'replay' };
  if (!split && !J.votedWithoutVenueNames(d, show)) return null;
  const e = evidence();
  return e.ok ? { how: split ? 'split' : 'vote', why: e.why } : null;
}

/** The outcome of a cast vote: J.decide, except that two yeses and one no go by the record. */
function decideVote(votes, counts, evidence) {
  if (!isTwoToOne(counts)) return { decision: J.decide(votes), why: null };
  const e = evidence();
  return { decision: e.ok ? 'release' : 'stands', why: e.why };
}

function criticKey(d) {
  const { normalizeOutlet } = require('./lib/review-normalization');
  const critic = String(d.criticName || '').toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim();
  return critic ? `${normalizeOutlet(d.outletId || d.outlet || '')}|${critic}` : null;
}

/** junk-page-split-evidence.js with what it needs from the corpus: other productions, the critic's other shows, the outlet's copies. */
function evidenceFor({ reviewDir = REVIEW_DIR, show, file }, d, { shows, criticShows }) {
  const { siblingProductions } = require('./lib/held-out-settlement');
  const seen = criticShows.get(criticKey(d)) || new Set();
  return splitEvidence(d, show, {
    quotes: J.listedQuotes(d).map((q) => q.text),
    siblings: siblingProductions(show, shows, Infinity),
    criticShows: seen.size - (seen.has(show.id) ? 1 : 0),
    outletCounted: outletCounted(reviewDir, show, file, d),
  });
}

/** Another file of this outlet is counted for this show. */
function outletCounted(reviewDir, show, file, d) {
  const { normalizeOutlet } = require('./lib/review-normalization');
  const { explainExclusion } = require('./lib/review-guards');
  const { isReviewTextSidecar } = require('./lib/review-text-sidecars');
  const outlet = normalizeOutlet(d.outletId || d.outlet || '');
  const [id, own] = file.split('/');
  return fs.readdirSync(path.join(reviewDir, id)).some((f) => {
    if (!f.endsWith('.json') || f === own || isReviewTextSidecar(f)) return false;
    const fp = path.join(reviewDir, id, f);
    let t;
    try { t = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return false; }
    return !!t && normalizeOutlet(t.outletId || t.outlet || '') === outlet && !explainExclusion(t, show, fp);
  });
}

/** The same outlet already has a counted copy of this review (same quote in its text or its own quotes). */
function quotedByLiveTwin(reviewDir, q, d, explain) {
  const { normalizeOutlet } = require('./lib/review-normalization');
  const outlet = normalizeOutlet(d.outletId || d.outlet || '');
  const [id, own] = q.file.split('/');
  for (const f of fs.readdirSync(path.join(reviewDir, id))) {
    if (!f.endsWith('.json') || f === own) continue;
    let t;
    try { t = JSON.parse(fs.readFileSync(path.join(reviewDir, id, f), 'utf8')); } catch { continue; }
    if (!t || normalizeOutlet(t.outletId || t.outlet || '') !== outlet) continue;
    const held = [t.fullText, ...J.listedQuotes(t).map((x) => x.text)].filter(Boolean).join(' \n ');
    if (J.listedQuotes(d).some((x) => J.quoteInBody(x.text, held)) && !explain(t, q.show, path.join(reviewDir, id, f))) return true;
  }
  return false;
}

function neighbours(show, shows) {
  const t = Date.parse(show.openingDate) || 0;
  if (!t) return [];
  return shows.filter((o) => o.id !== show.id && o.category === show.category && o.title !== show.title && Math.abs((Date.parse(o.openingDate) || 0) - t) <= NEIGHBOUR_DAYS * 864e5)
    .sort((a, b) => Math.abs(Date.parse(a.openingDate) - t) - Math.abs(Date.parse(b.openingDate) - t)).map((o) => o.title);
}

/** The record to write for a release, or null when some other rule still hides it (then nothing may change). */
function releaseRecord(d, show, filePath, { rule, votes, explain, again = false, evidence = null }) {
  let next = J.setJunkPageAside(d, { rule, votes, again, evidence });
  let still = explain(next, show, filePath);
  if (J.LINK_RULES.has(still)) { next = J.dropJunkLink(next); still = explain(next, show, filePath); }
  return { next: still ? null : next, still };
}

async function main() {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
  const APPLY = process.argv.includes('--apply');
  const LIMIT = Number(arg('limit') || 60);
  const MAX_USD = Number(arg('max-usd') || 2);
  const { explainWithMarketGate } = require('./lib/own-run-holds'); // explainExclusion plus the rebuild's market gate
  const { safeWriteReview } = require('./lib/review-write-guard');
  const { siblingProductions } = require('./lib/held-out-settlement');
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { assertCorpusScanned } = require('./lib/corpus-scan-guard');

  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows || [];
  const { rows, scanned, blocked, criticShows } = collectCandidates({ shows, only: arg('show') });
  assertCorpusScanned(scanned, { gate: !arg('show') }); // an empty corpus must not read as "nothing to settle"
  rows.sort((a, b) => a.failures - b.failures);
  const byRule = {};
  for (const r of rows) byRule[r.rule] = (byRule[r.rule] || 0) + 1;
  console.log(`[settle-junk-page] ${rows.length} hidden review(s) whose stored page is not the review a listing quotes: ${Object.entries(byRule).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}; also hidden by another rule: ${Object.entries(blocked).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
  if (process.argv.includes('--list')) { for (const r of rows) console.log(`${r.rule}\t${r.file}`); return; }
  const { voters, totalUsd } = buildVoters({ maxUsd: MAX_USD });
  console.log(`[settle-junk-page] voters: ${voters.map((v) => v.model).join(', ') || 'none'}; ${APPLY ? 'APPLY' : 'dry run'}`);
  if (voters.length < 2) console.log('[settle-junk-page] fewer than two voters: only stored answers can be settled this run');

  const results = [];
  let writeProblems = 0;
  const queue = rows.slice(0, LIMIT);
  const work = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      if (totalUsd() >= MAX_USD) { results.push({ file: row.file, rule: row.rule, action: 'deferred (spend cap)' }); continue; }
      const filePath = path.join(REVIEW_DIR, row.file);
      const raw = fs.readFileSync(filePath, 'utf8');
      const d = JSON.parse(raw);
      const evidence = () => evidenceFor(row, d, { shows, criticShows });
      const way = wayOut(d, row.show, evidence); // asked of the record just read, not of the list made earlier
      if (!way) { results.push({ file: row.file, rule: row.rule, action: 'kept (its record no longer backs it)' }); continue; }
      const voting = way.how === 'vote';
      if (voting && voters.length < 2) { results.push({ file: row.file, rule: row.rule, action: 'deferred (fewer than two voters)' }); continue; }
      const votes = voting ? await castVote(voters, J.buildQuotePrompt(row.show, d, { siblings: siblingProductions(row.show, shows), otherShows: neighbours(row.show, shows) }), J.parseVerdict) : [];
      const counts = {};
      for (const v of votes) counts[v.verdict || 'none'] = (counts[v.verdict || 'none'] || 0) + 1;
      const { decision, why } = voting ? decideVote(votes, counts, evidence) : { decision: 'release', why: way.why || null };
      const byRecord = isTwoToOne(voting ? counts : d[J.STAMP].votes);
      let action = byRecord ? `${decision} (2 of 3: ${why})` : decision;
      let next;
      if (decision === 'release') {
        const r = releaseRecord(d, row.show, filePath, { rule: row.rule, votes: voting ? counts : d[J.STAMP].votes, explain: explainWithMarketGate, again: way.how !== 'vote' && J.releasedBefore(d), evidence: byRecord ? why : null });
        if (r.next) next = r.next;
        else { results.push({ file: row.file, rule: row.rule, action: `kept (also hidden by ${r.still})` }); continue; }
      } else next = J.stampVerdict(d, { decision, votes: counts });
      if (APPLY) {
        if (fs.readFileSync(filePath, 'utf8') !== raw) { results.push({ file: row.file, rule: row.rule, action: 'deferred (file changed during the vote)' }); continue; }
        const w = safeWriteReview(filePath, next);
        if (!w || w.wrote === false) { action += ` [write refused: ${(w && w.skipped) || 'unknown'}]`; writeProblems++; }
        else {
          const back = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          const lost = [...Object.keys((next[J.ASIDE] || {}).cleared || {}).filter((f) => f !== 'contentTier' && f !== 'contentTierReason' && back[f] && JSON.stringify(back[f]) === JSON.stringify(d[f])),
            ...(back[J.STAMP] && back[J.STAMP].at === next[J.STAMP].at ? [] : [J.STAMP])];
          if (lost.length) {
            // Turns the run red. The file stays a candidate, and the next run applies the same answer again.
            action += ` [write partly reverted: ${lost.join(', ')}]`; writeProblems++;
          }
        }
      }
      const tally = votes.map((v) => `${v.model}=${v.verdict || `err${v.error ? `[${String(v.error).slice(0, 60)}]` : ''}`}`).join(' ');
      results.push({ file: row.file, rule: row.rule, action, votes: tally });
      console.log(`[settle-junk-page] ${row.rule} ${row.file}: ${action} (${tally})`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, work));
  const kinds = {};
  for (const x of results) { const k = String(x.action).split(/[ (]/)[0]; kinds[k] = (kinds[k] || 0) + 1; }
  console.log(`[settle-junk-page] summary: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing to settle'}; model spend ~$${totalUsd().toFixed(3)}`);
  if (APPLY && results.some((x) => /fewer than two voters/.test(x.action))) process.exitCode = 1;
  if (rows.length > LIMIT) console.log(`[settle-junk-page] ${rows.length - LIMIT} left for the next run (--limit=${LIMIT})`);
  if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify({ apply: APPLY, results, usd: totalUsd() }, null, 2));
  if (writeProblems) { console.error(`[settle-junk-page] ${writeProblems} write(s) refused or reverted; see the lines above`); process.exitCode = 1; }
}

module.exports = { collectCandidates, releaseRecord, neighbours, evidenceFor, wayOut, decideVote };

if (require.main === module) {
  main().catch((err) => { console.error(`[settle-junk-page] ${err.stack || err.message}`); process.exitCode = 1; });
}
