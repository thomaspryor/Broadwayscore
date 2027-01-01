#!/usr/bin/env node
'use strict';
/**
 * settle-pull-quote-shows.js (BRO-10401): is each newly published pull quote about the show it is displayed on?
 *
 * Runs in rebuild-fast.yml between the rebuild and the public files, on the quotes no run has asked about yet (a handful).
 * Rules: scripts/lib/pull-quote-show-check.js. For a refused quote it writes the quote's hash on the review record
 * (pullQuoteOtherShow, read by selectBestExcerpt on every rebuild), asks the extractor for a quote about the right show,
 * puts the new pick in reviews.json, and checks that one too. The review is never hidden. When the refused quote is also
 * what the scorer quoted as its evidence, the score was read off the other show, so the normal rescore is queued. No
 * answer (a model down, time up) leaves the site as it was and is asked again on the next run: nothing waits for a person.
 *
 *   node scripts/settle-pull-quote-shows.js [--apply] [--show=ID] [--limit=600] [--max-usd=1] [--max-seconds=150]
 *
 * Before that it compares the quotes with the texts of the show's other reviews, without a model: a line that another critic
 * of the show wrote, or that stands under two critics and nothing on disk says whose it is, is refused the same way
 * (pullQuoteOtherCritic; rules in scripts/lib/borrowed-quotes.js, BRO-10449). Every quote is compared on every run, as a
 * quote goes wrong when a text is replaced, not only when it is new.
 *
 * Dry run by default (the models are asked, nothing is written). The ledger of quotes already asked about is
 * data/audit/pull-quote-show-checked.txt: hashes only. The rebuild must not read it (it would void the row cache).
 * Prints ids and counts, never review text (public CI logs).
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install'); // LLM spend meter before any client is built (BRO-5043)
const { hasHelpFlag } = require('./lib/cli-help.js');
const fs = require('fs');
const path = require('path');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exit(0);
}
const C = require('./lib/pull-quote-show-check');
const { borrowedRows, holdsQuote, recordOf } = require('./lib/borrowed-quotes');
const { markRescoreNeeded, isLlmScoreSource } = require('./lib/rescore-flagging');
const { isScoreable } = require('./lib/is-scoreable');

const ROOT = path.join(__dirname, '..');
const LEDGER = path.join(ROOT, 'data', 'audit', 'pull-quote-show-checked.txt');
const BATCH = 10;
const ROUNDS = 4; // a refused quote's replacement is checked too, this many times in one run

/** The review file a row was built from: the one whose own pick is the row's quote (the same critic's first), else the same critic's. */
function findRecord(row, files, pick) {
  const mine = files.filter((f) => f.data.outletId === row.outletId || f.name.startsWith(`${row.outletId}--`));
  const hash = C.quoteHash(row.pullQuote);
  const picks = (f) => { try { return C.quoteHash(pick(f.data)) === hash; } catch { return false; } };
  return mine.find((f) => f.data.criticName === row.criticName && picks(f)) || mine.find(picks) || mine.find((f) => !f.data.duplicateOf && f.data.criticName === row.criticName) || null;
}

/** Did a model score this review citing the refused quote as its evidence? Then it read the other show. Only a score the scorer may redo counts. */
function scoredOnRefusedQuote(quote, d, show, filePath) {
  if (!d || d.originalScore != null || d.humanReviewScore != null || d._locked) return false;
  const s = d.llmScore || {};
  // Old records carry the model's score with no source, or one guessed from its tone; a printed rating always has a source of its own.
  if (!isLlmScoreSource(d.scoreSource) && d.scoreSource != null && !/^(manual-cleared-haiku-fallback$|sentiment-)/.test(d.scoreSource)) return false;
  const flat = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const q = flat(quote);
  const phrases = [...(Array.isArray(s.keyPhrases) ? s.keyPhrases.map((p) => p && p.quote) : []), s.keyQuote].map(flat).filter((t) => t.length > 20);
  return q.length > 20 && phrases.some((t) => t.includes(q.slice(0, 60)) || q.includes(t.slice(0, 60))) && isScoreable(d, show, filePath);
}

