/**
 * BRO-5901: dedup must never pick a survivor that a later gate then drops.
 *
 * rebuild-all-reviews.js walks a show's files in priority order and lets the
 * first copy of a review win (seenKeys / URL / fingerprint maps, syndication
 * primaries). Before this module, the winner's claim was recorded BEFORE the
 * gates that run after it (tour/film contamination, skippedNoScore), and the
 * syndication rule asked only "does a primary FILE exist and look unflagged?".
 * When the winner then died at a later gate, the loser had already been
 * skipped and nothing re-promoted it: both copies vanished (paranormal-
 * activity-2026, 2026-08-26: an unscored chicagotribune--chris-jones.json
 * re-ingest shielded the scored nydailynews copy, then hit skippedNoScore).
 *
 * The static rule (review-guards.js hasIncludableSyndicationPrimary, used by
 * explainExclusion, the scorer and audits) can disagree with the rebuild here:
 * it cannot know that a primary will die at a dedup or contamination gate.
 * The rebuild's answer, from what it actually emitted, is the one that ships.
 *
 * Two pure pieces, both wired into the rebuild's per-show loop:
 *  - createClaimLedger(): dedup claims a file makes are undone unless that file
 *    is actually emitted, so the next copy in priority order can survive.
 *  - orderAfterDependencies() + syndicationShieldDecision(): every syndicated
 *    secondary (and unknown-outlet shadow) is processed after the files it
 *    defers to, so it is skipped only when one of them really survived.
 */
const { getSyndicationPrimaries, isPrimaryFileFor, getSyndicationPrimariesInDir, isBylinelessPortalOutlet, bylinelessPortalPrimaryFiles } = require('./syndication-pairs');
const { parsePointer } = require('./cross-outlet-cycle');
const { copyOf } = require('./hidden-sibling-refile');

/**
 * Per-file transactional claims on the dedup maps/sets. begin() at the top of
 * each file; arm() once the file has passed every dedup check; commit() when
 * it is emitted; rollback() from a try/finally. Only an ARMED, uncommitted
 * file is rolled back: a file dropped BY dedup itself (a URL or fingerprint
 * loser) keeps its earlier claims exactly as before, so only the gates after
 * dedup (contamination, skippedNoScore, or an error thrown after arm())
 * re-open the slot. Claims taken before arm() by a file that later loses a
 * dedup check or throws stay held, as they always did.
 * rollback() returns null for a file that was not armed (or was committed),
 * else the number of claims undone; a non-null result means "this file won
 * dedup and then died", which the rebuild records as released.
 * Writes that register claims for an already-emitted file (the twin URL
 * carry) must not go through the ledger.
 */
function createClaimLedger() {
  let undo = [];
  let armed = false;
  return {
    begin() { undo = []; armed = false; },
    arm() { armed = true; },
    /** map.set(key, value), restoring the previous value (or absence) on rollback. */
    setClaim(map, key, value) {
      const had = map.has(key);
      const prev = map.get(key);
      map.set(key, value);
      undo.push(() => { if (had) map.set(key, prev); else map.delete(key); });
    },
    /** set.add(key), removed on rollback only if this file added it. */
    addClaim(set, key) {
      if (set.has(key)) return;
      set.add(key);
      undo.push(() => set.delete(key));
    },
    commit() { undo = []; armed = false; },
    /** Undo an armed file's claims, newest first. Returns how many were undone. */
    rollback() {
      if (!armed) { undo = []; return null; }
      armed = false;
      const n = undo.length;
      for (let i = n - 1; i >= 0; i--) undo[i]();
      undo = [];
      return n;
    },
  };
}

/**
 * Primary filenames in `files` that `file` (a syndicated secondary) defers to.
 * @param {string} file
 * @param {{criticName?:string, outletKey?:string}|undefined} meta outletKey already canonicalized by the caller
 * @param {string[]} files
 */
function primaryFilesFor(file, meta, files, { show } = {}) {
  if (!meta || !meta.outletKey) return [];
  const critic = String(meta.criticName || '').toLowerCase().trim();
  if (!critic && !isBylinelessPortalOutlet(meta.outletKey)) return []; // a byline-less portal still names its outlet
  const norm = require('./review-normalization').normalizeOutlet;
  const primaries = getSyndicationPrimariesInDir(critic, meta.outletKey, files, norm, { show });
  const byCritic = primaries.length ? files.filter(f => f !== file && isPrimaryFileFor(f, primaries, critic)) : [];
  // BRO-7416: headtopics/newsbreak copy whose byline/filename names an outlet defers to that outlet's files
  const named = isBylinelessPortalOutlet(meta.outletKey)
    ? bylinelessPortalPrimaryFiles(files, { criticName: meta.criticName, fileName: file, url: meta.url, showDir: meta.showDir }, norm) : [];
  return [...new Set([...byCritic, ...named])];
}

