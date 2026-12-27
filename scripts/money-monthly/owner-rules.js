/**
 * Tom's standing rules for the Profitability Scorecard email, in one place (BRO-9171, Dec 16).
 *
 * He gave the same notes over 10+ rounds (caveat text, decimals, labels, tile shape). Every rule a
 * machine can check lives here as a check, and generate.mjs and send-preview.mjs refuse to write or
 * send a draft that fails any of them. Rules that need eyes (phone-width look, independent review)
 * are listed in MANUAL and in OWNER-RULES.md; do them before Tom sees a draft.
 *
 * Add a rule here the same turn Tom gives a new note, with a red case in the test.
 */
const text = (html) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

// Caveat and explainer phrasing Tom has cut (Dec 15 "too much explanatory text", Dec 16 "unnecessary caveat text again").
// A show card's title link (the renderer's showRow).
const TITLE_LINK = /\/show\/([^?"]+)\?[^"]*" style="color:[^"]*;text-decoration:none;font-weight:600;font-size:16px/g;

const CAVEATS = [
  /our estimate where/i, /like for like/i, /apples to apples/i, /as the Broadway League counts/i, /Memorial Day/i,
  /where a trade outlet/i, /Ranges are our/i, /so seasons compare/i, /share in the profits/i, /\bNote:/,
  /estimates? (?:are|is) (?:approximate|rough|ours)/i, /takings in the same weeks/i, /may (?:differ|change|not reflect)/i, /for illustration/i,
  /\bwe show that instead\b/i, /\bsince the season began\b/i,
  // Dec 18 (Tom: "How did this stupid caveat language sneak in again?!"): sentences explaining how the rows or reasons add up.
  /\badd up to\b/i, /\bcounts? (?:in|as) (?:one|more than one)\b/i, /\beven if it is still\b/i, /\bso (?:the|they) (?:rows|do not|don't)\b/i,
];
const LEAD_MAX_WORDS = 14;

const RULES = [
  { id: 'no-caveats', rule: 'No caveat or explainer text (definitions of how numbers are made, footnotes, "our estimate where...").',
    check: (html) => CAVEATS.filter((re) => re.test(text(html))).map((re) => `caveat text matches ${re}`) },
  { id: 'short-leads', rule: `Section intro lines are at most ${LEAD_MAX_WORDS} words.`,
    check: (html) => [...html.matchAll(/padding:10px 0 2px">([\s\S]*?)<\/div>/g)].map((m) => text(m[1]).trim()).filter((t) => t.split(' ').length > LEAD_MAX_WORDS).map((t) => `intro too long: "${t.slice(0, 80)}"`) },
  { id: 'no-em-dash', rule: 'No em dashes.', check: (html) => (/—/.test(html) ? ['em dash in copy'] : []) },
  { id: 'whole-big-numbers', rule: 'Totals of $100M or more, and ticket counts in the millions, are whole numbers ($981M, 7,792,000), never $980.6M, $1.04B or 7.79M; no trailing .0 ($17M, not $17.0M).',
    check: (html) => { const t = text(html); return [...t.matchAll(/\$\d{3,}(?:,\d{3})*\.\d+M|\$\d+(?:\.\d+)?B\b|(?<![$\d.,])\d+\.\d+M\b|\$\d+\.0[MK]\b/g)].map((m) => `decimal big number: ${m[0]}`); } },
  { id: 'capitalized-designations', rule: 'Designations are written as the site names them (Flop, Fizzle, Recouped), never lowercase.',
    check: (html) => [...text(html).matchAll(/Likely outcome: (flop|fizzle|recouped|did not recoup)/g)].map((m) => `lowercase designation: ${m[1]}`) },
  { id: 'recouped-pills', rule: 'Every recouped show keeps its clear green RECOUPED pill.',
    check: (html, issue) => { const n = issue ? issue.sections.recoupments.length : 0; const pills = (html.match(/text-transform:uppercase[^>]*>Recouped</gi) || []).length; return pills < n ? [`${n} recoupments but ${pills} RECOUPED pills`] : []; } },
  { id: 'square-thumbnails', rule: 'Show pictures are square thumbnails (56px), never 2:3 posters.',
    check: (html) => [...html.matchAll(/<img [^>]*src="[^"]*\/images\/shows\/[^"]*"[^>]*>/g)].filter((m) => { const w = /width="(\d+)"/.exec(m[0]); const h = /height="(\d+)"/.exec(m[0]); return !w || !h || w[1] !== h[1]; }).map((m) => `non-square show image: ${m[0].slice(0, 90)}`) },
  { id: 'closing-outcome', rule: 'A show closing within 120 days that has not recouped says its likely outcome (Flop, Fizzle or Recouped), read from the figure its row shows.',
    // Reads the rendered HTML: each such show's own row must print "Likely outcome:".
    check: (html, issue, { commercial } = {}) => {
      if (!issue || !commercial) return [];
      const { expectedOutcome, closesSoon } = require('./lib.js');
      const lists = [issue.sections.estimates, issue.sections.closings, issue.closingWatch, issue.closingUnrecouped, issue.atRisk];
      const due = new Map();
      for (const r of lists.flat()) if (r && r.slug && closesSoon(r.closes, issue.window.end) && expectedOutcome(commercial[r.slug], r.site)) due.set(r.slug, r.title);
      const cards = [...html.matchAll(TITLE_LINK)];
      const out = [];
      for (const [slug, title] of due) {
        const i = cards.findIndex((m) => m[1] === slug);
        const row = i < 0 ? '' : html.slice(cards[i].index, i + 1 < cards.length ? cards[i + 1].index : html.length);
        if (!/Likely outcome:/.test(row)) out.push(`${title} closes soon without a likely outcome in its row`);
      }
      return out;
    } },
  { id: 'no-repeats', rule: 'A show appears in one card only ("Every other running show" skips shows carded above).',
    check: (html) => { const seen = new Map(); for (const m of html.matchAll(TITLE_LINK)) seen.set(m[1], (seen.get(m[1]) || 0) + 1); return [...seen].filter(([, n]) => n > 1).map(([s, n]) => `${s} carded ${n} times`); } },
  { id: 'months-short', rule: 'Recoupment time reads "after 21 mos".', check: (html) => (/after \d+ months/.test(text(html)) ? ['"after N months" should be "after N mos"'] : []) },
  { id: 'brand', rule: 'Brand is "Profitability Scorecard" with the Broadway Scorecard wordmark at the top, and a button to the scorecard near the top.',
    check: (html) => { const out = []; if (!/Profitability Scorecard/.test(html) || /Squad/.test(html)) out.push('brand name wrong'); if (!/>Broadway<\/span><span[^>]*>Scorecard</.test(html.slice(0, 6000))) out.push('wordmark missing at top'); if (/Open the Profitability Scorecard/.test(html.slice(0, Math.floor(html.length * 0.3)))) out.push('scorecard button at the top (owner Dec 18: remove it)'); return out; } },
  { id: 'why-by-show-group', rule: 'Why gross moved opens with up to four findings (a bold lead and one short sentence of numbers each, 40 words at most), then a comparison where every row is one kind of show against the same kind last season (long runners, second-season shows, new open-ended shows, new limited runs), each with its dollars and percent; never just new / closed / running in both.',
    // Owner (Dec 17): "a more thoughtful comparison"; "Why is there no comp for this?"; "You are a Broadway
    // analyst ... lacking any new real insight"; "Now you added a wall of text again".
    check: (html) => {
      const t = text(html);
      if (!/Why gross is (?:down|up|level)/.test(t)) return [];
      const out = [];
      if (/Shows running in both|New shows \d|Shows that closed|Shows with a partial run|still running/.test(t)) out.push('old breakdown (new / closed / both, or a row with no comparison)');
      if (!/By how long shows have been running/.test(t) || !/Long runners \((?:third|fourth) season|Shows in their second season|New open-ended shows|New limited runs/.test(t)) out.push('no rows by kind of show');
      const finds = [...html.matchAll(/&bull;<\/td><td[^>]*>([\s\S]*?)<\/td><\/tr>/g)].map((m) => text(m[1]).trim());
      if (/Why gross is (?:down|up)/.test(t) && !finds.length) out.push('no findings above the rows');
      if (finds.length > 4) out.push(`${finds.length} findings (4 at most)`);
      for (const f of finds) { const w = f.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length; if (w > 40) out.push(`a finding is ${w} words (40 at most)`); }
      return out;
    } },
  // Owner (Dec 18): "Why isn't the table at the top or the bottom?" and "The numbers don't add up".
  { id: 'season-table-first', rule: 'The season table comes before every list of shows, with one row per show (no explainer line).',
    check: (html) => {
      const at = html.search(/This season (?:vs last season|so far)/);
      if (at < 0) return [];
      const out = [];
      const lists = ['>Recouped<', '>Closed<', '>Closing Watch<', '>At Risk<'].map((h) => html.indexOf(h)).filter((i) => i >= 0);
      if (lists.some((i) => i < at)) out.push('season table below a list of shows');
      if (/Still running</.test(html)) out.push('season table rows not one per show');
      return out;
    } },
  // Owner (Dec 18): "Remove this. Get straight to the content."
  { id: 'content-first', rule: 'Nothing but the masthead sits above the first section; the term definitions go at the end.',
    check: (html) => { const g = html.indexOf('money raised to open a show'); const first = html.search(/This season (?:vs last season|so far)|>Recouped<|>Closed</); return g >= 0 && first >= 0 && g < first ? ['definitions above the content'] : []; } },
  // Dec 18 full audit (Tom: "Every time I look there's an error"). Each is a class the audit found.
  { id: 'swing-why', rule: 'A finding that one show moved gross gives its price change only together with its ticket change (and neither when the attendance was filled in); never "the change is price" alone.',
    check: (html) => {
      const t = text(html);
      const m = /alone (?:fell|rose) \$[\d.,]+[MK]?\.(.{0,400})/.exec(t);
      if (!m) return [];
      const out = [];
      if (/so the change is price/.test(t)) out.push('"so the change is price" without the ticket count');
      if (/average ticket/.test(m[1]) && !/sold (?:about as many|\d+% (?:fewer|more)) tickets/.test(m[1])) out.push('one-show swing gives the price change without the ticket count');
      return out;
    } },
  { id: 'season-table-commercial', rule: 'The season table counts commercial shows and says so in its first row ("Commercial shows opened").',
    check: (html) => (/This season (?:vs last season|so far)/.test(html) && !/Commercial shows opened/.test(html) ? ['season table does not say it counts commercial shows'] : []) },
  { id: 'group-labels-true', rule: 'The open-ended group is "New open-ended shows" (a show that later set a closing date stays in it).',
    check: (html) => (/New shows with no set closing date/.test(html) ? ['"New shows with no set closing date" lists shows that have one'] : []) },
  { id: 'personal-note', rule: 'The email ends with Tom\'s personal note (numbers are estimates, tell me if one is wrong), signed "Tom" (Dec 18).',
    check: (html) => (/You signed up for the Profitability Scorecard/.test(html) && !/let me know\.[\s\S]{0,200}making sense of making cents-on-the-dollar on Broadway,<br>Tom</.test(html) ? ['missing Tom\'s closing note'] : []) },
  { id: 'running-not-recouped-bold', rule: 'The running list says "not recouped" in bold.', check: (html) => (/Every (?:other )?running show/.test(html) && !/<b[^>]*>not recouped<\/b>/.test(html) ? ['"not recouped" not bold'] : []) },
];

// Rules a person checks (Claude, before Tom sees a draft). OWNER-RULES.md has the same list.
const MANUAL = [
  'Phone width: node /tmp w375/w390 width check shows no overflow, and screenshots at 390px of the WHOLE email were looked at.',
  'An independent reviewer looked at the screenshots before Tom.',
  'Show Tom images, never descriptions of visuals, with a decision card in the same turn.',
  'One fresh [DRAFT] per round, sent only through send-preview.mjs (never a broadcast).',
  'Tom sends this email to readers himself, by hand. A session never sends it, never offers to, and never asks him to approve a send (Dec 16).',
  'Weekly costs from private sources show only as ranges (enforced by bro-9171-private-cost-range.test.mjs).',
];

function checkEmail(html, issue = null, helpers = {}) {
  const problems = [];
  for (const r of RULES) for (const p of r.check(html, issue, helpers)) problems.push({ id: r.id, problem: p });
  return problems;
}

module.exports = { RULES, MANUAL, CAVEATS, LEAD_MAX_WORDS, checkEmail, text };
