'use strict';
/**
 * synopsis-identity.js (BRO-10303): does the description on a show's page describe THIS show? Pure rules for
 * settle-synopsis-identity.js.
 *
 * Why: the wrong-show gate (synopsis-production-match.js) runs only in the Wikipedia and Claude writers. Show Score,
 * TodayTix listings, discovery and hand-written plans saved text with no such check, and nothing ever re-read the
 * ~2,200 texts saved before sources were recorded. Masquerade (the immersive Phantom of the Opera) carried the plot of
 * Lermontov's play for 15 months. So the check now follows the text, not the writer: every stored text is read once,
 * and again whenever the text, title or venue changes.
 */
const crypto = require('crypto');
const { getCategoriesForRole } = require('./creative-roles');

const VERDICTS = ['ok', 'other', 'nostory', 'people', 'unsure'];
const MIN_SYNOPSIS = 20;
const RETRY_DOUBT_MS = 30 * 86400_000;

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const textHash = (text) => crypto.createHash('sha1').update(norm(text).toLowerCase()).digest('hex').slice(0, 12);
/** What a check was made on: a new text, title or venue makes it due again. */
const checkKey = (show) => textHash(`${norm(show.title)}|${norm(show.venue)}|${norm(show.synopsis)}`);

/** Due when never read since it changed, and again a month after the lookups could not agree on it. */
function isIdentityCandidate(show, now = Date.now()) {
  if (!show || norm(show.synopsis).length < MIN_SYNOPSIS) return false;
  const c = show.synopsisCheck;
  return !c || c.key !== checkKey(show) || (!!c.doubt && now - Date.parse(c.at) > RETRY_DOUBT_MS);
}

// A run of over 9 months has usually changed its company; without this line the lookups call Wicked's cast wrong.
const LONG_RUN_MS = 270 * 864e5;
const isLongRun = (show, now = Date.now()) => {
  const opened = Date.parse(show.openingDate || show.previewsStartDate || '');
  return (Date.parse(show.status === 'closed' ? show.closingDate || '' : '') || now) - opened > LONG_RUN_MS;
};

/** What we hold about the production, one line. */
function describeShow(show, { castMax = 6, teamMax = 6 } = {}) {
  const people = (list, max) => (Array.isArray(list) ? list : []).slice(0, max)
    .map((p) => (p && p.name ? `${p.name}${p.role ? ` (${norm(p.role)})` : ''}` : '')).filter(Boolean).join(', ');
  const cast = people(show.cast, castMax);
  const team = people(show.creativeTeam, teamMax);
  const date = String(show.openingDate || show.previewsStartDate || '').slice(0, 7) || 'date unknown';
  return `"${norm(show.title)}", ${show.type || 'show'}, ${norm(show.venue) || 'venue unknown'} (${show.category || '?'}), ${date}`
    + `${team ? `. Made by: ${team}` : ''}${cast ? `. ${isLongRun(show) ? 'Latest cast of this long run (replacements, not the opening company)' : 'Cast'}: ${cast}` : ''}`;
}

// "people" exists because our cast and credits can be the wrong half: The Infinite Wrench (a sketch show) held the cast
// of Masquerade, and a check without this answer replaced its correct description with the Phantom's story.
const RULES = `- "ok": it describes this show. A revival or tour of a known work is that work, so the work's story is ok. Short, plain, promotional, or a work's basic facts (what it is, who wrote it, what it is based on) is ok.
- "people": the description fits the title and venue, but the cast or credits in our record belong to another show or production. A later company, a replacement actor or a later resident director of the SAME run is right, not "people": we list who is on stage now, not who opened it.
- "other": it describes a different work that shares or resembles the title (another play, a film, a book with another plot), a plot this show does not have, or another production of it: another theatre or company, or stars, a director or a writer this production did not have.
- "nostory": it is not a description of this show at all: ticket offers, website or listing text, bare praise, the publishing history of a source book, or only the stars, dates and awards of an earlier production.
- "unsure": it cannot be told.
Title, venue and date identify the production; the people in our record may be wrong. Judge the words of the description only: if they fit and just the people listed in our record are off, the answer is "people", never "other".`;

