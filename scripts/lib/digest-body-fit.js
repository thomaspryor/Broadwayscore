'use strict';

const { bodyVisibleChars, BODY_TEXT_BUDGET } = require('./digest-content-invariants.js');

/**
 * RULE21 / BRO-9623: section row limits do not bound the assembled email.
 * Try shorter renderings in priority order, preserving complete blocks in the
 * report. Never slice HTML, questions or action URLs to make the count pass.
 * If essential content still exceeds the budget, the existing invariant must
 * report it; dropping owner actions would conceal a different failure.
 */
function fitDigestBody(body, alternatives, budget = BODY_TEXT_BUDGET) {
  const reportBlocks = [];
  for (const { html, compactHtml, alreadyInReport = false } of alternatives) {
    if (bodyVisibleChars(body) <= budget) break;
    if (!html || typeof compactHtml !== 'string') continue;
    const at = body.indexOf(html);
    if (at < 0 || bodyVisibleChars(compactHtml) >= bodyVisibleChars(html)) continue;
    body = body.slice(0, at) + compactHtml + body.slice(at + html.length);
    if (!alreadyInReport) reportBlocks.push(html);
  }
  return { body, reportBlocks };
}

module.exports = { fitDigestBody };
