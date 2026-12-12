'use strict';
/**
 * Append-only per-night ledger for the opening-night lane (BRO-4210; design:
 * docs/opening-night-autonomy-review-2026-09-28.md section 6).
 *
 * One JSON line per state change of one review on one night:
 *   discovered -> fetched -> scored -> rebuilt -> deployed -> verified-live
 * The KPI is time-to-live per review (first `discovered` to first `verified-live`),
 * computed from this file and nothing else. stage-latency.jsonl measured stage
 * latencies; none of it answered "when could a reader see this review".
 *
 * Append-only on purpose: nothing rewrites or deletes a line, so a stage that
 * was reached stays reached, and a crash between stages leaves an honest
 * record. Readers take the FIRST timestamp per (review, stage), so a retry that
 * logs a stage twice cannot move a review's time-to-live. One appendFileSync of
 * a single short line is atomic enough for one writer; the lane is the single
 * writer by design.
 *
 * Pure functions plus one thin fs wrapper. The directory is a parameter: where
 * the ledger lives (repo data dir, runner temp, a fixture dir) is the caller's
 * decision.
 */
const fs = require('fs');
const path = require('path');

const STAGES = ['discovered', 'fetched', 'scored', 'rebuilt', 'deployed', 'verified-live'];
// BRO-8909 stage 3: stages that only some nights have. store-live = the review is served by the show-refresh store
// (or the deploy, meta.via says which) before verified-live; only the lane's store refresh in mode on stamps it. Kept
// out of STAGES so a night without it never reports a skipped stage, and verified-live stays the acceptance bar.
const OPTIONAL_STAGES = ['store-live'];
const KNOWN_STAGES = [...STAGES, ...OPTIONAL_STAGES];
const DEFAULT_MAX_MS = 20 * 60 * 1000; // first acceptance bar: URL seen to live in under 20 minutes

function ledgerPath(dir, show, night) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(show || ''))) throw new Error(`ledger: bad show id "${show}"`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(night || ''))) throw new Error(`ledger: bad night "${night}" (want YYYY-MM-DD)`);
  return path.join(dir, `${show}-${night}.jsonl`);
}

/** Validate and normalise one event. Throws on anything that would make the ledger ambiguous. */
function buildEvent({ show, night, reviewKey, stage, at, meta } = {}) {
  if (!KNOWN_STAGES.includes(stage)) throw new Error(`ledger: unknown stage "${stage}"`);
  if (!reviewKey || typeof reviewKey !== 'string') throw new Error('ledger: reviewKey is required (the review URL, normalised by the caller)');
  if (at === null) throw new Error('ledger: bad timestamp "null"');
  const ts = at === undefined ? new Date() : new Date(at);
  if (Number.isNaN(ts.getTime())) throw new Error(`ledger: bad timestamp "${at}"`);
  ledgerPath('.', show, night); // validates show and night
  const ev = { show, night, reviewKey, stage, at: ts.toISOString() };
  if (meta && typeof meta === 'object' && Object.keys(meta).length) ev.meta = meta;
  return ev;
}

function appendEvent(dir, input) {
  const ev = buildEvent(input);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(ledgerPath(dir, ev.show, ev.night), `${JSON.stringify(ev)}\n`);
  // BRO-8657: the ledger file lives on the runner and is gone after the night, so on Inter Alia nobody could tell where
  // 18 minutes between "found" and "deployed" went. Every stage also goes to the job log, one line each.
  if (echoEnabled()) console.log(`[lane-ledger] ${ev.at} ${ev.stage} ${ev.reviewKey}${echoSuffix(ev)}`);
  return ev;
}

/**
 * BRO-8905: the job log is the one record that survives a runner dying mid-night, so the outlet's publish instant and
 * outlet id ride the discovered line (the grader's importer reads them back: parseLedgerLog).
 */
function echoSuffix(ev) {
  const m = ev.meta || {};
  return `${m.publishedAt ? ` publishedAt=${m.publishedAt}` : ''}${m.outletId ? ` outlet=${m.outletId}` : ''}`;
}

/** Rebuild ledger events from job-log text ("[lane-ledger] <at> <stage> <key> [publishedAt=..] [outlet=..]"). Pure. */
function parseLedgerLog(text, { show, night } = {}) {
  const events = [];
  // The key is a URL (no spaces); the suffix is parsed from the end so a key containing "outlet=" cannot be misread.
  // Only `discovered` lines carry instants, and only those are read back (a stray stdout line cannot inject later stages).
  const re = /\[lane-ledger\] (\d{4}-\d{2}-\d{2}T[\d:.]+Z) (\S+) (\S+?)((?: publishedAt=\d{4}-\d{2}-\d{2}T[\d:.]+Z)?(?: outlet=[a-z0-9-]+)?)\s*$/;
  for (const line of String(text || '').split('\n')) {
    const m = re.exec(line.replace(/\r$/, ''));
    if (!m || !KNOWN_STAGES.includes(m[2])) continue;
    const meta = {};
    for (const kv of m[4].split(' ').filter(Boolean)) { const [k, v] = kv.split('='); meta[k === 'outlet' ? 'outletId' : k] = v; }
    events.push({ show, night, reviewKey: m[3], stage: m[2], at: m[1], ...(Object.keys(meta).length ? { meta } : {}) });
  }
  return events;
}

/** In CI (the night job, the rehearsals), never under node --test, and LANE_LEDGER_ECHO=0 turns it off. */
function echoEnabled(env = process.env) {
  if (env.LANE_LEDGER_ECHO === '0' || env.NODE_TEST_CONTEXT) return false;
  return env.LANE_LEDGER_ECHO === '1' || env.GITHUB_ACTIONS === 'true';
}

