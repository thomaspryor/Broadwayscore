'use strict';
/**
 * data-edit-action.js (BRO-5892): the `data-edit` action of a data/pending-fixes
 * plan, applied to an already-loaded core-data file. Moved out of
 * execute-approved-fix.js unchanged so preflight-review-fix-plan.js can replay a
 * plan's data-edits on in-memory copies and fail a stale oldValue before the
 * plan lands, instead of at apply time. The executor keeps loading and saving
 * (write guards) around it.
 *
 *   applyDataEdit(data, action, { root }) -> { ok, msg } | { ok: false, reason }
 *     data: the parsed file (shows.json / commercial.json / audience-buzz.json),
 *     mutated in place on success; the caller saves `data` itself.
 *     root: repo root, for the images existence check (public/...).
 */
const fs = require('fs');
const path = require('path');
const { pickEditableFields } = require('./feedback-pipeline-fields.js');

const ROOT = path.join(__dirname, '..', '..');

// awards.json excluded: applyDataEdit() has no handler for it.
const EDITABLE_DATA_FIELDS = pickEditableFields([
  'shows.json', 'commercial.json', 'audience-buzz.json',
]);
// Owner-set recoupment estimates are plan-only, never feedback/research output.
EDITABLE_DATA_FIELDS['commercial.json'] = [...EDITABLE_DATA_FIELDS['commercial.json'], 'ourRecoupEstimatePct', 'ourRecoupEstimateAsOf'];
// Dated return evidence is curated through plans, never feedback/model output (BRO-6333).
EDITABLE_DATA_FIELDS['commercial.json'].push('returnSnapshotAsOf');
// Plan-only (owner-approved) extras, not user-feedback fields (BRO-5975): the exemption a
// show earns when Playbill's page is a different production, which validate-show-venue.js
// honors only alongside a substantive statusBackfillSource.
EDITABLE_DATA_FIELDS['shows.json'] = [...EDITABLE_DATA_FIELDS['shows.json'], 'noPlaybillProductionPage', 'statusBackfillSource', 'ibdbRevivalChecked', 'ibdbUrl',
  // BRO-6515: metro slug for regional/tour city hubs (scripts/lib/venue-metro.js)
  'city',
  // BRO-9258: a check of a runtime over 3.5h (runtime-check-guard.js). Plans
  // only: runtimeVerified is { runtime, source } for the checked value; runtimeHeld may only be cleared.
  'runtimeVerified', 'runtimeHeld',
  // BRO-8454: a duplicate merge carries the retired row's listing link (Theatre in Chicago
  // and other city feeds key review top-ups on it) onto the row that stays.
  'evidenceUrls',
  // BRO-6400: transfer links (a regional tryout, or a Broadway <-> West End
  // transfer). A plan sets both ends; validate-data checks they reciprocate.
  'transferOf', 'transferredTo',
  // BRO-9843: performance type (dance, magic, ...), so a mislabelled page can be fixed without waiting for the next
  // validate-data pass. Plan-only, value-checked below.
  'genre',
  // BRO-9171: announced as a limited engagement (and played one, under a year). Set by plans from a
  // two-model web check; the money email's show groups and the site's Limited badge read it.
  'limitedRun',
  // BRO-6725: a plan that moves a review-seeded date to an unconfirmed source clears the
  // human pin the openingDate edit stamps, so Playbill press-night dates can still refine it.
  'humanCorrectedOpeningDate',
  // BRO-7080: the "no critic reviews expected" exemption for an open-ended attraction
  // (owner decision 2026-11-07). Plan-only; zero-review-catchup and the show page honor it.
  'noReviewsExpected', 'noReviewsExpectedReason',
  // BRO-7778: press titles critics use ("It's a Wonderful Life" for "...: A Live Radio Play"). Every review
  // matcher reads them (scripts/lib/show-names.js); plan-only, value-checked below.
  'akaTitles',
  // BRO-8524: the BWW roundup link cached on a show (bww-roundup-persistence.js). Plan-only so a
  // roundup copied onto a same-titled show in another market can be cleared.
  'bwwRoundupUrl',
  // BRO-8666: a TodayTix id/link or ticket-link list that belongs to another production (Cinderella at
  // the Palladium carried the English National Ballet listing). Plan-only; a plan can clear the two
  // TodayTix fields (null) but never set a new id, and may only replace ticketLinks with https entries.
  'todaytixId', 'todaytixUrl', 'ticketLinks',
  // BRO-8666: TodayTix listing ids that belong to another production; findTicketIdentityHolder refuses to re-pin them.
  'todaytixRejectedIds',
  // BRO-8709: the city-hub flag a regional show was staged without (Gloucester Stage 2026 shows). Plan-only, boolean-checked below.
  // BRO-6268: a West End row's season cohort (the season audit filters on it). Plan-only; the value
  // must be the season of the row's own opening (else previews) date, checked below.
  'season',
  // BRO-9596: sourced announcement envelope, not a performance date. Used by
  // validate-data to triage expired seasons and later occupants of the venue.
  'announcedRunWindow',
  'cancelledBeforeOpening',
  // BRO-10505: a production whose title differs but is the same work (Les Misérables: The Arena Concert
  // Spectacular), so Other Productions lists it. Plan-only, value-checked below.
  'sameWorkAs',
  'localOnly', 'reviewEmbargoAt'];

