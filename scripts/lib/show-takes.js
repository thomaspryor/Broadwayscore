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

const PHRASE_RULES = `Phrase rules: 2 to 6 words. Concrete and specific: a performer by name, a song, the book, the score, the set, the length, the price of seats. Sentence case: capitalize only the first word and names (people, songs, other shows). No leading "the", no trailing period. Plain words a regular person uses. Each phrase must make sense to someone who has not seen the show ("Cast acting like dogs", not "Dog staging"), and names ONE thing: never join two different points with "and" or "or" unless the reviews treat them as one. No vague catch-alls ("Seat issues", "Story", "Atmosphere"): say what was good or bad about it. No praise adjectives (no "electrifying", "stunning", "amazing", "brilliant", "masterful", "tour de force"). No em dashes. Use only what the reviews say. The heading above the list already says whether people liked it, so name the thing itself and never report that it was liked: "Animal puppetry", not "Puppetry drew praise"; "Jamie Muscato's singing", not "Jamie Muscato sang well". Never use "praised", "reviewers", "performed well", "works well", "stood out" or "was loved" in a phrase. A gripe still says what was wrong.`;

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
Look for complaints as carefully as for praise: a mostly positive review often contains one. Group the same complaint worded differently into one gripe.
${PHRASE_RULES}

