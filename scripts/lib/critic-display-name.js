'use strict';

/**
 * critic-display-name.js — the ONE place a stored criticName becomes the
 * critic string the site (and the mobile JSON) shows. Audit S7-T1 (BRO-4204).
 *
 * WHY: 11% of 2026 reviews carried critic "Unknown", and placeholders such as
 * "The Stage", "All That Dazzles", "Archive", "The Reviews Hub - London",
 * "Conde Nast", "Written by", "Reviewed by" were emitted as critics — each
 * one got a critic page. Only the exact string "Unknown" was filtered at
 * emission; placeholder detection lived in placeholder-byline.js but was
 * never wired into the build; and four separate typo maps
 * (review-normalization CRITIC_ALIASES, data/auto-critic-aliases.json,
 * critic-canonicalization.js, src/lib/data-reviews.ts CRITIC_NAME_FIXES)
 * disagreed. This helper reads all of them through one function and owns no
 * map of its own except the merged placeholder list below.
 *
 *   displayCriticName(raw, outlet, registryEntry) → string | null
 *
 * Rule order:
 *   1. canonicalizeCritic(outletId, raw) — the outlet-scoped mis-attribution
 *      map (critic-canonicalization.js); outletId comes from registryEntry.id
 *      or normalizeOutlet(outlet).
 *   2. alias table — scripts/lib/critic-name-fixes.json (the 37 display-case
 *      pairs that used to live in src/lib/data-reviews.ts; the TS side now
 *      imports the same JSON) → CRITIC_ALIASES with data/auto-critic-aliases.json
 *      merged in at load (review-normalization.js). A raw string that
 *      slugifies to a canonical keeps its own spelling ("José Solís" stays);
 *      a typo variant gets the canonical's display form.
 *   3. merged placeholder list — JUNK_BYLINES ∪ GENERIC_BYLINE_TERMS ∪
 *      archive / uncredited / condé nast / written by / reviewed by / staff ∪
 *      the registered outlets' own names (display name, id, and the aliases
 *      that read as an outlet, with "team"/"staff"/"desk"/region words peeled
 *      off the edges) → null.
 *   4. anything else that is not a person → null: URL-shaped captures that
 *      yield no name, numbers, a byline label with a one-word remainder
 *      ("Written by Ziwen"), desk/team phrases, an outlet edition label
 *      ("The Reviews Hub - London").
 *   5. suffix stripping LAST — job titles, pronouns, HTML residue — via the
 *      same stripBylineSuffixes() S7-T4 runs at capture time (plus the
 *      ALL-CAPS → title-case rule normalizeBylineCapture applies at capture).
 *   6. one spelling per person — the critic-registry.json displayName that
 *      foldPersonName() (accents, case, apostrophes, periods/hyphens) equates
 *      with the name, when that fold key is unambiguous (or unambiguous at
 *      this outlet); then curly apostrophes → ASCII ' (registry majority).
 *      The alias and placeholder lookups key on the stripped form too, so a
 *      trailing ", Chief Theatre Critic" can neither hide a typo nor smuggle
 *      a placeholder through.
 *
 * Two things are never placeholders, whatever rule 3 would say:
 *   - a curated critic (a CRITIC_ALIASES canonical or a fixes-table value).
 *     outlet-registry.json carries critic names as outlet ALIASES for legacy
 *     "outlet-critic" routing ("jesse-green" under nytimes, "adam-feldman"
 *     under timeout, "chris-jones" under chicagotribune) — those are people.
 *   - the outlet's registry-confirmed byline: defaultCritic, or an outlet
 *     that IS its one critic ("Carole Di Tosti", "Matt Trueman"), exactly as
 *     isPlaceholderByline() documents for card #1907.
 *
 * S7-T2 wires this into the reviews.json emission and drops the consumers'
 * private maps; nothing here changes a call site.
 */

const {
  normalizeCritic,
  normalizeOutlet,
  slugify,
  loadOutletRegistry,
  CRITIC_ALIASES,
  JUNK_BYLINES,
  CRITIC_JUNK_PREFIX_RE,
} = require('./review-normalization');
const { canonicalizeCritic } = require('./critic-canonicalization');
const registryReads = require('./critic-registry-reads');
const { GENERIC_BYLINE_TERMS, normalizeForCompare } = require('./placeholder-byline');
const { stripBylineSuffixes, normalizeCriticName, looksLikeUrlCriticName } = require('./byline-normalization');
const { decodeHtmlEntities } = require('./text-cleaning');
const { foldDiacritics } = require('./title-match');
const { isOutletishName, isPersonShapedName, CORPORATE_RE, OUTLET_WORDS } = require('./outlet-name-shape');

const CRITIC_NAME_FIXES = require('./critic-name-fixes.json').fixes;
// The site's critic-page slug rule (apostrophe -> hyphen), not review-normalization's.
const { slugify: pageSlug } = require('./url-slug');
const { isJunkCriticName, nameFromJunkCriticName } = require('./byline-recovery');

