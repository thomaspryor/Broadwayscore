'use strict';
/**
 * recheck-route-fold.js (BRO-8811, BRO-8774 W6). The nightly acceptance recheck used to file a NEW
 * "Recheck YYYY-MM-DD: N done claims no longer hold on main" card every night it found failures
 * (recheck-route.js fileRouteBatch, --new-anyway). The owner's rule is one card per repeating alert,
 * and board-targets counts those cards as one alert key. So: when an open batch card exists that
 * nobody is working, tonight's batch is APPENDED to it instead of filed new.
 *
 * Everything here is pure except appendRouteBatch / foldExistingBatches, which take injected
 * Linear deps. The per-card dedupe (alreadyRouted, MAX_REROUTES) lives in buildRouteBatch and is
 * untouched: a card only reaches this module after it passed those gates.
 *
 * The ledger contract (tests/acceptance/recheck-route-live.test.mjs) is kept: an append returns
 * { filed: true, identifier: <target card> }, so routeRealFailures writes the same 'recheck-route'
 * row it always wrote, with the target card's identifier and the night's cardIds.
 */

const TITLE_RE = /^Recheck \d{4}-\d{2}-\d{2}: \d+ done claims? no longer hold on main/;
const SOURCE_RE = /^Filed by: acceptance-recheck\b|source:\s*acceptance-recheck/im;
const CLAIM_WINDOW_H = 6;
const WORKING_STATES = /^(in progress|in review)$/i;
// Linear rewrites our "- " bullets as "* " (and nested ones too), so both are accepted.
const ITEM_RE = /^[-*] (BRO-\d+) (.*)$/;
const CRITERIA_RE = /^[-*] `[^`]+` passes on main \((BRO-\d+)\)/;
const SUB_RE = /^\s{2,}[-*] /;

/** PURE. Is this open issue one of the nightly recheck batch cards? */
function isRecheckBatchCard(issue) {
  return !!issue && TITLE_RE.test(String(issue.title || '')) && SOURCE_RE.test(String(issue.description || ''));
}

// BRO-8774: the recheck's own append bumps updatedAt too, so a second run 1h24m later read its own write as a claim and
// filed a second card (BRO-9830, then BRO-10376 on 2026-12-31). `ownWriteMs` is that write's time from the recheck ledger.
const OWN_WRITE_SLACK_MS = 10000; // the row is written after the card, so only clock skew is left to cover

/** PURE. Copies of the open issues, each batch card carrying when the recheck itself last wrote to it. */
function withOwnWrites(openIssues, ledgerEntries) {
  const at = new Map();
  for (const e of ledgerEntries || []) {
    const ms = Date.parse(e && e.ts);
    if (e && ((e.event === 'recheck-route' && e.filed) || e.event === 'recheck-fold') && e.identifier && ms > (at.get(e.identifier) || 0)) at.set(e.identifier, ms);
  }
  return (openIssues || []).map((i) => (i && at.has(i.identifier) ? { ...i, ownWriteMs: at.get(i.identifier) } : i));
}

/** PURE. True when the card is being worked: In Progress/In Review, or touched by someone else (claim comments bump updatedAt) in the last 6h. */
function isBeingWorked(issue, now = Date.now()) {
  if (WORKING_STATES.test(String((issue.state && issue.state.name) || ''))) return true;
  const t = Date.parse(issue.updatedAt);
  if (t <= issue.ownWriteMs + OWN_WRITE_SLACK_MS) return false;
  return Number.isFinite(t) && now - t < CLAIM_WINDOW_H * 3600000;
}

/** PURE. Open batch cards, newest first, with the subset nobody is working. */
function classifyBatchCards(openIssues, now = Date.now()) {
  const all = (Array.isArray(openIssues) ? openIssues : []).filter(isRecheckBatchCard)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { all, free: all.filter((i) => !isBeingWorked(i, now)) };
}

/** PURE. The card tonight's batch folds into, or null (none exists, or every one is being worked). */
function pickFoldTarget(openIssues, now = Date.now()) {
  return classifyBatchCards(openIssues, now).free[0] || null;
}

/** PURE. Items listed in a batch card: [{cardId, line, criteria}] (card id, its bullet block, its acceptance line). */
function parseBatchItems(description) {
  const lines = String(description || '').split('\n');
  const items = [];
  let cur = null;
  let inCriteria = false;
  for (const l of lines) {
    if (/^## Acceptance criteria/.test(l)) { inCriteria = true; cur = null; continue; }
    if (!inCriteria) {
      const m = ITEM_RE.exec(l);
      if (m) { cur = { cardId: m[1], line: l, criteria: null }; items.push(cur); continue; }
      if (cur && SUB_RE.test(l)) { cur.line += `\n${l}`; continue; }
      else if (l.trim() && !/^\s/.test(l)) cur = null; // a blank line inside a loose list keeps the item open
    } else {
      const m = CRITERIA_RE.exec(l);
      const it = m && items.find((x) => x.cardId === m[1] && !x.criteria);
      if (it) it.criteria = l;
    }
  }
  return items;
}

/** PURE. Items a title promises (capped at the batch size 10); a card whose parse finds fewer is not safe to rewrite or close. */
function expectedItems(title) {
  const m = /: (\d+) done claims?/.exec(String(title || ''));
  return m ? Math.min(Number(m[1]), 10) : 1;
}

/** PURE. Acceptance lines in a description (one per item the card ever carried). */
function criteriaCount(description) {
  return String(description || '').split('\n').filter((l) => CRITERIA_RE.test(l)).length;
}

/** PURE. Pull the item and criteria text out of a freshly built batch (buildRouteBatch output). */
function itemsOfBatch(batch) {
  return parseBatchItems(batch && batch.body);
}

/** PURE. Description after appending items: items go before "## Acceptance criteria", criteria at its end. */
function appendItemsToDescription(description, items, day) {
  const desc = String(description || '');
  const have = new Set(parseBatchItems(desc).map((i) => i.cardId));
  const fresh = items.filter((i) => !have.has(i.cardId));
  if (!fresh.length) return { description: desc, added: [] };
  const block = [`Added ${day} (${fresh.length}):`, ...fresh.map((i) => i.line), ''].join('\n');
  const crit = fresh.map((i) => i.criteria || `- \`${(/check: `([^`]+)`/.exec(i.line) || [])[1] || 'see item'}\` passes on main (${i.cardId}), or its replacement check does and the original card says why.`);
  const idx = desc.search(/^## Acceptance criteria/m);
  let out;
  if (idx === -1) out = `${desc.trimEnd()}\n\n${block}\n## Acceptance criteria\n${crit.join('\n')}\n`;
  else {
    // New criteria go at the end of the criteria section, before any later heading (Agent notes, footer).
    const nextH = desc.slice(idx + 5).search(/\n## /);
    const end = nextH === -1 ? desc.length : idx + 5 + nextH;
    out = `${desc.slice(0, idx).trimEnd()}\n\n${block}\n${desc.slice(idx, end).trimEnd()}\n${crit.join('\n')}\n${desc.slice(end)}`;
  }
  return { description: out, added: fresh.map((i) => i.cardId) };
}

/**
 * PURE. Plan folding the free existing batch cards into one: newest free card survives, the other
 * free cards become duplicates. Cards being worked are left alone. Items whose card the latest
 * recheck says now passes are dropped (already fixed).
 * @param {{openIssues:object[], now?:number, stillFailing?:(cardId:string)=>boolean}} o
 */
function planFold({ openIssues, now = Date.now(), stillFailing = () => true } = {}) {
  const { free } = classifyBatchCards(openIssues, now);
  if (free.length < 2) return { survivor: free[0] || null, dupes: [], moved: [], fixed: [] };
  const [survivor, ...rest] = free;
  // A card whose items did not all parse stays open: closing it would drop work.
  // Titles never grow when items are appended, so also require every acceptance line to have a parsed item.
  const dupes = rest.filter((d) => parseBatchItems(d.description).length >= Math.max(expectedItems(d.title), criteriaCount(d.description)));
  if (parseBatchItems(survivor.description).length < Math.max(expectedItems(survivor.title), criteriaCount(survivor.description))) return { survivor: null, dupes: [], moved: [], fixed: [] };
  const have = new Set(parseBatchItems(survivor.description).map((i) => i.cardId));
  const moved = [];
  const fixed = [];
  for (const d of dupes) {
    const items = parseBatchItems(d.description);
    d.__items = items;
    for (const it of items) {
      if (have.has(it.cardId)) continue;
      if (!stillFailing(it.cardId, d.createdAt)) { fixed.push({ ...it, from: d.identifier }); continue; }
      have.add(it.cardId);
      moved.push({ ...it, from: d.identifier });
    }
  }
  return { survivor, dupes, moved, fixed };
}

function dayOf(now) { return new Date(now).toISOString().slice(0, 10); }

/**
 * I/O. Append tonight's batch to the target card: comment + description update. Same return shape
 * as fileRouteBatch so routeRealFailures records the same ledger row (identifier = target card).
 * @param {{batch:object, target:object, deps:{createComment:Function, updateIssue:Function}, now?:number}} o
 */
async function appendRouteBatch({ batch, target, deps, now = Date.now() } = {}) {
  const day = dayOf(now);
  const items = itemsOfBatch(batch);
  // Never append a batch whose items did not all parse: the caller files a new card instead.
  if (!items.length || items.length < (batch.cards || []).length) return { filed: false, identifier: null, error: 'batch items did not parse; filing a new card' };
  // Re-read the card just before writing: it may have been claimed or edited since the night's open-card snapshot.
  let current = target;
  if (deps.getIssue) {
    try {
      const fresh = await deps.getIssue(target.identifier);
      if (fresh) current = { ...target, description: fresh.description, state: fresh.state || target.state, updatedAt: fresh.updatedAt || target.updatedAt };
      if (isBeingWorked(current, now) && !target.__ours) return { filed: false, identifier: null, error: `${target.identifier} is being worked now` };
    } catch (err) { return { filed: false, identifier: null, error: `could not re-read ${target.identifier}: ${String((err && err.message) || err).slice(0, 100)}` }; }
  }
  const { description, added } = appendItemsToDescription(current.description, items, day);
  let wrote = false;
  try {
    if (added.length) await deps.updateIssue(target.identifier, { description });
    wrote = added.length > 0;
    const body = `Recheck ${day}: ${items.length} more done ${items.length === 1 ? 'claim' : 'claims'} no longer hold on main. Appended here instead of a new card (BRO-8811, one open recheck card).\n\n${items.map((i) => i.line).join('\n')}\n\nTheir VERIFY lines are now in ## Acceptance criteria.${added.length < items.length ? ` (${items.length - added.length} already listed.)` : ''}`;
    await deps.createComment(target.identifier, body);
    return { filed: true, appended: true, identifier: target.identifier, description, error: null };
  } catch (err) {
    // The VERIFY lines are already on the card: filing a second card would duplicate them.
    if (wrote) return { filed: true, appended: true, identifier: target.identifier, description, error: null };
    return { filed: false, identifier: null, error: `append to ${target.identifier} failed: ${String((err && err.message) || err).slice(0, 160)}` };
  }
}

/**
 * I/O. Fold the existing free batch cards into one. `markDuplicate(dupId, keepId, comment)` is injected.
 * Order matters: survivor is updated first, so a failure part-way never loses an item.
 */
async function foldExistingBatches({ openIssues, deps, markDuplicate, now = Date.now(), stillFailing, apply = true } = {}) {
  let plan = planFold({ openIssues, now, stillFailing });
  // Re-read every participant just before writing: someone may have claimed or edited a card since the snapshot.
  if (apply && deps.getIssue && plan.survivor && plan.dupes.length) {
    const fresh = {};
    for (const c of [plan.survivor, ...plan.dupes]) {
      const f = await deps.getIssue(c.identifier);
      if (!f) return { ...plan, applied: false, error: `could not re-read ${c.identifier}` };
      fresh[c.identifier] = { ...c, description: f.description, state: f.state || c.state, updatedAt: f.updatedAt || c.updatedAt };
    }
    const snap = openIssues.map((i) => fresh[i.identifier] || i);
    plan = planFold({ openIssues: snap, now, stillFailing });
  }
  if (!apply || !plan.survivor || !plan.dupes.length) return { ...plan, applied: false };
  const day = dayOf(now);
  const { description, added } = appendItemsToDescription(plan.survivor.description, plan.moved, day);
  if (added.length) await deps.updateIssue(plan.survivor.identifier, { description });
  await deps.createComment(plan.survivor.identifier, [
    `Folded ${plan.dupes.length} older recheck batch card${plan.dupes.length === 1 ? '' : 's'} into this one (BRO-8811): ${plan.dupes.map((d) => d.identifier).join(', ')}.`,
    added.length ? `Moved ${added.length} item${added.length === 1 ? '' : 's'}: ${added.join(', ')}.` : 'No new items to move.',
    plan.fixed.length ? `Dropped as already fixed (latest recheck passes): ${plan.fixed.map((f) => f.cardId).join(', ')}.` : '',
  ].filter(Boolean).join('\n'));
  const done = [];
  for (const d of plan.dupes) {
    const mine = plan.moved.filter((m) => m.from === d.identifier).map((m) => m.cardId);
    const gone = plan.fixed.filter((m) => m.from === d.identifier).map((m) => m.cardId);
    const dup = (d.__items || []).map((i) => i.cardId).filter((id) => !mine.includes(id) && !gone.includes(id));
    await markDuplicate(d.identifier, plan.survivor.identifier,
      `Folded into ${plan.survivor.identifier} (one open recheck card, BRO-8811). Moved: ${mine.join(', ') || 'none'}. Already fixed on main: ${gone.join(', ') || 'none'}. Already on the surviving card: ${dup.join(', ') || 'none'}.`);
    done.push(d.identifier);
  }
  return { ...plan, applied: true, done, description };
}

module.exports = { criteriaCount, isRecheckBatchCard, withOwnWrites, isBeingWorked, classifyBatchCards, pickFoldTarget, parseBatchItems, itemsOfBatch, appendItemsToDescription, planFold, appendRouteBatch, foldExistingBatches, CLAIM_WINDOW_H };
