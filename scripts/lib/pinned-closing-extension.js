'use strict';
/**
 * pinned-closing-extension.js (BRO-9936)
 *
 * A closing date set by hand is pinned (humanCorrectedClosingDate), and one that came from an
 * announced final performance is never overwritten by the daily audit (closing-audit-triage.js).
 * Both rules are right about noise and wrong about a later extension: Galileo was stored as
 * closing January 10, extended to January 24 six days later, and nothing could move the date.
 *
 * What moves such a date, and only LATER: two different publishers whose HEADLINE says this
 * show (not a performer) extended, both published after the stored date was last checked,
 * naming the same new end date, one of them naming our theatre, with no newer story giving another date. Ticket calendars
 * never count: they keep the cancelled weeks for a while after an early close is announced.
 * The pin stays on, at the new date.
 *
 * Deterministic on purpose (no LLM), so the rule is replayed on real articles in
 * tests/unit/pinned-closing-extension.test.mjs.
 */
const { isAnnouncedClose, isCastRunQuote, publisherOf, storedCloseAsOf } = require('./closing-audit-triage');
const { isCredibleUrl, publishedDateOf, CREDIBLE_HOSTS, WEST_END_CREDIBLE_HOSTS } = require('./closing-date-discovery');
const { extendPinnedClosingDate } = require('./closing-date-guard');

const HOSTS = [...new Set([...CREDIBLE_HOSTS, ...WEST_END_CREDIBLE_HOSTS, 'people.com', 'nytimes.com', 'hollywoodreporter.com', 'ticketnews.com', 'londonboxoffice.co.uk', 'westendtheatre.com', 'broadwaydirect.com', 'shubert.nyc', 'omdkc.com'])];
const NEW_YORK_SITES = ['playbill.com', 'broadwayworld.com', 'theatermania.com', 'broadwaynews.com', 'broadway.com', 'newyorktheatreguide.com', 'deadline.com'];
const LONDON_SITES = ['whatsonstage.com', 'londontheatre.co.uk', 'thestage.co.uk', 'broadwayworld.com', 'theatreweekly.com', 'londonboxoffice.co.uk', 'westendtheatre.com'];
const LONDON = new Set(['west-end', 'off-west-end']);
const MARKETS = new Set(['broadway', 'off-broadway', ...LONDON]);
const RUNNING = new Set(['open', 'previews', 'upcoming']);
const MAX_EXTENSION_DAYS = 370; // Operation Mincemeat's 13th extension added 196 days
const MIN_PUBLISHERS = 2;
const LOOKBACK_DAYS = 30;
const MAX_PAGES = 5;
const MAX_SHOWS = 25;
// One search plus one page fetch, worst case: do not start a show with less left.
const MIN_REMAINING_MS = 90000;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)';
const LEAD = '\\b(?:through(?: to)?|thru|until|till|to|final performance (?:will be )?on|closing date (?:of|is)|clos(?:e|es|ing)(?: on)?)\\s+(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?(?:the )?';
const END_RE = new RegExp(`${LEAD}(?:${MON}\\s+${DAY}|${DAY}\\s+(?:of )?${MON})(?:,?\\s+(20\\d\\d))?`, 'gi');
const EXTENDS = /\bextend(?:s|ed|ing)?\b|\bextensions?\b/i;
const ENDS = /\bclos(?:e|es|ing)\b|\bend(?:s|ing)?\b|\bfinal\b/i;
const CAST_SENTENCE = /\b(?:role|engagement|join(?:s|ing)?|steps? in|guest|as (?:previously )?[A-Z][a-z]+ [A-Z][a-z]+ and)\b/;

const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const fold = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function decode(s) {
  return String(s || '').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;|&lsquo;|&#821[67];/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;|&#822[01];/g, '"').replace(/&#?\w+;/g, ' ').replace(/\s+/g, ' ').trim();
}

