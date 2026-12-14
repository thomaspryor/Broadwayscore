/**
 * Show Takes (BRO-9266): short "what people loved / common gripes" lists for the
 * Critic Scorecard and Audience Scorecard cards, built from stored review text.
 *
 * Pure helpers only: picking the input reviews, the prompt, and the rules applied
 * to the model's answer. The model cites review numbers for every point and the
 * CODE counts support, so a point one or two people raised can never get in
 * (owner rule 2026-12-13: one gripe is not enough to include).
 */
'use strict';

// Words that make a list read as machine-written or promotional.
const BANNED = /\b(electrifying|stunning|breathtaking|masterful|masterclass|tour de force|powerhouse|mesmeri[sz]ing|captivating|spellbinding|dazzling|unforgettable|must[- ]see|showstopping|show-stopping|delightful|amazing|incredible|phenomenal|brilliant|truly|journey|tapestry|testament)\b/i;

const AUDIENCE_SOURCES = ['show-score', 'mezzanine', 'theatr', 'broadway-com'];
const AUDIENCE_MAX = 150; // reviews sent to the model per show (cost: input is most of it)
const AUDIENCE_MIN_CHARS = 25;

/** Minimum number of distinct reviews that must raise a point. */
function minSupport(kind, n) {
  return kind === 'critic' ? Math.max(3, Math.ceil(n * 0.10)) : Math.max(5, Math.ceil(n * 0.05));
}

/** good grade: 4 loved + 3 gripes; otherwise 3 + 4 (owner, 2026-12-13). */
function slots(good) { return good ? { loved: 4, gripes: 3 } : { loved: 3, gripes: 4 }; }

/**
 * Newest written reviews across sources, interleaved so no single source
 * crowds out the others. Input: { source: reviews[] }.
 */
function pickAudienceReviews(bySource, max = AUDIENCE_MAX) {
  const lists = AUDIENCE_SOURCES.map(s => (bySource[s] || [])
    .filter(r => r && typeof r.text === 'string' && r.text.replace(/\s+/g, ' ').trim().length >= AUDIENCE_MIN_CHARS)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .map(r => ({ ...r, source: s })));
  const out = [];
  for (let i = 0; out.length < max && lists.some(l => i < l.length); i++) {
    for (const l of lists) if (i < l.length && out.length < max) out.push(l[i]);
  }
  return out;
}

const PHRASE_RULES = `Phrase rules: 2 to 6 words. Concrete and specific: a performer by name, a song, the book, the score, the set, the length, the price of seats. Capitalize the first word, no leading "the", no trailing period. Plain words a regular person uses. No praise adjectives (no "electrifying", "stunning", "amazing", "brilliant", "masterful", "tour de force"). No em dashes. Use only what the reviews say.`;

function buildPrompt({ kind, title, good, items, min }) {
  const s = slots(good);
  const who = kind === 'critic' ? 'professional theater critics' : 'theatergoers';
  const label = kind === 'critic' ? 'R' : 'A';
  const block = items.map((it, i) => `[${label}${i + 1}]${it.head ? ' ' + it.head : ''} ${it.text}`).join('\n');
  const split = kind === 'critic'
    ? `\n- split: up to 2 specific things critics openly disagreed about (some praised it, others criticized it). Each {"topic": "...", "praised": [ids], "panned": [ids]}. Skip it if there is no real disagreement. Do not reuse a loved or gripe point.`
    : '';
  return `Below are ${items.length} reviews of "${title}" by ${who}, each numbered like [${label}1].
List the points they raise most often. Return JSON only:
- loved: up to ${s.loved + 2} points they praised, most common first. Each {"phrase": "...", "ids": ["${label}3", ...]}.
- gripes: up to ${s.gripes + 2} points they complained about, most common first, same shape.${split}
"ids" must list EVERY review that makes that point, and only those. A point needs at least ${min} different reviews; drop any point with fewer, however vivid. Return fewer points rather than thin ones.
${PHRASE_RULES}

REVIEWS:
${block}`;
}

