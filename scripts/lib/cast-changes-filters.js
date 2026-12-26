'use strict';

const { isNoInfoRole } = require('./cast-role');
const DAY_MS = 24 * 60 * 60 * 1000;
/** Days an absence with no end date stays listed after it began. */
const OPEN_ABSENCE_MAX_DAYS = 60;

/**
 * Closure-departure phrase list — the single source of truth for "this
 * departure event is really a show-wide closure misrepresented as N
 * per-actor exits". Any module that recognises closure-style notes MUST
 * import this constant rather than maintaining its own copy:
 *   - scripts/audit-cast-changes.js: isClosureDeparture() (mutates cast-changes.json on --write)
 *   - this module:                   reconcileClosure() (runtime suppression)
 *   - src/lib/cast-changes-filters.ts: same logic, TS port for the web app
 * Phrase drift between these callers has shipped two distinct bugs:
 *   2026-05-23: scrape-cast-changes emitted N "Production closes" departures; runtime collapsed them but audit didn't, so they re-appeared after dedup.
 *   2026-05-24: DBH notes said "show closes" — audit's narrower list silently skipped the show. (This file's list was also narrower than the audit at one point.)
 */
const CLOSURE_NOTE_PHRASES = Object.freeze([
  'production closes',
  'production close',
  'production ends',
  'show closes',
  'show ends',
  'final performance of the production',
  'final performance as show closes',
  'final performance as production closes',
]);

function noteMatchesClosurePhrase(note) {
  if (!note || typeof note !== 'string') return false;
  const lower = note.toLowerCase();
  for (const phrase of CLOSURE_NOTE_PHRASES) {
    if (lower.includes(phrase)) return true;
  }
  return false;
}

