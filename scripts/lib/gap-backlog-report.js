'use strict';
/**
 * gap-backlog-report.js — the owner's "Review Text Backlog" page, built from the
 * gap-recovery driver's dry-run plan + the attempt ledger (BRO-8529 item 5; a port of
 * the one-off ~/Documents/claude-outputs/text-backlog-2026-11-24/build-report.py, which
 * this replaces). Pure: the CLI (scripts/gap-backlog-report.js) does the IO.
 *
 * Status per review (first match wins):
 *   Recovered                     a recovered ledger row and the review is no longer an open gap
 *   Recovered, still short        recovered once, still an open gap (queued again)
 *   Recovered, waiting to upload  last row pending_push
 *   Parked: <why>                 open, nothing left to try now (gap-terminal.openDisposition)
 *   Tried, not found yet          ledger tries, none recovered
 *   Tried by older tools          only pre-ledger tries (plan `attempts`)
 *   Not tried yet                 nothing at all
 */

const ST = Object.freeze({
  REC: 'Recovered',
  RQ: 'Recovered, still short (queued again)',
  PEND: 'Recovered, waiting to upload',
  PARK: 'Parked',
  TN: 'Tried, not found yet',
  OLD: 'Tried by older tools (before Nov 9)',
  NT: 'Not tried yet',
});
const STATUS_ORDER = [ST.REC, ST.RQ, ST.PEND, ST.PARK, ST.TN, ST.OLD, ST.NT];
const STATUS_CSS = { [ST.REC]: 'g', [ST.RQ]: 'y', [ST.PEND]: 'y', [ST.PARK]: 'p', [ST.TN]: 'r', [ST.OLD]: 'o', [ST.NT]: 'n' };

const PARKED_LABEL = Object.freeze({
  probably_complete: 'probably complete already (flag check)',
  excluded: 'wrong show or production on file',
  adapter_off: 'logged-in browser switched off for this outlet',
  recheck_recent: 'every way tried, kept open (recent show, never written off)',
  given_up_historic: 'every way tried, older show (no longer retried; closed nightly once the evidence rule is met)',
  parked_low_impact: "older closed show: its full text could not change the show's score (rechecked nightly)",
});
const REASON = {
  'rejected:not_longer': 'Found a copy, but it was no longer than what we have',
  'rejected:not_materially_longer': 'Found a copy, only slightly longer than what we have',
  'no_evidence:archive_empty': 'Web archive has no saved copy',
  'no_evidence:fetch_error': 'Page would not load',
  'non_evidence:budget_capped': 'Skipped: paid-scrape budget used up',
  'no_evidence:url_not_found': 'Searched, could not find the review online',
  'rejected:show_not_mentioned': 'Page found was not about this show',
  'no_evidence:url_not_found_404': 'Link is dead and no new link found',
  'rejected:extractor_null': 'Page loaded but no review text could be read',
  'no_evidence:url_found_unreadable': 'Found the link, page unreadable',
  'rejected:garbage': 'Page was junk (menus, ads)',
  'rejected:archive_thin_copy': 'Archive copy was too short',
};
const CLASS = {
  NO_URL: 'No link on file', GARBAGE_PAGE: 'Saved text is junk', URL_WRONG_PAGE: 'Link points to the wrong page',
  SHORT_UNVERIFIED: 'Text is short, unverified', TRUNCATED_OTHER: 'Text cut off', BLOCKED: 'Site blocks our scraper',
  URL_DEAD: 'Link is dead', NEVER_FETCHED: 'Never downloaded', PAYWALL_TRUNCATED: 'Cut off by paywall',
  PAYWALL_PAGE: 'Only the paywall page saved', DEFERRED: 'Held back on purpose', FALSE_TRUNCATION_SUSPECT: 'Probably complete already (flag check)',
};
const STRAT = { REFETCH_FREE: 'Re-download (free)', URL_FIND: 'Search for the link', BROWSER_SESSION: 'Logged-in browser', ARCHIVE: 'Web archive', PAID_FETCH: 'Paid scraper' };

function reasonText(row) {
  const key = `${row.outcome}:${row.reason}`;
  return REASON[key] || String(row.reason || row.outcome || '').replace(/_/g, ' ');
}

/**
 * One item per review the recovery job has known (open now, or with any ledger row).
 * @param {{plan:{candidates:Array}, ledgerRows:Array}} a
 * @returns {Array<object>}
 */
