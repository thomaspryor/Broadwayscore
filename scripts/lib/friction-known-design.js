'use strict';
/**
 * Product facts the weekly PostHog friction analyst must know, so it does not
 * file intended behaviour as a defect (BRO-10155: "ticket clicks concentrated
 * on TodayTix only"). Built from affiliate-platforms.json so a platform that is
 * un-hidden or reordered changes the note with it.
 */
const affiliatePlatforms = require('../../src/config/affiliate-platforms.json');

function knownDesignNotes(config = affiliatePlatforms) {
  const rendering = Object.entries(config.rendering || {});
  const primary = rendering
    .filter(([, c]) => !c.hidden)
    .sort((a, b) => a[1].priority - b[1].priority)[0][0];
  const always = rendering.filter(([, c]) => c.hidden && !c.hiddenUnlessNoTodayTix).map(([p]) => p);
  const fallback = rendering.filter(([, c]) => c.hidden && c.hiddenUnlessNoTodayTix).map(([p]) => p);
  return [
    'INTENDED BEHAVIOUR (owner decisions; never report these as issues):',
    `- Each show page has ONE ticket button, and ${primary} comes first when the show has it. On shows that have a ${primary} link, ticket clicks concentrated on ${primary}, or few or no clicks on other sellers, is expected. It is not a defect or a dependency to diversify.`,
    always.length ? `- Hidden on purpose while a show has another seller: ${always.join(', ')}.` : '',
    fallback.length ? `- Shown only when a show has no TodayTix link: ${fallback.join(', ')}.` : '',
    '- Any ticket, lottery or rush button that is broken, dead or missing is still worth reporting.',
  ].filter(Boolean).join('\n');
}

module.exports = { knownDesignNotes };
