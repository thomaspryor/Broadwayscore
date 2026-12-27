'use strict';
/**
 * Competitors section of the Monday traffic email (BRO-9031; the growth brief it
 * first lived in was retired in BRO-9305). The weekly run of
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
const OLD_BASELINE_MS = 10 * 86400000;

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

function competitorHtml(report, now = Date.now()) {
  if (!report) return '';
  if (report.error) return grayLine(`The competitor check failed this week: ${report.error}.`);
  const pages = report.pages || [];
  const errored = pages.filter((p) => p.error).length;
  if (pages.length && errored === pages.length) return grayLine('The competitor check failed this week: no competitor page could be compared.');
  const a = report.analysis || {};
  if (a.failed) return grayLine('The competitor check failed this week: the summary step did not work.');
  const started = pages.filter((p) => p.baselineStarted).length;
  if (pages.length && errored + started === pages.length && started) {
    return grayLine(`Competitor tracking started this week (${started} page${started === 1 ? '' : 's'}); changes will show from next week.${errored ? ` ${errored} page${errored === 1 ? '' : 's'} could not be checked.` : ''}`);
  }
  const notes = [];
  if (errored) notes.push(`${errored} of ${pages.length} competitor pages could not be checked this week.`);
  if (started) notes.push(`${started} competitor page${started === 1 ? '' : 's'} started tracking this week and will be compared from next week.`);
  const baselineAt = (p) => {
    if (p.baselineCapturedAt) return Date.parse(p.baselineCapturedAt);
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(p.baselineTimestamp || ''); // a Wayback copy's YYYYMMDDhhmmss
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  };
  const old = pages.filter((p) => !p.error && !p.baselineStarted && now - baselineAt(p) > OLD_BASELINE_MS);
  if (old.length) notes.push(`Compared with an older copy for ${[...new Set(old.map((p) => p.competitor || p.slug))].join(', ')}, so some changes may be more than a week old.`);
  const partial = notes.join(' ');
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