function buildItems({ plan, ledgerRows }) {
  const { openDisposition } = require('./gap-open-disposition');
  const cands = new Map(((plan && plan.candidates) || []).map((c) => [c.reviewKey, c]));
  // ledger order is not file order (union-merged rows): the ledger's own index sorts and drops inert probes
  const L = require('./gap-recovery-ledger');
  const by = L.indexRows((ledgerRows || []).filter((r) => r && r.reviewKey));
  const items = [];
  for (const k of [...new Set([...cands.keys(), ...by.keys()])].sort()) {
    const all = by.get(k) || [];
    const rs = L.liveRows(all); // a reopen resets the history that decides the status
    const c = cands.get(k);
    let status; let why = '';
    const d = c ? openDisposition(c) : null; // the nightly row's split (gap-recovery-nightly planCounts) uses the same call
    const disposition = d ? d.disposition : null;
    // pending first: an accepted text whose push failed is complete on disk, so it is not in the plan,
    // yet it has not landed (Codex ship-check)
    if (rs.length && rs[rs.length - 1].outcome === 'pending_push') status = ST.PEND;
    else if (rs.some((r) => r.outcome === 'recovered')) status = c ? ST.RQ : ST.REC;
    else if (!c) continue; // never recovered and no longer open: closed elsewhere (renamed, excluded upstream)
    else if (d.parked) { status = ST.PARK; why = PARKED_LABEL[d.disposition] || d.disposition; }
    else if (rs.length) { status = ST.TN; why = reasonText(rs[rs.length - 1]); }
    else status = c.attempts || all.length ? ST.OLD : ST.NT;
    const last = all[all.length - 1];
    items.push({
      show: k.split('/')[0],
      outlet: (c && c.outlet) || (k.split('/')[1] || '').split('--')[0],
      critic: (c && c.criticName) || '',
      problem: c ? (CLASS[c.gapClass] || c.gapClass || '') : '',
      status, why, disposition, tries: all.length,
      nextRoute: c ? (STRAT[c.strategy] || (status === ST.PARK ? 'Parked' : 'Waiting (cooldown)')) : '',
      lastTry: last ? String(last.ts || '').slice(0, 10) : '',
      review: k,
    });
  }
  return items;
}

