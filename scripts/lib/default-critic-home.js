/**
 * default-critic-home.js — BRO-7391 (class: cross-outlet attribution drift).
 *
 * audit-cross-outlet-attributions.js flags a review-text file when its criticName
 * equals ANOTHER outlet's registry defaultCritic. That only means "misattributed"
 * if the registry's defaultCritic is really that outlet's critic. BRO-7038 was a
 * registry defaultCritic that was wrong (Mark Kennedy at news-tribune, he is AP):
 * every syndicated copy read as drift. Each daily card then cleared single rows
 * while the cause (a defaultCritic the outlet has never published under) stayed.
 *
 * A "homeless" default is a defaultCritic with ZERO reviews at its own outlet
 * (alias-canonicalised) in reviews.json while the same critic HAS reviews at other
 * outlets. Those are the registry rows that can mint false suspects.
 *
 * PURE: takes parsed JSON, no I/O.
 */
'use strict';

const { makeOutletCanonicalizer } = require('./cross-outlet-triage');
const { editDistance } = require('./outlet-lookalike-guard');

/**
 * @param {{outlets: Object<string,{defaultCritic?:string}>, _aliasIndex?: Object<string,string>}} registryDoc
 * @param {Array<{outletId:string, criticName:string}>} reviews
 * @returns {Array<{outletId:string, critic:string, elsewhere:Array<{outletId:string,n:number}>}>}
 */
function findHomelessDefaultCritics(registryDoc, reviews) {
  if (!registryDoc || typeof registryDoc.outlets !== 'object' || !Array.isArray(reviews) || !reviews.length) {
    throw new Error('findHomelessDefaultCritics: registry.outlets and a non-empty reviews array are required (an empty corpus would pass silently)');
  }
  const canon = makeOutletCanonicalizer(registryDoc);
  const counts = new Map(); // critic -> Map(outlet -> n)
  for (const r of reviews || []) {
    if (!r || !r.criticName) continue;
    const o = canon(r.outletId);
    if (!counts.has(r.criticName)) counts.set(r.criticName, new Map());
    const m = counts.get(r.criticName);
    m.set(o, (m.get(o) || 0) + 1);
  }
  const out = [];
  for (const [oid, entry] of Object.entries((registryDoc && registryDoc.outlets) || {})) {
    const critic = entry && entry.defaultCritic;
    if (!critic) continue;
    const home = canon(oid);
    const m = counts.get(critic);
    if (m && m.get(home)) continue;
    const elsewhere = m
      ? [...m.entries()].filter(([o]) => o !== home).map(([outletId, n]) => ({ outletId, n })).sort((a, b) => b.n - a.n)
      : [];
    if (elsewhere.length) out.push({ outletId: oid, critic, elsewhere });
  }
  return out.sort((a, b) => a.outletId.localeCompare(b.outletId));
}

/**
 * BRO-7391: the critic -> home-outlets map the cross-outlet audit flags against,
 * built ONLY from defaultCritic rows the critic has actually published under
 * (>=1 review at the alias-canonical home in reviews.json). A homeless default
 * is no evidence of where the critic works, so it must not make every review
 * they write elsewhere a suspect: BRO-7038 (Mark Kennedy at news-tribune, he is
 * AP) and BRO-8038 (Marilyn Stasio at boston-herald, she is Variety: her review
 * syndicated in the Chicago Tribune read as drift) were both this.
 * The live test (default-critic-home.live.test.mjs) still keeps NEW homeless
 * defaults out of the registry; this makes the audit immune to the ones there.
 *
 * BRO-10065: ONE review at the home is no better when the critic has reviewed more shows
 * somewhere else and no other listed home is established (Iris Fanger: 1 at edge-boston,
 * 2 at artsfuse; Dominic Maxwell: 1 at the-sun, 305 at The Times). Such a row made each new
 * outlet a freelancer writes for a suspect.
 *
 * @returns {Map<string, string[]>} criticName -> canonical home outletIds
 */
