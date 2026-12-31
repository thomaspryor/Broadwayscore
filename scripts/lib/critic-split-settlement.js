'use strict';
/**
 * critic-split-settlement.js (BRO-9550, owner rule 2026-12-15: nothing waits for a person). Pure decisions for
 * scripts/settle-critic-splits.js, which settles the critic-page pairs audit-critic-splits.js leaves as 'review'
 * (a possible byline variant it will not merge on its own) by asking Claude, OpenAI and Gemini.
 *
 * The two outcomes are not equally risky: a wrong merge folds two real critics into one page on the site, a wrong
 * "distinct" only leaves today's two pages. So:
 *   merge     all three models answer and every one says "same", AND no hard guard blocks it (mergeBlock); two
 *             agreeing models are not enough for this direction: the pair waits for a full panel (not counted)
 *   distinct  all three models answer and every one says "different" or "joint" (written to the distinct list, which
 *             is permanent, so two answers are not enough here either: the pair waits, not counted)
 *   retry     anything else, "unsure" included; a check counts toward MAX_ATTEMPTS only when 2+ models answered
 *   unsettled MAX_ATTEMPTS counted checks never agreed: stop asking, keep both pages (never written as distinct)
 */

const MAX_ATTEMPTS = 3;
const RETRY_DAYS = 30;
const WAIT_RETRY_DAYS = 7; // an uncounted check (outage, or 2 of 3 "same" waiting for a full panel) retries weekly
const MAX_SHOWS_IN_PROMPT = 8;

/**
 * Why a merge must not be written, or null. Hard rules the models cannot overrule:
 *  - the canonical slug is an outlet name (registry ids and names plus page outlets; critic-alias-picker.test.mjs
 *    forbids outlet-named keys), carries a digit, or is the variant plus an outlet suffix;
 *  - either page reads as a list of people (one alias cannot serve two critics, and no one folds into a joint credit);
 *  - both pages hold a review of the same show at the same outlet under different urls (two pieces, two people).
 */
function mergeBlock(pair, { outletSlugs = new Set(), isJointName = () => false, sameOutletShowClash = 0 } = {}) {
  if (outletSlugs.has(pair.canonical.slug)) return 'canonical name is also an outlet name';
  if (/\d/.test(pair.canonical.slug)) return 'canonical name carries a digit';
  // "Leslie Katz" -> "Leslie Katz, Bay City News": the bigger page carries an outlet suffix, so merging would make the
  // credit the critic's name. Leave both pages (the page-size rule picks direction, not the cleaner name).
  const v = pair.variant.slug; const c = pair.canonical.slug;
  if (c.startsWith(`${v}-`)) {
    const tail = c.slice(v.length + 1).split('-');
    for (let i = 0; i < tail.length; i++) if (outletSlugs.has(tail.slice(i).join('-'))) return 'canonical name carries an outlet suffix';
  }
  if ((pair.variant.spellings || [pair.variant.name]).some((n) => isJointName(n))) return 'variant reads as a list of people';
  if ((pair.canonical.spellings || [pair.canonical.name]).some((n) => isJointName(n))) return 'canonical reads as a list of people';
  if (sameOutletShowClash > 0) return `${sameOutletShowClash} show(s) reviewed by both at the same outlet under different urls`;
  return null;
}

function describePage(label, page, shows) {
  const outlets = Object.entries(page.outletCounts || {}).sort((a, b) => b[1] - a[1]).map(([o, n]) => `${o} (${n})`).join(', ');
  const spell = (page.spellings || [page.name]).map((s) => `"${s}"`).join(', ');
  const list = (shows || []).slice(0, MAX_SHOWS_IN_PROMPT).map((s) => `${s.title}${s.year ? ` (${s.year})` : ''} at ${s.outlet}`).join('; ');
  return `${label}: byline ${spell}; ${page.count} review(s); outlets: ${outlets || 'unknown'}${list ? `; shows: ${list}` : ''}`;
}

/** The question for each model. Names, outlets and show titles only: never review text. */
function buildPrompt(pair, { showsA = [], showsB = [], shared = [] } = {}) {
  return [
    'A theatre review site lists critics by byline. Two critic pages may be the same person written two ways, two different people, or one of them may be a joint or garbled credit.',
    '',
    describePage('Page A', pair.canonical, showsA),
    describePage('Page B', pair.variant, showsB),
    shared.length ? `Shows both pages reviewed: ${shared.slice(0, MAX_SHOWS_IN_PROMPT).map((s) => `${s.title} (A at ${s.outletA}, B at ${s.outletB})`).join('; ')}` : 'The two pages never reviewed the same show.',
    '',
    'Answer "same" only if you are confident page B is the same single person as page A (a typo, an initial, a middle or married name, an outlet suffix). Answer "joint" if page B credits several people, or a name plus a non-person (photo credit, outlet, place). Answer "different" only if you are confident they are different people (two people with similar names who write for different outlets usually are). Answer "unsure" if you cannot tell.',
    'Reply with JSON only: {"verdict":"same"|"different"|"joint"|"unsure","why":"<one short sentence>"}',
  ].join('\n');
}

function parseReply(text) {
  const m = String(text || '').match(/\{[^{}]*\}/);
  if (!m) return null;
  let j;
  try { j = JSON.parse(m[0]); } catch { return null; }
  const v = j && typeof j.verdict === 'string' ? j.verdict.trim().toLowerCase() : '';
  return ['same', 'different', 'joint', 'unsure'].includes(v) ? v : null;
}