function headlineOf(html) {
  const h = String(html || '');
  const og = /<meta\b[^>]*property=["']og:title["'][^>]*>/i.exec(h);
  const content = og && (/content="([^"]*)"/i.exec(og[0]) || /content='([^']*)'/i.exec(og[0]));
  const t = /<title[^>]*>([^<]*)<\/title>/i.exec(h);
  return decode((content && content[1]) || (t && t[1]) || '');
}

function textOf(html) {
  return decode(String(html || '').replace(/<(script|style|nav|footer|aside)\b[^]*?<\/\1>/gi, ' ')
    .replace(/<\/(?:p|h\d|li|div|td)>|<br\s*\/?>/gi, ' . ').replace(/<[^>]+>/g, ' '));
}

/** Does the headline say the SHOW is `verb`ing? "Bowen Yang Extends Broadway Run in Oh, Mary!" does not. */
function headlineIsAboutRun(headline, title, verb) {
  const h = fold(headline).replace(/\bbroadway s\b/g, 'broadway');
  const t = fold(title);
  if (!t || !verb.test(headline)) return false;
  const at = ` ${h} `.indexOf(` ${t} `);
  if (at < 0) return false;
  const before = h.slice(0, at).trim();
  const after = h.slice(at + t.length).trim();
  if (/\b(?:in|of|from|with|as)$/.test(before)) return false;
  return !/^(?:s )?(?:star|stars|cast|actor|actress|lead|leads|cast member|tour|national tour|album|film|movie)\b/.test(after);
}

