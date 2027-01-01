'use strict';
/**
 * The show a Guardian theatre review is about, when its headline is a sentence (BRO-10515).
 *
 * Until autumn 2026 every headline read "<Title> review – ...". Then the Guardian moved to sentences ("Green Wing's
 * Michelle Gomez dazzles in A Little Night Music, Sondheim's waltz of sex and power") and the reader understood 2 of
 * the 20 items in its feed. Two things stayed fixed: the standfirst opens with the theatre in bold, which a feature or
 * a round-up never does, and the headline or standfirst spells the title out.
 *
 * The title is the capitalised phrase that the article's address also spells, at the place the address starts after
 * any person or company the Guardian tagged. The name always comes from the text; the address says which words, and
 * completes them with a leading The/A or a closing "the Musical" that the sentence left out.
 * Null when two phrases are equally likely: a wrong title would put up a page for a show that does not exist.
 */
const { foldDiacritics } = require('./title-match');

const unescape = (s) => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const plain = (html) => unescape(unescape(html)).replace(/<a\b[\s\S]*$/i, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const words = (s) => foldDiacritics(String(s || '')).toLowerCase().replace(/['‘’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);

/** "Royal Exchange theatre, Manchester" from the item's description, or null for a feature, interview or round-up. */
function venueLead(description) {
  const m = unescape(unescape(description)).match(/^\s*(?:<p>\s*)?<strong>([\s\S]*?)<\/strong>/i);
  const lead = m ? plain(m[1]) : '';
  return lead && lead.length <= 90 && !/[?!]$/.test(lead) ? lead : null;
}

const SMALL = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'is', 'of', 'on', 'or', 'the', 'to', 'with', 'v', 'vs']);
const clip = (w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}!?]+$/gu, '');
const capital = (w) => /^[\p{Lu}\p{N}]/u.test(clip(w));
// "Cinderella’s" in a sentence is Cinderella; "The King’s Ransom" keeps its own.
const unpossess = (w) => w.replace(/(?:['’]s|(?<=s)['’])$/i, '');

/** Every capitalised run of words in `text` the address spells in order: { title, at, len }. */
function phrasesIn(text, slug) {
  const out = [];
  const toks = text.split(/\s+/);
  for (let i = 0; i < toks.length; i++) {
    if (!capital(toks[i])) continue;
    for (let j = i; j < Math.min(toks.length, i + 12); j++) {
      // A phrase does not run over a sentence or clause end.
      if (j > i && /[.;:!?)]$|[,–—]$/.test(toks[j - 1]) && !/^(?:mr|mrs|dr|st)\.$/i.test(toks[j - 1])) break;
      if (!capital(toks[j])) continue;
      const run = toks.slice(i, j + 1).map(clip);
      for (const last of new Set([run[run.length - 1], unpossess(run[run.length - 1])])) {
        const said = [...run.slice(0, -1), last].filter(Boolean);
        const key = words(said.join(' '));
        if (!key.length || (key.length === 1 && SMALL.has(key[0]))) continue;
        for (const k of new Set([key, key.filter((w) => w !== 'and')])) {
          const at = k.length ? slug.findIndex((_, n) => k.every((w, x) => slug[n + x] === w)) : -1;
          if (at >= 0) { out.push({ title: said.join(' '), at, len: k.length }); break; }
        }
      }
    }
  }
  return out;
}

// Words the Guardian puts between a title and the theatre that are no part of a longer name.
const AFTER_TITLE = new Set(['the', 'a', 'new', 'musical', 'play', 'drama', 'comedy', 'cabaret', 'panto', 'pantomime', 'show', 'revival', 'one', 'part', 'production']);

/** { title, alsoAs } for a sentence headline, or null. alsoAs puts the tagged person or company in front. `slug` is the address's last part, `tags` the item's keyword names. */
function titleFromSentence({ headline, description, slug, tags = [] }) {
  const lead = venueLead(description);
  if (!lead) return null;
  let s = words(String(slug || '').replace(/-/g, ' '));
  const rev = s.indexOf('review');
  if (rev === 0) return null;
  if (rev > 0) s = s.slice(0, rev);
  const spelt = (ws) => (ws.length ? s.findIndex((_, n) => ws.every((w, x) => s[n + x] === w)) : -1);
  // The theatre's own words end the address: cut from where they begin.
  const house = words(lead.split(',')[0]).filter((w) => w !== 'the');
  // Any two of them in a row will do: "Sam Wanamaker Playhouse" is "wanamaker-playhouse" in an address.
  const pairs = house.length > 1 ? house.slice(1).map((w, n) => [house[n], w]) : [house];
  const cut = Math.min(...pairs.map(spelt).filter((at) => at > 0));
  if (Number.isFinite(cut)) s = s.slice(0, cut);
  const text = `${plain(headline)} . ${plain(description).slice(lead.length)}`;
  const named = tags.map(words).filter((t) => t.length >= 2);
  const isTag = (p) => named.some((t) => t.join(' ') === words(p.title).join(' '));
  let start = 0;
  for (let moved = true; moved;) {
    moved = false;
    for (const t of named) if (start + t.length < s.length && t.every((w, x) => s[start + x] === w)) { start += t.length; moved = true; }
  }
  const all = phrasesIn(text, s);
  const fits = (from) => all.filter((p) => p.at === from || (p.at === from + 1 && /^(?:the|a|an)$/.test(s[from])));
  let found = fits(start).filter((p) => !isTag(p));
  // A tag can be the show itself (Hamilton, Romeo and Juliet), so nothing left after the tags means start again with them.
  if (!found.length && start) { start = 0; found = fits(0); }
  if (!found.length) return null;
  const best = found.reduce((a, b) => (b.len + b.at > a.len + a.at ? b : a));
  const rest = all.filter((p) => p.at >= best.at + best.len && !isTag(p));
  // "thick-tight-cabaret-camp-as-christmas": a longer name follows, so the first may be the company.
  if (rest.some((p) => p.len > best.len)) return null;
  // "Dr Seuss's" is half a name, and words left between the title and the theatre ("dylan-moran-looking-for-trouble")
  // mean the phrase was a person or a company, not the show.
  if (/['’]s$/i.test(best.title)) return null;
  let after = s.slice(best.at + best.len);
  for (const t of named) { const at = after.findIndex((_, n) => t.every((w, x) => after[n + x] === w)); if (at >= 0) after = [...after.slice(0, at), ...after.slice(at + t.length)]; }
  if (after.some((w) => !AFTER_TITLE.has(w))) return null;
  let title = best.title;
  if (best.at === start + 1) title = `${s[best.at - 1].replace(/^./, (c) => c.toUpperCase())} ${title}`;
  const tail = s.slice(best.at + best.len, best.at + best.len + 2).join(' ');
  if (tail === 'the musical' && !/musical$/i.test(title)) title = `${title} the Musical`;
  // "taylor-mac-holiday-sauce": the catalogue may hold it as "Taylor Mac: Holiday Sauce", so the name travels along.
  const by = start ? s.slice(0, start).join(' ') : null;
  return { title, alsoAs: by ? `${by}: ${title}` : null };
}

module.exports = { venueLead, titleFromSentence };
