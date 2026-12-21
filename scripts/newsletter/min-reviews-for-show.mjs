/**
 * How many scored reviews a show needs before the newsletter prints its Critic Score: the site's own rule, so the
 * email never hides a score the site shows. Pass the show, not its category: a special or a short Broadway / West End
 * run scores at 3 (scoreGateArg, BRO-8163), which a bare category cannot say (Bill Bailey, BRO-9731).
 *
 * Market minimums: Off-Broadway, Off-West End, regional and tour 3 (Misterman, 94.89 on 3 reviews, missed both
 * eligible 2026 issues at 5; BRO-4757 for regional/tour), Broadway and West End 5.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { scoreGateArg } = require('../lib/should-hide-reviews.js');
const { getMarketMinReviews } = require('../lib/min-reviews.js');

export function minReviews(showOrCategory) {
  const show = showOrCategory && typeof showOrCategory === 'object' ? showOrCategory : null;
  const gate = show ? scoreGateArg(show) : false;
  if (typeof gate === 'number') return gate;
  return getMarketMinReviews(show ? show.category : showOrCategory);
}
