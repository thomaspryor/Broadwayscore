/**
 * Newsletter editorial checks (BRO-9685).
 *
 * The Sunday review checked that every number in the draft was TRUE, and Tom
 * still found four things on Dec 20 2026 that a reader would notice first:
 *   - the Rave and Pan quotes were cut off ("This is not merely one of the
 *     finest productions..." with no "but"; a Pan that was mostly the show's
 *     own publicity in nested quotes),
 *   - Penelope got 4 new reviews that week and was only in Trending, not
 *     featured,
 *   - the subject led with Wild Rose (60, 16 reviews) while A View from the
 *     Bridge had as many reviews and scored 86,
 *   - (judgment, not code: badges that look off-design; see the prompt).
 *
 * These are pure functions. pre-send-check.mjs turns each finding into a
 * banner note, and the Sunday review prompt treats every banner note as a
 * work item, so a finding here reaches a person or a fix, never silence.
 * Kill switch: NEWSLETTER_EDITORIAL_CHECKS_DISABLED=1 (in pre-send-check).
 */

const { foldDiacritics } = require('./title-match');
const { isReturnRun, venueKey } = require('./return-run');
const { currentRunSlugs } = require('./current-run');

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const decode = (s) => String(s)
  .replace(/<[^>]+>/g, '')
  .replace(/&quot;|&#34;|&ldquo;|&rdquo;|&#8220;|&#8221;/g, '"')
  .replace(/&#39;|&#8217;|&#8216;|&rsquo;|&lsquo;|&apos;/g, "'")
  .replace(/&amp;/g, '&')
  .replace(/&nbsp;/g, ' ')
  .replace(/[\u201C\u201D]/g, '"')
  .replace(/[\u2018\u2019]/g, "'")
  .replace(/\s+/g, ' ')
  .trim();

/** Every featured quote in the email body: text between &ldquo; and &rdquo;. */
function extractFeaturedQuotes(html) {
  const out = [];
  for (const m of String(html).matchAll(/&ldquo;([\s\S]*?)&rdquo;/g)) {
    const text = decode(m[1]);
    if (text.length >= 20) out.push(text);
  }
  return out;
}

/**
 * Why a quote reads as cut off or unusable as a featured pull quote.
 * Returns [] when it reads as a complete thought in the critic's own words.
 */
function quoteProblems(quote) {
  const q = decode(quote);
  const problems = [];
  if (!q) return problems;
  // "not merely X" / "not only X" sets up a "but Y" the excerpt dropped.
  const setup = q.match(/\bnot (merely|only|just|simply)\b/i);
  // "not simply entertaining, it is invigorating" completes the contrast with
  // a comma clause; only a sentence with no second half is cut off.
  const rest = setup ? q.slice(setup.index + setup[0].length) : '';
  if (setup && !/\b(but|also|rather)\b/i.test(rest) && !/,\s+\S+\s+\S+\s+\S+/.test(rest)) {
    problems.push(`sets up "${setup[0]} ..." but the "but ..." half was cut off`);
  }
  const quoteMarks = (q.match(/"/g) || []).length;
  if (quoteMarks % 2 === 1) problems.push('has an unmatched quotation mark');
  // Share of the text that is someone ELSE's words in nested quotes (the
  // show's publicity, a character's line): the critic's verdict is missing.
  let nested = 0;
  for (const m of q.matchAll(/"([^"]+)"/g)) if (!looksLikeTitle(m[1])) nested += m[1].length;
  if (q.length && nested / q.length >= 0.35) {
    problems.push(`is mostly words the critic is quoting from someone else (${Math.round((100 * nested) / q.length)}% inside inner quotes), not the critic's own verdict`);
  }
  if (/(\.\.\.|…)["')\s]*$/.test(q)) problems.push('ends with an ellipsis (cut off)');
  else if (!/[.!?]["')\]]*$/.test(q)) problems.push('does not end a sentence');
  if (/^[a-z]/.test(q) || /^(and|but|or|which|who|because)\b/i.test(q)) {
    problems.push('starts mid-sentence');
  }
  return problems;
}

// A nested quote that is a title ("A View from the Bridge", "Significant
// Other") is the critic naming a work, not borrowing someone's words.
const SMALL_WORDS = /^(a|an|the|of|and|or|in|on|at|to|for|from|with|by|is)$/i;
function looksLikeTitle(span) {
  const t = span.trim().replace(/[,.;:!?]+$/, '');
  if (!t || /[.;!?]/.test(t)) return false;
  const words = t.split(/\s+/);
  if (words.length > 8) return false;
  return words.every((w, i) => /^[A-Z0-9'&(]/.test(w) || (i > 0 && SMALL_WORDS.test(w)));
}

function quoteCompletenessFindings(html) {
  const notes = [];
  for (const q of extractFeaturedQuotes(html)) {
    const p = quoteProblems(q);
    if (p.length) {
      const short = q.length > 90 ? `${q.slice(0, 87)}...` : q;
      notes.push(`Quote "${escapeHtml(short)}" ${p.join('; ')}. Pick a complete, punchy line from the same review (or another review) before sending.`);
    }
  }
  return notes;
}

const MARKETS = {
  broadway: ['broadway', 'off-broadway'],
  'west-end': ['west-end', 'off-west-end'],
};

function editionMarkets(edition) {
  return MARKETS[edition === 'west-end' ? 'west-end' : 'broadway'];
}

/** reviews published in [weekStart, weekEnd] (weekEnd is the Sunday send day), per show. */
function weekReviewCounts(reviews, weekStart, weekEnd) {
  const counts = new Map();
  for (const r of reviews || []) {
    if (!r || r.assignedScore == null) continue;
    // Same exclusions as the scored pipeline: these rows never count.
    if (r.wrongProduction || r.wrongShow || r.isRoundupArticle) continue;
    // Date-only compare: a timestamped Sunday review ("2026-12-20T09:00Z")
    // must still fall inside a window that ends on "2026-12-20".
    const d = String(r.publishDate || '').slice(0, 10);
    if (!d || d < weekStart || d > weekEnd) continue;
    counts.set(r.showId, (counts.get(r.showId) || 0) + 1);
  }
  return counts;
}

/**
 * A show in this edition's markets that drew several new reviews this week but
 * is not featured (not an opening card, not in the lede/subject). Being listed
 * in Trending or Coming Up does not count as featured: Penelope was in Trending
 * on Dec 20 and Tom still asked why it wasn't in the roundup.
 */
function missingStoryFindings({ meta, reviews, shows, scoreOf, minNewReviews = 4 }) {
  if (!meta || !meta.weekStart || !meta.weekEnd) return ['Missing-story check could not run: the draft meta has no weekStart/weekEnd. Re-run refresh-drafts.sh.'];
  const markets = editionMarkets(meta.edition);
  const featured = new Set([...(meta.openingShows || []), ...(meta.ledeShows || [])].map((s) => s && s.id));
  const byId = new Map((shows || []).map((s) => [s.id, s]));
  const counts = weekReviewCounts(reviews, meta.weekStart, meta.weekEnd);
  const missed = [];
  for (const [id, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    if (n < minNewReviews || featured.has(id)) continue;
    const s = byId.get(id);
    if (!s || !markets.includes(s.category)) continue;
    // Opera has its own section and voice in the newsletter (generate.mjs isOperaShow).
    if (s.type === 'opera') continue;
    // Long-running shows pick up stray reviews; only recent openings are news.
    if (s.openingDate && s.openingDate < addDays(meta.weekStart, -28)) continue;
    const score = scoreOf ? scoreOf(id) : null;
    missed.push(`"${escapeHtml(s.title)}" (${n} new${score != null ? `, now ${Math.round(score)}/100` : ''})`);
  }
  if (!missed.length) return [];
  // One note, not one per show: the banner is read on a phone.
  return [`Drew new reviews this week but not featured as an opening or in the subject/intro: ${missed.join(', ')}. Feature the ones readers would expect, or say why they stay out.`];
}

/**
 * A card that says "Opened" for a show whose earlier run in the same city ended
 * within about a year (Dec 29 2026: The Choir of Man, back at a new theatre 11
 * months after its long West End run). The dates cannot tell a return from a
 * transfer or a new staging of the same title, so someone decides per show: a
 * row in the `reopened` list of editorial-overrides.json settles it for good.
 */
function returnRunFindings({ meta, shows, decisions }) {
  const cityOf = (c) => (/west-end/.test(c || '') ? 'london' : /broadway/.test(c || '') ? 'new-york' : null);
  const decided = new Set((decisions || []).filter((o) => o && typeof o.reopened === 'boolean').map((o) => o.showId));
  const byId = new Map((shows || []).map((s) => [s.id, s]));
  const day = (d) => Date.parse(d) / 86400000;
  // A second run can be stored as "Pride - Bridge Theatre".
  const plain = (x) => norm(x.venue && String(x.title).endsWith(` - ${x.venue}`) ? x.title.slice(0, -(x.venue.length + 3)) : x.title);
  const asks = [];
  for (const ref of (meta && meta.openingShows) || []) {
    const s = byId.get(ref && ref.id);
    const city = s && cityOf(s.category);
    if (!city || !s.openingDate || s.type === 'opera' || decided.has(s.id) || isReturnRun(s)) continue;
    const runs = (shows || []).filter((o) => o.id !== s.id && cityOf(o.category) === city && plain(o) === plain(s));
    const prior = [...runs, ...(s.priorRuns || [])]
      .map((r) => ({ theatre: r.venue, closed: r.closingDate, gap: day(s.openingDate) - day(r.closingDate) }))
      // Under three months at another theatre is a transfer.
      .filter((r) => r.gap <= 400 && r.gap >= (venueKey(s.venue) && venueKey(r.theatre) === venueKey(s.venue) ? 0 : 90))
      .sort((a, b) => a.gap - b.gap)[0];
    if (prior) asks.push(`"${escapeHtml(s.title)}" (${s.id}; earlier run at ${escapeHtml(prior.theatre || 'an unknown theatre')} closed ${prior.closed})`);
  }
  if (!asks.length) return [];
  return [`Says Opened, but an earlier run closed within about a year: ${asks.join(', ')}. Add each to the "reopened" list in scripts/newsletter/editorial-overrides.json as {showId, reopened, approvedBy}: true if the same production came back, false for a transfer or a new staging.`];
}

/**
 * A link to a run that has closed while the same production is playing now
 * (Dec 29 2026: Trending sent readers to the fall Degenerates page, BRO-10355).
 */
function closedRunLinkFindings({ html, shows }) {
  const slugs = (shows || []).map((s) => s && s.slug);
  const live = new Set(slugs);
  const current = currentRunSlugs(shows);
  const linked = new Set([...String(html || '').matchAll(/\/show\/([a-z0-9-]+)/gi)].map((m) => m[1].toLowerCase()));
  const bad = [...linked].filter((slug) => live.has(slug) && current.has(slug));
  if (!bad.length) return [];
  return [`Links to an earlier run that has closed, while the show is playing now: ${bad.map((s) => `/show/${s} (should be /show/${current.get(s)})`).join(', ')}`];
}

/**
 * Two labels with nothing between them. They look separate on screen, but the
 * plain-text copy, screen readers and inbox previews read one word,
 * "PLAYREOPENED" (BRO-10355).
 */
function joinedLabelFindings(html) {
  const label = '<span[^>]*\\bclass="[^"]*\\b[mg]p\\b[^"]*"[^>]*>([^<]*)</span>';
  const joined = new Set([...String(html || '').matchAll(new RegExp(`${label}(?=${label})`, 'g'))].map((m) => `${m[1]}${m[2]}`));
  if (!joined.size) return [];
  return [`Labels run together with no space in the plain-text copy: ${[...joined].join(', ')}. Build the row with pillRow() in scripts/newsletter/pill-row.mjs.`];
}

function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Fold accents first so "Les Misérables" in a subject matches its title.
const norm = (s) => foldDiacritics(decode(s)).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * The subject leads with a show while another featured opening drew at least
 * as many reviews this week and scored clearly higher (Dec 20: Wild Rose 60
 * from 16 in the subject, A View from the Bridge 86 from 16 this week).
 */
function subjectLeadFindings({ meta, reviews, shows, scoreOf, minScoreGap = 10 }) {
  if (!meta || !meta.subject || !scoreOf) return [];
  if (!meta.weekStart || !meta.weekEnd) return ['Subject-lead check could not run: the draft meta has no weekStart/weekEnd.'];
  const subj = ` ${norm(meta.subject)} `;
  const byId = new Map((shows || []).map((s) => [s.id, s]));
  const counts = weekReviewCounts(reviews, meta.weekStart, meta.weekEnd);
  const titleOf = (ref) => (byId.get(ref.id) || ref).title || '';
  // Subjects use short names ("Penelope" for "Penelope: An Epic New
  // Musical"), so match the full title, the ref's own title, or the part
  // before a colon or dash.
  const namesFor = (ref) => {
    const names = new Set();
    for (const t of [titleOf(ref), ref.title || '']) {
      if (!t) continue;
      names.add(norm(t));
      const head = t.split(/\s*[:\u2013\u2014]\s+|\s+-\s+/)[0];
      if (head && norm(head).length >= 4) names.add(norm(head));
    }
    return [...names].filter(Boolean);
  };
  // A weaker show leading the intro is the same miss as leading the subject
  // (Dec 20: the subject was fixed but the intro still opened on Wild Rose at
  // 60 over A View from the Bridge at 87).
  const inSubjectIds = new Set((meta.ledeShows || [])
    .filter((r) => r && namesFor(r).some((n) => subj.includes(` ${n} `))).map((r) => r.id));
  const markets = editionMarkets(meta.edition);
  const inMarket = (r) => markets.includes((byId.get(r.id) || r).category);
  // The intro lead is the in-market opening named first in the intro text
  // itself (meta.lede). ledeShows is a coverage list, not in reading order, so
  // its position says nothing about which show leads. No lede text: skip.
  const lede = ` ${norm(meta.lede || '')} `;
  let introLead = null;
  if (lede.trim()) {
    let best = Infinity;
    for (const r of meta.openingShows || []) {
      if (!r || !r.id || !inMarket(r)) continue;
      for (const n of namesFor(r)) {
        const i = lede.indexOf(` ${n} `);
        if (i >= 0 && i < best) { best = i; introLead = r; }
      }
    }
  }
  // The intro lead is checked against every other opening even when the
  // subject also names it (a subject naming both Wild Rose and Bridge does
  // not excuse an intro that opens on Wild Rose); it gets one note, not two.
  const introId = introLead ? introLead.id : null;
  const inSubject = (meta.ledeShows || []).filter((r) => r && r.id && inSubjectIds.has(r.id) && r.id !== introId);
  if (introLead) inSubject.push(introLead);
  if (!inSubject.length) return [];
  // A subject that names two shows has chosen both, so neither is the other's
  // rival. The intro lead is measured against every other opening, including
  // shows the subject names.
  const rivalsFor = (lead) => (meta.openingShows || []).filter((r) => r && r.id !== lead.id && inMarket(r)
    && (lead.id === introId || !inSubjectIds.has(r.id)));
  const notes = [];
  for (const lead of inSubject) {
    const ls = scoreOf(lead.id);
    const ln = counts.get(lead.id) || 0;
    if (ls == null) {
      notes.push(`Subject-lead check could not run for "${escapeHtml(titleOf(lead))}": no critic score found. Check the subject and intro by eye.`);
      continue;
    }
    const better = rivalsFor(lead)
      .map((r) => ({ r, s: scoreOf(r.id), n: counts.get(r.id) || 0 }))
      .filter((x) => x.s != null && x.n >= ln && x.s - ls >= minScoreGap)
      .sort((a, b) => b.n - a.n || b.s - a.s)[0];
    if (better) {
      const where = lead.id !== introId ? 'Subject leads'
        : (inSubjectIds.has(lead.id) ? 'The subject and intro lead' : 'The intro leads');
      notes.push(`${where} with "${escapeHtml(titleOf(lead))}" (${Math.round(ls)}/100, ${ln} reviews this week), but "${escapeHtml(titleOf(better.r))}" got ${better.n} reviews this week and scored ${Math.round(better.s)}. Lead with the bigger story, or say why not.`);
    }
  }
  return notes;
}

module.exports = {
  extractFeaturedQuotes,
  quoteProblems,
  quoteCompletenessFindings,
  missingStoryFindings,
  returnRunFindings,
  closedRunLinkFindings,
  joinedLabelFindings,
  subjectLeadFindings,
  weekReviewCounts,
};