/**
 * Named-outlet files an unknown-outlet shadow copy defers to
 * (unknown--samuel-l-leiter.json defers to theater-life--samuel-l-leiter.json).
 * Filename-based, matching the rebuild's own unknown-outlet dedup.
 * @param {string} file
 * @param {string[]} files
 */
function unknownOutletShadowTargets(file, files) {
  const m = /^(?:unknown|unnamed)--(.+)\.json$/.exec(file);
  if (!m || /^(?:unknown|unnamed)$/.test(m[1])) return [];
  const suffix = `--${m[1]}.json`;
  return files.filter(f => f !== file && f.endsWith(suffix) && !/^(?:unknown|unnamed)--/.test(f));
}

/**
 * Stable reorder: each file that defers to others (a syndicated secondary to
 * its primaries, an unknown-outlet shadow to the named-outlet copy) moves to
 * just after the last file it defers to, when it currently sorts before one.
 * The dedup priority sort puts scored files first, so a scored secondary can
 * otherwise be processed before an unscored primary whose fate decides it.
 * Everything else keeps its priority order. Chains (baltimoresun defers to
 * nydailynews, which defers to chicagotribune) settle in a few passes; the
 * loop is bounded, so a cycle cannot hang it.
 * @param {string[]} files priority-sorted filenames
 * @param {(file:string, files:string[])=>string[]} depsOf files `file` must follow
 * @returns {string[]} new array
 */
function orderAfterDependencies(files, depsOf) {
  const out = files.slice();
  const deps = new Map();
  for (const f of out) {
    const p = depsOf(f, out);
    if (p.length) deps.set(f, p);
  }
  if (!deps.size) return out;
  for (let pass = 0; pass <= deps.size; pass++) {
    let moved = false;
    for (const [sec, prims] of deps) {
      const si = out.indexOf(sec);
      const lastPrim = Math.max(...prims.map(p => out.indexOf(p)));
      if (lastPrim > si) {
        out.splice(si, 1);
        out.splice(lastPrim, 0, sec); // lastPrim shifted down by one after the removal
        moved = true;
      }
    }
    if (!moved) break;
  }
  return out;
}

/**
 * Should a syndicated secondary be skipped in favour of its primary files?
 * Once every primary file has been processed, the answer follows their real
 * fate, the same split as shadowShieldDecision below:
 *  - a primary was emitted: skip (the review ships under the primary);
 *  - every primary won dedup and then died at a later gate (released): keep
 *    the secondary, nothing else carries the review (BRO-5901);
 *  - some primary was dropped before dedup finished: it either lost dedup to
 *    another copy of the same review (still shield, or the critic counts
 *    twice) or was dropped for its own flags. The static on-disk predicate
 *    over just those files tells the two apart.
 * If a primary has not been processed yet (it should not happen after
 * orderAfterDependencies) fall back to the static predicate over all of them.
 * @param {{primaryFiles:string[], processed:Set<string>, emitted:Set<string>, released:Set<string>, fallback:(files:string[])=>boolean}} args
 * @returns {{skip:boolean, basis:'emitted'|'none-emitted'|'dropped-before-dedup'|'no-primary'|'fallback'}}
 */
function syndicationShieldDecision({ primaryFiles, processed, emitted, released, fallback }) {
  if (!primaryFiles.length) return { skip: false, basis: 'no-primary' };
  if (primaryFiles.some(f => emitted.has(f))) return { skip: true, basis: 'emitted' };
  if (primaryFiles.every(f => processed.has(f))) {
    const dropped = primaryFiles.filter(f => !released.has(f));
    if (!dropped.length) return { skip: false, basis: 'none-emitted' };
    return { skip: !!fallback(dropped), basis: 'dropped-before-dedup' };
  }
  return { skip: !!fallback(primaryFiles), basis: 'fallback' };
}

/**
 * Unknown-outlet shadow rule. A named-outlet copy keeps shielding the shadow
 * when it was dropped BEFORE dedup finished (duplicateOf, wrong production:
 * the shadow is the same review and should go too) or has not been processed.
 * It stops shielding only when it won dedup and then died at a later gate
 * (released), because then nothing else will carry the review.
 * @param {{targets:string[], released:Set<string>}} args
 * @returns {boolean} true = skip the shadow
 */
