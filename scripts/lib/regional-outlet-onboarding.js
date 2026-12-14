'use strict';
/**
 * regional-outlet-onboarding.js (BRO-9306): pure rules for registering the local review sites that regional SERP
 * discovery keeps finding but skips because the outlet registry does not know them.
 *
 * Before this, discover-regional-serp-reviews.js logged each unknown site as a "newOutletCandidate" and nothing ever
 * read the list: the SF Bay hub sat at 3 of 53 shows scored while Pacific Sun, Theatre Eddys and North Bay Stage and
 * Screen reviews were found and dropped week after week. Owner rule (2026-12-13): models settle these calls, never a
 * person. So: a site seen on 2+ distinct US-hub shows gets a Claude/OpenAI/Gemini vote on one of its pages; it is
 * registered (tier 4, the lowest weight) only when every answering model (at least 2) says it is an independent
 * publication reviewing theatre. A "no" is remembered for 90 days, a split for 30.
 *
 * The ledger (data/audit/regional-outlet-candidates.json) is the memory across runs, since the discovery audit file
 * keeps only each show's latest run.
 */

const MIN_SHOWS = 2;
const REJECT_RECHECK_DAYS = 90;
const SPLIT_RECHECK_DAYS = 30;
const MAX_URLS_PER_DOMAIN = 12;
const VERDICTS = Object.freeze(['outlet', 'not_outlet']);
// Never an outlet: our own site, social networks, ticketing/listing hubs that SERP surfaces for every title.
const NEVER = [/(^|\.)broadwayscorecard\.com$/, /(^|\.)westendscorecard\.com$/, /(^|\.)facebook\.com$/, /(^|\.)instagram\.com$/,
  /(^|\.)x\.com$/, /(^|\.)twitter\.com$/, /(^|\.)tiktok\.com$/, /(^|\.)youtube\.com$/, /(^|\.)reddit\.com$/, /(^|\.)linkedin\.com$/,
  /(^|\.)eventbrite\.com$/, /(^|\.)ticketmaster\.com$/, /(^|\.)todaytix\.com$/, /(^|\.)goldstar\.com$/, /(^|\.)yelp\.com$/,
  /(^|\.)wikipedia\.org$/, /(^|\.)theatreinboston\.com$/, /(^|\.)theatreinchicago\.com$/, /(^|\.)theatreindc\.com$/, /(^|\.)theatreinla\.com$/];