/** Run-end dates later than `after` that the article's own sentences give, cast stints and other cities left out. */
function laterRunEnds(text, { after, publishedAt, london }) {
  const elsewhere = london ? /\bbroadway\b|\bnew york\b|\btour\b/i : /\bwest end\b|\blondon\b|\btour\b/i;
  const out = new Set();
  // "Jan. 24" must not end a sentence.
  const flat = text.replace(new RegExp(`\\b(${MONTHS.join('|')}|sept)\\.`, 'gi'), '$1');
  for (const sentence of flat.split(/[.!?](?:["')\u201d\u2019]*)\s+/)) {
    if (isCastRunQuote(sentence) || CAST_SENTENCE.test(sentence) || elsewhere.test(sentence)) continue;
    for (const m of sentence.matchAll(END_RE)) {
      const mon = MONTHS.indexOf((m[1] || m[4]).slice(0, 3).toLowerCase()) + 1;
      const md = `${String(mon).padStart(2, '0')}-${String(m[2] || m[3]).padStart(2, '0')}`;
      let year = Number(m[5]) || null;
      if (!year) {
        const y = Number(publishedAt.slice(0, 4));
        year = `${y}-${md}` >= publishedAt ? y : y + 1;
        // "closing December 15" in a December 22 story is last week, not next year.
        if (`${year}-${md}` > addDays(publishedAt, 270)) continue;
      }
      const date = `${year}-${md}`;
      const t = new Date(`${date}T00:00:00Z`);
      if (Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== date) continue;
      if (date > after && date <= addDays(after, MAX_EXTENSION_DAYS)) out.add(date);
    }
  }
  return [...out];
}

/** Does the article name our theatre? */
function namesVenue(text, venue) {
  const words = fold(venue).split(' ').filter(w => !/^(?:the|theatre|theater|playhouse|at|of|and|company|stage)$/.test(w));
  // "John Golden Theatre" is "the Golden Theatre" in print, so the last distinctive word is enough.
  return words.length > 0 && new RegExp(`\\b${reEsc(words[words.length - 1])}\\b`).test(fold(text));
}

/**
 * Pure decision.
 * @param {object} show    shows.json entry
 * @param {{url: string, html: string}[]} pages
 * @param {{todayStr: string, hiddenRows?: {title: string, snippet: string, displayed_link: string}[]}} opts
 *   hiddenRows: search results whose link Google hid. Title and snippet can second a story we
 *   read in full (the search is limited to days after the stored date), never stand on their own.
 * @returns {{apply: boolean, reason: string, date?: string, announcedAt?: string, sources?: string[]}}
 */
function decidePinnedExtension(show, pages, { todayStr, hiddenRows = [] }) {
  const no = reason => ({ apply: false, reason });
  const stored = String(show.closingDate || '').slice(0, 10);
  const asOf = storedCloseAsOf({ updatedAt: show.closingDateUpdatedAt, source: show.closingDateSource, todayStr });
  if (!stored) return no('no-stored-close');
  if (!asOf) return no('stored-close-never-dated');
  const london = LONDON.has(show.category);
  const extensions = [];
  const endings = [];
  for (const p of pages || []) {
    const publishedAt = publishedDateOf(p.html);
    if (!publishedAt || publishedAt <= asOf || publishedAt > todayStr || !isCredibleUrl(p.url, HOSTS)) continue;
    const headline = headlineOf(p.html);
    const title = show.title || show.name;
    const isExt = headlineIsAboutRun(headline, title, EXTENDS);
    if (!isExt && !headlineIsAboutRun(headline, title, ENDS)) continue;
    const text = textOf(p.html);
    const dates = laterRunEnds(text, { after: stored, publishedAt, london });
    (isExt ? extensions : endings).push({ url: p.url, publisher: publisherOf(p.url), publishedAt, dates, venue: namesVenue(text, show.venue) });
  }
  const seconds = extensions.length ? hiddenRows.map(r => {
    const url = String(r.displayed_link || '').split(/[\s\u203a]/)[0];
    if (!isCredibleUrl(url, HOSTS) || !headlineIsAboutRun(decode(r.title), show.title || show.name, new RegExp(`${EXTENDS.source}|${ENDS.source}`, 'i'))) return null;
    return { url, publisher: publisherOf(url), dates: laterRunEnds(decode(r.snippet), { after: stored, publishedAt: asOf, london }) };
  }).filter(Boolean) : [];
  const votes = new Map();
  // "Sets closing date: June 13" seconds a story that calls it an extension; alone it proves nothing.
  const called = new Set(extensions.flatMap(e => e.dates));
  for (const e of [...extensions, ...endings]) for (const d of e.dates.filter(x => called.has(x))) votes.set(d, [...(votes.get(d) || []), e]);
  // One of them has to name our theatre: the same title can be running somewhere else.
  const publishers = (date, es) => new Set([...es, ...seconds.filter(x => x.dates.includes(date))].map(e => e.publisher));
  const agreed = [...votes].filter(([d, es]) => publishers(d, es).size >= MIN_PUBLISHERS && es.some(e => e.venue));
  if (!agreed.length) return no(extensions.length ? 'not-two-publishers-on-one-date' : 'no-newer-extension-story');
  if (agreed.length > 1) return no('stories-give-several-dates');
  const [date, sources] = agreed[0];
  const announcedAt = sources.map(s => s.publishedAt).sort()[0];
  if (date < todayStr) return no('date-in-past');
  // An early close announced since, or a further extension only one outlet has: the picture has moved on.
  const newest = sources.map(s => s.publishedAt).sort().pop();
  if ([...endings, ...extensions].some(e => e.publishedAt > newest && !e.dates.includes(date))) return no('newer-story-gives-another-date');
  const seconded = seconds.filter(x => x.dates.includes(date) && !sources.some(e => e.publisher === x.publisher)).map(x => x.url);
  return { apply: true, reason: 'two-publishers-announce-extension', date, announcedAt, sources: [...sources.map(s => s.url), ...new Set(seconded)] };
}

/** Shows whose date the ordinary writers may not move. */
function needsExtensionCheck(show, todayStr) {
  if (!show || !RUNNING.has(show.status) || !MARKETS.has(show.category)) return false;
  if (!show.closingDate || show.closingDate < todayStr) return false;
  return show.humanCorrectedClosingDate === true || isAnnouncedClose(show.closingDateSource);
}

/**
 * Search the press for each such show and move the dates that are confirmed. Mutates `shows` unless dryRun.
 * `deps` = { serpQuery, fetchPage } (injected in tests).
 */
async function settlePinnedExtensions(shows, { todayStr, dryRun = false, budget = null, log = console.log, deps = {} } = {}) {
  const serpQuery = deps.serpQuery || require('./url-discovery').serpQuery;
  const fetchPage = deps.fetchPage || require('./scraper').fetchPage;
  const due = shows.filter(s => needsExtensionCheck(s, todayStr)).sort((a, b) => a.closingDate.localeCompare(b.closingDate));
  const report = { checked: 0, moved: [], unchanged: [], failed: [], deferred: Math.max(0, due.length - MAX_SHOWS) };
  const queue = due.slice(0, MAX_SHOWS);
  for (let i = 0; i < queue.length; i++) {
    const show = queue[i];
    if (budget && !budget.canStartItem(MIN_REMAINING_MS)) { report.deferred += queue.length - i; break; }
    const title = show.title || show.name;
    const asOf = storedCloseAsOf({ updatedAt: show.closingDateUpdatedAt, source: show.closingDateSource, todayStr });
    if (!asOf) { report.failed.push({ id: show.id, reason: 'stored-close-never-dated' }); continue; }
    const from = [asOf, addDays(todayStr, -LOOKBACK_DAYS)].sort().pop();
    const place = LONDON.has(show.category) ? 'London' : show.category === 'broadway' ? 'Broadway' : 'Off-Broadway';
    const dateRange = { dateMin: new Date(`${addDays(from, 1)}T00:00:00Z`), dateMax: new Date(`${addDays(todayStr, 1)}T00:00:00Z`) };
    const sites = (LONDON.has(show.category) ? LONDON_SITES : NEW_YORK_SITES).map(h => `site:${h}`).join(' OR ');
    // Neither wording finds every story: trade sites first, then the open web unless that settled it.
    const queries = [`"${title}" (extends OR extension OR extended) (${sites})`, `"${title}" ${place} extension`];
    const pages = [];
    const urls = [];
    const hiddenRows = [];
    let answered = false;
    let d = null;
    for (const query of queries) {
      let results = null;
      try {
        // resolveOpaque + hiddenRows: Google hides most links from this provider, and those were most of Galileo's stories.
        results = await serpQuery(query, { nbResults: 12, resolveOpaque: true, hiddenRows, log, dateRange });
      } catch (e) {
        log(`  [pinned-extension] ${show.id}: search failed: ${e.message.slice(0, 100)}`);
      }
      if (!results) break;
      answered = true;
      const fresh = [...new Set(results.filter(r => isCredibleUrl(r.url, HOSTS) && !urls.includes(r.url)
        && (EXTENDS.test(`${r.title} ${r.url}`) || ENDS.test(`${r.title} ${r.url}`))).map(r => r.url))].slice(0, MAX_PAGES);
      for (const url of fresh) {
        if (budget && !budget.canStartItem(MIN_REMAINING_MS / 2)) break;
        urls.push(url);
        try {
          const page = await fetchPage(url, { source: 'pinned-closing-extension' });
          if (page && page.content) pages.push({ url, html: page.content });
        } catch (e) {
          log(`  [pinned-extension] ${show.id}: ${url} failed: ${e.message.slice(0, 80)}`);
        }
      }
      d = decidePinnedExtension(show, pages, { todayStr, hiddenRows });
      if (d.apply) break;
    }
    if (!answered) { report.failed.push({ id: show.id, reason: 'search did not answer' }); continue; }
    report.checked++;
    if (!d.apply) { report.unchanged.push({ id: show.id, stored: show.closingDate, reason: d.reason, pages: urls }); continue; }
    const row = { id: show.id, from: show.closingDate, to: d.date, sources: d.sources };
    if (!dryRun) extendPinnedClosingDate(show, d.date, `extension announced ${d.announcedAt} (${d.sources.slice(0, 3).join(' ; ')})`, { todayStr, announcedAt: d.announcedAt, log });
    report.moved.push(row);
  }
  return report;
}

module.exports = { decidePinnedExtension, settlePinnedExtensions, needsExtensionCheck, headlineIsAboutRun, laterRunEnds, headlineOf, textOf };
