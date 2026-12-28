'use strict';
// What we changed lately, so no owner report recommends work that is already done (BRO-10177).
// Dec 28 2026: the Monday email told the owner to rewrite the Google title of a page we had changed
// six days before. Its 28 days of clicks were mostly from before the change, and nothing knew about it.
//
// Two kinds of recommendation, two sources of truth:
//  - "rewrite what Google shows for this page": the page's own <title> and description, read every
//    day by the owner dashboard job and compared with the day before. Nobody has to remember to log
//    a change, whoever or whatever made it (a code change, a score, an opening).
//  - anything else (an email, a feature): WORK below, by the recommendation's id.
// After a change a page is judged on the days since the change only, and not before there are
// enough of them. Until then a report may say "changed on this date, too early to judge".
const { foldDiacritics } = require('./title-match');
const { addDays, ctrByPosition, clickShortfall } = require('./gsc-context');

const SITE = 'https://broadwayscorecard.com';
const RECRAWL_DAYS = 3; // Google needs a few days to pick up a new title
const MIN_DAYS = 14;    // full days of clicks after that before a page is judged again
const KEEP_DAYS = 120;
const TRACK_MIN_IMPRESSIONS = 300; // in 28 days; a page needs 1,000 before it can be flagged at all
const MAX_PAGES = 500;

// Changes made before the daily reading began (Dec 29 2026). Nothing needs adding here again.
const BEFORE_TRACKING = {
  '/show/dolly-an-original-musical': '2026-12-22', // BRO-9742
  '/show/dolly-a-true-original-musical-regional-2025': '2026-12-22', // BRO-9742
};

/**
 * Shipped work that answers a standing recommendation. `rec` is the recommendation's id in
 * ceo-dashboard/insights.js. It stays off the list until `days` after `date`, then returns with
 * "already tried" beside it, so it is never put forward as a new idea.
 */
const WORK = [
  { rec: 'return', date: '2026-12-18', days: 42, what: 'the weekly email about shows they saved' }, // BRO-9318
];

const decode = (s) => s.replace(/&#x27;|&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
/**
 * What stays when the parts the site writes by itself are taken out: the verdict and its numbers, dates,
 * a run's status, a tour's stop, and the end of a synopsis that is cut to length. Those are not a rewrite.
 */
const plain = (s) => foldDiacritics(decode(s || '')).toLowerCase()
  .replace(/: [a-z ]+ \d+\/100/, ': verdict').replace(/^[^.]*?\d+\/100 from \d+ (critic )?(reviews?|critics?)/, 'verdict')
  .replace(/now in [^.]*? through [^.]*\./g, '').replace(/[^.!?]*(\.\.\.|…)\s*$/, '').replace(/\b(now playing|in previews|upcoming)\b/g, '')
  .replace(/\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\.? \d+/g, '').replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** {t, d}: the title and description a page gives Google, or null when the page has none. */
function googleText(html) {
  const t = /<title[^>]*>([^<]+)</i.exec(html || '');
  if (!t) return null;
  const m = /<meta[^>]+name="description"[^>]*>/i.exec(html);
  const d = m && /content="([^"]*)"/i.exec(m[0]);
  return { t: plain(t[1]), d: plain(d ? d[1] : '') };
}

/** Compares today's texts with the stored ones. A page we could not read keeps its record. */
function recordTexts(prev, read, today) {
  const out = {};
  for (const [path, e] of Object.entries(prev || {})) if (e.seen >= addDays(today, -KEEP_DAYS)) out[path] = e;
  for (const [path, now] of Object.entries(read)) {
    if (!now) continue;
    const old = out[path];
    const log = (old ? old.log : BEFORE_TRACKING[path] ? [[BEFORE_TRACKING[path], 'd']] : []).filter(([d]) => d >= addDays(today, -KEEP_DAYS));
    if (old && old.t !== now.t) log.push([today, 't']);
    else if (old && old.d !== now.d) log.push([today, 'd']);
    out[path] = { t: now.t, d: now.d, first: old ? old.first : today, seen: today, log };
  }
  return out;
}

/** The day Google's text for a page last changed, or null. A page that keeps changing stays listed as changed, never recommended. */
function lastChange(texts, path) {
  const e = (texts || {})[path];
  const log = e ? e.log : BEFORE_TRACKING[path] ? [[BEFORE_TRACKING[path], 'd']] : [];
  return log.length ? log[log.length - 1][0] : null;
}

const pathOf = (url) => url.replace(/^https?:\/\/[^/]+/, '') || '/';

