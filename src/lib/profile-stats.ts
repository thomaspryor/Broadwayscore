// Average / high / low of a critic or outlet profile's reviews: the numbers the
// website's /critics/<slug> and /critics/outlets/<slug> pages show
// (src/lib/data-reviews.ts) and the app's critic/outlet files carry
// (src/lib/mobile-critics.ts), from one formula. Pure.
//
// The average divides by EVERY review (a null score counts as 0), the same
// count the pages show beside it, so the two cannot disagree.

export function computeStats(reviews: readonly { reviewScore: number }[]): { avg: number; high: number; low: number } {
  if (reviews.length === 0) return { avg: 0, high: 0, low: 0 };
  let sum = 0, high = -Infinity, low = Infinity;
  for (const r of reviews) {
    sum += r.reviewScore;
    if (r.reviewScore > high) high = r.reviewScore;
    if (r.reviewScore < low) low = r.reviewScore;
  }
  return { avg: Math.round(sum / reviews.length), high, low };
}
