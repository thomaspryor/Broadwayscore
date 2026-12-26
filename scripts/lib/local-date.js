'use strict';
/**
 * local-date — the calendar date a reader saw on the article, not the UTC date.
 *
 * Why (BRO-5499): `date.toISOString().slice(0, 10)` and `og:published_time`
 * values ending in Z / +00:00 give the UTC date. An opening-night review posted
 * at 9pm ET on Oct 15 is 01:00 UTC Oct 16, so it was stored as Oct 16. Corpus
 * scan 2026-10-16: of ~8,300 review files whose URL carries /YYYY/MM/DD/, ~400
 * were stored exactly one day LATER than the URL date and ~35 one day earlier,
 * concentrated in RSS / listing / page-meta sources.
 *
 * Rules:
 *   - an ISO stamp with an explicit non-UTC offset ("-04:00") is already local:
 *     take its date part verbatim;
 *   - a UTC stamp (Z, +00:00, +0000), or an RFC-822 / Date instant, is converted
 *     to the publisher's timezone (America/New_York; Europe/London for UK hosts or when the
 *     caller passes {tz}); exactly 00:00:00 UTC is a date-only value and is kept as is;
 *   - known limit: a CMS that prints LOCAL time with a fake +00:00 offset is wrong for posts
 *     between midnight and ~4am local only;
 *   - a date-only or zone-less stamp is returned as is (it is a calendar date).
 *
 * Pure: no I/O (CLAUDE.md §15). Tests: local-date.test.mjs.
 */

const NY = 'America/New_York';
const LONDON = 'Europe/London';

// Publisher hostnames that are UK outlets without a UK ccTLD. Matched on the HOSTNAME only (equal or
// subdomain), never on the whole URL, so nashuatelegraph.com / independent.com stay New York.
const UK_HOSTNAMES = ['theguardian.com', 'whatsonstage.com', 'thetimes.com', 'ft.com', 'theartsdesk.com', 'readaboutstuff.com', 'broadwayworld.com/westend'];
const UK_TLD_RE = /\.(?:uk|london)$/i;