// Placeholders the 2026 audit found emitted as critics, plus the obvious
// neighbours of each. Lowercase; normalized through normalizeForCompare below
// so punctuation/diacritics ("Condé Nast", "ri-admin") never matter.
const EXTRA_PLACEHOLDERS = [
  'west end', 'archive', 'archives', 'uncredited', 'conde nast', 'written by', 'reviewed by',
  'review by', 'posted by', 'words by', 'text by', 'story by', 'article by',
  'staff', 'staff critic', 'staff critics', 'staff reviewer', 'staff reviewers',
  'guest critic', 'guest reviewer', 'guest writer', 'reviewer', 'reviewers',
  'reviews', 'review', 'editorial', 'the editor', 'the editors', 'editorial board',
  'web desk', 'digital desk', 'arts desk', 'culture desk', 'features desk',
  'news', 'news team', 'features', 'press', 'press office', 'press release', 'pr',
  'sponsored', 'sponsored content', 'advertorial', 'partner content',
  'author', 'writer', 'columnist', 'blogger', 'user', 'member', 'moderator',
  'webmaster', 'site admin', 'no byline', 'no author', 'unknown author', 'author unknown',
  'unknown critic', 'critic unknown', 'not available', 'n a', 'na', 'tbc', 'tbd', 'various',
  'multiple', 'multiple authors', 'various authors', 'team', 'the team',
  'editorial team', 'review team', 'reviews team', 'social team', 'web team',
  'digital team', 'content team', 'anon', 'anonymous', 'critic', 'critics',
  'the critic', 'the critics', 'theatre', 'theater', 'theatre desk',
  'theater desk', 'default', 'null', 'none', 'unknown', 'unavailable',
];

const PLACEHOLDER_BYLINES = new Set(
  [...JUNK_BYLINES, ...GENERIC_BYLINE_TERMS, ...EXTRA_PLACEHOLDERS]
    .map(normalizeForCompare)
    .filter(Boolean)
);

// "Written by Ziwen" — the byline extractor kept the label. A one-word
// remainder cannot be verified as a person (admin-ingest's
// isPlausibleCriticName needs 2+ words too) → null; a 2+ word remainder is
// the name with the label removed.
const BYLINE_LABEL_RE = /^(?:(?:written|reviewed|review|posted|words|text|story|article|photos?|photography|reporting|reported|edited|compiled)\s+by|by)\b[:\s]*/i;

// Desk / team phrases anywhere in the string are never a person
// ("London Theatre Hub Editorial Team").
const DESK_PHRASE_RE = /\b(?:editorial (?:team|staff|board|desk)|news ?desk|(?:review|reviews|social|web|digital|arts|culture|features|content|theatre|theater|news) (?:team|desk|staff))\b/;

// Generic words peeled off either edge before the outlet-name comparison, so
// "Team BWW", "BWW Staff", "Guardian Stage", "The Reviews Hub London" all
// reduce to the outlet.
const EDGE_GENERIC = new Set([
  'team', 'staff', 'editor', 'editors', 'editorial', 'desk', 'reviews', 'review',
  'critic', 'critics', 'reviewer', 'reviewers', 'writer', 'writers', 'the',
  'contributor', 'contributors', 'uk', 'us', 'usa', 'london', 'ny', 'nyc',
  'edition', 'online', 'digital', 'web', 'stage', 'arts', 'culture', 'theatre',
  'theater', 'news', 'features', 'entertainment', 'lifestyle', 'section',
]);
const EDGE_GENERIC_PAIRS = new Set(['new york', 'west end', 'north west', 'north east', 'south west', 'south east']);

// Segment separator for "Outlet - Edition" / "Name — Outlet" strings.
const ATTRIBUTION_SEP_RE = /\s+(?:[-–—|:]|\/)\s+/;

let _outletNameSet = null;
let _fixesByKey = null;
let _fixesBySlug = null;
let _criticRegistryNames = null;
let _registryFoldIndex = null;

function stripLeadingThe(s) {
  return s.replace(/^the\s+/, '');
}

