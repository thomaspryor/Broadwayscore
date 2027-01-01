'use strict';
/**
 * A page that collects other critics' lines, filed as one critic's own review (BRO-10449).
 *
 * The address and headline checks (isRoundupUrl, isQuotingRoundupHostUrl) miss "Cabaret reviews and photographs", "Brit crits
 * love Hamilton" and a round-up whose critics' names were lost when the page was saved. Each then counted as one more
 * review, scored on, and quoted from, its colleagues' words. The text itself says so: it is largely made of passages that
 * each stand in a different colleague's review of the same show.
 *
 * Measured on all 70,521 published reviews with text, 2027-01-01: 8 pages meet the rule and all 8 are such pages; the
 * nearest real review has 5 colleagues at 17% of its text.
 *
 * Pure: callers pass live records in and write the flags themselves.
 */
const { words, stripOtherCriticsBlock } = require('./other-critics-block');

const RUN = 12; // words in a row that are compared
const MIN_PASSAGE = 30; // words of one colleague that make a passage
const MIN_COLLEAGUES = 4;
const MIN_SHARE = 0.35;
const MIN_WORDS = 100;
const MAX_HOLDERS = 3; // the author and two round-ups; what more reviews share is a press release or a cast list

const who = (f) => words(f.data.criticName);

/** One number per run of RUN words (two rolling 26-bit hashes side by side): comparing the words themselves took two minutes. */
const P1 = 67108859;
const P2 = 67108837;
const [B1, B2] = [31337, 65599];
const power = (b, p) => { let r = 1; for (let i = 1; i < RUN; i++) r = (r * b) % p; return r; };
const [T1, T2] = [power(B1, P1), power(B2, P2)];
function runKeys(list, ids) {
  const id = list.map((w) => { if (!ids.has(w)) ids.set(w, ids.size + 1); return ids.get(w); });
  const keys = new Float64Array(Math.max(0, id.length - RUN + 1));
  let h1 = 0;
  let h2 = 0;
  for (let i = 0; i < id.length; i++) {
    if (i >= RUN) { h1 = (h1 - ((id[i - RUN] * T1) % P1) + P1) % P1; h2 = (h2 - ((id[i - RUN] * T2) % P2) + P2) % P2; }
    h1 = (h1 * B1 + id[i]) % P1;
    h2 = (h2 * B2 + id[i]) % P2;
    if (i >= RUN - 1) keys[i - RUN + 1] = h1 * 67108864 + h2;
  }
  return keys;
}

/**
 * @param {{file:string, outletId:string, data:object}[]} files one show's files that count towards its score today
 * @returns {{file:string, colleagues:number, share:number}[]} pages made of at least MIN_COLLEAGUES colleagues' passages
 */
function findRoundupPages(files) {
  const ids = new Map();
  const pool = (files || []).map((f) => ({ ...f, name: who(f), words: words(stripOtherCriticsBlock(f.data.fullText || '', f.outletId)).split(' ') }))
    .filter((f) => f.words.length >= MIN_WORDS);
  if (pool.length <= MIN_COLLEAGUES) return [];
  for (const f of pool) f.keys = runKeys(f.words, ids);
  const MANY = -1;
  const holders = new Map(); // run -> the reviews that hold it, or MANY
  pool.forEach((f, n) => f.keys.forEach((k) => {
    const h = holders.get(k);
    if (h === undefined) holders.set(k, [n]);
    else if (h !== MANY && !h.includes(n)) { if (h.length === MAX_HOLDERS) holders.set(k, MANY); else h.push(n); }
  }));
  const out = [];
  pool.forEach((f, n) => {
    if (!f.data.url) return; // a scanned print page holds the neighbouring columns: another fault, with its own repair
    const taken = new Map(); // colleague -> positions of the words found in their review
    f.keys.forEach((k, at) => {
      const h = holders.get(k);
      if (h === MANY) return;
      for (const other of h) {
        const o = pool[other];
        if (other === n || o.outletId === f.outletId || (o.name && o.name === f.name)) continue;
        if (!taken.has(other)) taken.set(other, new Set());
        for (let i = at; i < at + RUN; i++) taken.get(other).add(i);
      }
    });
    const passages = [...taken].filter(([k, at]) => at.size >= MIN_PASSAGE && at.size < pool[k].words.length * 0.5); // half or more: one article stored twice
    const share = new Set(passages.flatMap(([, at]) => [...at])).size / f.words.length;
    if (passages.length >= MIN_COLLEAGUES && share >= MIN_SHARE) out.push({ file: f.file, colleagues: passages.length, share: Math.round(share * 100) / 100 });
  });
  return out;
}

module.exports = { findRoundupPages, MIN_COLLEAGUES, MIN_SHARE };
