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
/** The titles most people have loved, asked about on their own: left to choose freely, the model reaches past them and "I loved Wicked" leads nowhere. */
const FAMOUS_COUNT = 45;
const MAX_FAMOUS = 4;
const MAX_WHY_WORDS = 9;

/** What some productions add to a title without being another show: "SIX the Musical", "Cabaret at the Kit Kat Club". */
const EXTRA = /\s*[:,-]?\s+(the musical|a new musical|both parts|parts? one( (and|&) two)?|at the kit kat club)$/;

/** One key per title, whatever the production: "The Outsiders" and "Outsiders" are the same. */
const titleKey = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .trim().replace(EXTRA, '').replace(/&/g, 'and').replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');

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

const SYSTEM = `You match theater shows by taste. For each CURRENT show, choose from the PAST list up to ${MAX_MATCHES} shows whose fans would most likely enjoy it. Judge the experience in the room: kind of story, tone, music style, form. Never match on theater, city, dates, awards, both being famous, or both being musicals. strength 3 = a fan would say "of course", 2 = clear shared quality, 1 = weak. Leave out weak ones. why = the quality both shows really share, max 7 words, plain, sentence case, no final period, no praise, true of BOTH. Never pick the same title. Empty list if nothing fits. Then, separately, f = up to ${MAX_FAMOUS} from the FAMOUS list by the same rules, even when other titles fit better, but only with a real shared quality of strength 2 or 3; empty list if none. JSON: {"r":[{"id":"","m":[{"t":"exact past title","s":3,"why":""}],"f":[{"t":"exact famous title","s":2,"why":""}]}]}`;

function buildMessages(batch, anchors) {
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `PAST: ${anchors.map((a) => a.title).join(' | ')}\n\nFAMOUS: ${anchors.slice(0, FAMOUS_COUNT).map((a) => a.title).join(' | ')}\n\nCURRENT:\n${batch.map((s) => `${s.id}: ${s.title} (${s.type || 'show'}). ${s.synopsis}`).join('\n')}` },
  ];
}

/** "Mamma Mia!" and "Mamma Mia! The Party": loving one is no news about the other. */
const isSpinOff = (a, b) => Math.min(a.length, b.length) >= 5 && (a.startsWith(b) || b.startsWith(a));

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
    const take = (list, max) => {
      const m = [];
      for (const x of Array.isArray(list) ? list : []) {
        const key = titleKey(x?.t);
        const why = cleanWhy(x?.why);
        if (m.length === max || !byKey.has(key) || used.has(key) || isSpinOff(key, titleKey(show.title)) || !why || !(x.s === 2 || x.s === 3)) continue;
        used.add(key);
        m.push({ t: byKey.get(key), s: x.s, why });
      }
      return m;
    };
    out[show.id] = { t: show.title, m: [...take(row.m, MAX_MATCHES), ...take(row.f, MAX_FAMOUS)].sort((a, b) => b.s - a.s) };
  }
  return out;
}

/** Existing entries plus the new ones, without shows that stopped running. */
function mergeMatches(existing, fresh, shows) {
  const current = new Set(shows.filter(isCurrent).map((s) => s.id));
  return Object.fromEntries(Object.entries({ ...existing, ...fresh })
    .filter(([id]) => current.has(id)).sort(([a], [b]) => (a < b ? -1 : 1)));
}

const CHECK_SYSTEM = `You check show recommendations for theatergoers. Each row says: someone who loved B is being told to see A, because of the claim, which must be true of both. Mark a row bad if ANY of these holds: the claim is false, a stretch, or not supported by what is known of A or of B; it makes light of a grave subject (genocide, AIDS, abuse, racism) or pins one on a show that is not about it, satire included; it is so general that it fits most shows (large scale, dramatic, ensemble, "drives the show"); or it is only a plot coincidence between very different nights out, so a fan of B would be surprised or upset by A (a bleak play about crime for a fan of a sweeping musical, a raunchy club show for a fan of a family musical). When you do not know a show well, trust its synopsis if one is given. When in doubt, mark it bad. For every row that is not bad, also give the claim again the way a friend who loves theater would say it, to follow "Both:": a short noun phrase of 3 to 7 everyday words, no verb needed, true of both, nothing added, no colon, no final period. Good: "chaotic slapstick where everything goes wrong", "campy spoofs of a big romance", "pop songs you already know", "a Greek myth in modern songs". Bad: "absurd comedy drives the performance", "history is reshaped through comic performance", "musical horror with deadly premises". Never use: theatrical, theatricality, stylized, premise, stakes, themes, storytelling, performance, reinvention, protagonist, mythic, driven, driving, centered, inflected. JSON: {"bad":[row numbers],"say":{"row number":"the claim again"}}`;

/** Every match of a batch as numbered rows, for a second look by the model. */
function buildCheck(found, synopses = {}) {
  const rows = Object.entries(found).flatMap(([id, e]) => e.m.map((x) => ({ id, t: x.t, line: `A: ${e.t} | B: ${x.t} | claim: ${x.why}` })));
  const facts = Object.entries(found).map(([id, e]) => `${e.t}: ${String(synopses[id] || '').slice(0, 300)}`);
  return { rows, messages: [{ role: 'system', content: CHECK_SYSTEM }, { role: 'user', content: `SYNOPSES\n${facts.join('\n')}\n\nROWS\n${rows.map((r, i) => `${i + 1}. ${r.line}`).join('\n')}` }] };
}

/** Review-speak nobody says to a friend (BRO-10298); the second look is asked to avoid it and its wording is not used if it does not. */
const STIFF = /\b(theatrical\w*|styliz\w*|premises?|stakes|themes|storytelling|performances?|reinvention|protagonists?|mythic|driven|driving|cent(?:er|r)ed|inflected)\b/i;

const plainWhy = (said, first) => (said && (!STIFF.test(said) || STIFF.test(first)) ? said : first);

/** The batch without the claims the second look turned down, the rest in its plainer words. Throws on an answer it cannot read, so nothing goes in unchecked. */
function dropBad(found, rows, content) {
  const { bad, say } = JSON.parse(content);
  if (!Array.isArray(bad)) throw new Error('no "bad" list in the check');
  const out = new Set(bad.map((n) => rows[Number(n) - 1]).filter(Boolean).map((r) => `${r.id}|${r.t}`));
  const plainer = new Map(rows.map((r, i) => [`${r.id}|${r.t}`, cleanWhy(say?.[i + 1])]));
  return Object.fromEntries(Object.entries(found).map(([id, e]) => [id, {
    ...e, m: e.m.filter((x) => !out.has(`${id}|${x.t}`)).map((x) => ({ ...x, why: plainWhy(plainer.get(`${id}|${x.t}`), x.why) })),
  }]));
}

module.exports = { STIFF, ANCHOR_COUNT, NY, LONDON, titleKey, buzzVolume, chooseAnchors, isCurrent, showsToMatch, buildMessages, cleanWhy, parseMatches, buildCheck, dropBad, mergeMatches };