/** Ask one model about a batch; every slot null when it does not answer. */
async function askBatch(ask, items) {
  try { return C.parseReply(await ask(C.buildPrompt(items)), items.length) || items.map(() => null); } catch (e) {
    console.error(`[pull-quote-show] a model did not answer: ${String((e && e.message) || e).slice(0, 120)}`);
    return items.map(() => null);
  }
}

/**
 * @param {Array<{showId:string, show:object, quote:string, article?:string, strict?:boolean}>} items strict: see settle()
 * @param {{screens:Function[], judge:Function}} models each takes a prompt and resolves to the reply text
 * @returns {Promise<string[]>} 'ok' | 'refuse' | 'unanswered' per item
 */
async function judgeItems(items, models) {
  const title = (it) => (it.show && it.show.title) || it.showId;
  const out = new Array(items.length).fill('unanswered');
  await Promise.all(Array.from({ length: Math.ceil(items.length / BATCH) }, async (_, b) => {
    const batch = items.slice(b * BATCH, (b + 1) * BATCH);
    const screens = await Promise.all(models.screens.map((ask) => askBatch(ask, batch)));
    const first = batch.map((it, i) => C.settle(screens.map((s) => s[i]), undefined, title(it), it.strict));
    const doubted = first.map((v, i) => (v === 'judge' ? i : -1)).filter((i) => i >= 0);
    const judged = doubted.length ? await askBatch(models.judge, doubted.map((i) => batch[i])) : [];
    doubted.forEach((i, k) => { first[i] = C.settle(screens.map((s) => s[i]), judged[k], title(batch[i]), batch[i].strict); });
    first.forEach((v, i) => { out[b * BATCH + i] = v; });
  }));
  return out;
}

/** Reviews showing no quote: drop refusals that came along when the review was moved here; the next rebuild offers the quote and it is asked about. */
function dropMovedRefusals({ rows, ledger, readShow, reread, write }) {
  let dropped = 0;
  for (const showId of new Set(rows.filter((r) => !r.pullQuote).map((r) => r.showId))) {
    for (const f of readShow(showId)) {
      if (!Array.isArray(f.data.pullQuoteOtherShow)) continue;
      const d = reread(f);
      if (d.showId && d.showId !== showId) continue; // its refusals are keyed to its own id, which the ledger does not know
      const keep = C.currentRefusals(d.pullQuoteOtherShow || [], showId, ledger);
      if (keep.length === (d.pullQuoteOtherShow || []).length) continue;
      d.pullQuoteOtherShow = keep;
      if (write(f.path, d)) dropped++;
    }
  }
  return dropped;
}

/**
 * A review carried over from an earlier run of the show (inheritedFromShowId) is a copy the rebuild makes again every time,
 * so a correction on the copy comes undone (Jesus Christ Superstar, 2027-01-01). The review it was copied from is corrected
 * instead, and its quote is put on the copy.
 * @returns {Map<object, object>} copy -> the row it was copied from
 */
function carriedRows(rows) {
  const key = (showId, r) => `${showId}|${r.outletId}|${r.criticName || ''}|${r.url || ''}`;
  const own = new Map(rows.filter((r) => !r.inheritedFromShowId).map((r) => [key(r.showId, r), r]));
  const out = new Map();
  for (const r of rows) { const from = r.inheritedFromShowId && own.get(key(r.inheritedFromShowId, r)); if (from) out.set(r, from); }
  return out;
}

/** The folder a row's review file is in. */
const home = (row) => row.inheritedFromShowId || row.showId;
const byShowId = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(r.showId)) m.set(r.showId, []); m.get(r.showId).push(r); } return m; };

/** Every row whose quote another critic of the show wrote. One show is read at a time: all of them do not fit in memory. */
function findBorrowed({ rows, showsById, readShow }) {
  const carried = carriedRows(rows);
  const out = new Map();
  for (const [id, list] of byShowId(rows)) {
    if (list.length < 2 || !list.some((r) => r.pullQuote)) continue;
    const folders = new Map();
    const files = (showId) => { if (!folders.has(showId)) folders.set(showId, readShow(showId)); return folders.get(showId); };
    const recordFor = (r) => recordOf(r, files(home(r)));
    for (const [r, v] of borrowedRows(list, files(id), (showsById[id] || {}).title, recordFor)) out.set(carried.get(r) || r, v);
  }
  return out;
}