async function readPages(paths, { fetchImpl = fetch, atOnce = 8, limitMs = 75000 } = {}) {
  const stop = Date.now() + limitMs; // past this, unread pages count as unknown: the search numbers must not be lost with them
  const read = {};
  const queue = [...new Set(paths)].slice(0, MAX_PAGES);
  await Promise.all(Array.from({ length: atOnce }, async () => {
    for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
      if (Date.now() > stop) { read[p] = null; continue; }
      try { const r = await fetchImpl(SITE + p, { signal: AbortSignal.timeout(15000) }); read[p] = r.ok ? googleText(await r.text()) : null; } catch { read[p] = null; }
    }
  }));
  return read;
}

const WAIT = RECRAWL_DAYS + MIN_DAYS;
const LEAST_EXPECTED = 57; // fewer expected clicks than this and clickShortfall could never flag the page

/**
 * The one way an owner report gets "this page earns too few clicks from Google". Reads the pages'
 * current texts, then judges each changed page on the days since its change. A page is put forward
 * only when we KNOW it was not changed lately: anything else is `early` (changed, with the date) or
 * `unsure` (could not be read, or watched for too short a time), never a recommendation.
 * @param q      Search Console query function
 * @param qp     28 days of query+page rows ending lastFinal
 * @param texts  yesterday's record, from the owner dashboard's file
 * @param track  'all' reads every page worth watching (the daily job); default only the flagged ones
 * @returns {under, early: [{page, changedOn, judgeOn}], unsure: [{page, judgeOn}], texts}
 */
async function judgePages({ q, qp, lastFinal, today, texts, track, fetchImpl }) {
  const first = clickShortfall(qp, ctrByPosition(qp), { top: 50 });
  let watch = first.under.map((r) => pathOf(r.page));
  if (track === 'all') {
    const shown = {};
    for (const r of qp) shown[pathOf(r.keys[1])] = (shown[pathOf(r.keys[1])] || 0) + r.impressions;
    watch = [...watch, ...Object.keys(shown).filter((p) => shown[p] >= TRACK_MIN_IMPRESSIONS).sort((a, b) => shown[b] - shown[a])];
  }
  const read = await readPages(watch, { fetchImpl });
  const now = recordTexts(texts, read, today);
  const under = []; const early = []; const unsure = [];
  for (const r of first.under) {
    const path = pathOf(r.page);
    const changedOn = lastChange(now, path);
    const from = changedOn && addDays(changedOn, RECRAWL_DAYS);
    if (from && from > addDays(lastFinal, -27)) {
      const judgeOn = addDays(from, MIN_DAYS + 2); // Google's own numbers run about 3 days behind
      const wait = (o) => early.push({ page: r.page, changedOn, judgeOn: judgeOn > today ? judgeOn : null, ...o });
      if (addDays(from, MIN_DAYS - 1) > lastFinal) { wait(); continue; }
      let since;
      try { since = await q({ startDate: from, endDate: lastFinal, dimensions: ['query', 'page'], rowLimit: 25000, dimensionFilterGroups: [{ filters: [{ dimension: 'page', operator: 'equals', expression: r.page }] }] }); } catch { wait(); continue; }
      const rows = [...qp.filter((x) => x.keys[1] !== r.page), ...since];
      const again = clickShortfall(rows, ctrByPosition(rows), { minImpressions: 1 }).all.find((x) => x.page === r.page);
      if (again && again.beyondChance) under.push({ ...again, changedOn, since: from });
      else if (!again || again.expected < LEAST_EXPECTED) wait(); // too few searches since the change to call it fixed
      continue;
    }
    const e = now[path];
    if (!read[path] || !e || e.first > addDays(today, -WAIT)) { unsure.push({ page: r.page, judgeOn: e && read[path] ? addDays(e.first, WAIT) : null }); continue; }
    under.push(r);
  }
  under.sort((a, b) => (a.clicks - a.expected) - (b.clicks - b.expected));
  return { under: under.slice(0, 10), early, unsure, texts: now };
}

/** A standing recommendation against WORK: null while a fix is too new to judge, "already tried" after. */
function knownWork(rec, today, work = WORK) {
  const w = rec && work.filter((x) => x.rec === rec.id && x.date <= today).pop();
  if (!w) return rec;
  if (today < addDays(w.date, w.days)) return null;
  return { ...rec, text: `${rec.text} Already tried: ${w.what}, since ${new Date(`${w.date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })}. That alone was not enough.` };
}

module.exports = { readPages, judgePages, recordTexts, lastChange, googleText, knownWork, WORK, BEFORE_TRACKING, RECRAWL_DAYS, MIN_DAYS };
