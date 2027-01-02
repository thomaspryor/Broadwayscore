'use strict';
/**
 * release-url-plan-checks (BRO-7204): a plan that puts a hidden review back (wrongShow / wrongProduction cleared) while
 * its link still names another show. Seen 2027-01-02: bro-10370-g-f released The Observer's Cabaret review whose link was
 * that critic's Romeo and Juliet page from 2023, so the wrong article was live under Cabaret until a second plan
 * replaced the link six hours later. The slug-mismatch sweep caught it, but only after it was published.
 *
 * Judged on the record AFTER the whole plan, with the sweep's own rule, so a plan that also corrects the link passes, and
 * so does a review whose saved text names this show. Replayed on 2027-01-02: 0 of the 2983 reviews released by an
 * approved fix and now on file would be refused.
 */
const slugMismatch = require('./opening-night-checks/slug-mismatch.check.js');
const { isReleaseFix } = require('./approved-fix-flag');

/** `readAfter(rel)` gives the file as the plan leaves it (null when removed); `reviewTextsRoot` is the replayed copy. */
function releaseUrlPlanProblems(actions, { readAfter, shows, reviewTextsRoot, showScorePath }) {
  if (!Array.isArray(shows) || !shows.length) return [];
  const problems = [];
  for (const file of new Set((actions || []).filter((a) => a && a.type === 'review-field-edit' && a.file && isReleaseFix(a)).map((a) => String(a.file)))) {
    const d = readAfter(file);
    // Still hidden after the plan: nothing wrong reaches the site.
    if (!d || !d.url || d.wrongShow === true || d.wrongProduction === true) continue;
    const show = shows.find((s) => s.id === file.split('/')[0]);
    if (!show) continue;
    const res = slugMismatch.run(show, { reviewsDoc: { [show.id]: [d] }, shows, reviewTextsRoot, showScorePath });
    const hit = ((res.details && res.details.mismatches) || []).find(slugMismatch.isContaminationEvidence);
    if (hit) problems.push(`${file}: put back on the site, but its link names "${hit.namesOtherShow}" and its text does not name this show (${d.url}); correct the url in the same plan, or leave it hidden`);
  }
  return problems;
}

module.exports = { releaseUrlPlanProblems };
