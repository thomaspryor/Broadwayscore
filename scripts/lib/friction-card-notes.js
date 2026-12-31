'use strict';

const { randomBytes } = require('node:crypto');

// Keep the check and closing instructions outside the model-prose budget. A hash
// dedupes the topic; a fresh key binds evidence to this particular filing.
function armNotes(notes) {
  const key = randomBytes(16).toString('hex');
  const acceptance = [
    `FRICTION-FINDING: ${key}`,
    '## Acceptance criteria',
    `VERIFY: node scripts/lib/friction-card-resolution.js --key=${key}`,
    'After checking the finding, add a comment starting FRICTION-RESOLUTION: fixed: or FRICTION-RESOLUTION: false-alarm: with the measured result and shipped change, or evidence that the finding is not a defect. The check stays red without that evidence. Owner decisions and visual approval still apply.',
    '',
  ].join('\n');
  return acceptance + notes.slice(0, 2000 - acceptance.length);
}

function buildFrictionNotes(issue, hash) {
  const tags = ['friction', `fhash:${hash}`];
  if (issue.type) tags.push(issue.type.replace(/_/g, '-'));

  const notes = [
    `Tags: ${tags.join(', ')}`,
    ``,
    `## Problem`,
    issue.problem,
    ``,
    `## Suggested approach`,
    issue.suggested_approach,
    ``,
    `## Requested outcome`,
    issue.acceptance_criteria,
    ``,
    `## Evidence`,
    issue.evidence || '(see PostHog data)',
  ].join('\n');
  return armNotes(notes);
}

function buildMissingShowNotes(show, hash) {
  const tags = ['friction', 'missing-show', `fhash:${hash}`];

  const notes = [
    `Tags: ${tags.join(', ')}`,
    ``,
    `## Missing production (from zero-results search)`,
    `Users searched for **"${show.search_term}"** ${show.search_count}x in the last 7 days and found no matching show (zero results, or only loose fuzzy guesses).`,
    `Likely production: **${show.canonical_title}** (${show.market}).`,
    ``,
    `## Why flagged`,
    show.reasoning || '(LLM-classified as a real missing production)',
    ``,
    `## Next step (manual, do NOT auto-add)`,
    `1. Confirm the production exists and its venue/opening date via Playbill.`,
    `2. Run \`node scripts/validate-show-venue.js\` before adding any shows.json entry (CLAUDE.md Rule 3).`,
    `3. If valid, add the show and let discovery/scraping pick up reviews.`,
    ``,
    `## Evidence`,
    `PostHog search_performed with query set (zero results or fuzzy_only), query="${show.search_term}", ${show.search_count} searches (7d).`,
  ].join('\n');
  return armNotes(notes);
}

module.exports = { buildFrictionNotes, buildMissingShowNotes };
