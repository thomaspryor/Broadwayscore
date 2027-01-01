'use strict';
/**
 * Work identity (BRO-7429): are two productions with the same title the same WORK?
 *
 * getOtherProductions links productions by normalized title. A title is not a work:
 * Brecht's play "Galileo" (Trap Door, Chicago) is not the 2026 Broadway musical
 * "Galileo". Regional discovery records no creativeTeam, so nothing told them apart.
 *
 * Evidence, strongest first:
 *   1. An explicit link (transferOf, transferredTo) or `sameWorkAs: [ids]`
 *      (a reviewed statement that this row is the same work as those rows): same work.
 *   2. `workKey`: a kebab slug naming the work. When either show has one, the two
 *      are the same work only if both carry the same key. Set it on the shows that
 *      are NOT the title's default work (e.g. Brecht's Galileo: "galileo-brecht-play").
 *   3. Credited writers (book/music/lyrics/playwright/adaptor, accent-folded
 *      surnames). A shared surname is the same work. No shared surname AND one
 *      side is a musical/opera while the other is a play: different work.
 *      Disjoint writers within one type are NOT split on their own (credits are
 *      partial and adaptations re-credit: Rodgers vs Hammerstein, Dickens vs the
 *      adaptor), they are reported "unknown" for the audit to settle with a source.
 *   4. Nothing to compare: "unknown". Callers keep the link (type labels alone are
 *      unreliable: regional Annie, Godspell and Joseph are labelled "play").
 */