/** One prompt for a batch of shows. */
function buildScreenPrompt(shows) {
  return `Each item is one theatre production and the description our website prints for it. Many shows share a title. Decide whether the description belongs to that production.\n${RULES}\n`
    + shows.map((s, i) => `${i}. SHOW: ${describeShow(s)}\n   DESCRIPTION: ${norm(s.synopsis).slice(0, 700)}`).join('\n')
    + '\nReply ONLY with JSON listing every item: {"0":"ok","1":"other",...}';
}

function buildWebPrompt(show) {
  return `Production: ${describeShow(show)}.\nOur website describes it as:\n"${norm(show.synopsis).slice(0, 900)}"\n\n`
    + `Find this production (the theatre's page, the producers, reviews of it) and decide whether that description belongs to it.\n${RULES}\n`
    + 'If it is "other" or "nostory" and your sources tell what this production is about, write a replacement of one or two plain sentences (40 to 400 characters) '
    + 'in your own words, present tense, saying only what the sources say: no praise, no quotes, no dates, no prices, no links. Otherwise replacement is null.\n'
    + 'Reply ONLY with JSON {"verdict":"...","why":"one short sentence","replacement":"..." or null,"source":"url"}';
}

const jsonIn = (text) => { const m = /\{[\s\S]*\}/.exec(String(text || '')); try { return m ? JSON.parse(m[0]) : null; } catch { return null; } };

/** Batch reply -> { index: verdict } with unknown verdicts dropped, or null. */
function parseScreenReply(text) {
  const j = jsonIn(text);
  if (!j || typeof j !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(j)) if (VERDICTS.includes(v)) out[k] = v;
  return Object.keys(out).length ? out : null;
}

