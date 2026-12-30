/**
 * Taste matches (BRO-10298): which older shows share a clear quality with a
 * show that is running now, and what that quality is. "Picked for you" uses
 * them to say why a pick is there. Public titles and synopses only: no
 * reader's rating ever goes into the prompt.
 *
 * Pure helpers; scripts/generate-taste-matches.js does the reading and calling.
 */
'use strict';

const NY = ['broadway', 'off-broadway'];
const LONDON = ['west-end', 'off-west-end'];
const CATEGORIES = new Set([...NY, ...LONDON]);
const ANCHOR_COUNT = 320;
const MAX_MATCHES = 6;
const MAX_WHY_WORDS = 9;

/** One key per title, whatever the production: "The Outsiders" and "Outsiders" are the same. */
const titleKey = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, 'and').replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');

const buzzVolume = (buzz) => Object.values(buzz?.sources || {})
  .reduce((n, s) => n + (s && !s.suppressed ? Number(s.reviewCount) || 0 : 0), 0);

/** The best-known titles, by how many audience reviews all their productions have. */
function chooseAnchors(shows, buzzById, count = ANCHOR_COUNT) {
  const byKey = new Map();
  for (const s of shows) {
    const key = titleKey(s.title);
    if (!key || !CATEGORIES.has(s.category || 'broadway')) continue;
    const volume = buzzVolume(buzzById[s.id]);
    const cur = byKey.get(key);
    if (!cur) byKey.set(key, { key, title: s.title, volume, top: volume });
    else {
      cur.volume += volume;
      if (volume > cur.top) { cur.title = s.title; cur.top = volume; }
    }
  }
  return [...byKey.values()].filter((a) => a.volume > 0)
    .sort((a, b) => b.volume - a.volume || a.title.localeCompare(b.title))
    .slice(0, count);
}

const isCurrent = (s) => (s.status === 'open' || s.status === 'previews') && CATEGORIES.has(s.category || 'broadway');

/** Running shows with a synopsis and no entry yet; every one of them with `all`. */
function showsToMatch(shows, existing, { all = false } = {}) {
  return shows.filter((s) => isCurrent(s) && s.synopsis && (all || !existing[s.id]));
}

const SYSTEM = `You match theater shows by taste. For each CURRENT show, choose from the PAST list up to ${MAX_MATCHES} shows whose fans would most likely enjoy it. Judge the experience in the room: kind of story, tone, music style, form. Never match on theater, city, dates, awards, both being famous, or both being musicals. strength 3 = a fan would say "of course", 2 = clear shared quality, 1 = weak. Leave out weak ones. why = the quality both shows really share, max 7 words, plain, sentence case, no final period, no praise, true of BOTH. Never pick the same title. Empty list if nothing fits. JSON: {"r":[{"id":"","m":[{"t":"exact past title","s":3,"why":""}]}]}`;

function buildMessages(batch, anchors) {
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `PAST: ${anchors.map((a) => a.title).join(' | ')}\n\nCURRENT:\n${batch.map((s) => `${s.id}: ${s.title} (${s.type || 'show'}). ${s.synopsis}`).join('\n')}` },
  ];
}

/** A clean "why", or null when it breaks the rules the page relies on. */
function cleanWhy(why) {
  const t = String(why || '').replace(/\s*[\u2013\u2014]\s*/g, ', ').replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim();
  if (t.length < 4 || t.length > 70 || t.split(' ').length > MAX_WHY_WORDS) return null;
  return t[0].toUpperCase() + t.slice(1);
}

/**
 * The model's answer as { showId: matches }. Shows it skipped are absent, so
 * the next run asks again; an empty list means it looked and found nothing.
 */
function parseMatches(content, batch, anchors) {
  const byKey = new Map(anchors.map((a) => [a.key, a.title]));
  const wanted = new Map(batch.map((s) => [s.id, s]));
  const rows = JSON.parse(content)?.r;
  if (!Array.isArray(rows)) throw new Error('taste matches: no "r" list in the answer');
  const out = {};
  for (const row of rows) {
    const show = wanted.get(row?.id);
    if (!show || !Array.isArray(row.m)) continue;
    const used = new Set([titleKey(show.title)]);
    const m = [];
    for (const x of row.m) {
      const key = titleKey(x?.t);
      const why = cleanWhy(x?.why);
      if (!byKey.has(key) || used.has(key) || !why || !(x.s === 2 || x.s === 3)) continue;
      used.add(key);
      m.push({ t: byKey.get(key), s: x.s, why });
    }
    out[show.id] = { t: show.title, m: m.sort((a, b) => b.s - a.s).slice(0, MAX_MATCHES) };
  }
  return out;
}

/** Existing entries plus the new ones, without shows that stopped running. */
function mergeMatches(existing, fresh, shows) {
  const current = new Set(shows.filter(isCurrent).map((s) => s.id));
  return Object.fromEntries(Object.entries({ ...existing, ...fresh })
    .filter(([id]) => current.has(id)).sort(([a], [b]) => (a < b ? -1 : 1)));
}

module.exports = { ANCHOR_COUNT, NY, LONDON, titleKey, buzzVolume, chooseAnchors, isCurrent, showsToMatch, buildMessages, cleanWhy, parseMatches, mergeMatches };
