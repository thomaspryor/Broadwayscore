'use strict';
/**
 * Competitors section of the Monday growth brief (BRO-9031). The weekly run of
 * scripts/competitor-watch.js writes report.json; the brief shows only the
 * meaningful changes it found, one line on a quiet week, and one line when the
 * check did not run or failed, so a missing section never reads as "all quiet".
 */
const fs = require('fs');
const { escapeHtml } = require('./email-templates');

const H2 = '<h2 style="font-size:18px;margin:24px 0 8px;">';
const GRAY = 'margin:0 0 16px;color:#6b7280;';
const MAX_SHOWN = 8;
const STALE_MS = 3 * 86400000;

/** null when no path was given (the section is off); {error} when it was given but there is no usable report. */
function loadCompetitorSection(reportPath, now = Date.now()) {
  if (!reportPath) return null;
  try {
    if (!fs.existsSync(reportPath)) return { error: 'the check did not run' };
    const d = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    if (!d.runAt || !(now - Date.parse(d.runAt) <= STALE_MS)) return { error: 'its report is out of date' };
    if (!Array.isArray(d.pages)) return { error: 'its report is unreadable' };
    return d;
  } catch (e) {
    return { error: `its report is unreadable (${e.message})` };
  }
}

function grayLine(text) {
  return `${H2}Competitors</h2><p style="${GRAY}">${escapeHtml(text)}</p>`;
}

function competitorHtml(report) {
  if (!report) return '';
  if (report.error) return grayLine(`The competitor check failed this week: ${report.error}.`);
  const pages = report.pages || [];
  const errored = pages.filter((p) => p.error).length;
  if (pages.length && errored === pages.length) return grayLine('The competitor check failed this week: no competitor page could be compared.');
  const a = report.analysis || {};
  if (a.failed) return grayLine('The competitor check failed this week: the summary step did not work.');
  const partial = errored ? `${errored} of ${pages.length} competitor pages could not be checked this week.` : '';
  const changes = Array.isArray(a.changes) ? a.changes : [];
  if (!changes.length) return grayLine(`No meaningful competitor changes this week.${partial ? ' ' + partial : ''}`);
  const items = changes.slice(0, MAX_SHOWN).map((c) => {
    const head = `<strong>${escapeHtml(c.competitor || 'Competitor')}</strong>${c.page ? ` (${escapeHtml(c.page)})` : ''}: ${escapeHtml(c.observed || '')}`;
    const guess = c.inferred ? `<br><span style="color:#6b7280;">Possible reason (a guess${c.confidence ? `, ${escapeHtml(c.confidence)} confidence` : ''}): ${escapeHtml(c.inferred)}</span>` : '';
    const imp = c.implication ? `<br><span style="color:#6b7280;">For us: ${escapeHtml(c.implication)}</span>` : '';
    return `<li style="margin:6px 0;">${head}${guess}${imp}</li>`;
  });
  const more = changes.length > MAX_SHOWN ? `<p style="${GRAY}">${changes.length - MAX_SHOWN} more change(s) not shown.</p>` : '';
  const note = partial ? `<p style="${GRAY}">${escapeHtml(partial)}</p>` : '';
  return `${H2}Competitors</h2><ul style="margin:0 0 8px;padding-left:20px;">${items.join('')}</ul>${more}${note}`;
}

module.exports = { loadCompetitorSection, competitorHtml, MAX_SHOWN };