/** The first real page address in a reply; Gemini's own redirect links expire, so they are no source. */
function firstPage(s) {
  const urls = String(s || '').match(/https?:\/\/[^\s;,"'<>]+/g) || [];
  return urls.find((u) => u.length <= 300 && !/vertexaisearch|grounding-api-redirect/.test(u)) || null;
}

function parseWebReply(text) {
  const j = jsonIn(text);
  if (!j || !VERDICTS.includes(j.verdict)) return null;
  const str = (v, n) => (typeof v === 'string' && v.trim() ? norm(v).slice(0, n) : null);
  return { verdict: j.verdict, why: str(j.why, 240), replacement: str(j.replacement, 700), source: firstPage(j.source) };
}

const isBad = (v) => v === 'other' || v === 'nostory';

/** How much a verdict claims: a fault in the text, then in our people, then nothing. */
const severity = (v) => (isBad(v) ? 2 : v === 'people' ? 1 : 0);

/** Does any reader doubt this text? One doubt is enough to look it up; only the lookups decide. */
const isSuspect = (verdicts) => verdicts.some((v) => v && v !== 'ok');

/**
 * Two separate web lookups decide. The text changes when one calls it bad and the other, or a model that read the text
 * first (`said`), does too; they need not name the same fault. A lookup alone never changes a text.
 * @returns {'stands'|'bad'|'people'|'split'}
 */
function settle(a, b, said = []) {
  if (!a || !b) return 'split';
  const pair = [a.verdict, b.verdict];
  if (pair.some(isBad) && !pair.includes('people') && said.some(isBad)) return 'bad';
  if (a.verdict === 'unsure' || b.verdict === 'unsure') return 'split';
  if (isBad(a.verdict) && isBad(b.verdict)) return 'bad';
  if (a.verdict === 'people' && b.verdict === 'people') return 'people';
  if (a.verdict === 'ok' && b.verdict === 'ok') return 'stands';
  return 'split';
}

/** Second round for a split: the reader who saw no fault is shown what the other one found and checks that claim. */
function buildRecheckPrompt(show, claim) {
  return `${buildWebPrompt(show)}\n\nAnother researcher answered "${claim.verdict}": ${claim.why || 'no reason given'}${claim.source ? ` (${claim.source})` : ''}\n`
    + 'Check that claim against the sources. Agree only if it is true; if it is wrong, keep your own answer.';
}

/** Who made this production? Asked when a lookup says our people belong to another show. */
function buildPeoplePrompt(show) {
  return `Production: ${describeShow({ ...show, cast: [], creativeTeam: [] })}. Description: ${norm(show.synopsis).slice(0, 300)}\n`
    + "Search the web for THIS production (the theatre's page, a press release, reviews; not another show or production with this title). "
    + 'List who wrote, composed, choreographed and directed it. Only names your sources state for this production; an empty list if you cannot find them.\n'
    + `Reply ONLY with JSON {"team":[{"name":"","role":"${TEAM_ROLES.join('|')}"}],"source":"url"}`;
}

const TEAM_ROLES = ['Playwright', 'Book', 'Music', 'Lyrics', 'Director', 'Choreographer', 'Creator'];
const personKey = (name) => norm(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z ]/g, '').split(' ').filter((w) => w.length > 1).join(' ');

function parsePeopleReply(text) {
  const j = jsonIn(text);
  if (!j || !Array.isArray(j.team)) return null;
  const team = j.team.filter((m) => m && typeof m.name === 'string' && personKey(m.name) && TEAM_ROLES.includes(m.role)).map((m) => ({ name: norm(m.name), role: m.role }));
  return { team, source: firstPage(j.source) };
}

/**
 * When ours hold an unsourced person neither lookup found: that person goes, and the credits both lookups name in the
 * same job come in (if they agree on none, ours still goes). Ours that carry a source, or that either lookup confirms, stay. Otherwise null: nothing changes.
 */
function agreedTeam(ours, a, b) {
  if (!a || !b) return null;
  const writes = (role) => (/^(playwright|book( writer)?|creator|author|writer|librettist)$/i.test(role) ? 'writer' : role);
  const inB = new Set(b.team.map((m) => `${personKey(m.name)}|${writes(m.role)}`));
  const agreed = a.team.filter((m) => inB.has(`${personKey(m.name)}|${writes(m.role)}`));
  if (!a.team.length || !b.team.length) return null;
  const found = [...a.team, ...b.team].map((m) => personKey(m.name));
  const isCore = (m) => getCategoriesForRole(m.role || '').length > 0 || /^choreographer$/i.test(m.role || '');
  const isStranger = (m) => m.name && !m._source && isCore(m) && !found.some((f) => personKey(m.name).includes(f));
  const held = (ours || []).filter(Boolean);
  if (!held.some(isStranger)) return null;
  const kept = held.filter((m) => !isStranger(m));
  if (!agreed.length) return kept; // both lookups found makers, neither found ours: ours still go
  const isHeld = (m) => kept.some((k) => (isCore(k) || writes(k.role) === 'writer') && personKey(k.name).includes(personKey(m.name)) && (writes(k.role) === writes(m.role)
    || getCategoriesForRole(m.role).some((c) => getCategoriesForRole(k.role).includes(c))));
  const source = a.source || b.source;
  return source ? kept.concat(agreed.filter((m) => !isHeld(m)).map((m) => ({ ...m, _source: `${source.replace(/^https?:\/\/(www\.)?/, '')} (BRO-10303)` }))) : null;
}

// Text nobody sourced: a model wrote the plot from the title alone. Two models reading it see a plausible plot (Silver
// Manhattan, a rock memoir, had a 1920s stockbroker), so these are looked up on the web even when both say "ok".
const UNSOURCED_FROM = '2023-01-01';
// Credits had the same fault until May 2026 (Rafael Bonachela for 360 Allstars), and only Broadway's can be checked on IBDB.
const isUnsourced = (show) => {
  const recent = String(show.openingDate || show.previewsStartDate || '9') >= UNSOURCED_FROM;
  if (recent && (!show.synopsisSource || show.synopsisSource === 'llm')) return true;
  return show.category !== 'broadway' && (show.creativeTeam || []).some((m) => m && m.name && !m._source);
};

module.exports = { VERDICTS, textHash, checkKey, isIdentityCandidate, isUnsourced, describeShow, buildScreenPrompt, buildWebPrompt, buildRecheckPrompt, buildPeoplePrompt, parsePeopleReply, agreedTeam, parseScreenReply, parseWebReply, isBad, severity, isSuspect, settle };