function hostOf(url) {
  const m = String(url || '').match(/^(?:https?:)?\/\/([^/:?#]+)/i);
  return m ? m[1].toLowerCase().replace(/^www\./, '') : '';
}

/**
 * Timezone of the market a show belongs to (shows.json market / category), or null when unknown.
 * Callers that know the show should prefer this over the publisher host.
 */
function tzForMarket(marketOrCategory) {
  const m = String(marketOrCategory || '').toLowerCase();
  if (m === 'west-end' || m === 'off-west-end') return LONDON;
  if (m === 'broadway' || m === 'off-broadway' || m === 'tour') return NY;
  return null;
}

/**
 * BRO-7890: timezone of a show (a shows.json row): its market, or for a regional show its city's state/country suffix
 * ("glasgow-uk", "chicago-il"). null when nothing says, so callers fall back to the publisher host (tzForUrl).
 */
const CITY_SUFFIX_TZ = { uk: LONDON, il: 'America/Chicago', tn: 'America/Chicago', ca: 'America/Los_Angeles', on: 'America/Toronto' };
function tzForShow(show) {
  if (!show) return null;
  const byMarket = tzForMarket(show.category) || tzForMarket(show.market);
  if (byMarket) return byMarket;
  const suffix = String(show.city || '').toLowerCase().match(/-([a-z]{2})$/);
  if (!suffix) return null;
  return CITY_SUFFIX_TZ[suffix[1]] || NY; // the remaining US states and DC on file are all Eastern
}

// BRO-7565: US publishers whose posts are stamped in a non-Eastern zone (a late-evening Pacific post is the next
// UTC and Eastern day, so converting to New York stored it one day late). Hostname equal or subdomain.
const US_HOST_TZ = { 'stageandcinema.com': 'America/Los_Angeles' };

function hostTz(url) {
  const host = hostOf(url);
  for (const h of Object.keys(US_HOST_TZ)) if (host === h || host.endsWith('.' + h)) return US_HOST_TZ[h];
  return null;
}

function tzForUrl(url) {
  const hz = hostTz(url);
  if (hz) return hz;
  const host = hostOf(url);
  if (host && (UK_TLD_RE.test(host) || UK_HOSTNAMES.some((h) => !h.includes('/') && (host === h || host.endsWith('.' + h))))) return LONDON;
  if (/broadwayworld\.com\/westend/i.test(String(url || ''))) return LONDON;
  return NY;
}

/** Calendar date (YYYY-MM-DD) of an instant in the given IANA timezone. */
function localDateString(instant, tz = NY) {
  const d = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(d.getTime())) return null;
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/**
 * BRO-7565: every ISO stamp on a page that carries its own non-UTC offset ("2025-07-09T23:52:10-05:00"),
 * as { ms, date }. WordPress prints the publish time this way in <time datetime> next to a UTC
 * article:published_time / datePublished, so the page itself says which local day a UTC stamp fell on
 * (a Minnesota post at 23:52 Central is 00:52 Eastern the next day). Pure.
 */
const OFFSET_STAMP_RE = /(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?([+-])(\d{2}):?(\d{2})/g;
function pageOffsetStamps(html) {
  const out = [];
  if (typeof html !== 'string' || !html) return out;
  for (const m of html.matchAll(OFFSET_STAMP_RE)) {
    if (m[4] === '00' && m[5] === '00') continue; // +00:00 is UTC, not a local print
    const t = m[2].length === 5 ? m[2] + ':00' : m[2];
    const ms = Date.parse(`${m[1]}T${t}${m[3]}${m[4]}:${m[5]}`);
    if (!Number.isNaN(ms)) out.push({ ms, date: m[1] });
  }
  return out;
}

/** The local date of the page's own offset stamp for the same instant (same second), or null; null when twins disagree. */
function localTwinDate(utcMs, twins) {
  if (!Array.isArray(twins) || !twins.length || !Number.isFinite(utcMs)) return null;
  const dates = new Set(twins.filter((t) => Math.abs(t.ms - utcMs) < 1000).map((t) => t.date));
  return dates.size === 1 ? [...dates][0] : null;
}

/**
 * Calendar date of a feed/page timestamp for the article at `url`. Returns null when unparseable.
 * `twins` (pageOffsetStamps(html)): when the page prints the same instant with its own offset, that local
 * date beats any timezone guess.
 */
function publishedStampToLocalDate(raw, url, opts = {}) {
  const tz = opts && opts.tz;
  if (raw == null) return null;
  // BRO-7565: a US publisher in the host map stamps in its own zone, so it beats a caller's market tz.
  const tzName = hostTz(url) || tz || tzForUrl(url);
  // Exactly 00:00:00 UTC is how feeds and CMSs print a date-only value: that IS the calendar date.
  if (raw instanceof Date) return raw.getUTCHours() === 0 && raw.getUTCMinutes() === 0 && raw.getUTCSeconds() === 0 ? raw.toISOString().slice(0, 10) : localDateString(raw, tzName);
  const s = String(raw).trim();
  const dateOnly = s.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateOnly) return dateOnly[1];
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i);
  if (iso) {
    const zone = iso[3];
    if (!zone) return iso[1]; // zone-less: a local wall-clock stamp
    if (!/^(Z|[+-]00(?::?00)?)$/i.test(zone)) return iso[1]; // explicit local offset
    const hhmmss = iso[2].replace(/^(\d):/, '0$1:');
    const instant = new Date(`${iso[1]}T${hhmmss.length === 5 ? hhmmss + ':00' : hhmmss}Z`);
    // The page printing this same instant with its own offset beats every guess, midnight included
    // (a post scheduled for 8pm EDT is 00:00Z next day). Twins are read only here (may be a lazy getter).
    const twin = localTwinDate(instant.getTime(), opts && opts.twins);
    if (twin) return twin;
    if (/^0?0:00(?::00(?:\.0+)?)?$/.test(iso[2])) return iso[1]; // midnight UTC = a date-only value
    return localDateString(instant, tzName);
  }
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.getUTCHours() === 0 && parsed.getUTCMinutes() === 0 && parsed.getUTCSeconds() === 0 ? parsed.toISOString().slice(0, 10) : localDateString(parsed, tzName);
}

/**
 * For the older normalizeExtractedDate copies that take the first YYYY-MM-DD in a string: returns the
 * publisher-local date for a zoned ISO stamp, and the input untouched for anything else.
 */
function localizeIsoStamp(raw, url, opts) {
  if (typeof raw !== 'string' || !/^\s*\d{4}-\d{2}-\d{2}[T ]/.test(raw)) return raw;
  return publishedStampToLocalDate(raw, url, opts) || raw;
}

module.exports = { localDateString, publishedStampToLocalDate, pageOffsetStamps, localTwinDate, localizeIsoStamp, tzForUrl, tzForMarket, tzForShow, NY, LONDON };