function buildEvidencedDefaultHomes(registryDoc, reviews) {
  if (!registryDoc || typeof registryDoc.outlets !== 'object' || !Array.isArray(reviews) || !reviews.length) {
    throw new Error('buildEvidencedDefaultHomes: registry.outlets and a non-empty reviews array are required (an empty corpus would drop every home)');
  }
  const canon = makeOutletCanonicalizer(registryDoc);
  const showsAt = new Map(); // criticName -> Map(outletId -> Set(showId))
  for (const r of reviews) {
    if (!r || !r.criticName) continue;
    if (!showsAt.has(r.criticName)) showsAt.set(r.criticName, new Map());
    const byOutlet = showsAt.get(r.criticName);
    const outlet = canon(r.outletId);
    if (!byOutlet.has(outlet)) byOutlet.set(outlet, new Set());
    byOutlet.get(outlet).add(r.showId);
  }
  const homes = new Map();
  for (const [oid, entry] of Object.entries(registryDoc.outlets)) {
    const critic = entry && entry.defaultCritic;
    if (!critic) continue;
    const home = canon(oid);
    const byOutlet = showsAt.get(critic);
    const atHome = byOutlet && byOutlet.get(home);
    if (!atHome) continue;
    if (!homes.has(critic)) homes.set(critic, []);
    if (!homes.get(critic).includes(home)) homes.get(critic).push(home);
  }
  // Whole critic or nothing: dropping one weak home while keeping another would turn the
  // reviews at the weak one into suspects (Oscar E Moore, 1 at talk-entertainment).
  for (const [critic, at] of [...homes]) {
    const byOutlet = showsAt.get(critic);
    const established = at.some((home) => byOutlet.get(home).size > 1);
    if (!established && [...byOutlet.values()].some((shows) => shows.size > 1)) homes.delete(critic);
  }
  return homes;
}

const nameKey = (n) => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\([^)]*\)/g, ' ').toLowerCase().replace(/[^a-z]+/g, ' ').trim();

/** Two spellings of one person: same letters, a 1-2 letter slip, or same surname and first initial. */
function looksLikeSamePerson(a, b) {
  const x = nameKey(a); const y = nameKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const px = x.split(' '); const py = y.split(' ');
  if (px.length < 2 || py.length < 2) return false;
  if (x.length >= 8 && y.length >= 8 && editDistance(x, y) <= 2) return true;
  return px[px.length - 1] === py[py.length - 1] && px[0][0] === py[0][0];
}

/**
 * BRO-10386 sweep: a defaultCritic nobody publishes under at that outlet, while a near-identical name does
 * ("Micael J. Fressola" / Michael J. Fressola). findHomelessDefaultCritics cannot see these: a misspelled
 * name has no reviews anywhere, so it is never "published elsewhere".
 * @returns {Array<{outletId:string, critic:string, byline:string}>}
 */
function findMisspelledDefaultCritics(registryDoc, reviews) {
  if (!registryDoc || typeof registryDoc.outlets !== 'object' || !Array.isArray(reviews) || !reviews.length) {
    throw new Error('findMisspelledDefaultCritics: registry.outlets and a non-empty reviews array are required (an empty corpus would pass silently)');
  }
  const canon = makeOutletCanonicalizer(registryDoc);
  const bylines = new Map(); // canonical outlet -> Set(critic)
  for (const r of reviews) {
    if (!r || !r.criticName) continue;
    const o = canon(r.outletId);
    if (!bylines.has(o)) bylines.set(o, new Set());
    bylines.get(o).add(r.criticName);
  }
  const out = [];
  for (const [outletId, entry] of Object.entries(registryDoc.outlets)) {
    const critic = entry && entry.defaultCritic;
    const names = critic && bylines.get(canon(outletId));
    if (!names || names.has(critic)) continue;
    const byline = [...names].find((n) => looksLikeSamePerson(n, critic));
    if (byline) out.push({ outletId, critic, byline });
  }
  return out.sort((a, b) => a.outletId.localeCompare(b.outletId));
}

module.exports = { findMisspelledDefaultCritics, findHomelessDefaultCritics, buildEvidencedDefaultHomes };