/**
 * Settle every row not in the ledger and every borrowed one. Mutates rows' pullQuote and the ledger map; review files through `write`.
 * @param {object} o rows, showsById, ledger, readShow(showId) -> [{name, path, data}], pick(data, show) -> quote|null,
 *   repick(file, row) -> Promise (asks the extractor to store a new quote on the file), reread(file) -> data,
 *   write(path, data) -> boolean, models, limit, stop(share = 1) -> has that share of the time passed (re-picks
 *   stop at 0.6, so there is time left to check what replaces a refused quote), save(lines) (ledger lines, after every round),
 *   borrowed (from findBorrowed; optional)
 */
async function settleRows(o) {
  const stat = { asked: 0, ok: 0, refused: 0, borrowed: 0, unanswered: 0, replaced: 0, blank: 0, noFile: 0, rescore: 0, left: 0, changed: [], ledger: [] };
  const note = (row, quote, verdict) => { const k = C.ledgerKey(row.showId, quote); o.ledger.set(k, verdict); stat.ledger.push(verdict === 'refused' ? `${k} x` : k); };
  const known = (row) => o.ledger.get(C.ledgerKey(row.showId, row.pullQuote));
  // A person's own quote is never questioned, and typing one back overrides an earlier refusal.
  const human = (it) => {
    const { pullQuote, showId, outletId, criticName } = (it.file && it.file.data) || {};
    if (typeof pullQuote !== 'string' || !pullQuote.trim()) return false;
    return C.quoteHash(o.pick({ pullQuote, showId, outletId, criticName }, it.show)) === C.quoteHash(it.row.pullQuote);
  };
  // Another critic's line. It is never put in the ledger, which is kept per show: the same words are right on that critic's review.
  const borrowed = new Set((o.borrowed || new Map()).keys());
  const peers = byShowId(o.rows);
  const cache = new Map();
  const files = (showId) => { if (!cache.has(showId)) cache.set(showId, o.readShow(showId)); return cache.get(showId); };
  // A carried-over review stands beside other critics in each show that has a copy of it, so it is compared in all of them.
  const carried = carriedRows(o.rows);
  const copies = new Map();
  for (const [copy, from] of carried) { if (!copies.has(from)) copies.set(from, []); copies.get(from).push(copy); }
  const isBorrowed = (it) => [it.row, ...(copies.get(it.row) || [])].some((r) =>
    borrowedRows(peers.get(r.showId), files(r.showId), (o.showsById[r.showId] || {}).title, (x) => recordOf(x, files(home(x)))).has(r));
  const putOnCopies = () => { for (const [copy, from] of carried) copy.pullQuote = from.pullQuote; };
  const before = new Map([...carried.keys()].map((copy) => [copy, copy.pullQuote]));
  // Its text already gave a quote about another show, or an unreadable one: see settle().
  const suspect = (it) => !!(it.file && Array.isArray(it.file.data.pullQuoteOtherShow) && it.file.data.pullQuoteOtherShow.length);
  let saved = 0;
  const save = () => { if (o.save && stat.ledger.length > saved) { o.save(stat.ledger.slice(saved)); saved = stat.ledger.length; } };
  let queue = o.rows.filter((r) => r.pullQuote && !carried.has(r) && (known(r) !== 'ok' || borrowed.has(r))).map((row) => ({ row }));
  // Known-refused and borrowed quotes first: they need no first question and are wrong on the site right now.
  const settled = (it) => borrowed.has(it.row) || known(it.row) === 'refused';
  queue.sort((a, b) => Number(settled(b)) - Number(settled(a)));
  stat.left = Math.max(0, queue.length - o.limit);
  queue = queue.slice(0, o.limit);
  for (const it of queue) {
    it.show = o.showsById[it.row.showId];
    // The record the comparison read, never a colleague's that yields the same quote: the refusal would land on its author.
    const compared = borrowed.has(it.row) && o.borrowed.get(it.row).file;
    it.file = compared ? files(home(it.row)).find((f) => f.name === compared.name) || null
      : findRecord(it.row, files(home(it.row)), (d) => o.pick(d, it.show));
  }
  queue = queue.filter((it) => !human(it));
  for (let round = 0; round < ROUNDS && queue.length; round++) {
    if (o.stop()) { stat.left += queue.length; break; }
    const ask = queue.filter((it) => !known(it.row) && !borrowed.has(it.row));
    const items = ask.map((it) => ({ showId: it.row.showId, show: it.show, quote: it.row.pullQuote, article: it.file && it.file.data.fullText, strict: suspect(it) }));
    const answers = await judgeItems(items, o.models);
    stat.asked += ask.length;
    const refused = queue.filter(settled);
    ask.forEach((it, i) => {
      // A replacement nobody could check is not published; the next rebuild offers it again and asks then.
      if (answers[i] === 'unanswered') { stat.unanswered++; if (it.refused) it.row.pullQuote = null; }
      else if (answers[i] === 'ok') { stat.ok++; note(it.row, it.row.pullQuote, 'ok'); } else { note(it.row, it.row.pullQuote, 'refused'); refused.push(it); }
    });
    const next = [];
    await o.each(refused, async (it) => {
      const bad = it.row.pullQuote;
      const theirs = borrowed.delete(it.row);
      if (!it.refused) { it.refused = true; stat.refused++; stat.borrowed += Number(theirs); stat.changed.push(it.row); }
      it.row.pullQuote = null;
      if (!it.file) { stat.noFile++; return; }
      const d = o.reread(it.file);
      if (!C.isRefusedQuote(bad, d)) {
        const field = theirs ? 'pullQuoteOtherCritic' : 'pullQuoteOtherShow';
        d[field] = [...(Array.isArray(d[field]) ? d[field] : []), C.refusalKey(bad, d.showId || it.row.showId) + (theirs && !holdsQuote(d, bad) ? C.WHILE_ABSENT : '')];
        if (d.needsRescore !== true && scoredOnRefusedQuote(bad, d, it.show, it.file.path)) { stat.rescore++; markRescoreNeeded(d, theirs ? 'score evidence is another critic\'s line (BRO-10449)' : 'score evidence is a refused quote: another show or unreadable (BRO-10401)'); }
        if (!o.write(it.file.path, d)) return; // the ledger still blanks it on every run
      }
      if (!it.repicked && !o.stop(0.6)) { it.repicked = true; try { await o.repick({ ...it.file, data: d }, it.row); } catch { /* slow or down: the next source is used */ } }
      it.file.data = o.reread(it.file);
      const q = o.pick(it.file.data, it.show);
      if (!q || C.isRefusedQuote(q, it.file.data)) return;
      it.row.pullQuote = q;
      next.push(it);
    });
    // The next pick can be a colleague's too. Compared once every pick of the round is in: two reviews can pick the same line.
    putOnCopies();
    for (const it of next.filter(isBorrowed)) borrowed.add(it.row);
    queue = next;
    save();
  }
  // Same for one that ran out of rounds or time.
  for (const it of queue) if (it.refused && (known(it.row) !== 'ok' || borrowed.has(it.row))) it.row.pullQuote = null;
  putOnCopies();
  for (const [copy, quote] of before) if (copy.pullQuote !== quote) stat.changed.push(copy);
  stat.replaced = stat.changed.filter((r) => r.pullQuote).length;
  stat.blank = stat.changed.length - stat.replaced;
  return stat;
}

