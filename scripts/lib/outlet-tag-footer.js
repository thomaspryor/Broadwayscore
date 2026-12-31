'use strict';
// BRO-10312: StageSceneLA and All Edinburgh Theatre review bodies can end with a
// WordPress tag list and the lines around it. Cuts from the first footer line to
// the end, and only when EVERY line from there on is a footer line, so review
// prose can never be removed. Pure, no I/O. Test: outlet-tag-footer.test.mjs.

const TAGS = /^Tags\s*:/;
const RULES = {
  stagescenela: [
    /^[–—-]\s*Steven Stanley\s+[A-Z][a-z]+\.? \d{1,2}, ?\d{4}(\s*Photos?( by)?:[^\n]{0,160})?$/,
    /^Photos?( by)?:[^\n]{0,160}$/,
    /^Visit www\.theatreinla\.com\S* for a review roundup of what.s now playing[^\n]{0,80}$/,
    TAGS,
  ],
  alledinburghtheatre: [
    TAGS,
    /^[-–—\s]*Affiliate links\b[^\n]{0,120}$/,
    /^Connect with us on the following social media platforms\.?$/,
  ],
};

const OUTLET_HOSTS = {
  'stagescenela.com': 'stagescenela',
  'alledinburghtheatre.com': 'alledinburghtheatre',
};

/** Text without the footer, or null when there is no footer to cut. */
function stripOutletTagFooter(outletId, text) {
  const rules = Object.prototype.hasOwnProperty.call(RULES, outletId) ? RULES[outletId] : null;
  if (!rules || typeof text !== 'string') return null;
  const lines = text.split('\n');
  const isFooter = (line) => rules.some((re) => re.test(line));
  let start = lines.length;
  while (start > 0 && (!lines[start - 1].trim() || isFooter(lines[start - 1].trim()))) start -= 1;
  if (start === lines.length || !lines.slice(start).some((l) => l.trim())) return null;
  const kept = lines.slice(0, start).join('\n').trimEnd();
  return kept ? kept : null;
}

/** The stored-row trim options for a review file name, or null when no footer rule covers its outlet. */
function footerRuleFor(file) {
  const outlet = String(file).split('--')[0];
  if (outlet === 'onceaweektheatre') return {};
  if (!Object.values(OUTLET_HOSTS).includes(outlet)) return null;
  return { strip: (text) => stripOutletTagFooter(outlet, text), reason: 'tag list footer removed (BRO-10312)' };
}

module.exports = { stripOutletTagFooter, footerRuleFor, OUTLET_HOSTS };
