#!/usr/bin/env node
'use strict';
/**
 * verify-pending-recoupment-claims.js (BRO-9017 item 8)
 *
 * Removes the "a person must confirm" gate for pending recoupment claims whose cited page is on a trusted
 * publisher. For each pending row with a recouped claim, fetch the cited URL, run the same classifier the RSS
 * poller uses, and when it says this exact production recouped (high confidence, clean date) stamp the row
 * detectedBy 'pending-claim-verifier'. commercial-pending-daily passes that name to apply-commercial-pending
 * --auto-apply-claims-from, so the existing gate (host, date, production check) publishes it unattended.
 * Rows it cannot verify are left alone and keep waiting for the gate. It never writes commercial.json.
 *
 * A cited page that is not on a trusted publisher (a producer's own portfolio page, BRO-9171) is tried as a
 * production party's page: Claude, OpenAI and Gemini each read it, and decidePartyVote checks their answers
 * against the page, the show's IBDB producer credits and its grosses (see pending-claim-verify.js). At most
 * PARTY_ROWS_PER_RUN such rows a run, under --max-usd of model spend.
 *
 * Usage: node scripts/verify-pending-recoupment-claims.js [--dry-run] [--limit=N] [--max-usd=1]
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { MAIN_REPO_ROOT } = require('./lib/repo-root');
const {
  needsClaimVerification, citedUrlProblem, decideStamp, citedUrl, citedHostTrusted, hostnameOf,
  pagePlainText, pageDocTitle, ibdbProducerCredits, buildPartyPrompt, parsePartyReply, grossThroughMonth, decidePartyVote, GROSS_TO_CAP, publicHttpsUrl,
  partyVoteSplit, buildPartySecondRoundPrompt, partyRecheckDays,
} = require('./lib/pending-claim-verify');

const { TRUSTED_RECOUPMENT_HOSTS } = require('./lib/trusted-recoupment-domains');

const PARTY_ROWS_PER_RUN = 5;
// A row whose party check failed is not read again for this many days (3 model calls and an IBDB fetch each time),
// so failing rows never hold the per-run cap away from the rest of the queue.
const PARTY_PAGE_CHARS = 12000;

// Fails loudly: a missing or broken grosses/commercial file must stop the party path, never read as zero grosses.
function readJson(name) {
  return JSON.parse(fs.readFileSync(dataFile(name), 'utf8'));
}

async function fetchHtml(fetchPage, url) {
  const f = await fetchPage(url, { timeout: 25000 });
  return typeof f === 'string' ? f : (f && f.content) || '';
}

/**
 * The cited page, or the canonical page it names on another host. A producer's squarespace preview address declares
 * its real domain as canonical, so the verified fetch refuses it as url_mismatch; then the canonical address is
 * fetched (and verified) on its own and becomes the page every later check reads.
 * @returns {Promise<{html:string, url:string}>}
 */
async function fetchCitedPage(fetchPage, url) {
  try { return { html: await fetchHtml(fetchPage, url), url }; } catch (first) {
    const { verifyFetchedUrl, wasUrlMismatch } = require('./lib/scraper');
    // Only a page that loaded but named another address is worth a second read; a 404, a block or a timeout is not
    // (each read runs the paid fetch chain).
    if (!wasUrlMismatch(url)) throw first;
    let raw = '';
    try { raw = await fetchHtml((u, o) => fetchPage(u, { ...o, skipVerify: true }), url); } catch { throw first; }
    const vr = verifyFetchedUrl(raw, url);
    const actual = vr && vr.reason === 'url_mismatch' && publicHttpsUrl(vr.actual) ? vr.actual : null;
    if (!actual || actual === url) throw first;
    console.log(`    cited page names ${actual} as its address; reading that page`);
    return { html: await fetchHtml(fetchPage, actual), url: actual };
  }
}

/**
 * The party-page vote for one row, or {ok:false, reason}. Fails closed: a missing IBDB link, a failed IBDB fetch,
 * no capitalization or fewer than two answering models all hold the row.
 */