function normKey(s) {
  return foldDiacritics(String(s || '')).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function fixesByKey() {
  if (_fixesByKey) return _fixesByKey;
  _fixesByKey = new Map();
  for (const [k, v] of Object.entries(CRITIC_NAME_FIXES)) _fixesByKey.set(normKey(k), v);
  return _fixesByKey;
}

function fixesBySlug() {
  if (_fixesBySlug) return _fixesBySlug;
  _fixesBySlug = new Map();
  for (const v of Object.values(CRITIC_NAME_FIXES)) _fixesBySlug.set(slugify(v), v);
  return _fixesBySlug;
}

/** True when the string is a curated critic: a CRITIC_ALIASES canonical/alias or a fixes-table spelling. */
function isCuratedCritic(name) {
  const key = normalizeForCompare(name);
  if (!key) return false;
  if (fixesBySlug().has(slugify(name)) || fixesBySlug().has(key.replace(/ /g, '-'))) return true;
  const slug = normalizeCritic(name);
  return slug !== 'unknown' && Object.prototype.hasOwnProperty.call(CRITIC_ALIASES, slug);
}

/** True when a normalized string reads as an outlet name rather than a person (shared vocabulary: outlet-name-shape.js). */
function isOutletish(key) {
  return isOutletishName(key);
}

function ownNamesOf(id, entry) {
  return new Set(
    [entry && entry.displayName, id, ...((entry && Array.isArray(entry.aliases)) ? entry.aliases : [])]
      .map(normalizeForCompare)
      .filter(Boolean)
  );
}

/**
 * This outlet IS its one critic: defaultCritic is the outlet's own name
 * ("Carole Di Tosti"), the outlet is a curated critic ("Matt Trueman"), or
 * the display name simply reads as a person ("Jonathan Baz" — a solo blog
 * named after its author, no defaultCritic set).
 */
function isSelfBrandedOutlet(id, entry) {
  if (!entry) return false;
  const own = ownNamesOf(id, entry);
  const dc = normalizeForCompare(entry.defaultCritic);
  if (dc && (own.has(dc) || own.has(stripLeadingThe(dc)) || [...own].some((n) => stripLeadingThe(n) === dc))) return true;
  if (typeof entry.displayName !== 'string') return false;
  if (isCuratedCritic(entry.displayName)) return true;
  return isPersonShapedName(normalizeForCompare(entry.displayName));
}

/**
 * Which of two same-letters registry spellings is the real name. A hyphen or an apostrophe is never a capture artifact,
 * its loss is ("Jean Paul", "John OBrien", "John O Brien"), so neither may be dropped and the spelling that has more
 * apostrophes wins, whatever its word count (BRO-8217). Then more words: a lost space is an artifact
 * ("MichaelArditti"), an added one is not (BRO-6928).
 */
function betterRegistrySpelling(name, prev) {
  if (!prev) return true;
  const count = (s, re) => (s.match(re) || []).length;
  if (count(name, /-/g) < count(prev, /-/g)) return false;
  const [a, b] = [name, prev].map((s) => count(s, /['\u2018\u2019]/g));
  return a !== b ? a > b : name.split(/\s+/).length > prev.split(/\s+/).length;
}

/** critic-registry.json display names (real bylines, longest form seen), keyed by punctuation-insensitive name. Optional file. */
function criticRegistryNames() {
  if (_criticRegistryNames) return _criticRegistryNames;
  _criticRegistryNames = new Map();
  // Built from the raw map; callers look into it through namesLookup() so each show records its own key (BRO-8543).
  const critics = registryReads.rawCritics();
  for (const c of Object.values(critics)) {
    if (!c || typeof c.displayName !== 'string') continue;
    const clean = stripBylineSuffixes(c.displayName).trim();
    const key = normKey(clean);
    if (!key) continue;
    if (betterRegistrySpelling(clean, _criticRegistryNames.get(key))) {
      _criticRegistryNames.set(key, clean);
    }
  }
  return _criticRegistryNames;
}

/**
 * Spelling-insensitive key for one person's name: accents folded, case
 * dropped, apostrophes (' and ’) removed so "O'Dell" = "O’Dell" = "ODell",
 * every other punctuation run (periods, hyphens, commas) → one space, spaces
 * collapsed. "Juan A. Ramírez" / "Juan A Ramirez" → "juan a ramirez";
 * "D.L. Groover" / "D. L. Groover" → "d l groover".
 */
function foldPersonName(s) {
  return foldDiacritics(String(s || ''))
    .toLowerCase()
    .replace(/['’‘`ʼ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Trim stray capture punctuation off the edges of a name; a trailing period after an initial ("Dave B.") stays. */
function trimEdgePunctuation(s) {
  return String(s || '').replace(/^[\s.,;:]+/, '').replace(/([a-z\u00df-\u00ff]{2})\s*[.,;:·•|]+$/, '$1').trim();
}

/**
 * The registry's displayName is the longest byline form seen, so it carries
 * the same capture artifacts the display path cleans: "Marilyn Stasio.",
 * "Rob Weinert- Kendt", "SHERI GROSS", "Bedatri D.Choudhury". Tidy those
 * before the spelling can be adopted.
 */
function tidyRegistrySpelling(s) {
  let out = stripBylineSuffixes(String(s || '')).trim();
  // "Weinert- Kendt" -> "Weinert-Kendt" (space on ONE side only; "Sam - Admin" is a separator, left alone)
  out = out.replace(/(\S)-\s+(?=\S)/g, '$1-').replace(/(\S)\s+-(?=\S)/g, '$1-');
  out = out.replace(/(\b\p{Lu}\.)(?=\p{Lu}\p{Ll})/gu, '$1 ');  // "D.Choudhury" -> "D. Choudhury"
  out = trimEdgePunctuation(out);
  if (out && /^[A-Z][A-Z\s.'’-]+$/.test(out) && /[A-Z]{2}/.test(out.replace(/[^A-Z]/g, ''))) out = titleCaseName(out);
  return out;
}

/**
 * critic-registry.json-shaped { critics } display names indexed by foldPersonName():
 * fold key → [{ name, outlets:Set }] (one row per distinct spelling). A
 * registry spelling that does not open with a capital ("andrew") is never a
 * target — it would downgrade a correctly cased byline.
 */
function buildRegistryFoldIndex(registry) {
  const index = new Map();
  const critics = (registry && registry.critics) || {};
  for (const c of Object.values(critics)) {
    if (!c || typeof c.displayName !== 'string') continue;
    const clean = tidyRegistrySpelling(c.displayName);
    if (!clean || !/^\p{Lu}/u.test(clean)) continue;
    const key = foldPersonName(clean);
    if (!key || key.length < 3) continue;
    const rows = index.get(key) || [];
    let row = rows.find((r) => r.name === clean);
    if (!row) { row = { name: clean, outlets: new Set() }; rows.push(row); }
    for (const o of Array.isArray(c.knownOutlets) ? c.knownOutlets : []) row.outlets.add(o);
    if (typeof c.primaryOutlet === 'string') row.outlets.add(c.primaryOutlet);
    index.set(key, rows);
  }
  return index;
}

let _curatedDisplayValues = null;
/** The display spellings critic-name-fixes.json maps TO (curated, hand-checked). */
function curatedDisplayValues() {
  if (!_curatedDisplayValues) _curatedDisplayValues = new Set(Object.values(CRITIC_NAME_FIXES));
  return _curatedDisplayValues;
}

/** The fold index over data/critic-registry.json (optional file: absent → empty, no rewrites). */
function registryFoldIndex() {
  if (_registryFoldIndex) return _registryFoldIndex;
  // Built from the raw map; callers look into it through foldLookup() (BRO-8543).
  _registryFoldIndex = buildRegistryFoldIndex({ critics: registryReads.rawCritics() });
  return _registryFoldIndex;
}

// Tracked lookups into the two registry-derived indexes: the rebuild row cache
// records each show's keys and their answers, and replays the show only while
// they still match (scripts/lib/critic-registry-reads.js, BRO-8543).
const foldLookup = registryReads.defineLookup('display-fold', (key) => registryFoldIndex().get(key));
const namesLookup = registryReads.defineLookup('display-names', (key) => criticRegistryNames().get(key));
registryReads.onReset(() => { _criticRegistryNames = null; if (!_foldIndexOverridden) _registryFoldIndex = null; });

/** Test hook: use this { critics } object instead of data/critic-registry.json (null → reload from disk). */
let _foldIndexOverridden = false;
function _useCriticRegistry(registry) {
  _foldIndexOverridden = !!registry;
  _registryFoldIndex = registry ? buildRegistryFoldIndex(registry) : null;
}

/**
 * The critic registry's spelling of this person when the displayed name is
 * the same name modulo accents / case / punctuation (BRO: one critic shown as
 * "Juan A Ramírez", "Juan A Ramirez", "Juan A. Ramirez" across shows). One
 * registry spelling for the fold key → that spelling. Several distinct
 * spellings (two people whose names fold together) → the one registered at
 * this review's outlet if exactly one is; otherwise the name is left alone.
 */
function registrySpelling(name, outletId) {
  // The curated fixes table outranks the (data-derived) registry spelling.
  if (curatedDisplayValues().has(name)) return name;
  const rows = foldLookup(foldPersonName(name));
  if (!rows || rows.length === 0) return name;
  let target = null;
  if (rows.length === 1) target = rows[0].name;
  else if (outletId) {
    const atOutlet = rows.filter((r) => r.outlets.has(outletId));
    if (atOutlet.length === 1) target = atOutlet[0].name;
  }
  if (!target) return name;
  // A hyphen is never a capture artifact, its loss is ("Laura Collins
  // Hughes" in the registry vs the byline "Laura Collins-Hughes"): never
  // adopt a spelling that drops one.
  if ((name.match(/-/g) || []).length > (target.match(/-/g) || []).length) return name;
  // Same for an initialism the registry title-cased ("KA Bradley" vs "Ka Bradley").
  const targetTokens = new Set(target.split(/\s+/));
  if (name.split(/\s+/).some((t) => /^\p{Lu}{2,3}$/u.test(t) && !targetTokens.has(t))) return name;
  // A known-bad spelling the curated fixes table corrects never wins.
  const out = keepDiacritics(CRITIC_NAME_FIXES[target] || target, name);
  // Re-spelling must never move a critic page: the fold key deletes
  // apostrophes but slugify hyphenates them ("O'Dell" -> o-dell vs "ODell" -> odell).
  return pageSlug(out) === pageSlug(name) ? out : name;
}

/**
 * Accents are never a capture artifact either ("José Solís" stays José
 * Solís, the S7-T1 rule): carry the name's accented letters onto the
 * registry spelling, so "Juan A Ramírez" → "Juan A. Ramírez" while
 * "Juan A Ramirez" → "Juan A. Ramirez". The two strings fold equal, so their
 * letter sequences align one to one; any misalignment returns the target.
 */
function keepDiacritics(target, name) {
  const base = (ch) => foldDiacritics(ch).toLowerCase();
  const letters = [...String(name).normalize('NFC')].filter((ch) => /^[a-z0-9]$/.test(base(ch)));
  const chars = [...String(target).normalize('NFC')];
  let i = 0;
  let changed = false;
  const out = chars.map((ch) => {
    if (!/^[a-z0-9]$/.test(base(ch))) return ch;
    const src = letters[i++];
    if (!src || base(src) !== base(ch)) { i = Infinity; return ch; }
    if (src.toLowerCase() !== base(src) && ch.toLowerCase() === base(ch)) {
      changed = true;
      return ch === ch.toUpperCase() ? src.toUpperCase() : src.toLowerCase();
    }
    return ch;
  });
  if (!changed || i === Infinity || i !== letters.length) return target;
  return out.join('');
}

/** One apostrophe style in displayed names: ASCII ' (the critic registry's majority form, 6 of 7). */
function straightenApostrophes(s) {
  return String(s).replace(/[’‘ʼ]/g, "'");
}

/** Every registered outlet's own names that read as an outlet, minus curated critics and registry bylines. */
function outletNameSet() {
  if (_outletNameSet) return _outletNameSet;
  const names = new Set();
  let registry = null;
  try { registry = loadOutletRegistry(); } catch (e) { registry = null; }
  const outlets = (registry && registry.outlets) || {};
  const defaultCritics = new Set();
  for (const o of Object.values(outlets)) {
    if (o && typeof o.defaultCritic === 'string') {
      const dc = normalizeForCompare(o.defaultCritic);
      if (dc) defaultCritics.add(dc);
    }
  }
  const selfBrandedIds = new Set();
  const add = (n) => {
    if (!n || n.length < 2 || defaultCritics.has(n)) return;
    names.add(n);
    names.add(stripLeadingThe(n));
  };
  for (const [id, o] of Object.entries(outlets)) {
    if (!o || typeof o !== 'object') continue;
    if (isSelfBrandedOutlet(id, o)) { selfBrandedIds.add(id); continue; }
    // Display name and id are outlet names by definition.
    for (const n of [o.displayName, id].map(normalizeForCompare)) add(n);
    // Aliases only when they read as an outlet (see OUTLET_WORDS).
    for (const a of Array.isArray(o.aliases) ? o.aliases : []) {
      const n = normalizeForCompare(a);
      if (n && isOutletish(n) && !isCuratedCritic(a)) add(n);
    }
  }
  const aliasIndex = (registry && registry._aliasIndex) || {};
  for (const [alias, id] of Object.entries(aliasIndex)) {
    if (selfBrandedIds.has(id)) continue;
    const n = normalizeForCompare(alias);
    if (n && isOutletish(n) && !isCuratedCritic(alias)) add(n);
  }
  names.delete('');
  _outletNameSet = names;
  return _outletNameSet;
}

const LOWER_PARTICLES = new Set(['de', 'del', 'della', 'di', 'da', 'du', 'la', 'le', 'van', 'von', 'der', 'den', 'ter', 'of', 'the', 'and', 'y', 'e', 'bin', 'ibn', 'al', 'el']);

function capWord(p) {
  return p ? p.charAt(0).toUpperCase() + p.slice(1) : p;
}

function capPart(p) {
  if (!p) return p;
  if (/^[a-z]\.(?:[a-z]\.)*$/i.test(p)) return p.toUpperCase();      // a.d. → A.D.
  if (/^[bcdfghjklmnpqrstvwxz]{2}$/i.test(p)) return p.toUpperCase(); // jd → JD
  if (/^mc[a-z]/i.test(p)) return 'Mc' + capWord(p.slice(2));       // mcnulty → McNulty
  if (/^[od]'[a-z]/i.test(p)) return p.charAt(0).toUpperCase() + "'" + capWord(p.slice(2)); // o'brien → O'Brien
  return capWord(p);
}

/** Title-case a lowercase alias-table spelling ("chales mcnulty" → "Chales McNulty"). */
function titleCaseName(s) {
  return String(s || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w, i) => {
      const lw = w.toLowerCase();
      if (i > 0 && LOWER_PARTICLES.has(lw)) return lw;
      return lw.split('-').map(capPart).join('-');
    })
    .join(' ');
}

/**
 * Display form for a CRITIC_ALIASES canonical slug, used only when the raw
 * string was a typo variant: the shared fixes table's spelling, else the
 * registry defaultCritic when it is this critic, else the critic registry's
 * real byline when it is the same name modulo punctuation ("holly omahony"
 * → "Holly O'Mahony"), else the alias whose slug is the canonical (by
 * convention the first entry), title-cased.
 */
function displayFormForCanonical(slug, registryEntry) {
  const fromFixes = fixesBySlug().get(slug);
  if (fromFixes) return fromFixes;
  const dc = registryEntry && typeof registryEntry.defaultCritic === 'string' ? registryEntry.defaultCritic.trim() : '';
  if (dc && slugify(dc) === slug) return dc;
  const aliases = CRITIC_ALIASES[slug] || [];
  const spellings = aliases.filter((a) => slugify(a) === slug);
  // An apostrophe is lost at capture, never added: "john o'brien" beats "john obrien" (BRO-8217).
  const spelled = spellings.find((a) => a.includes("'")) || spellings[0] || slug.replace(/-/g, ' ');
  const fromRegistry = namesLookup(normKey(spelled));
  const fallback = titleCaseName(spelled);
  // A registry that only holds "John O Brien" must not undo the alias table's "john o'brien" (BRO-8217).
  return fromRegistry && !betterRegistrySpelling(fallback, fromRegistry) ? fromRegistry : fallback;
}

function preclean(raw) {
  return decodeHtmlEntities(String(raw))
    .replace(/<\/?[a-z][^<>]*\/?>/gi, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/ /g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(CRITIC_JUNK_PREFIX_RE, '')
    .trim();
}

/** Resolve {id, entry} for this review's outlet from the argument pair (registryEntry wins; else the registry by outlet name). */
function resolveOutlet(outlet, registryEntry) {
  let id = null;
  if (registryEntry && typeof registryEntry.id === 'string' && registryEntry.id) id = registryEntry.id;
  else if (registryEntry && typeof registryEntry.outletId === 'string' && registryEntry.outletId) id = registryEntry.outletId;
  else if (typeof outlet === 'string' && outlet.trim()) {
    const n = normalizeOutlet(outlet);
    if (n && n !== 'unknown') id = n;
  }
  let entry = registryEntry && typeof registryEntry === 'object' ? registryEntry : null;
  if (!entry && id) {
    try {
      const registry = loadOutletRegistry();
      entry = (registry && registry.outlets && registry.outlets[id]) || null;
    } catch (e) { entry = null; }
  }
  return { id, entry };
}

/** All the forms a string takes with generic words peeled off either edge, the full string first. */
function edgeVariants(key) {
  const tokens = String(key || '').split(' ').filter(Boolean);
  const out = [];
  const seen = new Set();
  const stack = [[0, tokens.length]];
  while (stack.length) {
    const [s, e] = stack.shift();
    const id = s + ':' + e;
    if (seen.has(id) || s >= e) continue;
    seen.add(id);
    out.push(tokens.slice(s, e).join(' '));
    if (EDGE_GENERIC.has(tokens[s])) stack.push([s + 1, e]);
    if (e - s >= 2 && EDGE_GENERIC_PAIRS.has(tokens[s] + ' ' + tokens[s + 1])) stack.push([s + 2, e]);
    if (EDGE_GENERIC.has(tokens[e - 1])) stack.push([s, e - 1]);
    if (e - s >= 2 && EDGE_GENERIC_PAIRS.has(tokens[e - 2] + ' ' + tokens[e - 1])) stack.push([s, e - 2]);
  }
  return out;
}

// Role and site words that are never part of a person's name when EVERY word
// is generic ("Reviewer Upload", "Guest User", "Contributing Writer", "The
// Newsroom", "Arts and Culture Blogger"; 2026-11-08 corpus sweep). Only used by
// isAllGeneric, so "David Guest" (a real name) still shows. Not edge words:
// peeling "and" or "book" off an outlet comparison would be wrong.
const ROLE_WORDS = new Set([
  'upload', 'uploads', 'contributing', 'guest', 'guests', 'user', 'users', 'newsroom',
  'blogger', 'bloggers', 'unit', 'and', 'of', 'book', 'books', 'admin', 'contributor',
  'correspondent', 'moderator', 'member', 'magazine', 'blog',
]);

/** True when every token is a generic word ("editorial team", "the staff", "guest user"). */
function isAllGeneric(key) {
  const tokens = String(key || '').split(' ').filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => EDGE_GENERIC.has(t) || ROLE_WORDS.has(t));
}

/**
 * True when the (normalized) string, or the string with generic edge words
 * peeled off, is a registered outlet's name — or this review's own outlet's
 * name, unless the registry says that outlet is its one critic.
 */
function matchesOutletName(key, ctx) {
  if (!key) return false;
  const global = outletNameSet();
  const own = new Set();
  const addOwn = (n) => {
    if (!n) return;
    own.add(n); own.add(stripLeadingThe(n));
    // "MAGNET Staff" at "Magnet Magazine": the outlet minus its kind word.
    const bare = n.replace(/\s+(?:magazine|newspaper)$/, '');
    if (bare !== n && bare.length >= 3) own.add(bare);
  };
  if (typeof ctx.outlet === 'string') addOwn(normalizeForCompare(ctx.outlet));
  if (ctx.entry && !isSelfBrandedOutlet(ctx.id, ctx.entry)) {
    for (const n of ownNamesOf(ctx.id, ctx.entry)) addOwn(n);
  } else if (ctx.entry) {
    own.clear(); // self-branded outlet: its own name is the critic
  }
  for (const v of edgeVariants(key)) {
    const forms = [v, stripLeadingThe(v)];
    for (const f of forms) {
      if (!f) continue;
      if (global.has(f)) return true;
      if (own.has(f) && isOutletish(f)) return true;
    }
  }
  return false;
}

function isPlaceholderPhrase(key) {
  if (!key) return true;
  if (PLACEHOLDER_BYLINES.has(key)) return true;
  if (DESK_PHRASE_RE.test(key)) return true;
  if (CORPORATE_RE.test(key)) return true; // "PLASA Media Inc"
  const label = key.match(BYLINE_LABEL_RE);
  if (label) {
    const rest = key.slice(label[0].length).trim();
    if (!rest || rest.split(' ').length < 2) return true;
  }
  return false;
}

/**
 * "Outlet - Edition" is a placeholder; "Name — Outlet" is the name.
 * Returns { placeholder: true } or { name } (possibly shortened).
 */
function splitAttribution(name, ctx) {
  const parts = name.split(ATTRIBUTION_SEP_RE).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return { name };
  const first = normalizeForCompare(parts[0]);
  if (!isCuratedCritic(parts[0]) && (isPlaceholderPhrase(first) || matchesOutletName(first, ctx))) {
    return { placeholder: true };
  }
  const last = normalizeForCompare(parts[parts.length - 1]);
  if (!isCuratedCritic(parts[parts.length - 1]) && matchesOutletName(last, ctx)) {
    return { name: parts.slice(0, -1).join(' ') };
  }
  return { name };
}

/** Two to four name words, none of them an outlet word; a lone initial ("A. A. Gill") is fine. */
function isBylineLead(s) {
  const tokens = normalizeForCompare(s).split(' ').filter(Boolean);
  return tokens.length >= 2 && tokens.length <= 4
    && tokens.every((t) => /^[a-z]+$/.test(t) && (t.length === 1 || !OUTLET_WORDS.has(t)));
}

/**
 * BRO-9034: the publication run onto the name with no "|" or "-" for splitAttribution to see. Each form minted its own
 * critic page ("Scott L. Miley For CNHI News Indiana" beside "Scott L. Miley"):
 *   "Name, Special to The Post and Courier"      any outlet: the phrase is never part of a name
 *   "Name for Metro", "Name For CNHI News Indiana"  the tail reads as an outlet or is one
 *   "Name, Bay City News", "Name\\nThe Outlet"      the tail is a registered outlet, or this review's own
 *   "Name The Chronicle-Telegram"                the same, two words or more, and opening with "The" unless it is
 *                                                this review's own outlet
 * What stays in front must have a person's shape, and a string that is itself an outlet's name is left whole.
 */
function stripAppendedOutlet(name, ctx) {
  const out = cutAppendedOutlet(name, ctx);
  // "Keith O'Connor - for MassLive": the separator before the outlet goes with it.
  return out === name ? name : out.replace(/[\s\-–—|,;:]+$/, '');
}

function cutAppendedOutlet(name, ctx) {
  const s = String(name || '').replace(/(?:\\[nr]|[\r\n])+/g, ', ').replace(/\s+/g, ' ').trim();
  if (s.split(' ').length < 3) return name;
  const own = new Set();
  for (const n of [normalizeForCompare(ctx.outlet), ...(ctx.entry ? ownNamesOf(ctx.id, ctx.entry) : [])]) {
    if (n && isOutletish(n)) { own.add(n); own.add(stripLeadingThe(n)); }
  }
  const isOwn = (k) => own.has(k) || own.has(stripLeadingThe(k));
  const isOutlet = (k) => isOwn(k) || outletNameSet().has(k) || outletNameSet().has(stripLeadingThe(k));
  if (isOutlet(normalizeForCompare(s))) return name;

  const special = s.match(/^(.+?)[\s,.;:(-]+special\s+(?:to|for)\s+\S.*$/i);
  if (special && isBylineLead(special[1])) return special[1].trim();
  const forTail = s.match(/^(.+?),?\s+for\s+(\S.*)$/i);
  if (forTail && isBylineLead(forTail[1])) {
    const k = normalizeForCompare(forTail[2]);
    if (isOutlet(k) || (/^\p{Lu}/u.test(forTail[2]) && isOutletish(k))) return forTail[1].trim();
  }
  const comma = s.match(/^([^,]+),\s*([^,]+)$/);
  if (comma && isBylineLead(comma[1])) {
    const k = normalizeForCompare(comma[2]);
    if (isOutletish(k) && isOutlet(k)) return comma[1].trim();
  }
  const words = s.split(' ');
  for (let i = 2; i <= words.length - 2; i++) {
    const k = normalizeForCompare(words.slice(i).join(' '));
    if (!isOutletish(k) || !(isOwn(k) || (/^the$/i.test(words[i]) && isOutlet(k)))) continue;
    const lead = words.slice(0, i).join(' ').replace(/,$/, '');
    if (isBylineLead(lead)) return lead;
  }
  return name;
}

/** stripAppendedOutlet for a writer that holds only an outlet id or name (review-file-writer.js). */
function stripOutletFromByline(name, outlet, registryEntry) {
  if (typeof name !== 'string' || !name) return name;
  return stripAppendedOutlet(name, { outlet: typeof outlet === 'string' ? outlet : null, ...resolveOutlet(outlet, registryEntry) });
}

/** The registry's own claim for who writes at this outlet, unless that claim is itself a placeholder. */
function registryDefaultCriticKey(ctx) {
  const dc = ctx.entry && typeof ctx.entry.defaultCritic === 'string' ? ctx.entry.defaultCritic : '';
  if (!dc) return '';
  const key = normalizeForCompare(dc);
  if (!key || isPlaceholderPhrase(key)) return '';
  const parts = dc.split(ATTRIBUTION_SEP_RE).map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2 && matchesOutletName(normalizeForCompare(parts[0]), { outlet: null, entry: null, id: null })) return ''; // "Outlet - Edition"
  return key;
}

/**
 * True when the (already cleaned) name is not a person: a placeholder term,
 * a desk phrase, a byline label, an outlet's own name, a number.
 */
function isNonPerson(name, ctx) {
  const key = normalizeForCompare(name);
  if (!key || key.length < 2) return true;
  if (/^\d+$/.test(key.replace(/\s+/g, ''))) return true;
  if (!/[a-z]/.test(key)) return true;
  const dcKey = registryDefaultCriticKey(ctx);
  if (dcKey && dcKey === key) return false;
  if (isPlaceholderPhrase(key)) return true;
  // Curated first: a hand-confirmed critic is never hidden by the word lists.
  if (isCuratedCritic(name)) return false;
  if (isAllGeneric(key)) return true;
  if (matchesOutletName(key, ctx)) return true;
  return false;
}

/**
 * The critic string to display for a stored criticName, or null when the
 * byline is not a person. See the header for the rule order.
 *
 * @param {*} raw - stored criticName (reviews.json / review-texts record)
 * @param {string} [outlet] - outlet display name or id for this review
 * @param {{id?: string, displayName?: string, aliases?: string[], defaultCritic?: string|null}} [registryEntry]
 *   data/outlet-registry.json outlets[outletId] for this review's outlet; looked
 *   up from `outlet` when omitted
 * @returns {string|null}
 */
function displayCriticName(raw, outlet, registryEntry) {
  if (typeof raw !== 'string') return null;
  // The shared fixes table is keyed by the EXACT stored string ("CSA.     Naveen
  // Kumar", "Daniel D&#8217;Addario"), so consult it before any cleanup.
  const exactFix = CRITIC_NAME_FIXES[raw] || CRITIC_NAME_FIXES[raw.trim()];
  let name = exactFix || preclean(raw);
  if (!name) return null;

  // A byline-link href stored as the name: recover the person or give up.
  if (looksLikeUrlCriticName(name)) {
    name = normalizeCriticName(name);
    if (!name) return null;
  }

  const ctx = { outlet: typeof outlet === 'string' ? outlet : null, ...resolveOutlet(outlet, registryEntry) };

  // 1. outlet-scoped mis-attribution map
  if (ctx.id) name = canonicalizeCritic(ctx.id, name).name;

  // "Written by Jane Doe" → "Jane Doe"; "Written by Ziwen" → null (rule 4).
  const labelMatch = name.match(BYLINE_LABEL_RE);
  if (labelMatch) {
    const rest = name.slice(labelMatch[0].length).trim();
    if (!rest || rest.split(/\s+/).length < 2) return null;
    name = rest;
  }

  // "The Reviews Hub - London" → null; "Jane Doe — The Stage" → "Jane Doe".
  const seg = splitAttribution(name, ctx);
  if (seg.placeholder) return null;
  name = stripAppendedOutlet(seg.name, ctx);

  // Lookups key on the suffix-stripped form (rule 5 applies to the output).
  const stripped = stripBylineSuffixes(name);
  if (!stripped) return null;

  // 2. alias table
  const fixed = CRITIC_NAME_FIXES[stripped] || fixesByKey().get(normKey(stripped));
  if (fixed) {
    name = fixed;
  } else {
    let slug = normalizeCritic(stripped);
    if (slug === 'unknown') return null;
    // BRO-6928: alias strings are stored punctuation-free ("samuel l", "andrze
    // lukowski") but normalizeCritic matches the raw lowercase byline exactly,
    // so "Samuel L." or "Andrze] Lukowski" missed its alias and kept its own
    // critic page. Retry on the folded form; only an alias hit may move it.
    const isAlias = (s) => Object.prototype.hasOwnProperty.call(CRITIC_ALIASES, s);
    // The page a canonical's reviews live on (the site keys pages by url-slug).
    const canonPage = (s) => pageSlug(displayFormForCanonical(s, ctx.entry));
    if (!isAlias(slug) || slugify(stripped) === slug) {
      const folded = slugify(stripped).replace(/-/g, ' ');
      if (folded && folded !== stripped.toLowerCase().trim()) {
        const foldedSlug = normalizeCritic(folded);
        if (foldedSlug !== slug && isAlias(foldedSlug) && CRITIC_ALIASES[foldedSlug].includes(folded)) slug = foldedSlug;
      }
    }
    // A raw spelling already on the canonical's page keeps its own spelling
    // ("José Solís", "A.R. Hoffman"); any other alias hit takes the canonical's
    // display form, so "Holly OMahony" joins Holly O'Mahony's page.
    if (isAlias(slug) && pageSlug(stripped) !== canonPage(slug)) {
      name = displayFormForCanonical(slug, ctx.entry);
    } else {
      name = stripped;
    }
  }

  // 3 + 4. placeholders and everything else that is not a person
  if (isNonPerson(name, ctx)) return null;

  // 5. suffix stripping last (idempotent; guards a fixes/alias value too),
  //    plus the capture-time ALL-CAPS rule so "ELYSA GARDNER" and "Elysa
  //    Gardner" are one critic.
  let out = stripBylineSuffixes(name).trim();
  if (out && /^[A-Z][A-Z\s.'’-]+$/.test(out) && /[A-Z]{2}/.test(out.replace(/[^A-Z]/g, ''))) out = titleCaseName(out);
  // Stray capture punctuation at the edges (". Charles Spencer", "Tara
  // Whenray.", "Malcolm Rutherford ."). A trailing period after an initial
  // or abbreviation ("Dave B.", "Jr.") is kept: only one after 2+ lowercase.
  out = trimEdgePunctuation(out);
  if (!out) return null;
  // BRO-4874: capture junk the byline-recovery sweep knows ("View my Complete",
  // "nick730", "Sam - Admin", "The Recs IT") reached the site as a critic.
  // Keep the person it wraps ("Read more articles by X") or drop the byline.
  if (isJunkCriticName(out)) {
    out = nameFromJunkCriticName(out);
    if (!out) return null;
  }
  // 6. one spelling per person: the critic registry's form when the name is
  //    the same modulo accents/case/punctuation, then one apostrophe style.
  out = straightenApostrophes(registrySpelling(out, ctx.id));
  return out || null;
}

/** True when displayCriticName() would drop this byline. */
/**
 * Registry-free placeholder test: placeholder phrases ("Staff", "Unknown", desk names) and outlet names
 * ("Time Out"). Reads only the outlet registry, never data/critic-registry.json, so pure gates can call it.
 */
function isPlaceholderByline(raw) {
  const key = normalizeForCompare(String(raw || ''));
  if (isPlaceholderPhrase(key)) return true;
  return outletNameSet().has(key);
}

function isPlaceholderCritic(raw, outlet, registryEntry) {
  return displayCriticName(raw, outlet, registryEntry) === null;
}

/** Test hook: forget the cached registry-derived sets. */
function _resetCaches() {
  _outletNameSet = null;
  _fixesByKey = null;
  _fixesBySlug = null;
  _criticRegistryNames = null;
  _registryFoldIndex = null;
}

module.exports = {
  displayCriticName,
  betterRegistrySpelling,
  stripOutletFromByline,
  isPlaceholderCritic,
  isPlaceholderByline,
  // Exposed for tests + S7-T2 consumers.
  PLACEHOLDER_BYLINES,
  CRITIC_NAME_FIXES,
  titleCaseName,
  displayFormForCanonical,
  edgeVariants,
  isCuratedCritic,
  outletNameSet,
  foldPersonName,
  registrySpelling,
  _useCriticRegistry,
  _resetCaches,
};
