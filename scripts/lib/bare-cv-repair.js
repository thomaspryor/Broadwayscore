'use strict';
/**
 * BRO-9746 (found by BRO-7894): restore contentVerification verdicts that a rebase-conflict
 * restore stripped to bare flags ({wrongProduction, wrongArticle, isFilmTv} only: no confidence,
 * reasoning, verifiedAt, contentHash). The writer is fixed (restore-protected-fields.js
 * restoreCvContext); this repairs files written before it. Pure: the CLI
 * (scripts/repair-bare-cv-verdicts.js) reads git history and writes.
 */
const FLAGS = ['wrongProduction', 'wrongArticle', 'isFilmTv'];

/** A verdict holding nothing but the three flags. */
function isBareVerdict(cv) {
  if (!cv || typeof cv !== 'object' || Array.isArray(cv)) return false;
  const keys = Object.keys(cv);
  return keys.length > 0 && keys.every((k) => FLAGS.includes(k));
}

/**
 * Does `old` carry the full verdict the bare flags on `current` came from? Same url and show (a
 * verdict judges a review against one show), stamped (verifiedAt or contentHash), and equal flags. A flag the bare verdict lacks must not be true in
 * the old one: its reasoning would then explain a flag the record does not carry.
 */
function isSourceVerdict(current, old) {
  const cv = current && current.contentVerification;
  const ocv = old && old.contentVerification;
  if (!isBareVerdict(cv) || !current.url) return false;
  if (!ocv || typeof ocv !== 'object' || isBareVerdict(ocv)) return false;
  if (old.url !== current.url) return false;
  if (old.showId && current.showId && old.showId !== current.showId) return false;
  if (!ocv.verifiedAt && !ocv.contentHash) return false;
  return FLAGS.every((f) => (cv[f] === undefined || cv[f] === null ? ocv[f] !== true : cv[f] === ocv[f]));
}

/** A full (not bare) verdict on the same url, for the same show when both name one, whatever it says. */
function isVerdictOnSameReview(current, old) {
  const ocv = old && old.contentVerification;
  if (!ocv || typeof ocv !== 'object' || !Object.keys(ocv).length || isBareVerdict(ocv)) return false;
  if (!current || !current.url || old.url !== current.url) return false;
  return !(old.showId && current.showId && old.showId !== current.showId);
}

/**
 * The newest earlier version holding the source verdict: { index, supersededBy }, index -1 when none.
 * `history` is newest first. supersededBy is the index of a NEWER full verdict on the same review
 * that does not match the bare flags (else -1): the older one was overruled, so the caller must hold
 * the file and never reach past it.
 */
function findSourceVerdict(current, history) {
  const list = history || [];
  const index = list.findIndex((old) => isSourceVerdict(current, old));
  const newest = list.findIndex((old) => isVerdictOnSameReview(current, old));
  return { index, supersededBy: index >= 0 && newest < index ? newest : -1 };
}

/**
 * The fields to add back from a source version (same rule as restoreCvContext: every field except
 * isValid and the flags, never overwriting). null when `old` is not the source or adds nothing.
 */
function restorableFields(current, old) {
  if (!isSourceVerdict(current, old)) return null;
  const cv = current.contentVerification;
  const add = {};
  for (const [k, v] of Object.entries(old.contentVerification)) {
    if (k === 'isValid' || FLAGS.includes(k) || v === undefined || cv[k] !== undefined) continue;
    add[k] = JSON.parse(JSON.stringify(v));
  }
  return Object.keys(add).length ? add : null;
}

/**
 * Why a restorable verdict is not restored automatically, or null. The rebuild and the retrieval
 * checks ignore a verdict with no confidence or articleType; give one that speaks against the
 * review those fields back and the review can be excluded or read as a non-review
 * (review-guards isRejectedNonReview needs only the articleType). Those need someone to read the
 * review first. Any articleType but "review" counts: the guards keep several non-review lists.
 * @param {object} current the live record
 * @param {object} old the version holding the source verdict
 */
function holdReason(current, old) {
  const cv = (current && current.contentVerification) || {};
  const ocv = (old && old.contentVerification) || {};
  const on = FLAGS.filter((f) => cv[f] === true);
  if (on.length) return `${on.join('+')} is true`;
  if (ocv.wrongShow === true) return 'source verdict says wrongShow';
  if (ocv.isValid === false) return 'source verdict says isValid false';
  if (ocv.articleType && ocv.articleType !== 'review') return `source verdict says articleType ${ocv.articleType}`;
  return null;
}

/** Does the live file already carry this source verdict (an earlier run restored it)? */
function isAlreadyRestored(current, old) {
  const cv = current && current.contentVerification;
  const ocv = old && old.contentVerification;
  if (!cv || !ocv || isBareVerdict(cv) || current.url !== old.url) return false;
  return !!(ocv.verifiedAt || ocv.contentHash) && cv.verifiedAt === ocv.verifiedAt && cv.contentHash === ocv.contentHash;
}

/**
 * What the apply step does with one live file: { state: 'restore', add } or { state: <why not> }.
 * @param {object|null} current the live record, read just now
 * @param {object|undefined} old the version the manifest names
 */
function decideRestore(current, old) {
  if (!current) return { state: 'file gone' };
  if (isAlreadyRestored(current, old)) return { state: 'already restored' };
  if (!isBareVerdict(current.contentVerification)) return { state: 'no longer bare, newer verdict' };
  if (current._locked === true) return { state: 'locked' };
  if (holdReason(current, old)) return { state: 'held' };
  const add = restorableFields(current, old);
  return add ? { state: 'restore', add } : { state: 'source verdict does not match' };
}

/** Build the public manifest from private records; never include review or verdict text. */
function buildRepairManifest(files, readCurrent, versions, blobs) {
  const entries = []; const held = []; const heldSources = []; let none = 0;
  const ref = (version) => ({ blob: version.blob, commit: version.commit });
  for (const file of files) {
    const cur = readCurrent(file);
    const hist = versions.get(file) || [];
    const { index: i, supersededBy } = findSourceVerdict(cur, hist.map((v) => blobs.get(v.blob)));
    if (i < 0) { none++; continue; }
    const reason = supersededBy >= 0 ? 'a newer full verdict disagrees with the matching one' : holdReason(cur, blobs.get(hist[i].blob));
    if (reason) {
      held.push(file);
      // BRO-10333: keep the evidence needed to read and resolve a held verdict in a
      // shallow checkout. This is provenance only, never permission to apply it.
      const publicReason = reason.startsWith('source verdict says articleType ')
        ? 'source verdict says non-review articleType' : reason;
      heldSources.push({ file, ...ref(hist[i]), reason: publicReason,
        ...(supersededBy >= 0 ? { supersededBy: ref(hist[supersededBy]) } : {}),
      });
      continue;
    }
    entries.push({ file, blob: hist[i].blob, commit: hist[i].commit });
  }
  const counts = { bare: files.length, restorable: entries.length, held: held.length, noFullVerdict: none };
  return { card: 'BRO-9746', counts, entries, held, heldSources };
}

module.exports = { FLAGS, isBareVerdict, isSourceVerdict, findSourceVerdict, restorableFields, holdReason, isAlreadyRestored, decideRestore, buildRepairManifest };