async function partyVote({ url, show, slug, html, verdict, fetchPage, voters, weeks, commercial }) {
  // Everything that can fail without a model call is checked first (no IBDB fetch, no votes on a row that must hold).
  if (!verdict || /^LLM error|unfetched/.test(verdict.reason || '')) return { ok: false, retryable: true, reason: `classifier unavailable (${(verdict && verdict.reason) || 'no answer'})` };
  if (verdict.recouped !== true) return { ok: false, reason: 'the page does not say the show recouped' };
  if (verdict.productionMatch !== 'exact' || verdict.confidence !== 'high') return { ok: false, reason: `classifier read: ${verdict.productionMatch || 'unknown'} production, ${verdict.confidence || 'unknown'} confidence` };
  if (!show.ibdbUrl) return { ok: false, reason: 'the show has no IBDB link to check the producers against' };
  const rec = (commercial.shows || {})[slug] || {};
  // Our own estimate of the capitalization proves nothing about a recoupment.
  const capitalization = rec.isEstimate && rec.isEstimate.capitalization === true ? NaN : Number(rec.capitalization);
  const gross = grossThroughMonth(weeks, slug, verdict.recoupedDate, show.previewsStartDate || show.openingDate || null);
  if (!(capitalization > 0)) return { ok: false, reason: 'no reported capitalization to compare the grosses with' };
  if (!(gross / capitalization >= GROSS_TO_CAP)) return { ok: false, reason: `grosses through the recoup month are ${(gross / capitalization).toFixed(2)}x capitalization, under ${GROSS_TO_CAP}x` };
  let ibdbHtml = '';
  try { ibdbHtml = await fetchHtml(fetchPage, show.ibdbUrl); } catch (e) { return { ok: false, retryable: true, reason: `IBDB fetch failed (${e.message})` }; }
  const ibdbCredits = ibdbProducerCredits(ibdbHtml);
  const { describeProduction } = require('./lib/recoupment-classify');
  const pageText = pagePlainText(html);
  const prompt = buildPartyPrompt({ title: show.title, production: describeProduction(show), url, pageText: pageText.slice(0, PARTY_PAGE_CHARS) });
  const { castVote } = require('./lib/model-vote');
  const logVotes = (vs, label) => { for (const v of vs) console.log(`    ${label}${v.model}: ${v.verdict ? `${v.verdict.verdict}, partners: ${v.verdict.partners.join(' | ') || 'none'}` : `no answer (${v.error || 'unreadable'})`}`); };
  let votes = await castVote(voters, prompt, parsePartyReply);
  logVotes(votes, '');
  let round = 1;
  // BRO-9378: a split goes to a second round where each model sees the others' answers and reasons (the review
  // pipeline's pattern). Without it a split held the claim for good: the weekly recheck asked the same question.
  if (partyVoteSplit(votes)) {
    const first = votes;
    votes = await castVote(voters, buildPartySecondRoundPrompt(prompt, first), parsePartyReply);
    logVotes(votes, 'round 2 ');
    round = 2;
    // Every first-round answerer must answer again, or a dissenter that errors would leave a "unanimous" yes behind.
    const missing = first.filter((v) => v && v.verdict && !votes.some((w) => w && w.model === v.model && w.verdict));
    if (missing.length) return { ok: false, retryable: true, round, reason: `second round: ${missing.map((m) => m.model).join(', ')} did not answer` };
  }
  console.log(`    IBDB producer credits: ${ibdbCredits.length} chars`);
  const month = String(verdict.recoupedDate || '').slice(0, 7);
  return { ...decidePartyVote({ votes, pageText, docTitle: pageDocTitle(html), title: show.title, ibdbCredits, gross, capitalization, recoupedDate: month }), round };
}