async function main() {
  const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
  const APPLY = process.argv.includes('--apply');
  const started = Date.now();
  const maxMs = Number(arg('max-seconds', 150)) * 1000;
  const reviewDir = process.env.REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');
  const reviewsPath = path.join(reviewDir, '..', 'reviews.json');
  const D = require('./lib/dual-model-client');
  D.spend.maxUsd = Number(arg('max-usd', 1));
  const { GPT4O_MINI } = require('./lib/models');
  const { finalizePullQuote } = require('./rebuild-all-reviews.js');
  const { decodeHtmlEntities } = require('./lib/text-cleaning');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const extractor = require('./extract-pull-quotes');

  const out = JSON.parse(fs.readFileSync(reviewsPath, 'utf8'));
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const showsById = Object.fromEntries((raw.shows || raw).map((s) => [s.id, s]));
  const only = arg('show', null);
  const ledger = C.parseLedger(fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8') : '');
  const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
  // The picker logs what it skips, with words of the review; this log is public.
  const quiet = async (fn) => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };
  // The step has a hard limit of its own, and being killed there loses the corrected reviews.json: no call may outlast this.
  const inTime = (p) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error('time up')), Math.max(1000, started + maxMs + 60000 - Date.now())); })]).finally(() => clearTimeout(t)); };
  const sources = new Set(only ? [...carriedRows(out.reviews)].filter(([copy]) => copy.showId === only).map(([, from]) => from) : []);
  const dry = new Map(); // a dry run keeps its writes here
  const work = {
    rows: only ? out.reviews.filter((r) => r.showId === only || sources.has(r)) : out.reviews,
    showsById,
    ledger,
    limit: Number(arg('limit', 600)),
    stop: (share = 1) => Date.now() - started > maxMs * share,
    each: (items, fn) => D.pool(items, 12, fn),
    readShow: (id) => {
      const dir = path.join(reviewDir, id);
      try {
        return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_'))
          .flatMap((name) => { try { return [{ name, path: path.join(dir, name), data: read(path.join(dir, name)) }]; } catch { return []; } });
      } catch { return []; }
    },
    reread: (f) => dry.get(f.path) || read(f.path),
    write: (p, d) => { if (!APPLY) { dry.set(p, d); return true; } const w = safeWriteReview(p, d); return !w || w.wrote !== false; },
    pick: (d, show) => { const q = finalizePullQuote({ ...d }, show && show.title, show && show.status); return q && decodeHtmlEntities(q); },
    repick: async (f, row) => {
      const d = f.data;
      const usable = APPLY && process.env.GEMINI_API_KEY && String(d.fullText || '').length >= 300 && d.textStatus !== 'truncated' && !['truncated', 'stub', 'excerpt', 'invalid'].includes(d.contentTier);
      if (usable) await inTime(extractor.processReview({ filePath: f.path, data: d, score: row.assignedScore, retone: false }));
    },
    save: (lines) => { if (APPLY) fs.appendFileSync(LEDGER, `${lines.join('\n')}\n`); },
    models: { screens: [(p) => inTime(D.askGemini(p)), (p) => inTime(D.askOpenAI(p, { model: GPT4O_MINI }))], judge: (p) => inTime(D.askOpenAI(p)) },
  };
  work.borrowed = findBorrowed(work);
  const scanned = ((Date.now() - started) / 1000).toFixed(0);
  const stat = await quiet(() => settleRows(work));
  const dropped = await quiet(() => dropMovedRefusals(work));

  const at = `${((Date.now() - started) / 1000).toFixed(0)}s, $${D.spend.usd.toFixed(3)}`;
  console.log(`[pull-quote-show] ${stat.asked} new quote(s) asked, ${stat.refused} refused: ${stat.refused - stat.borrowed} about another show or unreadable, ${stat.borrowed} by another critic of the show (${stat.replaced} replaced, ${stat.blank} left without a quote; ${stat.rescore} queued for a new score), ${stat.unanswered} unanswered, ${stat.left} left for the next run (${at}, ${scanned}s comparing reviews)${APPLY ? '' : ' DRY RUN'}`);
  if (dropped) console.log(`[pull-quote-show] ${dropped} moved review(s) freed of a refusal made for another show`);
  for (const r of stat.changed) console.log(`[pull-quote-show] ${r.showId} / ${r.outletId}: ${r.pullQuote ? 'replaced' : 'no quote'}`);
  if (!APPLY) return;
  if (stat.changed.length) {
    fs.writeFileSync(`${reviewsPath}.tmp-quotes`, JSON.stringify(out, null, 2));
    fs.renameSync(`${reviewsPath}.tmp-quotes`, reviewsPath);
  }
}

module.exports = { carriedRows, findBorrowed, dropMovedRefusals, findRecord, scoredOnRefusedQuote, judgeItems, settleRows };

if (require.main === module) {
  main().then(() => process.exit(0)).catch((e) => { console.error(`[pull-quote-show] ${e.stack || e.message}`); process.exit(1); });
}