const WRITER_ROLE_RE = /^(book|books|music|lyrics?|lyricist|lyricists|composer|composers|playwright|playwrights|writer|writers|written|adapt|adaptation|adaptor|adapter|libretto|librettist|screenplay|story|created|conceived|translat|text|script|words)/i;
// "Music Direction", "Music Supervision", "Orchestrations" etc. are not authorship.
const NOT_WRITER_RE = /(direct|supervis|orchestrat|arrang|coordinat|staging|design|contract|associate|assistant|casting|producer|choreograph)/i;
const SUFFIX_RE = /^(jr|sr|ii|iii|iv|esq|phd)$/;

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Surnames of everyone credited with writing the show, accent-folded. Empty set when none. */
function writerSurnames(show) {
  const out = new Set();
  for (const m of (show && show.creativeTeam) || []) {
    const role = String((m && m.role) || '').trim();
    if (!role || !WRITER_ROLE_RE.test(role)) continue;
    if (NOT_WRITER_RE.test(role) && !/^written/i.test(role)) continue;
    // "A, B and C" / "A & B": one entry may name several people. Template junk
    // ("{{plainlist | ...") is dropped rather than parsed.
    const raw = String((m && m.name) || '').replace(/\([^)]*\)/g, ' ');
    if (/[{}|]/.test(raw)) continue;
    for (const part of raw.split(/\s*(?:,|&|\band\b)\s*/i)) {
      const toks = fold(part).replace(/[^a-z\s'-]/g, ' ').split(/\s+/).filter(Boolean).filter((t) => !SUFFIX_RE.test(t));
      if (toks.length) out.add(toks[toks.length - 1].replace(/^[-']+|[-']+$/g, ''));
    }
  }
  out.delete('');
  return out;
}

const MUSICALISH = new Set(['musical', 'opera']);
const PLAYISH = new Set(['play']);
function typeConflict(a, b) {
  const ta = a && a.type; const tb = b && b.type;
  return (MUSICALISH.has(ta) && PLAYISH.has(tb)) || (PLAYISH.has(ta) && MUSICALISH.has(tb));
}

function linked(a, b) {
  const declares = (x, y) => Array.isArray(x.sameWorkAs) && x.sameWorkAs.includes(y.id);
  return declares(a, b) || declares(b, a)
    || a.transferOf === b.id || b.transferOf === a.id || a.transferredTo === b.id || b.transferredTo === a.id;
}

/**
 * Verdict for two same-title productions.
 * @returns {{verdict: 'same'|'different'|'unknown', basis: string}}
 */
function workIdentity(a, b) {
  if (!a || !b || a.id === b.id) return { verdict: 'same', basis: 'identical' };
  if (linked(a, b)) return { verdict: 'same', basis: 'linked' };
  if (a.workKey || b.workKey) {
    return a.workKey === b.workKey
      ? { verdict: 'same', basis: 'workKey' }
      : { verdict: 'different', basis: 'workKey' };
  }
  const wa = writerSurnames(a); const wb = writerSurnames(b);
  if (wa.size && wb.size) {
    if ([...wa].some((x) => wb.has(x))) return { verdict: 'same', basis: 'shared-writer' };
    if (typeConflict(a, b)) return { verdict: 'different', basis: 'writers+type' };
    return { verdict: 'unknown', basis: 'disjoint-writers-same-type' };
  }
  return { verdict: 'unknown', basis: wa.size || wb.size ? 'one-side-no-writers' : 'no-writers' };
}

/** True when the two productions are known to be different works. */
function differentWorks(a, b) {
  return workIdentity(a, b).verdict === 'different';
}

const titleKeys = new Map();
/**
 * One key per title, whatever its spelling: accents, "&"/"+"/"and", dashes, slashes, quotes, apostrophes
 * and spacing do not split a title. Accents are FOLDED, never deleted: deleting them made "Les Misérables"
 * "les misrables", so it never met "Les Miserables" (BRO-10505).
 */
function normalizeTitle(t) {
  const raw = String(t || '');
  let key = titleKeys.get(raw);
  if (key === undefined) {
    key = fold(raw)
      .replace(/['‘’′`"“”]/g, '')
      .replace(/[&+]/g, ' and ')
      .replace(/(\w)\.(?=\w)/g, '$1') // "Wonder.land", "4.48 Psychosis"
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    titleKeys.set(raw, key);
  }
  return key;
}

/**
 * The title without a leading article or a "the Musical" / "A New Musical" tail. Looser than
 * normalizeTitle ("Girls" and "The Girls" are different plays), so a match here needs proof of one work.
 */
function titleCore(t) {
  const full = normalizeTitle(t);
  const core = full.replace(/^(?:the|an?) (?=\S)/, '').replace(/(\S) (?:the|a|a new) musical$/, '$1');
  return core || full;
}

/**
 * Are these two rows productions of the same show? The one rule behind "Other Productions"
 * (getOtherProductions), the app's copy of it, and playedBroadway. An explicit link always counts; the same
 * title counts unless the works are known to differ; a title that differs only by article or "the Musical"
 * counts only when a shared writer or workKey proves it.
 */
function sameShow(a, b) {
  if (!a || !b || a.id === b.id) return false;
  if (linked(a, b)) return true;
  if (titleCore(a.title) !== titleCore(b.title)) return false;
  const { verdict } = workIdentity(a, b);
  return normalizeTitle(a.title) === normalizeTitle(b.title) ? verdict !== 'different' : verdict === 'same';
}

/**
 * A NEW show that cannot be told apart from an existing same-title work it
 * is likely not: it has no writers and no workKey, and a same-title sibling that
 * lists writers has the other musical/play type (the Galileo shape), or the sibling
 * is a different work by workKey. Used by add-show-action, discovery staging and
 * the validate-data advisory. Returns the sibling's id or null.
 */
function undistinguishableSibling(show, allShows) {
  if (!show || show.workKey || writerSurnames(show).size) return null;
  const key = normalizeTitle(show.title);
  for (const s of allShows || []) {
    if (!s || s.id === show.id || normalizeTitle(s.title) !== key) continue;
    if (linked(show, s)) continue;
    if (typeConflict(show, s) && writerSurnames(s).size) return s.id;
  }
  return null;
}

// The validator checks recent discoveries against the entire catalog. Unlike
// the duplicate scan, siblings can be in another market or later in the file.
function findIndistinguishableSiblings(candidates, allShows) {
  if (!candidates.length) return [];
  const titles = new Map();
  // Keep the original scan for malformed data, including its lazy title reads.
  const indexable = allShows.every(s => typeof s?.title === 'string');
  if (indexable) {
    for (const show of allShows) {
      const key = normalizeTitle(show.title);
      if (!titles.has(key)) titles.set(key, []);
      titles.get(key).push(show);
    }
  }
  const matches = [];
  for (const s of candidates) {
    const rows = indexable && typeof s?.title === 'string' ? titles.get(normalizeTitle(s.title)) : allShows;
    const sib = undistinguishableSibling(s, rows);
    if (sib) matches.push({ s, sib });
  }
  return matches;
}

/**
 * Discovery-time resolver (BRO-7429): a page's own text (a venue blurb, a listing description) that names
 * a same-title sibling's writer is evidence the page is that sibling's work. Returns the sibling id or null.
 * It never concludes "different": a blurb that names nobody leaves the row unresolved for a person or agent
 * to read the writer off the page.
 */
function sameWorkFromText(text, show, allShows) {
  const hay = ' ' + fold(text).replace(/[^a-z\s'-]/g, ' ') + ' ';
  const key = normalizeTitle(show.title);
  for (const s of allShows || []) {
    if (!s || s.id === show.id || normalizeTitle(s.title) !== key || !typeConflict(show, s)) continue;
    for (const w of writerSurnames(s)) if (w.length > 3 && hay.includes(' ' + w + ' ')) return s.id;
  }
  return null;
}

// A Broadway production that has actually played: announced, upcoming and
// canceled runs do not count (BRO-9320, homepage Path E).
const PLAYED_STATUSES = new Set(['open', 'previews', 'closed']);

/**
 * Has this show's work played Broadway? (BRO-9320, homepage Path E.) True when a
 * Broadway production that has played is a production of the same show. Same rule (sameShow) as
 * getOtherProductions (src/lib/data-core.ts), so the homepage and the show page
 * agree on which productions are the same work.
 */
function playedBroadway(show, allShows) {
  if (!show || !Array.isArray(allShows)) return false;
  return allShows.some((s) => s && s.id !== show.id
    && (s.category ?? 'broadway') === 'broadway' // data-core treats a missing category as Broadway
    && PLAYED_STATUSES.has(s.status)
    && sameShow(show, s));
}

module.exports = { playedBroadway, sameWorkFromText, writerSurnames, workIdentity, differentWorks, undistinguishableSibling, findIndistinguishableSiblings, normalizeTitle, titleCore, linked, sameShow, typeConflict };