function dataFile(name) {
  const local = path.join(process.cwd(), 'data', name);
  return fs.existsSync(local) ? local : path.join(MAIN_REPO_ROOT, 'data', name);
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  const limit = Number((process.argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || 20;
  const maxUsdArg = process.argv.find((a) => a.startsWith('--max-usd='));
  const maxUsd = maxUsdArg ? Number(maxUsdArg.split('=')[1]) : 1;
  if (!Number.isFinite(maxUsd) || maxUsd < 0) { console.error(`[verify-pending-claims] bad --max-usd: ${maxUsdArg}`); process.exit(2); }
  const pendingPath = dataFile('commercial-pending-review.json');
  if (!fs.existsSync(pendingPath)) { console.log('[verify-pending-claims] no pending file'); return; }
  const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  const shows = JSON.parse(fs.readFileSync(dataFile('shows.json'), 'utf8')).shows;
  const rows = Object.entries(pending.shows || {}).filter(([, r]) => needsClaimVerification(r));
  console.log(`[verify-pending-claims] ${rows.length} pending recoupment claim(s) to check`);
  if (!rows.length) return;
  if (!process.env.OPENAI_API_KEY) { console.log('[verify-pending-claims] OPENAI_API_KEY not set, nothing verified'); return; }
  const { buildShowKeyIndex, resolveCommercialSlug } = require('./lib/commercial-slug-key');
  const keyIndex = buildShowKeyIndex(shows);
  const { fetchPage, cleanup } = require('./lib/scraper');
  const { classifyArticle } = require('./lib/recoupment-classify');
  const { createRunBudget } = require('./lib/run-budget');
  const budget = createRunBudget(12); // wall-clock cap: leave the rest pending for the next daily run
  const archivePath = dataFile('commercial-pending-archive.json');
  let archive = { shows: {} };
  try { archive = JSON.parse(fs.readFileSync(archivePath, 'utf8')); if (!archive.shows) archive.shows = {}; } catch { /* new archive */ }
  let stamped = 0, held = 0, calls = 0, archivedFigures = 0, partyRows = 0, partyChecked = 0;
  let party = null; // voters and data, built on the first party-page row
  for (const [key, row] of rows) {
    // Same resolver the apply step uses, so the production verified here is the production written to.
    const { show, slug } = resolveCommercialSlug(key, row, keyIndex);
    if (!show) { console.log(`  hold ${key}: no show record`); held++; continue; }
    const problem = citedUrlProblem(row);
    if (problem) { console.log(`  hold ${key}: ${problem}`); held++; continue; }
    if (budget.exceeded()) { console.log(`  hold ${key}: run budget used, next run continues`); held++; continue; }
    if (calls >= limit) { console.log(`  hold ${key}: per-run cap (${limit}) reached`); held++; continue; }
    const lastParty = row.partyCheck && Date.parse(row.partyCheck.at);
    const recheckDays = partyRecheckDays(row.partyCheck);
    if (!citedHostTrusted(row) && lastParty && Date.now() - lastParty < recheckDays * 864e5) { console.log(`  hold ${key}: party check failed ${row.partyCheck.at.slice(0, 10)} (${row.partyCheck.reason}); retried after ${recheckDays} days`); held++; continue; }
    if (!citedHostTrusted(row) && partyRows >= PARTY_ROWS_PER_RUN) { console.log(`  hold ${key}: party-page cap (${PARTY_ROWS_PER_RUN}) reached, next run continues`); held++; continue; }
    let html = '', url = citedUrl(row);
    try { ({ html, url } = await fetchCitedPage(fetchPage, url)); }
    catch (e) { console.log(`  hold ${key}: fetch failed (${e.message})`); held++; continue; }
    calls++;
    const trusted = TRUSTED_RECOUPMENT_HOSTS.has(hostnameOf(url));
    const verdict = await classifyArticle(show.title, url, html, { show });
    let vote = null;
    if (!trusted) {
      partyRows++;
      if (!party) {
        const { buildVoters } = require('./lib/model-vote');
        try {
          party = { ...buildVoters({ maxUsd, claudeMaxTokens: 1200 }), weeks: readJson('grosses-history.json').weeks, commercial: readJson('commercial.json') };
          if (!party.weeks || !party.commercial.shows) throw new Error('no weeks or no shows in the file');
        } catch (e) {
          console.log(`::warning::party-page checks cannot run (grosses-history.json / commercial.json: ${e.message}); party rows held`);
          party = { unavailable: true, totalUsd: () => 0 };
        }
      }
      if (party.unavailable) { console.log(`  hold ${key}: party-page checks unavailable this run`); held++; continue; }
      vote = await partyVote({ url, show, slug, html, verdict, fetchPage, voters: party.voters, weeks: party.weeks, commercial: party.commercial });
      if (!vote.ok) {
        console.log(`    party check: ${vote.reason}`);
        // A service failure (classifier, IBDB, too few model answers) is retried next run; only a real answer waits.
        if (!vote.retryable) { row.partyCheck = { at: new Date().toISOString(), reason: vote.reason, round: vote.round || 1 }; partyChecked++; }
      }
    }
    const d = decideStamp(row, verdict, vote, { url });
    if (!d.ok) { console.log(`  hold ${key}: ${d.reason}`); held++; continue; }
    console.log(`  STAMP ${key}: recouped ${d.stamp.recoupedDate} (${d.stamp.sourceHost}${vote ? `, party ${vote.party}, ${vote.models.join('+')}, grosses ${vote.grossRatio}x cap` : ''}) ${url}`);
    // Keep the set-aside figures durable: the apply step deletes the whole pending row, so archive them with a reason.
    if (!dry && d.stamp.heldFigures) {
      archive.shows[`${key}__held-figures-${d.stamp.claimVerifiedAt.slice(0, 10)}`] = { ...d.stamp.heldFigures, archivedAt: d.stamp.claimVerifiedAt, archiveReason: 'figures not read from the verified recoupment page; claim published alone, figures need their own cited source (BRO-9017)' };
      archivedFigures++;
    }
    delete row.partyCheck;
    for (const f of d.removeFields) delete row[f];
    Object.assign(row, d.stamp);
    stamped++;
  }
  if (!dry && (stamped || partyChecked)) {
    if (archivedFigures) fs.writeFileSync(archivePath, JSON.stringify(archive, null, 2) + '\n');
    fs.writeFileSync(pendingPath, JSON.stringify(pending, null, 2) + '\n');
  }
  console.log(`[verify-pending-claims] checked ${calls}, stamped ${stamped}, held ${held}${party ? `, model spend $${party.totalUsd().toFixed(2)}` : ''}${dry ? ' (dry run, nothing written)' : ''}`);
  try { await cleanup(); } catch { /* none */ }
}

main().catch((e) => { console.error(e); process.exit(1); });