const cleanPhrase = p => String(p || '').replace(/\s+/g, ' ').replace(/^the\s+/i, m => '').replace(/[.\s]+$/, '').trim()
  .replace(/^./, c => c.toUpperCase());

function phraseProblems(p) {
  const out = [];
  const words = p.split(/\s+/).filter(Boolean).length;
  if (words < 1 || words > 7) out.push('length');
  if (BANNED.test(p)) out.push('banned word');
  if (/[—–]/.test(p)) out.push('dash');
  return out;
}

/**
 * Apply the rules to a model answer. ids are turned into item indexes; support is
 * counted by the code. Returns the kept lists plus what was dropped and why.
 */
function applyRules(answer, { kind, good, items, min }) {
  const label = kind === 'critic' ? 'R' : 'A';
  const idx = ids => [...new Set((Array.isArray(ids) ? ids : []).map(x => parseInt(String(x).replace(/^\D+/, ''), 10) - 1)
    .filter(i => Number.isInteger(i) && i >= 0 && i < items.length))];
  const s = slots(good);
  const dropped = [];
  const take = (list, cap, side) => {
    const kept = [];
    for (const row of Array.isArray(list) ? list : []) {
      const phrase = cleanPhrase(row && row.phrase);
      const who = idx(row && row.ids);
      const probs = phraseProblems(phrase);
      if (who.length < min) probs.push(`support ${who.length} < ${min}`);
      if (probs.length) { dropped.push({ side, phrase, support: who.length, why: probs.join(', ') }); continue; }
      if (kept.length < cap) kept.push({ phrase, support: who.length, who });
    }
    return kept;
  };
  const loved = take(answer && answer.loved, s.loved, 'loved');
  const gripes = take(answer && answer.gripes, s.gripes, 'gripes');
  let split = [];
  if (kind === 'critic') {
    for (const t of Array.isArray(answer && answer.split) ? answer.split : []) {
      const topic = cleanPhrase(t && t.topic);
      const pro = idx(t && t.praised), con = idx(t && t.panned).filter(i => !pro.includes(i));
      const dup = [...loved, ...gripes].some(x => x.phrase.toLowerCase() === topic.toLowerCase());
      if (isRealSplit(pro.length, con.length, min) && !phraseProblems(topic).length && !dup) split.push({ topic, praised: pro, panned: con });
      else dropped.push({ side: 'split', phrase: topic, support: `${pro.length}/${con.length}`, why: 'not a real split' });
    }
    split = split.slice(0, 2);
  }
  return { loved, gripes, split, dropped, label };
}

/** Owner 2026-12-13: show a split only when it is real. Each side clears the bar, and the smaller side is at least a third. */
function isRealSplit(a, b, min) {
  const lo = Math.min(a, b);
  return a >= min && b >= min && lo * 3 >= (a + b);
}

/** Whether a stored list is due for a redo. prev: the stored list (or undefined). */
function isDue(kind, prev, cur, now = new Date()) {
  if (!prev) return true;
  const ageDays = (now - new Date(prev.generatedAt)) / 864e5;
  if (kind === 'critic') {
    // Same cadence as the Critics' Take: 3+ reviews added or removed, or any change once 14+ days old.
    return Math.abs(cur.count - prev.reviewCount) >= 3 || (cur.key !== prev.inputKey && ageDays >= 14);
  }
  // Audience: written reviews (uncapped total across sources) grew 15%+, or any new ones once 28+ days old.
  const before = prev.totalReviews || 0;
  return cur.count >= before * 1.15 || (cur.count !== before && ageDays >= 28);
}

module.exports = { BANNED, AUDIENCE_SOURCES, minSupport, slots, pickAudienceReviews, buildPrompt, applyRules, isRealSplit, phraseProblems, cleanPhrase, isDue };