// BRO-6191: plan-only (owner-approved) commercial.json extras with value checks
// (cleared-field-guard.js planOnlyValueProblem); not offered to the feedback-plan LLM.
EDITABLE_DATA_FIELDS['commercial.json'] = [...EDITABLE_DATA_FIELDS['commercial.json'], ...require('./cleared-field-guard.js').PLAN_ONLY_COMMERCIAL_FIELDS];

/** null when the file and field are editable by a plan, else the refusal reason. */
function dataEditAllowProblem({ file, field }) {
  if (!EDITABLE_DATA_FIELDS[file]) return `File "${file}" not allowed for data-edit`;
  if (!EDITABLE_DATA_FIELDS[file].includes(field)) return `Field "${field}" not allowed in ${file}`;
  return null;
}

// Another fix already wrote this exact value: the edit is satisfied, so it is
// a no-op success ({ noop: true }), not a refusal (BRO-6489: one such edit
// turned a run red). commercial.json edits still refuse (applyCommercialFieldEdit).
function alreadyNewValue(currentVal, newValue) {
  return newValue !== undefined && JSON.stringify(currentVal) === JSON.stringify(newValue ?? null);
}

/** Events a closingExtensions edit appends to the list (0 for a rewrite or a shorter list). */
function closingExtensionsAdded(prev, next) {
  if (!Array.isArray(next)) return 0;
  const before = Array.isArray(prev) ? prev : [];
  if (next.length <= before.length) return 0;
  // Only a pure append counts: earlier events unchanged.
  for (let i = 0; i < before.length; i++) if (JSON.stringify(before[i]) !== JSON.stringify(next[i])) return 0;
  return next.length - before.length;
}

/**
 * BRO-9171: closingExtensionCount is a press-stated floor kept ahead of the list
 * (closing-date-guard.js recordClosingExtension bumps it). A plan that appends an
 * extension event without editing the count leaves the page saying "12th extension"
 * beside a 13th (Operation Mincemeat, Dec 2026). Refused at preflight rather than
 * bumped silently: an append can also be a backfill of an event the count already
 * holds, which only the plan's author knows.
 * @param {object[]} actions the plan's actions
 * @param {object[]} shows the current shows.json list
 * @returns {string[]} problems
 */
