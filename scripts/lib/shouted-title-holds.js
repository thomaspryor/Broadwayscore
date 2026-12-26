'use strict';
// venue-write-guard-ok: the hold file stores the candidate venue string for human review; it never writes a venue into shows.json.
/**
 * Held shouted-title candidates (BRO-3957, follow-up to BRO-3920).
 *
 * discover-new-shows.js holds back any candidate whose title looks shouted
 * (title-display-case.js) instead of writing guessed casing. That hold used to
 * be one console line, gone when the cron log scrolled off. This file keeps it.
 *
 * File: data/audit/shouted-title-holds.json, { holds: { <hash>: entry } }.
 * CI-written state, committed by update-show-status.yml. Nothing here waits for a
 * person (BRO-9550): a hold clears itself when the show reaches the site through a
 * source that gives its real casing (pruneHolds drops titles already on the site),
 * or HOLD_TTL_DAYS after a source last listed it. `report-shouted-title-holds.js
 * --resolve=<hash>` still removes one by hand.
 *
 * The West End promoter records the same decision in we-rejected-candidates.json
 * (kind 'skip-shouted-title'); the report script lists both, so there is one place to look.
 */

const fs = require('fs');
const path = require('path');
const { candidateHash } = require('./owe-candidate-hash');

const HOLDS_FILE = path.join(__dirname, '..', '..', 'data', 'audit', 'shouted-title-holds.json');

function load(file = HOLDS_FILE) {
  if (!fs.existsSync(file)) return { holds: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { holds: parsed && typeof parsed.holds === 'object' && parsed.holds ? parsed.holds : {} };
}

// Pure. Returns a new store with the candidates recorded; a repeat hold keeps
// discoveredAt and bumps lastSeenAt/seenCount.
function recordHolds(store, candidates, now = new Date()) {
  const holds = { ...store.holds };
  const stamp = now.toISOString();
  for (const c of candidates || []) {
    if (!c || !c.title) continue;
    const hash = candidateHash({ title: c.title, venue: c.venue });
    const prior = holds[hash];
    holds[hash] = {
      title: c.title,
      venue: c.venue || null,
      source: c.source || null,
      sourceUrl: c.sourceUrl || (prior && prior.sourceUrl) || null,
      category: c.category || (prior && prior.category) || null,
      origin: c.origin || 'discover-new-shows',
      discoveredAt: prior ? prior.discoveredAt : stamp,
      lastSeenAt: stamp,
      seenCount: prior ? (prior.seenCount || 1) + 1 : 1,
    };
  }
  return { holds };
}

function resolveHold(store, hash) {
  if (!store.holds[hash]) return { store, removed: false };
  const holds = { ...store.holds };
  delete holds[hash];
  return { store: { holds }, removed: true };
}

function save(store, file = HOLDS_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sorted = Object.fromEntries(Object.entries(store.holds).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(file, JSON.stringify({ holds: sorted }, null, 2) + '\n');
}

const HOLD_TTL_DAYS = 90; // the same window as we-rejected-candidates.js REJECTED_TTL_DAYS

// Pure. Drops holds whose show is already running on the site (isOnSite(title, category) is true:
// another source promoted it with its real casing) and holds no source has listed for HOLD_TTL_DAYS.
function pruneHolds(store, { isOnSite = () => false, now = new Date(), ttlDays = HOLD_TTL_DAYS } = {}) {
  const cutoff = now.getTime() - ttlDays * 86400000;
  const holds = {};
  const dropped = [];
  for (const [hash, e] of Object.entries(store.holds)) {
    const seen = Date.parse(e && (e.lastSeenAt || e.discoveredAt));
    if (e && e.title && isOnSite(e.title, e.category || null)) dropped.push({ hash, title: e.title, why: 'on-site' });
    else if (Number.isFinite(seen) && seen < cutoff) dropped.push({ hash, title: e.title, why: 'expired' });
    else holds[hash] = e;
  }
  return { store: { holds }, dropped };
}

// Pure. isOnSite(title, category) for the rows not closed: true when a running or upcoming row has the
// same title key, in the given market when one is given. A closed row never matches, so a revival or
// another market's production of an old title stays held (BRO-9550 review).
function runningTitleMatcher(shows, keyFn) {
  const live = new Map();
  for (const s of shows || []) {
    if (!s || s.status === 'closed') continue;
    const k = keyFn(s.title);
    if (!k) continue;
    if (!live.has(k)) live.set(k, new Set());
    live.get(k).add(s.category || '');
  }
  return (title, category) => {
    const cats = live.get(keyFn(title));
    return Boolean(cats && (!category || cats.has(category)));
  };
}

// Open holds, oldest first, for the report.
function listHolds(store) {
  return Object.entries(store.holds)
    .map(([hash, e]) => ({ hash, ...e }))
    .sort((a, b) => String(a.discoveredAt).localeCompare(String(b.discoveredAt)));
}

module.exports = { HOLDS_FILE, HOLD_TTL_DAYS, load, recordHolds, pruneHolds, runningTitleMatcher, resolveHold, save, listHolds };