function shadowShieldDecision({ targets, released }) {
  return targets.some(t => !released.has(t));
}

const MIN_COPY_WORDS = 100;
const UNSIGNED = /^(unknown|unnamed)$/i;
const isSigned = (d) => !!d && !!String(d.criticName || '').trim() && !UNSIGNED.test(String(d.criticName).trim());

/**
 * The sibling files a flagged copy names as its original (duplicateOf, duplicateTextOf, crossOutletPrimaryFile).
 * An original in another show's folder is left out: this show's loop cannot know its fate.
 * @param {object} data @param {string} showId
 * @returns {string[]}
 */
function copyOriginals(data, showId) {
  const names = [data.duplicateOf, data.duplicateTextOf, data.crossOutletDuplicate === true ? data.crossOutletPrimaryFile : null]
    .map(parsePointer).filter((p) => p && (p.showId === null || p.showId === showId)).map((p) => p.file);
  return [...new Set(names)];
}

/**
 * BRO-10319: a signed copy must not be skipped for an original that is not on the page.
 * The Times review of My Neighbour Totoro (2022, Clive Davis) was flagged as a copy of an unsigned Sunday Times file.
 * That file was then dropped because the Sunday Times already had a named critic, so the review showed nowhere.
 * Two ways an original is gone without its article being at fault:
 *   shadowed  it was unsigned and gave way to its outlet's named critic. Only a copy at another outlet is kept: the
 *             original's own outlet is on the page already.
 *   unscored  it had no score, and the copy may have one.
 * An original dropped for its content (wrong production, tour, not a review) or as a copy of something else still
 * takes its copies with it. The copy needs a body, and neither that body nor its critic may be on the page already.
 * @param {{data:object, original:string, sameOutlet:boolean, emitted:Set<string>, shadowed:Set<string>,
 *   unscored:Set<string>, shown:()=>Array<{f:string, d:object}>}} args  shown: the reviews already on this page
 * @returns {boolean}
 */
function originalIsGone({ data, original, sameOutlet, emitted, shadowed, unscored, shown }) {
  if (!isSigned(data) || emitted.has(original)) return false;
  if (!unscored.has(original) && !(shadowed.has(original) && !sameOutlet)) return false;
  if (String(data.fullText || '').trim().split(/\s+/).length < MIN_COPY_WORDS) return false;
  const page = shown();
  // The same critic already on the page is the same notice, even when that row holds no text to compare.
  const critic = String(data.criticName).trim().toLowerCase();
  if (page.some(({ d }) => String((d && d.criticName) || '').trim().toLowerCase() === critic)) return false;
  return !copyOf(data, page);
}

/**
 * The originals a copy must be processed after, so originalIsGone knows their fate. Kept to originals that may really
 * drop out (unsigned, or no score yet) and that copy nothing themselves: moving any other copy changed which twin
 * ships (a full rebuild swapped the Topdog/Underdog Variety byline and lost the scored Great Gatsby one).
 * @param {object} data @param {string} showId @param {(file:string)=>object|null} load
 * @returns {string[]}
 */
function originalsToWaitFor(data, showId, load) {
  if (!isSigned(data)) return [];
  return copyOriginals(data, showId).filter((name) => {
    const original = load(name);
    return !!original && copyOriginals(original, showId).length === 0
      && (!isSigned(original) || original.assignedScore == null);
  });
}

/**
 * orderAfterDependencies, plus copies after the originals they wait for. A file that others depend on is never moved
 * for its own original: that dragged Chris Jones's Bad Cinderella notice in the Daily News behind the unsigned Daily
 * News copy it replaces, and both showed.
 */
function orderWithCopies(files, primariesOf, originalsOf) {
  const awaited = new Set(files.flatMap((f) => primariesOf(f, files)));
  return orderAfterDependencies(files, (f, list) => [
    ...primariesOf(f, list),
    ...(awaited.has(f) ? [] : originalsOf(f).filter((o) => o !== f)),
  ]);
}

module.exports = {
  copyOriginals, originalIsGone, originalsToWaitFor, orderWithCopies,
  createClaimLedger, primaryFilesFor, unknownOutletShadowTargets, orderAfterDependencies, syndicationShieldDecision, shadowShieldDecision,
};