/** Parse ledger text. Corrupt lines are counted, never thrown on: a half-written last line must not hide the rest. */
function parseLedger(text) {
  const events = [];
  let corrupt = 0;
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && KNOWN_STAGES.includes(ev.stage) && ev.reviewKey && !Number.isNaN(Date.parse(ev.at))) events.push(ev);
      else corrupt++;
    } catch { corrupt++; }
  }
  return { events, corrupt };
}

function readLedger(dir, show, night) {
  try {
    // A line for another show or night does not belong to this file: count it, never merge it in.
    const parsed = parseLedger(fs.readFileSync(ledgerPath(dir, show, night), 'utf8'));
    const events = parsed.events.filter((e) => e.show === show && e.night === night);
    return { events, corrupt: parsed.corrupt + (parsed.events.length - events.length) };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { events: [], corrupt: 0 };
    throw e;
  }
}

/** Per-review view: first timestamp of each stage, last stage reached, time to live. Pure. */
function reviewStates(events) {
  const byKey = new Map();
  for (const ev of events || []) {
    let r = byKey.get(ev.reviewKey);
    if (!r) { r = { reviewKey: ev.reviewKey, firstAt: {}, manual: false }; byKey.set(ev.reviewKey, r); }
    const t = Date.parse(ev.at);
    if (!(ev.stage in r.firstAt) || t < Date.parse(r.firstAt[ev.stage])) r.firstAt[ev.stage] = ev.at;
    if (ev.meta && ev.meta.manual === true) r.manual = true;
  }
  return [...byKey.values()].map((r) => {
    const reached = STAGES.filter((s) => s in r.firstAt);
    const seen = r.firstAt.discovered;
    const live = r.firstAt['verified-live'];
    const storeLive = r.firstAt['store-live'];
    return {
      reviewKey: r.reviewKey,
      firstAt: r.firstAt,
      lastStage: reached.length ? reached[reached.length - 1] : null,
      // A review that skipped a stage is a ledger bug the caller must see, not a smaller number.
      skipped: STAGES.slice(0, STAGES.indexOf(reached[reached.length - 1]) + 1).filter((s) => !(s in r.firstAt)),
      manual: r.manual,
      ttlMs: seen && live ? Date.parse(live) - Date.parse(seen) : null,
      // BRO-8909 stage 3: seen to store-live (null when the night had no store refresh or it was never observed).
      storeTtlMs: seen && storeLive ? Date.parse(storeLive) - Date.parse(seen) : null,
      // verified-live stamped before discovered means two clocks disagree; never read it as a fast review.
      clockSkew: !!(seen && live && Date.parse(live) < Date.parse(seen)),
    };
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Night summary: how many reviews are live, time-to-live distribution, what is still pending and where. Pure. */
function summarize(events) {
  const reviews = reviewStates(events);
  const ttls = reviews.map((r) => r.ttlMs).filter((v) => v !== null && v >= 0).sort((a, b) => a - b);
  return {
    total: reviews.length,
    live: reviews.filter((r) => r.ttlMs !== null && !r.clockSkew).length,
    skewed: reviews.filter((r) => r.clockSkew).map((r) => r.reviewKey),
    medianMs: percentile(ttls, 50),
    p90Ms: percentile(ttls, 90),
    maxMs: ttls.length ? ttls[ttls.length - 1] : null,
    pending: reviews.filter((r) => r.ttlMs === null).map((r) => ({ reviewKey: r.reviewKey, lastStage: r.lastStage })),
    reviews,
  };
}

/**
 * The first acceptance bar, as a verdict: every expected review reached verified-live, each within
 * maxMs of being seen, with zero manual steps and no skipped stage. `expectedKeys` is the fixture's
 * review list; a review the lane never logged at all is a failure, not a silent omission. Pure.
 */
function rehearsalVerdict(events, { expectedKeys, maxMs = DEFAULT_MAX_MS, corrupt = 0 } = {}) {
  if (!Array.isArray(expectedKeys) || !expectedKeys.length) throw new Error('rehearsalVerdict: expectedKeys is required');
  const byKey = new Map(reviewStates(events).map((r) => [r.reviewKey, r]));
  const failures = [];
  // A damaged ledger line may have held a manual step or a stage; a rehearsal cannot pass over it.
  if (corrupt > 0) failures.push({ reviewKey: null, reason: 'corrupt-lines', detail: corrupt });
  for (const key of expectedKeys) {
    const r = byKey.get(key);
    if (!r) { failures.push({ reviewKey: key, reason: 'never-logged' }); continue; }
    if (r.skipped.length) failures.push({ reviewKey: key, reason: 'skipped-stage', detail: r.skipped });
    if (r.ttlMs === null) failures.push({ reviewKey: key, reason: 'not-live', detail: r.lastStage });
    else if (r.clockSkew) failures.push({ reviewKey: key, reason: 'negative-ttl', detail: r.ttlMs });
    else if (r.ttlMs > maxMs) failures.push({ reviewKey: key, reason: 'too-slow', detail: r.ttlMs });
    if (r.manual) failures.push({ reviewKey: key, reason: 'manual-step' });
  }
  return { pass: failures.length === 0, failures, checked: expectedKeys.length };
}

module.exports = { STAGES, OPTIONAL_STAGES, KNOWN_STAGES, DEFAULT_MAX_MS, ledgerPath, buildEvent, appendEvent, echoEnabled, echoSuffix, parseLedgerLog, parseLedger, readLedger, reviewStates, summarize, rehearsalVerdict };