function planExtensionCountProblems(actions, shows) {
  const out = [];
  const edits = (actions || []).filter((a) => a && a.type === 'data-edit' && a.file === 'shows.json');
  for (const a of edits) {
    if (a.field !== 'closingExtensions') continue;
    const added = closingExtensionsAdded(a.oldValue, a.newValue);
    if (!added) continue;
    const show = (shows || []).find((s) => s.id === a.showId);
    const count = show && show.closingExtensionCount;
    if (!(Number.isInteger(count) && count > 0)) continue;
    if (edits.some((b) => b.showId === a.showId && b.field === 'closingExtensionCount')) continue;
    out.push(`${a.showId}: closingExtensions gains ${added} event(s) but the plan leaves closingExtensionCount at ${count}; add a closingExtensionCount edit (the new total, or the same value with a description saying the event was already counted)`);
  }
  return out;
}

function applyDataEdit(data, action, { root = ROOT, today = new Date().toISOString().slice(0, 10) } = {}) {
  const { file, showId, field, oldValue, newValue, unreject } = action;
  const notAllowed = dataEditAllowProblem(action);
  if (notAllowed) return { ok: false, reason: notAllowed };

  if (file === 'shows.json') {
    const shows = data.shows || data;
    const idx = shows.findIndex(s => s.id === showId);
    if (idx === -1) return { ok: false, reason: `Show "${showId}" not found in shows.json` };

    // JSON plans cannot say `undefined`: an absent field is written as
    // oldValue null, so compare it as null (BRO-4623).
    const currentVal = shows[idx][field] ?? null;
    // An already-written value still goes through the checks and the write below,
    // so the human pin / provenance / revival tags are applied (an enricher may
    // have written the same value without them).
    const already = JSON.stringify(currentVal) !== JSON.stringify(oldValue) && alreadyNewValue(currentVal, newValue);
    if (JSON.stringify(currentVal) !== JSON.stringify(oldValue) && !already) {
      return { ok: false, reason: `${field}: current value doesn't match expected (data changed since plan was created)` };
    }
    // Validators that diff against the old value see what is stored, not the stale plan value.
    const prevValue = already ? currentVal : oldValue;
    if (field === 'season') {
      const row = shows[idx];
      if (row.market !== 'west-end') return { ok: false, reason: 'season: plan edits are West End only' };
      const anchor = row.openingDate || row.previewsStartDate;
      if (!anchor) return { ok: false, reason: 'season: the row has no openingDate or previewsStartDate to check it against' };
      let expected;
      try { expected = require('./we-seasons.js').getSeasonForDate(anchor); } catch (e) { return { ok: false, reason: `season: ${e.message}` }; }
      if (newValue !== expected) return { ok: false, reason: `season: ${JSON.stringify(newValue)} does not match the row's dates (${anchor} is season ${expected})` };
    }
    if (field === 'reviewEmbargoAt') {
      const problem = require('./press-night-record').embargoOverrideProblem({ ...shows[idx], reviewEmbargoAt: newValue });
      if (problem) return { ok: false, reason: problem };
    }
    if (field === 'images') {
      const { crossShowImageProblems } = require('./cross-show-images.js');
      if (!newValue || typeof newValue !== 'object' || Array.isArray(newValue)) {
        return { ok: false, reason: 'images: newValue must be an object' };
      }
      for (const [k, v] of Object.entries(newValue)) {
        if (!['thumbnail', 'poster', 'hero'].includes(k)) return { ok: false, reason: `images: unexpected key "${k}"` };
        // Only values the plan changes are checked: a plan that fixes one key
        // must not be refused over an untouched (e.g. already missing) path.
        if (prevValue && typeof prevValue === 'object' && JSON.stringify(prevValue[k]) === JSON.stringify(v)) continue;
        if (v !== null && typeof v !== 'string') return { ok: false, reason: `images.${k}: must be a string or null` };
        if (typeof v === 'string' && !v.startsWith('/images/shows/')) return { ok: false, reason: `images.${k}: only local /images/shows/ paths or null` };
        if (typeof v === 'string' && !fs.existsSync(path.join(root, 'public', v))) return { ok: false, reason: `images.${k}: ${v} does not exist` };
      }
      const cross = crossShowImageProblems({ id: showId, images: newValue }, shows);
      if (cross.length) {
        return { ok: false, reason: `images: ${cross.map(c => `${c.key} -> ${c.owner}`).join(', ')} is another show's art (BRO-4380)` };
      }
    }

    if (field === 'cast') {
      const { castValueProblem } = require('./feedback-pipeline-fields.js');
      const castProblem = castValueProblem(newValue);
      if (castProblem) return { ok: false, reason: castProblem };
    }

    if (field === 'akaTitles') {
      const { akaTitlesValueProblem } = require('./show-names.js');
      const problem = akaTitlesValueProblem(newValue, shows[idx], shows, prevValue);
      if (problem) return { ok: false, reason: problem };
    }

    if (field === 'closingExtensionCount' && !(Number.isInteger(newValue) && newValue >= 0 && newValue < 100)) {
      return { ok: false, reason: `closingExtensionCount: must be an integer 0-99, got ${JSON.stringify(newValue)}` };
    }

    if (field === 'closingExtensions') {
      const { closingExtensionsValueProblem } = require('./feedback-pipeline-fields.js');
      const problem = closingExtensionsValueProblem(newValue);
      if (problem) return { ok: false, reason: problem };
      // A cutback may change closingDate without changing the timeline.
      // Check both before confirming a new final, even after oldValue matched.
      const last = newValue.at(-1);
      const prior = Array.isArray(currentVal) ? currentVal.at(-1) : null;
      if (last?.isFinal && !(prior?.isFinal && prior.to === last.to) && last.to !== shows[idx].closingDate) {
        return { ok: false, reason: 'closingExtensions: final extension must match the current closingDate' };
      }
    }

    if (field === 'runtime' && newValue != null) {
      // BRO-9258: the write guard would hold this silently and the plan would report "applied".
      const { runtimeNeedsCheck } = require('./runtime-check-guard.js');
      if (runtimeNeedsCheck(newValue, shows[idx])) {
        return { ok: false, reason: `runtime: ${JSON.stringify(newValue)} is over 3.5h; set runtimeVerified { runtime, source } in an earlier action first` };
      }
    }
    if (field === 'runtimeVerified' && newValue !== null && !(newValue && typeof newValue === 'object' && !Array.isArray(newValue)
      && typeof newValue.runtime === 'string' && newValue.runtime.trim() && typeof newValue.source === 'string' && newValue.source.trim().length >= 8
      && Object.keys(newValue).every((k) => k === 'runtime' || k === 'source'))) {
      return { ok: false, reason: 'runtimeVerified: must be { runtime, source } (the checked value and the URL or note that confirmed it), or null' };
    }
    if (field === 'runtimeHeld' && newValue !== null) {
      return { ok: false, reason: 'runtimeHeld: plans may only clear it (null); shows-write-guard sets it' };
    }
    if (field === 'noPlaybillProductionPage' || field === 'ibdbRevivalChecked') {
      if (newValue !== true) return { ok: false, reason: `${field}: plans may only set true` };
    }
    // Read as a boolean by the site and syncRevivalTags; "true" would pass every other guard.
    if ((field === 'isRevival' || field === 'revivalVerifiedNot' || field === 'localOnly' || field === 'limitedRun') && typeof newValue !== 'boolean'
        && !(field === 'limitedRun' && newValue === null)) {
      return { ok: false, reason: `${field}: must be true or false, got ${JSON.stringify(newValue)}` };
    }
    // BRO-6279: a wrong-production IBDB link (e.g. the 1964 page on a 2020 revival) is
    // fixed by plan; only a bare IBDB production URL is accepted, or null to clear it.
    if (field === 'ibdbUrl' && newValue !== null
        && !(typeof newValue === 'string' && /^https:\/\/www\.ibdb\.com\/broadway-production\/[a-z0-9-]+-\d+$/.test(newValue))) {
      return { ok: false, reason: `ibdbUrl: must be https://www.ibdb.com/broadway-production/<slug>-<id> or null, got ${JSON.stringify(newValue)}` };
    }
    if ((field === 'todaytixId' || field === 'todaytixUrl') && newValue !== null) {
      return { ok: false, reason: `${field}: plans may only clear it (null), never set a new TodayTix value` };
    }
    if (field === 'ticketLinks') {
      const bad = !Array.isArray(newValue) || newValue.some(l => !l || typeof l !== 'object' || Array.isArray(l)
        || typeof l.platform !== 'string' || !l.platform.trim()
        || typeof l.url !== 'string' || !/^https:\/\/[^\s]+$/.test(l.url)
        || (l.priceFrom != null && !(typeof l.priceFrom === 'number' && l.priceFrom >= 0)));
      if (bad) return { ok: false, reason: 'ticketLinks: newValue must be an array of {platform, url (https), priceFrom?}' };
      // A plan may not write another production's TodayTix link: parse the host, and require the row's own id in /shows/<id>.
      for (const l of newValue) {
        let u; try { u = new URL(l.url); } catch { return { ok: false, reason: `ticketLinks: ${l.url} is not a valid URL` }; }
        const host = u.hostname.toLowerCase();
        if (host !== 'todaytix.com' && !host.endsWith('.todaytix.com')) continue;
        const own = shows[idx].todaytixId;
        const m = u.pathname.match(/\/shows\/(\d+)(?:-|\/|$)/);
        if (!own || !m || m[1] !== String(own)) return { ok: false, reason: `ticketLinks: ${l.url} is a TodayTix link that does not carry this show's own todaytixId` };
      }
    }
    if (field === 'todaytixRejectedIds' && !(Array.isArray(newValue) && newValue.every(n => Number.isInteger(n) && n > 0))) {
      return { ok: false, reason: 'todaytixRejectedIds: newValue must be an array of positive integers' };
    }
    if (field === 'statusBackfillSource') {
      if (typeof newValue !== 'string' || newValue.length <= 50) return { ok: false, reason: 'statusBackfillSource: needs a substantive (51+ char) source string' };
    }
    if (field === 'announcedRunWindow') {
      const problem = require('./undated-show-guard').announcedRunWindowProblem(newValue);
      if (problem) return { ok: false, reason: problem };
    }
    if (field === 'cancelledBeforeOpening' && (typeof newValue !== 'boolean'
      || (newValue && shows[idx].status !== 'closed'))) {
      return { ok: false, reason: 'cancelledBeforeOpening: expected a boolean; a cancelled run must have status closed' };
    }

    if (field === 'rejectedImageUrls') {
      const { rejectedUrlsValueProblem } = require('./feedback-pipeline-fields.js');
      const problem = rejectedUrlsValueProblem(newValue, prevValue, unreject);
      if (problem) return { ok: false, reason: problem };
    }

    if (field === 'officialUrl') {
      const { officialUrlValueProblem } = require('./feedback-pipeline-fields.js');
      const problem = officialUrlValueProblem(newValue);
      if (problem) return { ok: false, reason: problem };
    }

    if (field === 'workKey') {
      const { workKeyValueProblem } = require('./feedback-pipeline-fields.js');
      const problem = workKeyValueProblem(newValue);
      if (problem) return { ok: false, reason: problem };
    }

    if (field === 'sameWorkAs') {
      const ids = newValue === null ? [] : newValue;
      const known = Array.isArray(ids) && ids.every((id) => id !== showId && shows.some((s) => s && s.id === id));
      if (!known || new Set(ids).size !== ids.length) {
        return { ok: false, reason: 'sameWorkAs: expected null or a list of distinct ids of other shows in shows.json' };
      }
    }

    if (field === 'firstRunStart') {
      const { firstRunStartValueProblem } = require('./feedback-pipeline-fields.js');
      const problem = firstRunStartValueProblem(newValue, shows[idx]);
      if (problem) return { ok: false, reason: problem };
    }

    if (field === 'liveInHd') {
      const { liveInHdValueProblem } = require('./feedback-pipeline-fields.js');
      const problem = liveInHdValueProblem(newValue);
      if (problem) return { ok: false, reason: problem };
    }

    if (field === 'priorRuns') {
      const { priorRunsValueProblem } = require('./feedback-pipeline-fields.js');
      const problem = priorRunsValueProblem(newValue, prevValue, shows[idx]);
      if (problem) return { ok: false, reason: problem };
    }

    // BRO-6400: an existing other show's id (or null), in a pair
    // transfer-link-rules.js allows. Reciprocity spans two actions, so
    // validate-data checks it after the plan applies.
    if (field === 'transferOf' || field === 'transferredTo') {
      if (newValue !== null) {
        if (typeof newValue !== 'string' || !newValue) return { ok: false, reason: `${field}: must be a show id string or null, got ${JSON.stringify(newValue)}` };
        if (newValue === showId) return { ok: false, reason: `${field}: a show cannot link to itself` };
        const target = shows.find(s => s.id === newValue);
        if (!target) return { ok: false, reason: `${field}: no show "${newValue}" in shows.json` };
        const { transferLinkCategoryError } = require('./transfer-link-rules.js');
        const problem = transferLinkCategoryError(shows[idx], field, target);
        if (problem) return { ok: false, reason: problem };
      }
    }

    if (field === 'humanCorrectedOpeningDate' && newValue !== null) {
      return { ok: false, reason: 'humanCorrectedOpeningDate: plans may only clear it (null); set openingDate to pin a date' };
    }

    if (field === 'genre') {
      const { NON_THEATRICAL_GENRES, settledLondonGenre } = require('./genre-classification.js');
      if (newValue !== null && !NON_THEATRICAL_GENRES.includes(newValue)) return { ok: false, reason: `genre: must be one of ${NON_THEATRICAL_GENRES.join(', ')} or null, got ${JSON.stringify(newValue)}` };
      // validate-data tags an untagged London dance title straight back, so refuse a clear that would not stick.
      const retag = newValue === null ? settledLondonGenre({ ...shows[idx], genre: null }) : null;
      if (retag) return { ok: false, reason: `genre: clearing ${showId} would not stick, validate-data tags it "${retag}" again; fix scripts/lib/genre-classification.js instead` };
    }

    if (field === 'noReliableArt') {
      const { validateNoReliableArtValue } = require('./no-reliable-art.js');
      const problem = validateNoReliableArtValue(newValue, shows[idx]);
      if (problem) return { ok: false, reason: problem };
    }

    // BRO-9532: a closing ANNOUNCEMENT is not a closing. Same rule as the plan-time
    // premature-close-guard (BRO-9458), re-checked here because plans saved before the
    // guard, or whose closingDate moved since, still reach apply. Closing day stays open.
    // An already-closed row is a replay, not a new close.
    const { isoDay, isClose } = require('./premature-close-guard.js');
    const isClosedNow = String(shows[idx].status ?? '').trim().toLowerCase() === 'closed';
    if (field === 'status' && !already && !isClosedNow) {
      const closing = isClose({ type: 'data-edit', file, field, newValue }) ? isoDay(shows[idx].closingDate) : null;
      if (closing && closing >= today) {
        return { ok: false, reason: `status: ${showId} closes ${closing}, not before ${today}; the status pipeline closes it once the date has passed` };
      }
    }
    // The reverse order (close first, future closingDate second) ends in the same state: refuse the date.
    if (field === 'closingDate' && !already && isClosedNow) {
      const closing = isoDay(newValue);
      if (closing && closing >= today) {
        return { ok: false, reason: `closingDate: ${showId} is already closed; ${closing} is not before ${today}, so the show would be closed ahead of its closing date` };
      }
    }

    // An absent field that is already null stays absent (no new null key).
    if (!(already && shows[idx][field] === undefined)) shows[idx][field] = newValue;
    // A person-approved synopsis is manual provenance (BRO-4856).
    if (field === 'synopsis') require('./synopsis-source.js').setSynopsis(shows[idx], newValue, 'manual');
    // An approved plan is a person's correction: pin it so the date enrichers
    // cannot put the old value back (BRO-4911; closingDate cousin).
    if (field === 'openingDate') require('./opening-date-guard.js').stampHumanCorrectedOpeningDate(shows[idx], newValue);
    // The stamp says when the date was checked: only a story newer than it may extend the run (BRO-9936).
    if (field === 'closingDate' && newValue) {
      shows[idx].humanCorrectedClosingDate = true;
      shows[idx].closingDateUpdatedAt = today;
    }
    // A label set by a plan or a reader report is settled: the weekly model check must not vote on it (BRO-10182).
    if (field === 'type' || field === 'genre') shows[idx].typeCheck = { at: today, result: 'set by a data edit' };
    // The site also reads tags:'revival', so the flag alone can't clear it (BRO-4436).
    if (field === 'isRevival') require('./revival-tags.js').syncRevivalTags(shows[idx]);
    // A person's "not a revival" must outlive the save: shows-write-guard
    // settles isRevival from same-title productions on every save (BRO-7354,
    // revival-title-gap.js) and skips only rows marked revivalVerifiedNot.
    if (field === 'isRevival' && newValue === false) shows[idx].revivalVerifiedNot = true;
    // `shows` was mutated in place and (for the object-root shape) IS
    // `data.shows`: the caller saves `data` itself, never a rebuilt copy, so
    // shows-write-guard's object-identity snapshot lookup still matches.
    const tagNote = field === 'isRevival' ? ` (tags: ${JSON.stringify(shows[idx].tags)})` : '';
    const verb = already ? `already ${JSON.stringify(currentVal)}, pins refreshed` : 'updated';
    return { ok: true, msg: `shows.json: ${field} ${verb} for ${showId}${tagNote}`, ...(already && { noop: true }) };

  } else if (file === 'commercial.json') {
    const { isPlanOnlyField, planOnlyValueProblem } = require('./cleared-field-guard.js');
    if (isPlanOnlyField(field)) {
      const bad = planOnlyValueProblem(field, oldValue, newValue);
      if (bad) return { ok: false, reason: bad };
    }
    const { applyCommercialFieldEdit } = require('./commercial-field-edit.js');
    return applyCommercialFieldEdit(data, action.showSlug || showId, field, oldValue, newValue);

  } else if (file === 'audience-buzz.json') {
    if (!data.shows?.[showId]) return { ok: false, reason: `No audience-buzz entry for "${showId}"` };

    const currentVal = data.shows[showId][field] ?? null;
    if (JSON.stringify(currentVal) !== JSON.stringify(oldValue)) {
      if (alreadyNewValue(currentVal, newValue)) {
        return { ok: true, noop: true, msg: `audience-buzz.json: ${field} already ${JSON.stringify(currentVal)} for ${showId}, nothing to change` };
      }
      return { ok: false, reason: `audience-buzz.json:${field}: value changed since plan` };
    }

    data.shows[showId][field] = newValue;
    return { ok: true, msg: `audience-buzz.json: ${field} updated for ${showId}` };
  }

  return { ok: false, reason: `Unhandled file: ${file}` };
}

module.exports = { applyDataEdit, dataEditAllowProblem, EDITABLE_DATA_FIELDS, closingExtensionsAdded, planExtensionCountProblems };