/** One check's result from the votes: { action: 'merge'|'distinct'|'retry', answered, counted }. */
function decide(votes) {
  const said = votes.map((v) => v.verdict).filter(Boolean);
  const answered = said.length;
  if (answered < 2) return { action: 'retry', answered, counted: false, reason: `only ${answered} model(s) answered` };
  if (said.every((v) => v === 'same')) {
    return answered >= 3 ? { action: 'merge', answered, counted: true } : { action: 'retry', answered, counted: false, reason: 'a merge needs all three models' };
  }
  if (said.every((v) => v === 'different' || v === 'joint')) {
    return answered >= 3 ? { action: 'distinct', answered, counted: true } : { action: 'retry', answered, counted: false, reason: 'a permanent "different" needs all three models' };
  }
  return { action: 'retry', answered, counted: true, reason: `split: ${said.join('/')}` };
}

/** Is a pair due for a vote, given its state entry? */
function isDue(entry, now = Date.now()) {
  if (!entry) return true;
  if (['merged', 'distinct', 'unsettled', 'blocked'].includes(entry.result)) return false;
  if (entry.waiting) { // the last check was uncounted: weekly, so a key that keeps failing does not re-spend daily
    const tried = Date.parse(entry.triedAt || '');
    return !Number.isFinite(tried) || now - tried >= WAIT_RETRY_DAYS * 86400000;
  }
  const last = Date.parse(entry.lastAt || ''); // the last COUNTED check
  return !Number.isFinite(last) || now - last >= RETRY_DAYS * 86400000;
}

/**
 * Merges whose alias is missing from the table (a push conflict the remote won): returns the merges to write again.
 * Needs no models, so the daily run does it before anything else. The canonical's real name goes back in too: the
 * writer keys and spells an apostrophe name ("Mary O'Dell") by it (BRO-8217). Ledger rows from before canonicalName
 * was kept take it from nameOf(slug), the page still being split.
 */
function lostMerges(merges, aliases, distinct = new Set(), nameOf = () => undefined) {
  // A pair since listed as distinct (how a merge is undone) is never re-added.
  return (merges || []).map((m) => ({ key: [m.canonical, m.variant].sort().join('|'), canonical: { slug: m.canonical, name: m.canonicalName || nameOf(m.canonical) }, variant: { slug: m.variant, name: String(m.variant).replace(/-/g, ' '), spellings: m.spellings } }))
    .filter((p) => !distinct.has(p.key) && !aliasLanded(aliases, p));
}

/**
 * Fold one decision into a pair's state entry (returns the new entry). A merge that a hard guard blocks is final
 * ('blocked'): both pages stay. An uncounted check (an outage) only stamps the time.
 */
function nextState(entry, decision, { at, block = null } = {}) {
  // block: a hard guard, or an alias the writer refused; either way the merge is final as 'blocked'.
  const prev = entry || { attempts: 0 };
  // Uncounted (an outage, or waiting for a full panel): retried in a week, not 30 days. triedAt orders the queue.
  if (!decision.counted) return { ...prev, triedAt: at, waiting: true, last: decision.reason };
  const attempts = (prev.attempts || 0) + 1;
  const base = { attempts, lastAt: at, triedAt: at };
  if (decision.action === 'merge') return block ? { ...base, result: 'blocked', last: block } : { ...base, result: 'merged' };
  if (decision.action === 'distinct') return { ...base, result: 'distinct' };
  return { ...base, result: attempts >= MAX_ATTEMPTS ? 'unsettled' : 'retry', last: decision.reason };
}

/**
 * Add "a|b" keys to the hand-kept critic-distinct-people.json text, keeping its format (4-space indent, sorted pairs,
 * _notes keyed by card) and every other key. Returns the new text, or the same text when nothing is new.
 */
function addDistinctPairs(text, keys, { note, noteKey }) {
  const doc = JSON.parse(text);
  const have = new Set(doc.pairs || []);
  const fresh = keys.filter((k) => !have.has(k));
  if (!fresh.length) return text;
  doc.pairs = [...have, ...fresh].sort();
  if (note) {
    doc._notes = doc._notes || {};
    const prior = doc._notes[noteKey];
    doc._notes[noteKey] = prior ? `${String(prior).replace(/\.$/, '')}, ${fresh.join(', ')}.` : `${note} ${fresh.join(', ')}.`;
  }
  return JSON.stringify(doc, null, 4) + '\n';
}

/**
 * Does the alias table already send this pair's variant (its spaced slug) to the key recordAlias writes for the
 * canonical (its own, the one it is an alias of, or one with the same letters)? Under any key but its own, the
 * canonical must be listed too, or its page stays apart.
 */
function aliasLanded(aliases, pair) {
  const { aliasTarget } = require('./critic-alias-picker');
  const target = aliasTarget(aliases, pair.canonical.slug);
  const forms = ((aliases && aliases[target]) || []).map((f) => String(f).toLowerCase());
  const has = (slug) => forms.includes(slug.replace(/-/g, ' ')) || forms.includes(slug);
  return has(pair.variant.slug) && (target === pair.canonical.slug || has(pair.canonical.slug));
}

module.exports = { aliasLanded, lostMerges, mergeBlock, buildPrompt, parseReply, decide, isDue, nextState, addDistinctPairs, MAX_ATTEMPTS, RETRY_DAYS, WAIT_RETRY_DAYS };
