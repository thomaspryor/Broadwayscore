'use strict';
/**
 * detect-revivals-settle.js (BRO-9851): settles IBDB revival findings without a person.
 * Before this, more than 5 findings made detect-revivals-ibdb.js exit 1 until someone re-ran it with --force.
 *
 *   reject  : no IBDB production opened before the show's own opening (same run or later = transfer / same run)
 *   accept  : an IBDB production opened 3+ years earlier and closed before the show opened (the same rule as
 *             revival-title-gap.js), or the model vote agrees on "revival" for a closer call
 *   pending : a closer call with no vote quorum; stays unchecked and is retried next run
 */
const MIN_GAP_YEARS = 3;
const yearOf = (d) => { const y = parseInt(String(d || '').slice(0, 4), 10); return Number.isFinite(y) ? y : null; };

/** { isRevival:true|false|null, reason } from a vote list (same quorum rule as transfer-vote.settle). */
function quorum(votes) {
  const read = (votes || []).map((v) => v && v.verdict).filter((v) => v === 'revival' || v === 'not');
  if (read.length < 2) return { outcome: 'no-quorum' };
  if (read.some((v) => v !== read[0])) return { outcome: 'split' };
  return { outcome: 'decided', verdict: read[0] };
}

function parseVerdict(text) {
  const objs = String(text || '').match(/\{[^{}]*\}/g) || [];
  for (let i = objs.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(objs[i]).verdict;
      if (v === 'revival' || v === 'not') return v;
    } catch { /* next */ }
  }
  return null;
}

function buildPrompt(show, prior) {
  return `Is this current production a REVIVAL of an earlier production of the same work, or the same run / a new work with a coincidentally shared title?
Current: "${show.title}", opened ${show.openingDate || show.previewsStartDate || 'unknown'}, ${show.venue || 'unknown venue'}.
Earlier IBDB productions with the same title: ${prior.map((p) => `${p.url} (opened ${p.openingDate}, closed ${p.closingDate || 'unknown'})`).join('; ')}.
Reply with one JSON object only: {"verdict":"revival"|"not","why":"<one line>"}`;
}

/**
 * @param {{id,title,urls}} finding
 * @param {object} show
 * @param {{getDates:(url)=>Promise<{openingDate?:string,closingDate?:string}>, vote?:(prompt)=>Promise<Array>}} deps
 * @returns {Promise<{decision:'accept'|'reject'|'pending', reason:string}>}
 */
async function settleFinding(finding, show, { getDates, vote }) {
  const showYear = yearOf(show.openingDate) || yearOf(show.previewsStartDate);
  const prior = [];
  let unknownDates = 0;
  for (const url of finding.urls || []) {
    let d = {};
    try { d = (await getDates(url)) || {}; } catch { d = {}; }
    const y = yearOf(d.openingDate);
    if (y === null) { unknownDates++; continue; }
    if (showYear === null || y < showYear) prior.push({ url, openingDate: d.openingDate, closingDate: d.closingDate || null });
  }
  if (prior.length === 0 && unknownDates > 0) {
    return { decision: 'pending', reason: `${unknownDates} IBDB page(s) gave no opening date; retry next run` };
  }
  if (prior.length === 0) {
    return { decision: 'reject', reason: `no IBDB production opened before ${showYear || 'the show'} (same run or later)` };
  }
  const clear = prior.find((p) => {
    const gap = showYear === null ? 0 : showYear - yearOf(p.openingDate);
    const closed = yearOf(p.closingDate);
    return gap >= MIN_GAP_YEARS && closed !== null && (showYear === null || closed < showYear);
  });
  if (clear) return { decision: 'accept', reason: `IBDB production opened ${clear.openingDate}, closed ${clear.closingDate} (${clear.url})` };
  if (!vote) return { decision: 'pending', reason: 'close call and no voters available' };
  let votes;
  try { votes = await vote(buildPrompt(show, prior)); } catch (e) { return { decision: 'pending', reason: `vote failed: ${String(e.message || e).slice(0, 80)}` }; }
  const q = quorum(votes);
  if (q.outcome === 'decided') {
    return q.verdict === 'revival'
      ? { decision: 'accept', reason: `model vote agreed revival (${prior[0].url})` }
      : { decision: 'reject', reason: 'model vote agreed not a revival' };
  }
  return { decision: 'pending', reason: `close call, vote ${q.outcome}` };
}

/**
 * Settle every finding. Never throws, never waits for a person; stops early at `deadline` (ms epoch) and leaves
 * the rest pending. Returns { accepted:[finding], rejected:[finding+reason], pending:[finding] }.
 */
async function settleAll(findings, showsById, deps, { deadline = Infinity, log = () => {} } = {}) {
  const out = { accepted: [], rejected: [], pending: [] };
  for (const c of findings) {
    const show = showsById(c.id);
    let r;
    if (!show) r = { decision: 'pending', reason: 'show missing' };
    else if (Date.now() > deadline) r = { decision: 'pending', reason: 'time budget reached' };
    else {
      try { r = await settleFinding(c, show, deps); } catch (e) { r = { decision: 'pending', reason: `error: ${String(e.message || e).slice(0, 80)}` }; }
    }
    log(c, r);
    if (r.decision === 'accept') out.accepted.push(c);
    else if (r.decision === 'reject') out.rejected.push({ ...c, reason: r.reason });
    else out.pending.push(c);
  }
  return out;
}

module.exports = { settleAll, settleFinding, quorum, parseVerdict, MIN_GAP_YEARS };