function parseISO(s) {
  if (!s || typeof s !== 'string') return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function daysBetween(a, b) {
  return Math.floor((a.getTime() - b.getTime()) / DAY_MS);
}

function isAutoFlaggedEvent(event) {
  return Boolean(event && event.note && event.note.includes('[AUTO-FLAGGED]'));
}

/**
 * Normalize a name or role for dedup keying.
 * Strips parenthetical/bracketed nicknames and smart quotes so that
 * 'Joanna "JoJo" Levesque', "Joanna 'JoJo' Levesque", 'Joanna Levesque'
 * all collapse to 'joanna levesque'. Does NOT alter the displayed event —
 * only the dedup key.
 */
function normalizeIdentifier(s) {
  if (!s || typeof s !== 'string') return '';
  // Strip nickname quotes ONLY when balanced and adjacent to whitespace/start/end
  // on the opening side AND whitespace/punctuation on the closing side. This
  // prevents apostrophes inside real names (O'Brien, D'Angelo, O'Malley)
  // from being treated as quote delimiters.
  // Examples that strip:
  //   Joanna "JoJo" Levesque → Joanna  Levesque  (double quote, balanced)
  //   Mary “MK” O'Brien → Mary  O'Brien  (curly double, balanced)
  // Examples that do NOT strip:
  //   Sean O'Malley → Sean O'Malley  (apostrophe is intra-word)
  //   Sean O'Malley 'Slick' Jones → Sean O'Malley  Jones (only the balanced 'Slick' is stripped)
  return s
    // Double quotes (straight + curly) — usually unambiguous
    .replace(/(^|\s)["“]([^"”]+)["”](?=\s|$|[.,!?;])/g, '$1')
    // Single quotes / apostrophes — require whitespace/start before AND after the closer
    // (so 'Slick' between spaces strips, but O'Malley keeps its apostrophe)
    .replace(/(^|\s)['‘]([^'’]+)['’](?=\s|$|[.,!?;])/g, '$1')
    // Strip parentheticals
    .replace(/\([^)]*\)/g, '')
    // Strip bracketed text
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function filterAutoFlagged(events) {
  return events.filter(e => !isAutoFlaggedEvent(e));
}

function filterStaleAbsences(events, today = new Date()) {
  return events.filter(e => {
    if (e.type !== 'absence') return true;
    const end = parseISO(e.endDate);
    if (end) return end >= today;
    // Open-ended absence: news, not a standing fact. Past OPEN_ABSENCE_MAX_DAYS
    // after it began, the person has almost always returned (BRO-9116: three
    // 2025/spring-2026 absences still showed as "upcoming" in December 2026).
    const start = parseISO(e.date);
    if (!start) return true;
    return start.getTime() >= today.getTime() - OPEN_ABSENCE_MAX_DAYS * DAY_MS;
  });
}

function filterPastEvents(events, today = new Date(), keepDaysAfter = 7) {
  const cutoff = new Date(today.getTime() - keepDaysAfter * DAY_MS);
  return events.filter(e => {
    if (e.type === 'absence') return true;
    const eventDate = parseISO(e.date);
    if (!eventDate) return true;
    return eventDate >= cutoff;
  });
}

function filterStaleAddedDates(events, today = new Date(), maxAgeDays = 60) {
  const cutoff = new Date(today.getTime() - maxAgeDays * DAY_MS);
  return events.filter(e => {
    if (e.date) return true;
    const added = parseISO(e.addedDate);
    if (!added) return true;
    return added >= cutoff;
  });
}

function dedupeByPersonShow(events) {
  const groups = new Map();
  for (const event of events) {
    const key = `${normalizeIdentifier(event.name)}::${event.type}::${normalizeIdentifier(event.role)}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, event);
      continue;
    }

    const newAdded = parseISO(event.addedDate);
    const oldAdded = parseISO(existing.addedDate);

    let winner = existing;
    if (newAdded && oldAdded) {
      winner = newAdded > oldAdded ? event : existing;
    } else if (newAdded && !oldAdded) {
      winner = event;
    }
    // Capture the loser BEFORE the pin below may replace `winner` with a copy —
    // an identity check after that point would misresolve the loser.
    const loser = winner === event ? existing : event;

    // addedDate is write-once (first-seen): content recency picks the winning
    // record, but the collapsed event must keep the EARLIEST addedDate. A
    // re-extraction of an old article otherwise re-stamps it to today and the
    // newsletter re-announces a months-old closing (Moulin Rouge, 2026-07-11).
    const pinnedAdded = earliestAddedDate(existing.addedDate, event.addedDate);
    if (pinnedAdded != null && winner.addedDate !== pinnedAdded) {
      winner = { ...winner, addedDate: pinnedAdded };
    }

    const newRole = winner.role && !isNoInfoRole(winner.role) ? winner.role : '';
    const otherRole = loser.role && !isNoInfoRole(loser.role) ? loser.role : '';
    if (newRole.length === 0 && otherRole.length > 0) {
      winner = { ...winner, role: otherRole };
    }

    groups.set(key, winner);
  }
  return Array.from(groups.values());
}

/**
 * Suppress per-actor `departure` events that are really restatements of a
 * show-wide closure. Catches three patterns:
 *   1. Same-date departure with a "production closes" note
 *   2. ±3-day departure with a "production closes" note (LLM date drift)
 *   3. Same-date departure on the closure date regardless of note text
 *
 * The ±3-day window is the LLM-drift slop: the scraper has been seen to
 * encode "final performance June 14" as June 13 or June 15 depending on
 * how the article phrases the date. The closure event always carries the
 * authoritative date from the closure announcement, so we trust that and
 * fold nearby departures into it.
 */
function reconcileClosure(events) {
  const closureDates = events
    .filter(e => e.type === 'closure' && e.date)
    .map(e => parseISO(e.date))
    .filter(Boolean);
  if (closureDates.length === 0) return events;

  const SLOP_DAYS = 3;
  return events.filter(e => {
    if (e.type !== 'departure') return true;
    const noteMatchesClosure = noteMatchesClosurePhrase(e.note);
    const departureDate = parseISO(e.date);
    if (!departureDate) return !noteMatchesClosure;
    for (const cDate of closureDates) {
      const diff = Math.abs((departureDate.getTime() - cDate.getTime()) / DAY_MS);
      if (diff === 0) return false;
      if (diff <= SLOP_DAYS && noteMatchesClosure) return false;
    }
    return true;
  });
}

function detectContradictions(events, currentCast = []) {
  const warnings = [];

  // 1. Closure date contradicted by later arrival
  const closures = events.filter(e => e.type === 'closure' && e.date);
  const arrivals = events.filter(e => e.type === 'arrival' && e.date);
  for (const closure of closures) {
    const closureDate = parseISO(closure.date);
    if (!closureDate) continue;
    const laterArrivals = arrivals.filter(a => {
      const aDate = parseISO(a.date);
      return aDate && aDate > closureDate;
    });
    if (laterArrivals.length > 0) {
      warnings.push({
        kind: 'closure-vs-later-arrival',
        closureDate: closure.date,
        closureSourceUrl: closure.sourceUrl || null,
        laterArrivals: laterArrivals.map(a => ({
          name: a.name,
          date: a.date,
          endDate: a.endDate || null,
          sourceUrl: a.sourceUrl || null,
        })),
      });
    }
  }

  // 2. Arrival redundant — actor already in currentCast in same role
  if (Array.isArray(currentCast) && currentCast.length > 0) {
    const castIndex = new Map();
    for (const member of currentCast) {
      const k = `${normalizeIdentifier(member.name)}::${normalizeIdentifier(member.role)}`;
      castIndex.set(k, member);
    }
    for (const a of arrivals) {
      const k = `${normalizeIdentifier(a.name)}::${normalizeIdentifier(a.role)}`;
      if (!castIndex.has(k)) continue;
      const member = castIndex.get(k);
      const arrivalDate = parseISO(a.date);
      const sinceDate = parseISO(member.since);
      if (sinceDate && arrivalDate && arrivalDate <= sinceDate) {
        warnings.push({
          kind: 'arrival-already-in-current-cast',
          name: a.name,
          role: a.role,
          arrivalDate: a.date,
          sinceDate: member.since,
          sourceUrl: a.sourceUrl || null,
        });
      }
    }
  }

  return warnings;
}

/**
 * Resolve closure-vs-later-arrival contradictions by RECENCY of addedDate.
 *
 * A closure dated before an arrival is a genuine contradiction (a show can't
 * gain a cast member after it closes). Which side is stale depends on which
 * was scraped most recently:
 *   - Closure added on/after the newest contradicting arrival → the closure is
 *     the latest announcement (show is closing early); drop the stale arrival.
 *     (chess-2025: early-close June 21 added 2026-05-27 beats JoJo arrival
 *     June 23 added 2026-04-18.)
 *   - An arrival added after the closure → the show extended past the old
 *     closure date; the closure is stale; drop it. (Original Chess June-14 bug.)
 *
 * Tie / missing-addedDate fallback keeps the closure (drops the impossible
 * later arrival) — the historical default before recency was wired in.
 *
 * This is a WRITE-time correctness fix (audit + scraper), NOT a read-time view
 * filter, so it is intentionally NOT part of applyPublicFilters.
 */
function resolveClosureArrivalContradictions(events) {
  const closures = events.filter(e => e.type === 'closure' && e.date);
  if (closures.length === 0) {
    return { events, droppedClosures: 0, droppedArrivals: 0 };
  }
  const arrivals = events.filter(e => e.type === 'arrival' && e.date);

  const closuresToDrop = new Set();
  const arrivalsToDrop = new Set();

  for (const closure of closures) {
    const closureDate = parseISO(closure.date);
    if (!closureDate) continue;
    const laterArrivals = arrivals.filter(a => {
      const aDate = parseISO(a.date);
      return aDate && aDate > closureDate;
    });
    if (laterArrivals.length === 0) continue;

    const closureAdded = parseISO(closure.addedDate);
    let newestArrivalAdded = null;
    for (const a of laterArrivals) {
      const aAdded = parseISO(a.addedDate);
      if (aAdded && (!newestArrivalAdded || aAdded > newestArrivalAdded)) {
        newestArrivalAdded = aAdded;
      }
    }

    // A closure is high-stakes (the show ends), so it is only unseated when a
    // contradicting arrival was added STRICTLY more recently — i.e. BOTH sides
    // carry an addedDate and the arrival's is newer (the show extended past the
    // old close date). Any other case keeps the closure and drops the stale
    // later arrival(s): tie, missing arrival addedDate, OR missing closure
    // addedDate. We never discard a closure on one-sided metadata.
    const closureWins =
      !closureAdded || !newestArrivalAdded || closureAdded >= newestArrivalAdded;

    if (closureWins) {
      for (const a of laterArrivals) arrivalsToDrop.add(a);
    } else {
      closuresToDrop.add(closure);
    }
  }

  if (closuresToDrop.size === 0 && arrivalsToDrop.size === 0) {
    return { events, droppedClosures: 0, droppedArrivals: 0 };
  }

  const filtered = events.filter(e => !closuresToDrop.has(e) && !arrivalsToDrop.has(e));
  return {
    events: filtered,
    droppedClosures: closuresToDrop.size,
    droppedArrivals: arrivalsToDrop.size,
  };
}

/**
 * Cross-show check. Given the full {shows: {showId: {currentCast, upcoming}}}
 * data file, find actors who appear as 'arrival' in two shows whose run dates
 * overlap, without a corresponding 'absence' or 'departure' from the first
 * show. Eric-Anderson-Gatsby-and-Moulin-Rouge type bug.
 */
function detectCrossShowConflicts(showsData) {
  const warnings = [];
  if (!showsData || typeof showsData !== 'object') return warnings;

  const byActor = new Map();
  for (const [showId, show] of Object.entries(showsData)) {
    const upcoming = (show && show.upcoming) || [];
    for (const event of upcoming) {
      if (event.type !== 'arrival' || !event.date) continue;
      if (!byActor.has(normalizeIdentifier(event.name))) {
        byActor.set(normalizeIdentifier(event.name), []);
      }
      byActor.get(normalizeIdentifier(event.name)).push({ showId, event });
    }
  }

  for (const [normName, entries] of byActor) {
    if (entries.length < 2) continue;
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i];
        const b = entries[j];
        if (a.showId === b.showId) continue;
        const aStart = parseISO(a.event.date);
        const bStart = parseISO(b.event.date);
        if (!aStart || !bStart) continue;
        // Cap missing endDate at 30 days (typical short-run / benefit night)
        // instead of a full year — avoids false positives on one-off appearances.
        const aEnd = parseISO(a.event.endDate) || new Date(aStart.getTime() + 30 * DAY_MS);
        const bEnd = parseISO(b.event.endDate) || new Date(bStart.getTime() + 30 * DAY_MS);
        if (aStart <= bEnd && bStart <= aEnd) {
          // Overlapping arrivals — check if there's an 'absence' or
          // 'departure' from the OTHER show covering the conflict.
          const aHasExit = (showsData[a.showId].upcoming || []).some(
            e =>
              (e.type === 'absence' || e.type === 'departure') &&
              normalizeIdentifier(e.name) === normName,
          );
          const bHasExit = (showsData[b.showId].upcoming || []).some(
            e =>
              (e.type === 'absence' || e.type === 'departure') &&
              normalizeIdentifier(e.name) === normName,
          );
          if (!aHasExit && !bHasExit) {
            warnings.push({
              kind: 'cross-show-overlap-without-exit',
              name: a.event.name,
              showA: a.showId,
              showB: b.showId,
              datesA: { start: a.event.date, end: a.event.endDate || null },
              datesB: { start: b.event.date, end: b.event.endDate || null },
            });
          }
        }
      }
    }
  }

  return warnings;
}

/**
 * Pick the earliest (first-seen) of two addedDate strings. Missing/unparseable
 * dates lose to a real date; if neither parses, the first non-empty wins.
 */
function earliestAddedDate(a, b) {
  const da = parseISO(a);
  const db = parseISO(b);
  if (da && db) return da <= db ? a : b;
  if (da) return a;
  if (db) return b;
  return a || b;
}

/**
 * Merge `source` field-values into `target` in place, but keep `addedDate`
 * write-once: it is pinned to the EARLIEST (first-seen) of the two records.
 *
 * The scraper stamps `addedDate = TODAY` on every freshly-extracted event, so a
 * naive Object.assign(target, source) on a source-priority upgrade silently
 * re-stamps the original first-seen date to today — that's the "bulk re-stamp"
 * that made every closure look freshly-announced. addedDate must never move
 * forward once set; downstream consumers (newsletter "announced this week")
 * key on it. Returns `target`.
 */
function mergePreservingAddedDate(target, source) {
  const pinnedAddedDate = earliestAddedDate(target.addedDate, source.addedDate);
  Object.assign(target, source);
  target.addedDate = pinnedAddedDate;
  return target;
}

/**
 * Match a dateless `incomplete:true` arrival/departure against its dated twin
 * (BRO-3539). The exact/fuzzy/same-person dedup checks in mergeEvents all
 * require BOTH events to carry a matching date, so a dateless incomplete row
 * (LLM extraction with no date in the article) could never be recognized once
 * a later scrape found the real date: a second dated row was added and the
 * flagged one lingered forever (cleanExpiredEvents skips dateless rows).
 *
 * Returns { kind, match } or null:
 *   - kind 'upgrade-existing': an existing dateless incomplete row is the same
 *     casting event (name+role+type) as the incoming DATED event; the caller
 *     upgrades it in place (the merge clears `incomplete`).
 *   - kind 'drop-incoming': the incoming event is itself a dateless incomplete
 *     row and a dated row for the same casting event already exists; the
 *     caller skips it rather than re-adding a flagged duplicate.
 */
function findDatelessIncompleteDupe(upcoming, event) {
  if (!event || !Array.isArray(upcoming)) return null;
  if (event.type !== 'arrival' && event.type !== 'departure') return null;
  const same = (e) => e.name === event.name && e.role === event.role && e.type === event.type;
  const isDateless = (e) => !e.date && !e.endDate;
  if (!isDateless(event)) {
    const match = upcoming.find(e => same(e) && isDateless(e) && e.incomplete === true);
    return match ? { kind: 'upgrade-existing', match } : null;
  }
  if (event.incomplete === true || !event.date) {
    const match = upcoming.find(e => same(e) && !isDateless(e));
    return match ? { kind: 'drop-incoming', match } : null;
  }
  return null;
}

/**
 * Find an existing closure event in `upcoming` that is the same closing as
 * `event`. A production has exactly ONE upcoming closure, but the captured
 * `name`/`role`/`date` all vary by source ("Death Becomes Her" vs the showId
 * "death-becomes-her-2024"; an old article carries the pre-extension closing
 * date while the on-file event was reconciled to the canonical shows.json
 * date), so name/role- or date-keyed matching misses it and a second closure
 * row leaks in — which reconcileClosure then rewrites into an identical-date
 * twin that re-stamps addedDate via dedupe (Ragtime/Moulin Rouge, 2026-07-11).
 * Match ANY existing closure; reconcileClosure owns the date. Returns the
 * existing closure or null. Only meaningful for `event.type === 'closure'`.
 */
function findClosureDupe(upcoming, event) {
  if (!event || event.type !== 'closure' || !event.date) return null;
  // Legacy data may still hold two closure rows; merge into the FIRST-SEEN one
  // (earliest addedDate) so the target is deterministic, not file-order.
  const closures = (upcoming || []).filter(e => e.type === 'closure');
  if (closures.length === 0) return null;
  return closures.reduce((best, e) =>
    (earliestAddedDate(best.addedDate, e.addedDate) === best.addedDate ? best : e));
}

/**
 * Collapse multiple closure events for the same closing date down to one,
 * keeping the richer note and pinning the earliest addedDate. Read-side
 * defense-in-depth so a pre-fix duplicate in the data never double-renders.
 */
function dedupeClosures(events) {
  const byDate = new Map();
  const out = [];
  for (const e of events) {
    if (e.type !== 'closure' || !e.date) { out.push(e); continue; }
    const prev = byDate.get(e.date);
    if (!prev) {
      const copy = { ...e };
      byDate.set(e.date, copy);
      out.push(copy);
      continue;
    }
    // Keep the longer note; always pin earliest addedDate.
    const pinned = earliestAddedDate(prev.addedDate, e.addedDate);
    if ((e.note || '').length > (prev.note || '').length) Object.assign(prev, e);
    prev.addedDate = pinned != null ? pinned : prev.addedDate;
  }
  return out;
}

/**
 * Reconcile a show's closure event date against the canonical closing date from
 * shows.json (broadway.com-audited daily). A closure event captures the date
 * known at announcement time and is NEVER updated when the show extends, so it
 * silently goes stale (rocky-horror, titanique, moulin-rouge all lagged the
 * canonical date by months). A stale closure date is corrosive: reconcileClosure
 * anchors on it and folds the WRONG per-actor departures, and any consumer that
 * renders it ships a wrong final-performance date.
 *
 * `canonicalClosingDate` is the shows.json `closingDate` (YYYY-MM-DD) or null.
 * Returns { events, repaired } where repaired counts corrected closures. The
 * corrected closure keeps its write-once addedDate + sourceUrl but takes the
 * canonical date and a neutral note (the original prose referenced the stale
 * date). Pure — callable from the audit (write) and as a detector (count only).
 */
function reconcileClosureDateWithClosingDate(events, canonicalClosingDate) {
  if (!canonicalClosingDate || !/^\d{4}-\d{2}-\d{2}$/.test(canonicalClosingDate)) {
    return { events, repaired: 0 };
  }
  let repaired = 0;
  const out = events.map(e => {
    if (e.type !== 'closure' || !e.date || e.date === canonicalClosingDate) return e;
    repaired++;
    return {
      ...e,
      date: canonicalClosingDate,
      note: `Production closes ${canonicalClosingDate} (date reconciled to broadway.com-audited closingDate).`,
    };
  });
  return { events: out, repaired };
}

/**
 * Detection gate: currentCast entries that are duplicates of the same person
 * under different role text (e.g. "Narrator/Protagonist" vs "Nameless
 * protagonist" vs "Protagonist (nameless)" for the SAME actor). This is the
 * accumulation pattern behind the Daniel Radcliffe P0 (2026-07-21) — 4
 * role-variant duplicate entries lingered in EBT's currentCast after he'd
 * departed, because departure/arrival matching used exact name+role equality
 * and every scraped variant created (or failed to remove) its own entry.
 * Matches by normalizeIdentifier(name); returns one group per duplicated
 * person. Pure/read-only — callers decide whether to auto-heal or just flag.
 */
function detectDuplicateCastEntries(currentCast) {
  const byName = new Map();
  for (const member of currentCast || []) {
    if (!member || !member.name) continue;
    const key = normalizeIdentifier(member.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(member);
  }
  const duplicates = [];
  for (const entries of byName.values()) {
    if (entries.length > 1) {
      duplicates.push({ name: entries[0].name, entries });
    }
  }
  return duplicates;
}

/**
 * Collapse currentCast entries for the same person (by normalized name) down
 * to one: keeps the EARLIEST `since` date (their true run start — a later
 * scrape re-adding the same person under different role text must not push
 * their start date forward) and the most descriptive (longest, non-"Unknown")
 * role text among the duplicates.
 */
function dedupeCurrentCastByName(currentCast) {
  const byName = new Map();
  const order = [];
  for (const member of currentCast || []) {
    if (!member || !member.name) continue;
    const key = normalizeIdentifier(member.name);
    if (!byName.has(key)) {
      byName.set(key, { ...member });
      order.push(key);
      continue;
    }
    const existing = byName.get(key);
    const earlierSince = earliestAddedDate(existing.since, member.since);
    if (earlierSince != null) existing.since = earlierSince;
    const existingRole = existing.role && !isNoInfoRole(existing.role) ? existing.role : '';
    const newRole = member.role && !isNoInfoRole(member.role) ? member.role : '';
    if (newRole.length > existingRole.length) existing.role = member.role;
  }
  return order.map(key => byName.get(key));
}

function applyPublicFilters(events, today = new Date(), opts = {}) {
  const maxAddedAgeDays = opts.maxAddedAgeDays != null ? opts.maxAddedAgeDays : 60;
  const keepDaysAfter = opts.keepDaysAfter != null ? opts.keepDaysAfter : 7;

  let out = events.slice();
  out = filterAutoFlagged(out);
  out = filterStaleAbsences(out, today);
  out = filterPastEvents(out, today, keepDaysAfter);
  out = filterStaleAddedDates(out, today, maxAddedAgeDays);
  out = dedupeByPersonShow(out);
  out = dedupeClosures(out);
  out = reconcileClosure(out);
  return out;
}

/**
 * A "run extended through <date>" note that shows.json's closingDate has since
 * overtaken (a later extension, or an early close). shows.json closing dates are
 * audited daily; the note is a one-time scrape, so the note is the stale one.
 * BRO-9116: Schmigadoon! still said "extended through January 3, 2027" after the
 * run was extended to April 4, 2027.
 */
function isSupersededExtensionNote(event, closingDate) {
  if (!event || event.type !== 'note') return false;
  if (!/\bextend/i.test(String(event.note || ''))) return false;
  const d = parseISO(event.date);
  const c = parseISO(closingDate);
  if (!d || !c) return false;
  return d.getTime() !== c.getTime();
}

module.exports = {
  isSupersededExtensionNote,
  OPEN_ABSENCE_MAX_DAYS,
  isAutoFlaggedEvent,
  normalizeIdentifier,
  filterAutoFlagged,
  filterStaleAbsences,
  filterPastEvents,
  filterStaleAddedDates,
  dedupeByPersonShow,
  detectDuplicateCastEntries,
  dedupeCurrentCastByName,
  reconcileClosure,
  detectContradictions,
  resolveClosureArrivalContradictions,
  detectCrossShowConflicts,
  applyPublicFilters,
  CLOSURE_NOTE_PHRASES,
  noteMatchesClosurePhrase,
  earliestAddedDate,
  mergePreservingAddedDate,
  findDatelessIncompleteDupe,
  findClosureDupe,
  dedupeClosures,
  reconcileClosureDateWithClosingDate,
};