const count = (arr, f) => { const m = new Map(); for (const x of arr) { const k = f(x); if (k == null) continue; m.set(k, (m.get(k) || 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1]); };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const num = (n) => Number(n || 0).toLocaleString('en-US');

function summarize(items) {
  const s = Object.fromEntries(STATUS_ORDER.map((k) => [k, 0]));
  for (const i of items) s[i.status]++;
  const open = items.filter((i) => i.status !== ST.REC && i.status !== ST.PEND);
  // split the open ones exactly as planCounts does (a recovered-but-still-short review can be parked or waiting too)
  const parked = open.filter((i) => i.disposition && require('./gap-open-disposition').openDisposition.PARKED.has(i.disposition)).length;
  const waiting = open.filter((i) => i.disposition === 'waiting').length;
  // BRO-8736: the owner-facing split (same buckets as gap-recovery-nightly planCounts).
  // openLive: a route is left that has not been tried to the end; openRecentRecheck: recent
  // show, every route spent, re-checked monthly; openAwaitingOwner: older show, every route spent.
  // BRO-9446 R6: the same split function the nightly row uses (gap-open-disposition.ownerSplit).
  const split = require('./gap-open-disposition').ownerSplit(open.map((i) => i.disposition));
  return { total: items.length, byStatus: s, open: open.length, parked, actionable: open.length - parked, waiting, openLive: split.beingWorked, openRecentRecheck: split.recheckRecent, openAwaitingOwner: split.awaitingOwner, openParkedLowImpact: split.parkedLowImpact };
}

/** CSV text (RFC 4180 quoting). */
function toCsv(items) {
  const cols = ['show', 'outlet', 'critic', 'problem', 'status', 'why', 'tries', 'nextRoute', 'lastTry', 'review'];
  const q = (v) => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  return [cols.join(','), ...items.map((i) => cols.map((c) => q(i[c])).join(','))].join('\n') + '\n';
}

/**
 * @param {{items:Array, nightlyRows?:Array, generatedAt:string, planRunId?:string}} a
 * @returns {string} html
 */
function renderHtml({ items, nightlyRows = [], generatedAt, planRunId = '', terminal = null }) {
  const S = summarize(items);
  const tot = S.total || 1;
  const seg = STATUS_ORDER.map((st) => `<span class="${STATUS_CSS[st]}" style="width:${(100 * S.byStatus[st] / tot).toFixed(2)}%"></span>`).join('');
  const leg = STATUS_ORDER.map((st) => `<span><i class="dot ${STATUS_CSS[st]}"></i>${esc(st)}: <b>${num(S.byStatus[st])}</b></span>`).join('');
  const tr = (cells) => `<tr>${cells.map((c) => (Array.isArray(c) ? `<td class="num">${esc(c[0])}</td>` : `<td>${esc(c)}</td>`)).join('')}</tr>`;
  const tab = (hdr, rows) => `<div class="tbl"><table><thead><tr>${hdr.map((h) => `<th${h.startsWith('#') ? ' class="num"' : ''}>${esc(h.replace(/^#/, ''))}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  const open = items.filter((i) => i.status !== ST.REC && i.status !== ST.PEND);
  const P = count(open, (i) => i.problem);
  const N = count(open, (i) => i.nextRoute);
  const W = count(items.filter((i) => i.status === ST.TN), (i) => i.why).slice(0, 14);
  const PK = count(items.filter((i) => i.status === ST.PARK), (i) => i.why);
  const outl = new Map();
  for (const i of items) { if (!outl.has(i.outlet)) outl.set(i.outlet, {}); const o = outl.get(i.outlet); o[i.status] = (o[i.status] || 0) + 1; }
  const left = (o) => STATUS_ORDER.filter((s) => s !== ST.REC && s !== ST.PEND).reduce((a, s) => a + (o[s] || 0), 0); // still-short recoveries are still open
  const topOutlets = [...outl.entries()].sort((a, b) => left(b[1]) - left(a[1])).slice(0, 20);
  const nights = nightlyRows.filter((n) => n && n.ts).slice(-30).reverse();
  const statusWord = { ran: 'Ran', failed: 'Stopped early', busy: 'Skipped (batch running)', dry_run: 'Dry run', disabled: 'Off' };
  const nightRows = nights.map((n) => tr([String(n.ts).slice(0, 10), statusWord[n.status] || n.status, [n.openTotal != null ? num(n.openTotal) : '–'], [n.openLive != null ? num(n.openLive) : (n.openActionable != null ? num(n.openActionable) : '–')], [n.attempted || 0], [n.recovered || 0]]));
  const data = JSON.stringify(items.map((i) => [i.show, i.outlet, i.critic, i.problem, i.status, i.why, i.tries, i.nextRoute, i.lastTry]));
  const opts = STATUS_ORDER.map((s) => `<option>${esc(s)}</option>`).join('');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Review Text Backlog</title>
<style>
:root{--bg:#f6f5f8;--panel:#fff;--fg:#1d1b24;--muted:#5f5b6b;--line:#e2dfe8;--accent:#6b3fa0;--good:#1f7a4d;--warn:#a26a00;--bad:#b3261e;--old:#3f6fa0;--park:#8a6fb0}
@media (prefers-color-scheme:dark){:root{--bg:#15131a;--panel:#1e1b25;--fg:#ece9f2;--muted:#a7a2b3;--line:#332f3d;--accent:#b48cf0;--good:#5fcf95;--warn:#e8b54a;--bad:#f08080;--old:#7fb0e8;--park:#c3a8ef;color-scheme:dark}}
body{background:var(--bg);color:var(--fg);font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;margin:0}
.wrap{max-width:980px;margin:0 auto;padding:28px max(16px,env(safe-area-inset-left,0px)) 60px;display:grid;gap:28px}
h1{font-size:30px;margin:0}h2{font-size:20px;margin:0 0 8px}p{margin:0;max-width:68ch}.muted{color:var(--muted)}
.bar{display:flex;height:22px;border-radius:6px;overflow:hidden;border:1px solid var(--line)}.bar span{display:block;height:100%}
.legend{display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:10px;font-size:14px}.dot{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px}
.g{background:var(--good)}.y{background:var(--warn)}.r{background:var(--bad)}.o{background:var(--old)}.n{background:var(--muted)}.p{background:var(--park)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:24px}.grid>section{min-width:0}
.tbl{overflow-x:auto;background:var(--panel);border:1px solid var(--line);border-radius:8px}table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{font-weight:600;color:var(--muted);font-size:12px;text-transform:uppercase;background:var(--panel);position:sticky;top:0}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}.callout{background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:8px;padding:14px 16px}
.controls{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:10px}input,select,button{font:inherit;padding:7px 10px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--fg)}input{flex:1 1 220px;min-width:0}.big{max-height:560px;overflow:auto}
</style>
<div class="wrap">
<header><h1>Review Text Backlog</h1><p class="muted">Every review the nightly text-recovery job has worked on or still has open, and where each stands. Updated ${esc(generatedAt.slice(0, 16).replace('T', ' '))} UTC from the job's own logs${planRunId ? ` (plan ${esc(planRunId)})` : ''}.</p></header>
<section class="callout"><b>Still being worked on: ${num(S.openLive)}</b> reviews have a way left to try (${num(S.actionable - S.waiting)} can be tried now, ${num(S.waiting)} are waiting for a retry timer). Each way gives up after a few clean tries that find nothing.<br>Recent shows with every way tried: <b>${num(S.openRecentRecheck)}</b> (never written off; a search or fetch that gave up is tried again after a month). Older shows with every way tried, waiting for your yes or no: <b>${num(S.openAwaitingOwner)}</b>.${Number.isFinite(terminal) ? ` Already marked as text we cannot get: <b>${num(terminal)}</b>.` : ''}${S.openParkedLowImpact > 0 ? ` Older closed shows whose full text could not change the score (parked, rechecked nightly): <b>${num(S.openParkedLowImpact)}</b>.` : ''}${S.parked - S.openRecentRecheck - S.openAwaitingOwner - S.openParkedLowImpact > 0 ? ` Parked for other reasons: ${num(S.parked - S.openRecentRecheck - S.openAwaitingOwner - S.openParkedLowImpact)}.` : ''}</section>
<section><h2>Where all ${num(S.total)} stand</h2><div class="bar" role="img" aria-label="status split">${seg}</div><div class="legend">${leg}</div></section>
<section><h2>Night by night</h2>${tab(['Night', 'Result', '#Open', '#Left to try', '#Tried', '#Recovered'], nightRows)}</section>
<div class="grid">
<section><h2>What is wrong with the open ones</h2>${tab(['Problem', '#Reviews'], P.map(([p, c]) => tr([p, [num(c)]])))}</section>
<section><h2>What gets tried next</h2>${tab(['Next route', '#Reviews'], N.map(([p, c]) => tr([p, [num(c)]])))}</section>
</div>
<div class="grid">
<section><h2>Why parked</h2>${tab(['Reason', '#Reviews'], PK.map(([p, c]) => tr([p, [num(c)]])))}</section>
<section><h2>Why tried ones were not recovered</h2>${tab(['Reason', '#Reviews'], W.map(([p, c]) => tr([p, [num(c)]])))}</section>
</div>
<section><h2>By outlet (20 with the most left)</h2>${tab(['Outlet', '#Not tried', '#Older tools only', '#Tried, not found', '#Recovered, still short', '#Parked', '#Recovered'], topOutlets.map(([o, d]) => tr([o, [d[ST.NT] || 0], [d[ST.OLD] || 0], [d[ST.TN] || 0], [d[ST.RQ] || 0], [d[ST.PARK] || 0], [(d[ST.REC] || 0) + (d[ST.PEND] || 0)]])))}</section>
<section><h2>Every review</h2><div class="controls"><input id="q" type="search" placeholder="Search show, outlet or critic" aria-label="Search"><select id="f" aria-label="Status"><option value="">All statuses</option>${opts}</select></div>
<p class="muted" id="cnt"></p><div class="tbl big"><table><thead><tr><th>Show</th><th>Outlet</th><th>Critic</th><th>Problem</th><th>Status</th><th>Why not yet</th><th class="num">Tries</th><th>Next route</th><th>Last try</th></tr></thead><tbody id="tb"></tbody></table></div>
<button id="more" style="margin-top:10px">Show 200 more</button></section></div>
<script>
const D=${data.replace(/</g, '\\u003c')};
const tb=document.getElementById('tb'),q=document.getElementById('q'),f=document.getElementById('f'),cnt=document.getElementById('cnt'),more=document.getElementById('more');
let lim=200;const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function run(reset){if(reset)lim=200;const t=q.value.trim().toLowerCase(),st=f.value;
const cur=D.filter(r=>(!st||r[4]===st)&&(!t||(r[0]+' '+r[1]+' '+r[2]).toLowerCase().includes(t)));
tb.innerHTML=cur.slice(0,lim).map(r=>'<tr>'+r.map((c,i)=>'<td'+(i===6?' class="num"':'')+'>'+esc(c)+'</td>').join('')+'</tr>').join('');
cnt.textContent=cur.length.toLocaleString()+' reviews match. Showing '+Math.min(lim,cur.length).toLocaleString()+'.';more.hidden=lim>=cur.length;}
q.addEventListener('input',()=>run(true));f.addEventListener('change',()=>run(true));more.addEventListener('click',()=>{lim+=200;run(false)});run(true);
</script>
`;
}

module.exports = { ST, STATUS_ORDER, PARKED_LABEL, buildItems, summarize, toCsv, renderHtml };