REVIEWS:
${block}`;
}

const cleanPhrase = p => String(p || '').replace(/\s+/g, ' ').replace(/^the\s+/i, m => '').replace(/[.\s]+$/, '').trim()
  .replace(/^./, c => c.toUpperCase());

const { foldDiacritics } = require('./title-match');
const STOP = new Set('a an and or the of to in on at for with but too is are was its it as by from very so not no'.split(' '));
const contentWords = p => foldDiacritics(String(p)).toLowerCase().replace(/[^a-z0-9\s']/g, ' ').split(/\s+/)
  .filter(w => w && !STOP.has(w)).map(w => w.replace(/(ies|es|s)$/, ''));

/** Two phrases name the same point when most content words of the shorter one appear in the other. */
function samePoint(a, b) {
  const x = new Set(contentWords(a)), y = new Set(contentWords(b));
  if (!x.size || !y.size) return false;
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  let hit = 0;
  for (const w of small) if (big.has(w)) hit++;
  return hit / small.size >= 0.6;
}

/**
 * The model sometimes answers in Title Case ("Thin Plot And Payoff"). Lowercase every
 * word after the first unless the reviews mostly write it capitalized (names, titles).
 */
function sentenceCase(p, corpus = '') {
  const words = p.split(' ');
  if (words.length < 2) return p;
  return words.map((w, i) => {
    if (i === 0 || !/^[A-Z][a-z'’]+$/.test(w)) return w;
    // Look up the bare word: "Clachan's" is written "Clachan" in most reviews.
    const base = w.replace(/['’]s$/, '');
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const upper = (corpus.match(new RegExp(`\\b${esc}\\b`, 'g')) || []).length;
    const lower = (corpus.match(new RegExp(`\\b${esc.toLowerCase()}\\b`, 'g')) || []).length;
    // Unknown to the reviews: keep the model's capital (a name is likelier than a stray capital).
    if (!upper && !lower) return w;
    return upper >= lower ? w : w.toLowerCase();
  }).join(' ');
}

const GENERIC = new Set(('story plot book script writing score music songs song lyrics vocals singing voices voice cast acting performance '
  + 'performances staging direction director set sets design costumes lighting sound acoustics choreography dancing dance effects '
  + 'production show experience atmosphere issues issue problems problem seats seating view theater theatre venue pacing length '
  + 'humor humour comedy tone ending message themes theme characters energy orchestra band ensemble').split(' '));

/**
 * Owner 2026-12-14 ("Dirt and dog staging", then "Direction"): a line has to tell a newcomer
 * something. One bare word is not enough unless it is a name, and a gripe made only of
 * generic words ("Direction", "Sound and acoustics") does not say what was wrong.
 */
function vagueProblem(phrase, side, corpus = '') {
  const words = phrase.split(/\s+/).filter(Boolean);
  const isName = w => /^[A-Z]/.test(w) && new RegExp(`[a-z,] ${w.replace(/[^\w'’]/g, '')}\\b`).test(corpus);
  if (words.length === 1 && !isName(words[0])) return 'one bare word';
  const content = words.map(w => w.toLowerCase().replace(/[^a-z'’-]/g, '')).filter(w => w && !STOP.has(w));
  if (side !== 'loved' && content.length && content.every(w => GENERIC.has(w)) && !words.some((w, i) => i > 0 && /^[A-Z]/.test(w))) return 'says nothing about what was wrong';
  return null;
}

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
function applyRules(answer, { kind, good, items, min, cap = true }) {
  const label = kind === 'critic' ? 'R' : 'A';
  const idx = ids => [...new Set((Array.isArray(ids) ? ids : []).map(x => parseInt(String(x).replace(/^\D+/, ''), 10) - 1)
    .filter(i => Number.isInteger(i) && i >= 0 && i < items.length))];
  const s = slots(good);
  const dropped = [];
  const corpus = items.map(it => (it && (it.text || it.body)) || '').join(' ');
  const take = (list, side) => {
    const kept = [];
    for (const row of Array.isArray(list) ? list : []) {
      const phrase = sentenceCase(cleanPhrase(row && row.phrase), corpus);
      const who = idx(row && row.ids);
      const probs = phraseProblems(phrase);
      if (who.length < min) probs.push(`support ${who.length} < ${min}`);
      if (probs.length) { dropped.push({ side, phrase, support: who.length, why: probs.join(', ') }); continue; }
      kept.push({ phrase, support: who.length, who });
    }
    return kept;
  };
  let loved = take(answer && answer.loved, 'loved');
  let gripes = take(answer && answer.gripes, 'gripes');
  let split = [];
  if (kind === 'critic') {
    for (const t of Array.isArray(answer && answer.split) ? answer.split : []) {
      const topic = sentenceCase(cleanPhrase(t && t.topic), corpus);
      const pro = idx(t && t.praised), con = idx(t && t.panned).filter(i => !pro.includes(i));
      if (isRealSplit(pro.length, con.length, min) && !phraseProblems(topic).length) split.push({ topic, praised: pro, panned: con });
      else dropped.push({ side: 'split', phrase: topic, support: `${pro.length}/${con.length}`, why: 'not a real split' });
    }
    split = split.slice(0, 2);
    // A real split wins over a one-sided line on the same topic: showing both
    // ("Too similar to Prima Facie" as a gripe and as a split) contradicts itself.
    const clash = row => split.some(sp => samePoint(sp.topic, row.phrase));
    for (const [side, list] of [['loved', loved], ['gripes', gripes]]) {
      for (const row of list.filter(clash)) dropped.push({ side, phrase: row.phrase, support: row.support, why: 'same topic as a split' });
    }
    loved = loved.filter(r => !clash(r));
    gripes = gripes.filter(r => !clash(r));
  }
  const res = { loved, gripes, split, dropped, label };
  return cap ? capLists(res, good) : res;
}

/** Owner 2026-12-13: 7 lines at most, 4 loved + 3 gripes for a good grade, 3 + 4 for a bad one. */
function capLists(res, good) {
  const s = slots(good);
  // Most-supported first (stable on ties): the model's "most common first" is not reliable.
  const bySupport = list => list.map((x, i) => ({ x, i })).sort((a, b) => b.x.support - a.x.support || a.i - b.i).map(o => o.x);
  return { ...res, loved: bySupport(res.loved).slice(0, s.loved), gripes: bySupport(res.gripes).slice(0, s.gripes) };
}

/**
 * Reviewers and the model often drop accents ("Raul Esparza"). Put each name word back to
 * the spelling in shows.json cast / creativeTeam. Only capitalized words are touched, and
 * only words whose official spelling carries an accent.
 */
function restoreNameAccents(phrase, names = []) {
  const map = new Map();
  for (const n of names) for (const w of String(n || '').split(/\s+/)) {
    const bare = foldDiacritics(w);
    if (bare !== w) map.set(bare.toLowerCase(), w);
  }
  if (!map.size) return phrase;
  return phrase.replace(/[A-Za-zÀ-ÿ]+/g, w => (/^[A-Z]/.test(w) && map.has(w.toLowerCase()) ? map.get(w.toLowerCase()) : w));
}

/**
 * Second pass (owner 2026-12-14, "Dirt and dog staging"): a reader who has not seen the
 * show must understand every line. The model sees each kept line with a few quotes from
 * the reviews behind it, and answers keep / rewrite / drop.
 */
function buildCleanupPrompt({ title, res, items }) {
  const rows = cleanupRows(res);
  const quote = i => (items[i] && items[i].text ? items[i].text : '').slice(0, 220);
  const block = rows.map(r => `${r.n}. [${r.side}] "${r.phrase}"\n${r.who.slice(0, 3).map(i => `   - ${quote(i)}`).join('\n')}`).join('\n');
  return `These are short lines for a review summary of "${title}". Each line comes with quotes from reviews that support it.
For each line decide:
- "keep" if a reader who has NOT seen the show understands exactly what it means, it names one thing, and it says what was good or bad.
- "rewrite" with a better "phrase" if the point is real but the wording is unclear, vague ("Seat issues", "Story"), joins two different things with "and"/"or", or is insider shorthand. Use only what the quotes say.
- "drop" if the quotes do not really support it.
A gripe or split must say WHAT was wrong or disputed: "Muddy sound mix", not "Sound"; "Cast crawling like dogs", not "Direction". A single bare word is never enough unless it is a person's name.
${PHRASE_RULES}
Return JSON only: {"lines": [{"n": 1, "verdict": "keep"}, {"n": 2, "verdict": "rewrite", "phrase": "..."}, ...]}

LINES:
${block}`;
}

function cleanupRows(res) {
  const rows = [];
  for (const side of ['loved', 'gripes']) res[side].forEach((r, i) => rows.push({ n: rows.length + 1, side, i, phrase: r.phrase, who: r.who }));
  (res.split || []).forEach((t, i) => rows.push({ n: rows.length + 1, side: 'split', i, phrase: t.topic, who: [...t.praised.slice(0, 2), ...t.panned.slice(0, 2)] }));
  return rows;
}

/** Two lines about the same named person or thing: they share a word the reviews capitalize mid-sentence. */
function sameNamedPoint(a, b, corpus = '') {
  const names = p => new Set(p.split(/\s+/).map(w => w.replace(/['’]s$/, '').replace(/[^\p{L}'’-]/gu, ''))
    .filter(w => /^\p{Lu}/u.test(w) && new RegExp(`[a-z,] ${w.replace(/[^\p{L}'’-]/gu, '')}\\b`, 'u').test(corpus)));
  const x = names(a);
  for (const w of names(b)) if (x.has(w)) return true;
  return false;
}

/** Apply the cleanup answer. A rewrite that breaks the phrase rules keeps the original line. */
function applyCleanup(res, answer, items) {
  const corpus = items.map(it => (it && (it.text || it.body)) || '').join(' ');
  const verdicts = new Map((Array.isArray(answer && answer.lines) ? answer.lines : []).map(l => [Number(l && l.n), l]));
  const out = { ...res, loved: [], gripes: [], split: [], dropped: [...res.dropped] };
  for (const row of cleanupRows(res)) {
    const src = row.side === 'split' ? res.split[row.i] : res[row.side][row.i];
    const v = verdicts.get(row.n) || { verdict: 'keep' };
    if (v.verdict === 'drop') { out.dropped.push({ side: row.side, phrase: row.phrase, support: row.who.length, why: 'cleanup: not supported' }); continue; }
    let phrase = row.phrase;
    if (v.verdict === 'rewrite' && v.phrase) {
      const next = sentenceCase(cleanPhrase(v.phrase), corpus);
      if (!phraseProblems(next).length) phrase = next;
    }
    const vague = vagueProblem(phrase, row.side, corpus);
    if (vague) { out.dropped.push({ side: row.side, phrase, support: row.who.length, why: `cleanup: ${vague}` }); continue; }
    if (row.side === 'split') out.split.push({ ...src, topic: phrase });
    else {
      // Same point twice ("Unlikable Rose-Lynn", "Rose-Lynn characterization"): the lists
      // arrive most-supported first, so keep the earlier one.
      const twin = out[row.side].find(r => sameNamedPoint(r.phrase, phrase, corpus));
      if (twin) { out.dropped.push({ side: row.side, phrase, support: row.who.length, why: `cleanup: same point as "${twin.phrase}"` }); continue; }
      out[row.side].push({ ...src, phrase });
    }
  }
  return out;
}

/** Owner 2026-12-13: show a split only when it is real. Each side clears the bar, and the smaller side is at least a third. */
function isRealSplit(a, b, min) {
  const lo = Math.min(a, b);
  return a >= min && b >= min && lo * 3 >= (a + b);
}

/**
 * Written audience reviews a show needs before it gets an audience list. Was 40; Wild Rose
 * (2026-12-15) had 38 a day after opening and showed nothing. At 25 the support bar
 * (5 reviews) is still 1 in 5, so a point is never one person's gripe.
 */
const AUDIENCE_MIN_REVIEWS = 25;
const audienceEligible = n => n >= AUDIENCE_MIN_REVIEWS;

/**
 * Cutting review text at a fixed length can split an emoji in half. JSON.stringify then
 * writes a lone \\ud83d escape and OpenAI refuses the whole request ("Invalid body",
 * Beetlejuice 2026-12-15). Replace any lone surrogate before sending.
 */
const wellFormed = s => String(s).toWellFormed();

/** Bump when the prompt or applyRules changes, so stored lists are redone. 2: sentence case, a split beats a same-topic line. 3: stricter phrase rules plus a clarity cleanup pass. 4: vague gripes and bare words dropped. 5: name accents restored from shows.json. Not bumped for the gpt-6-luna wording (BRO-10487): stored lists are still good, so each moves over when its reviews change. */
const RULES_VERSION = 5;

/** A stored critic list names an outlet that no longer has a counted review (it was hidden as a wrong find, say). */
function creditsGone(prev, outlets) {
  const named = [...(prev.loved || []), ...(prev.gripes || [])].flatMap(x => x.outlets || [])
    .concat((prev.split || []).flatMap(t => [...(t.praised || []), ...(t.panned || [])]));
  return named.some(o => !outlets.includes(o));
}

/** Whether a stored list is due for a redo. prev: the stored list (or undefined). */
function isDue(kind, prev, cur, now = new Date()) {
  if (!prev) return true;
  // A change to the prompt or the rules redoes every list once.
  if ((prev.rulesVersion || 1) !== RULES_VERSION) return true;
  const ageDays = (now - new Date(prev.generatedAt)) / 864e5;
  if (kind === 'critic') {
    // BRO-10370: never keep crediting a review the page has dropped.
    if (cur.outlets && creditsGone(prev, cur.outlets)) return true;
    // Same cadence as the Critics' Take: 3+ reviews added or removed, or any change once 14+ days old.
    return Math.abs(cur.count - prev.reviewCount) >= 3 || (cur.key !== prev.inputKey && ageDays >= 14);
  }
  // Audience: written reviews (uncapped total across sources) grew 15%+, or any new ones once 28+ days old.
  const before = prev.totalReviews || 0;
  return cur.count >= before * 1.15 || (cur.count !== before && ageDays >= 28);
}

const nonempty = s => typeof s === 'string' && s.trim().length > 0;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const positive = n => Number.isSafeInteger(n) && n > 0;
const validDate = date => nonempty(date) && Number.isFinite(Date.parse(date));

function validCatalog(shows) {
  return Array.isArray(shows) && shows.every(s => nonempty(s?.id) && !/[/\\]/.test(s.id) &&
    !['.', '..', '__proto__', 'constructor', 'prototype'].includes(s.id) &&
    nonempty(s.status) && nonempty(s.title)) && shows.some(s => s.status === 'open') &&
    new Set(shows.map(s => s.id)).size === shows.length;
}

// Read earlier lists without metadata or comparison markers. Keep unknown
// fields, but a partial row must never be replaced by a blank collection.
function validLists(file) {
  const outlets = a => Array.isArray(a) && a.every(nonempty);
  function valid(row, critic) {
    if (!record(row) || !Array.isArray(row.loved) || !Array.isArray(row.gripes) ||
        !validDate(row.generatedAt) || !positive(row.reviewCount) || !positive(row.minSupport) ||
        typeof row.good !== 'boolean' || !nonempty(row.model) || !positive(row.rulesVersion)) return false;
    const points = [...row.loved, ...row.gripes];
    if (!points.every(p => nonempty(p?.phrase))) return false;
    if (critic) return nonempty(row.inputKey) && points.every(p => outlets(p.outlets)) &&
      Array.isArray(row.split) && row.split.every(s => nonempty(s?.topic) && outlets(s.praised) && outlets(s.panned));
    return positive(row.totalReviews) && row.totalReviews >= row.reviewCount &&
      points.every(p => positive(p.count) && p.count <= row.reviewCount);
  }
  return record(file) && record(file.shows) && (!('_meta' in file) || record(file._meta)) &&
    Object.values(file.shows).every(v => record(v) && ('critic' in v || 'audience' in v) &&
      (!('critic' in v) || valid(v.critic, true)) && (!('audience' in v) || valid(v.audience, false)));
}

// Eligibility for reuse is stricter than the tolerant display parser. A
// partial extraction or an ambiguous source ID must be retried next time.
function completeDraft(kind, answer, count) {
  const prefix = kind === 'critic' ? /^R[1-9]\d*$/ : /^A[1-9]\d*$/;
  const ids = a => Array.isArray(a) && a.length > 0 && new Set(a).size === a.length &&
    a.every(x => typeof x === 'string' && prefix.test(x) && Number(x.slice(1)) <= count);
  const phrase = x => typeof x === 'string' && x.trim().length > 0;
  const valid = a => Array.isArray(a) && a.every(r => phrase(r?.phrase) && ids(r.ids));
  if (!valid(answer?.loved) || !answer.loved.length || !valid(answer?.gripes)) return false;
  if (kind === 'audience') return !('split' in answer) || (Array.isArray(answer.split) && !answer.split.length);
  return kind === 'critic' && Array.isArray(answer.split) && answer.split.every(s =>
    phrase(s?.topic) && ids(s.praised) && ids(s.panned) && !s.praised.some(x => s.panned.includes(x)));
}

// A missing cleanup verdict is tolerated for display, never for reuse.
function completeCleanup(res, answer) {
  const rows = cleanupRows(res);
  if (!rows.length || !Array.isArray(answer?.lines) || answer.lines.length !== rows.length) return false;
  const pending = new Set(rows.map(r => r.n));
  for (const line of answer.lines) {
    if (!pending.delete(line?.n) || !['keep', 'drop', 'rewrite'].includes(line.verdict)) return false;
    if (line.verdict === 'rewrite' &&
        (typeof line.phrase !== 'string' || phraseProblems(cleanPhrase(line.phrase)).length)) return false;
  }
  return pending.size === 0;
}

// Only this digest goes into the private record. Never persist source text,
// instructions, cast, or audience IDs here. Check the actual saved result too.
const DIGEST_VERSION = 2;
function reuseDigest(kind, { showId, title, good, items, names, total, policy }, model, row) {
  if (!policy || !showId || !title || typeof good !== 'boolean' || !Array.isArray(names) || !Array.isArray(items) ||
      !row || !Array.isArray(row.loved) || !row.loved.length || !Array.isArray(row.gripes) ||
      !validDate(row.generatedAt) || row.reviewCount !== items.length ||
      row.model !== model || row.rulesVersion !== RULES_VERSION || row.good !== good ||
      row.minSupport !== minSupport(kind, items.length)) return null;
  const points = [...row.loved, ...row.gripes];
  if (!points.every(x => typeof x?.phrase === 'string' && x.phrase.trim())) return null;
  if (kind === 'critic') {
    if (!Array.isArray(row.split) || !items.every(i => nonempty(i?.key) && nonempty(i.outlet)) ||
        new Set(items.map(i => i.key)).size !== items.length || row.inputKey !== items.map(i => i.key).join('|')) return null;
    const outlets = new Set(items.map(it => it.outlet));
    if (outlets.size !== items.length) return null;
    const valid = a => Array.isArray(a) && new Set(a).size === a.length && a.every(o => outlets.has(o));
    if (!points.every(x => valid(x.outlets) && x.outlets.length >= row.minSupport)
        || !row.split.every(x => nonempty(x?.topic) && valid(x.praised) && valid(x.panned) &&
          x.praised.length && x.panned.length && !x.praised.some(o => x.panned.includes(o)))) return null;
  } else {
    if (kind !== 'audience' || row.totalReviews !== total || !Number.isSafeInteger(total) || total < items.length ||
        items.some(it => !it?.id || !it.sourceRef || !it.source) ||
        new Set(items.map(it => JSON.stringify([it.source, it.id]))).size !== items.length ||
        !points.every(x => Number.isInteger(x.count) && x.count >= row.minSupport && x.count <= items.length)) return null;
  }
  const { reuseDigest: ignored, ...saved } = row;
  const data = [DIGEST_VERSION, policy, kind, showId, title, good, names, total, items, model, RULES_VERSION, saved];
  return require('node:crypto').createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

function reusable(kind, input, model, row, now = new Date()) {
  if (typeof row?.reuseDigest !== 'string') return false;
  const days = (now - Date.parse(row.generatedAt)) / 86400000;
  return Number.isFinite(days) && days >= 0 && days < (kind === 'critic' ? 14 : 28)
    && row.reuseDigest === reuseDigest(kind, input, model, row);
}

module.exports = { validCatalog, validLists, completeDraft, completeCleanup, reuseDigest, reusable, BANNED, AUDIENCE_SOURCES, minSupport, slots, pickAudienceReviews, buildPrompt, applyRules, isRealSplit, phraseProblems, cleanPhrase, sentenceCase, samePoint, isDue, RULES_VERSION, capLists, buildCleanupPrompt, applyCleanup, vagueProblem, restoreNameAccents, audienceEligible, AUDIENCE_MIN_REVIEWS, sameNamedPoint, wellFormed, creditsGone };
