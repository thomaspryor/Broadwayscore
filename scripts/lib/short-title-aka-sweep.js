'use strict';
/**
 * short-title-aka-sweep.js (BRO-9372)
 *
 * The readiness check's short-title test (press-title-coverage.js, BRO-7778) only ran the day before
 * opening, so every "Performer Name: Show Title" booking (Anthony DeVito BRO-9028, Bill Bailey BRO-9372)
 * became a last-minute card. This sweeps every show opening within a window so the akaTitles fix plan is
 * written weeks ahead. Pure: shows in, rows and an audit-alert decision out.
 */
const { shortTitleCoverage } = require('./press-title-coverage');
const { buildAuditAlert } = require('./audit-alert');

const CONDITION_KEY = 'short-title-aka:gaps';
// Pre-opening only: the alias matters before reviews drop. An open show already has its reviews, and adding a
// short title then can only pull in noise ("One Day" for "One Day – The Musical" is also a TV series). A show
// whose status lags its date stays in for a day past opening; the readiness check covers the night itself.
const SWEEP_STATUSES = new Set(['announced', 'upcoming', 'previews']);
const PAST_OPENING_DAYS = 1;
const DAY_MS = 86400000;

/**
 * Shows opening within `days` (and not more than PAST_OPENING_DAYS past) whose short title is not admitted by the
 * matchers but could be, by adding it to akaTitles.
 * A show the coverage check throws on lands in `errors`, never silently in "clean": the caller must not
 * resolve the alert on a run that could not judge every show.
 * @returns {{rows: Array<{id:string, lead:string, status:string, openingDate:string, days:number, akaTitles:string[]}>, errors: Array<{id:string, message:string}>}}
 *   rows soonest first
 */
function shortTitleAkaGaps(shows, { now = Date.now(), days = 30 } = {}) {
  if (!Number.isFinite(days) || days < 0) throw new Error(`days must be a non-negative number, got ${days}`);
  // shows.json is { _meta, shows: [...] }; accept it or the bare array. Anything else is an error, never a clean [].
  const list = Array.isArray(shows) ? shows : (shows && Array.isArray(shows.shows) ? shows.shows : null);
  if (!list) throw new Error('shows must be an array or shows.json\'s { shows: [...] }');
  const rows = [];
  const errors = [];
  for (const show of list) {
    if (!show || !SWEEP_STATUSES.has(show.status) || !show.openingDate) continue;
    const opensIn = (Date.parse(show.openingDate) - now) / DAY_MS;
    if (!Number.isFinite(opensIn) || opensIn < -PAST_OPENING_DAYS || opensIn > days) continue;
    let cov;
    try { cov = shortTitleCoverage(show, list); } catch (err) { errors.push({ id: String(show.id), message: err.message }); continue; }
    if (!cov.akaPossible || (cov.status !== 'near-miss' && cov.status !== 'gap')) continue;
    const akaTitles = Array.isArray(show.akaTitles) ? show.akaTitles.filter((t) => typeof t === 'string') : [];
    rows.push({ id: show.id, lead: cov.lead, status: cov.status, openingDate: show.openingDate, days: Math.round(opensIn * 10) / 10, akaTitles });
  }
  return { rows: rows.sort((a, b) => a.days - b.days), errors };
}

/** The new-fix-plan.js command that adds every row's short title to akaTitles, keeping the aliases it has. */
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
function fixPlanCommand(rows, id = 'bro-N') {
  const edits = rows.map((r) => shq(`--edit=${r.id}.akaTitles=${JSON.stringify([...new Set([...(r.akaTitles || []), r.lead])])}`));
  return `node scripts/new-fix-plan.js ${shq(`--id=${id}`)} ${shq(`--summary=Add short-title akaTitles (${rows.map((r) => r.lead).join(', ')})`)} ${edits.join(' ')} --risk=low`;
}

function decideShortTitleAkaAlert(rows) {
  return buildAuditAlert({
    conditionKey: CONDITION_KEY,
    rows: rows.map((r) => `${r.id} opens ${r.openingDate} (${r.days}d): add akaTitles ["${r.lead}"] (${r.status})`),
    title: (n) => `Short-title akaTitles missing for ${n} show(s) opening soon`,
    intro: 'Reviews headlined with only the short title (usually the performer\'s name) are not admitted for these shows, and the readiness check fails the day before opening.',
    hint: 'Skip a short title that is a common phrase or another work\'s name (a film, book or TV series): note why on the card instead of adding it. Run node scripts/audit-short-title-aka.js --plan-cmd=bro-N (your card id) and run the new-fix-plan.js command it prints, land the plan, then apply it with the execute-approved-fix.yml command new-fix-plan.js prints. Done when node scripts/check-alert-condition-absent.js on short-title-aka:gaps passes after the next daily sweep.',
    resolveReason: 'every show opening soon admits its short title',
  });
}

module.exports = { shortTitleAkaGaps, fixPlanCommand, decideShortTitleAkaAlert, CONDITION_KEY };