const day = 86400000;
// Blog hosts where the subdomain IS the publication (keep it); everywhere else a subdomain (secure., tickets., blog.)
// belongs to the site it sits on, so a candidate is folded under its registrable host.
const HOSTED = /(^|\.)(substack\.com|wordpress\.com|blogspot\.com|medium\.com|wixsite\.com|squarespace\.com|tumblr\.com)$/;
function normDomain(d) {
  const host = String(d || '').toLowerCase().replace(/^https?:\/\//, '').split(/[/?#:]/)[0].replace(/^www\./, '');
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  if (HOSTED.test(host)) return labels.slice(-3).join('.');
  // Two-part country suffixes (co.uk, com.au): keep three labels.
  const keep = /^(co|com|org|net|ac|gov)$/.test(labels[labels.length - 2]) && labels[labels.length - 1].length === 2 ? 3 : 2;
  return labels.slice(-keep).join('.');
}

/** Every domain the registry already resolves (primary + extra domains). */
function registeredDomains(registry) {
  const out = new Set();
  for (const [id, o] of Object.entries((registry && registry.outlets) || {})) {
    if (id.startsWith('_') || !o) continue;
    if (o.domain) out.add(normDomain(o.domain));
    for (const d of o.domains || []) out.add(normDomain(d));
  }
  return out;
}

/**
 * Fold one discovery audit (regional-serp-discovery.json: {shows:[{showId, newOutletCandidates:[{url,domain,title}]}]})
 * into the ledger. Only shows on a US city hub count (cityOf returns the hub slug or null). Returns a new ledger.
 */
function foldAudit(ledger, audit, cityOf, nowIso) {
  const next = { domains: { ...((ledger && ledger.domains) || {}) } };
  // The audit's `shows` is an array of per-show rows ({showId, newOutletCandidates}); an id-keyed object is accepted too.
  const rows = Object.entries((audit && audit.shows) || {}).map(([k, row]) => [(row && row.showId) || k, row]);
  for (const [showId, row] of rows) {
    const city = cityOf(showId);
    if (!city) continue;
    for (const c of (row && row.newOutletCandidates) || []) {
      const domain = normDomain(c.domain || c.url);
      if (!domain || !c.url) continue;
      const prev = next.domains[domain] || { firstSeen: nowIso, shows: {}, urls: [] };
      const entry = { ...prev, shows: { ...prev.shows }, urls: [...prev.urls], lastSeen: nowIso };
      if (entry.urls.some((u) => u.url === c.url && u.showId !== showId)) continue; // one page, already counted
      entry.shows[showId] = city;
      const newShow = !entry.urls.some((u) => u.showId === showId);
      if (!entry.urls.some((u) => u.url === c.url) && (entry.urls.length < MAX_URLS_PER_DOMAIN || newShow)) {
        entry.urls.push({ url: c.url, showId, title: String(c.title || '').slice(0, 160) });
      }
      next.domains[domain] = entry;
    }
  }
  return next;
}

/** Domains due a vote: seen on MIN_SHOWS+ shows, not registered, not on the never list, not decided recently. */
function domainsToVote(ledger, regDomains, now = new Date()) {
  const out = [];
  for (const [domain, e] of Object.entries((ledger && ledger.domains) || {})) {
    if (regDomains.has(domain) || NEVER.some((re) => re.test(domain))) continue;
    if (Object.keys(e.shows || {}).length < MIN_SHOWS) continue;
    // The same URL folded under two shows is one page, not two sightings.
    if (new Set((e.urls || []).map((u) => u.showId)).size < MIN_SHOWS) continue;
    const d = e.decision;
    if (d && d.result === 'registered') continue;
    if (d && (d.result === 'not_outlet' || d.result === 'refused') && now - Date.parse(d.at) < REJECT_RECHECK_DAYS * day) continue;
    if (d && (d.result === 'split' || d.result === 'unreadable') && now - Date.parse(d.at) < SPLIT_RECHECK_DAYS * day) continue;
    out.push(domain);
  }
  // Most-seen first, so a capped run spends its votes where most reviews are waiting.
  return out.sort((a, b) => Object.keys(ledger.domains[b].shows).length - Object.keys(ledger.domains[a].shows).length || (a < b ? -1 : 1));
}

/** samples: 1-2 pages of the site, from different shows where possible, so one venue page cannot pass for an outlet. */
function buildPrompt(domain, samples) {
  const list = Array.isArray(samples) ? samples : [samples];
  return [
    'You decide whether a website should be added to a theatre review aggregator\'s list of review outlets.',
    'Answer "outlet" ONLY if the site is an independent publication (newspaper, magazine, alt-weekly, arts site, or an',
    'individual critic\'s blog) that publishes critical reviews of theatre productions written by its own critics.',
    'Answer "not_outlet" for a theatre company or venue\'s own site, ticketing or listings pages, press releases, PR',
    'or marketing, social media, aggregators of other people\'s reviews, forums, or anything that is not criticism.',
    '',
    `Site: ${domain}`,
    ...list.flatMap((sample, i) => [
      '',
      `Sample page ${i + 1} URL: ${sample.url}`,
      `Sample page ${i + 1} title: ${sample.title || '(none)'}`,
      `Sample page ${i + 1} text (truncated):`,
      '"""',
      String(sample.text || '').slice(0, list.length > 1 ? 2500 : 4000),
      '"""',
    ]),
    '',
    'Reply with JSON only: {"verdict":"outlet"|"not_outlet","name":"<the publication\'s name as it styles itself>","why":"<one short sentence>"}',
  ].join('\n');
}

function parseVerdict(text) {
  const m = String(text || '').match(/\{[^{}]*\}/);
  if (!m) return null;
  try {
    const v = JSON.parse(m[0]).verdict;
    return VERDICTS.includes(v) ? v : null;
  } catch { return null; }
}

/** The publication name a model gave in its reply, or null. */
function parseName(text) {
  const m = String(text || '').match(/\{[^{}]*\}/);
  if (!m) return null;
  try { const n = JSON.parse(m[0]).name; return typeof n === 'string' && n.trim().length >= 2 && n.trim().length <= 60 ? n.trim() : null; } catch { return null; }
}

/** The name most of the models gave (first on a tie), or null. */
function majorityName(names) {
  const counts = new Map();
  for (const n of names.filter(Boolean)) counts.set(n, (counts.get(n) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

/** Register only on a unanimous "outlet" from 2+ answering models; unanimous "not_outlet" rejects; anything else splits. */
function tally(votes) {
  const answered = votes.filter((v) => v.verdict);
  if (answered.length < 2) return 'no_quorum';
  if (answered.every((v) => v.verdict === 'outlet')) return 'registered';
  if (answered.every((v) => v.verdict === 'not_outlet')) return 'not_outlet';
  return 'split';
}

// Hub -> registry region. San Diego has no registry region yet (outlet-registry-field-shape.js
// ALLOWED_OUTLET_REGIONS), so its outlets are registered without one rather than failing validate-data.
const REGION_BY_CITY = Object.freeze({
  'chicago-il': 'chicago', 'washington-dc': 'washington-dc', 'los-angeles-ca': 'los-angeles',
  'san-diego-ca': null, 'boston-ma': 'boston', 'san-francisco-ca': 'san-francisco',
});

/**
 * The publication's name from its pages: og:site_name when a page has one, else the part of the <title> after the
 * last separator that every sample shares ("Review: X | Pacific Sun" -> "Pacific Sun"). null when neither says.
 */
function siteNameFrom(samples) {
  const og = samples.map((s) => String(s.siteName || '').trim()).find((n) => n.length >= 2 && n.length <= 60);
  if (og) return og;
  const tails = samples.map((s) => { const parts = String(s.title || '').split(/\s+[|\u2013\u2014\-:]\s+/); return parts.length > 1 ? parts[parts.length - 1].trim() : ''; });
  return tails[0] && tails[0].length <= 60 && tails.every((t) => t === tails[0]) ? tails[0] : null;
}


/**
 * A registry entry for a domain that won its vote. Tier 4 (lowest weight); region = the hub holding most of its shows
 * (omitted on a tie, or when that hub has no registry region). name = from the pages or the models; registerEntry
 * refuses an entry without one (CLAUDE.md: never take metadata from a URL).
 */
function buildEntry(domain, ledgerEntry, registry, name = null) {
  const { ALLOWED_OUTLET_REGIONS } = require('./outlet-registry-field-shape');
  const { foldDiacritics } = require('./title-match');
  const base = foldDiacritics(domain).replace(/\.(com|org|net|news|co|us|blog|substack\.com)$/i, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
  let id = base || domain.replace(/[^a-z0-9]+/gi, '-');
  for (let n = 2; registry.outlets[id]; n++) id = `${base}-${n}`;
  const counts = {};
  for (const city of Object.values(ledgerEntry.shows || {})) counts[city] = (counts[city] || 0) + 1;
  // A region only when one hub holds more than half of the site's shows: a tie or a spread means a national or
  // multi-city site (American Theatre), and a wrong region is worse than none.
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const topCity = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  const mapped = topCity && topCity[1] * 2 > total ? REGION_BY_CITY[topCity[0]] : null;
  const region = mapped && ALLOWED_OUTLET_REGIONS.has(mapped) ? mapped : undefined;
  const displayName = name;
  return {
    id,
    entry: {
      displayName,
      tier: 4,
      aliases: [...new Set([String(displayName || '').toLowerCase(), domain].filter(Boolean))],
      domain,
      ...(region ? { region } : {}),
      accessModel: 'free',
      autoOnboarded: { by: 'regional-outlet-onboarding', bro: 'BRO-9306' },
    },
  };
}

const normAlias = (a) => String(a).trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Put a buildEntry() result into the parsed registry, with the same guards outlet-registry-add-action.js uses: refuse
 * an alias another outlet owns (index or its aliases list), a domain another outlet resolves, or any wider-surface
 * name collision (outlet-alias-collision.js). The site name comes from page text, so "Variety" on a stranger's domain
 * must not hijack a real outlet. Mutates registry on success. Returns {ok:true} or {ok:false, reason}.
 */
function registerEntry(registry, id, entry, nowIso) {
  const { wouldCauseAliasCollision } = require('./outlet-alias-collision');
  const outlets = registry.outlets;
  const index = registry._aliasIndex || (registry._aliasIndex = {});
  if (!entry.displayName) return { ok: false, reason: 'no publication name from its pages or the models (a name is never made from the URL)' };
  if (outlets[id]) return { ok: false, reason: `id ${id} already taken` };
  if (registeredDomains(registry).has(normDomain(entry.domain))) return { ok: false, reason: `domain ${entry.domain} already resolves to an outlet` };
  const aliases = [...new Set(entry.aliases.map(normAlias))];
  for (const a of aliases) {
    if (index[a] && index[a] !== id) return { ok: false, reason: `alias "${a}" belongs to ${index[a]}` };
    const clash = Object.entries(outlets).find(([oid, o]) => oid !== id && o && (o.aliases || []).some((x) => normAlias(x) === a));
    if (clash) return { ok: false, reason: `alias "${a}" belongs to ${clash[0]}` };
  }
  const full = { ...entry, aliases };
  if (wouldCauseAliasCollision(outlets, index, id, full)) return { ok: false, reason: `"${id}" collides with an existing outlet name or alias` };
  outlets[id] = full;
  for (const a of aliases) index[a] = id;
  const lastChange = `BRO-9306: auto-onboarded ${id} (tier ${entry.tier}) by unanimous model vote`;
  registry._meta = { ...(registry._meta || {}), lastUpdated: nowIso, lastChange };
  // The file also carries top-level lastUpdated/lastChange, which hand edits keep current; keep them in step.
  if ('lastUpdated' in registry) registry.lastUpdated = nowIso;
  if ('lastChange' in registry) registry.lastChange = lastChange;
  return { ok: true };
}

module.exports = {
  MIN_SHOWS, REJECT_RECHECK_DAYS, SPLIT_RECHECK_DAYS, REGION_BY_CITY,
  normDomain, registeredDomains, foldAudit, domainsToVote, buildPrompt, parseVerdict, tally, parseName, majorityName, siteNameFrom, buildEntry, registerEntry,
};
