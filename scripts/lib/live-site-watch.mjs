// Pure verdict logic for the daily live-site watch (BRO-8689). No browser, no network:
// scripts/live-site-watch.mjs collects the metrics, this file decides what they mean,
// and scripts/lib/live-site-watch.test.mjs exercises the real functions.
//
// Verdict per attempt: 'ok' | 'broken' | 'outage' (HTTP 5xx) | 'inconclusive'.
// Inconclusive means we cannot tell the site is broken (bot block 403/429, navigation
// timeout, browser error): it never pages. Two attempts are combined by combineAttempts().

export const ALERT_KEYS = Object.freeze({
  broken: 'live-site-watch:broken',
  blind: 'live-site-watch:blind',
});

// Floors sit well under healthy values so normal score/data movement never trips them.
// A page that must show scores needs >= 1 numeric badge; a floor of 0 would pass a blank page.
export const PAGE_SPECS = Object.freeze([
  { path: '/', label: 'Homepage', minBadges: 3, minText: 1500 },
  { path: '/show/hamilton', label: 'Show page (Hamilton)', minBadges: 1, minText: 2500 },
  { path: '/show/wicked', label: 'Show page (Wicked)', minBadges: 1, minText: 2500 },
  { path: '/critics', label: 'Critics', minBadges: 0, minText: 8000 },
  { path: '/tony-awards', label: 'Tony Awards', minBadges: 0, minText: 1500 },
  { path: '/biz', label: 'Biz', minBadges: 0, minText: 4000 },
  { path: '/box-office', label: 'Box office', minBadges: 0, minText: 1500 },
  { path: '/reviews', label: 'Reviews', minBadges: 0, minText: 1500 },
  { path: '/browse/best-recent-shows', label: 'Best recent shows', minBadges: 1, minText: 1500 },
]);

// Same-origin requests that fail harmlessly and must not count as breakage.
const IGNORED_SUBRESOURCE = /\/favicon|\/_vercel\/|\/apple-touch|\/manifest|\/sw\.js|\/__/i;
const BOT_BLOCK = /just a moment|attention required|access denied|captcha|vercel security checkpoint/i;

export function isBadSubresource(r) {
  return r.sameOrigin && r.status >= 400 && !IGNORED_SUBRESOURCE.test(r.url);
}

/**
 * metrics: { status, navError, pageErrors[], badSubresources[], badgeCount, badBadges[],
 *            brokenImages, textLength, badTextSample, titleText }
 * spec:    { label, minBadges, minText }
 */
export function judgeAttempt(metrics, spec) {
  if (metrics.navError) return { verdict: 'inconclusive', neterr: true, problems: [`could not load the page (${metrics.navError})`] };
  const s = metrics.status;
  if (s === 403 || s === 429) return { verdict: 'inconclusive', problems: [`the site answered HTTP ${s}, which looks like a bot block rather than breakage`] };
  if (BOT_BLOCK.test(metrics.titleText || '') && s !== 200) return { verdict: 'inconclusive', problems: ['a bot-challenge page was served'] };
  if (s >= 500) return { verdict: 'outage', problems: [`the site answered HTTP ${s}`] };
  if (s !== 200) return { verdict: 'broken', problems: [`the page answered HTTP ${s} instead of 200`] };

  const problems = [];
  if (metrics.pageErrors.length) problems.push(`a script error broke the page (${metrics.pageErrors[0].slice(0, 100)})`);
  if (metrics.badSubresources.length) problems.push(`${metrics.badSubresources.length} of the site's own files failed to load (e.g. ${metrics.badSubresources[0].slice(0, 100)})`);
  if (metrics.badgeCount < spec.minBadges) problems.push(`only ${metrics.badgeCount} score badges showed, expected at least ${spec.minBadges}`);
  if (metrics.badBadges.length) problems.push(`a score badge showed "${metrics.badBadges[0]}" instead of a number`);
  if (metrics.brokenImages > 0) problems.push(`${metrics.brokenImages} images at the top of the page did not load`);
  if (metrics.badTextSample) problems.push(`the page shows "${metrics.badTextSample}"`);
  if (metrics.textLength < spec.minText) problems.push(`the page is nearly blank (${metrics.textLength} characters, expected at least ${spec.minText})`);
  return { verdict: problems.length ? 'broken' : 'ok', problems, stats: { badges: metrics.badgeCount, text: metrics.textLength } };
}

/** Any good attempt wins (a one-off blip is not breakage); two outages in a row are a real outage. */
export function combineAttempts(attempts) {
  if (attempts.some((a) => a.verdict === 'ok')) return { verdict: 'ok', problems: [] };
  const last = attempts[attempts.length - 1];
  if (attempts.length >= 2 && attempts.every((a) => a.verdict === 'outage')) return { verdict: 'broken', problems: last.problems };
  if (attempts.some((a) => a.verdict === 'inconclusive')) return { verdict: 'inconclusive', problems: last.problems };
  if (attempts.every((a) => a.verdict === 'broken' || a.verdict === 'outage')) return { verdict: 'broken', problems: last.problems };
  return { verdict: 'inconclusive', problems: last.problems };
}

/**
 * One page timing out can be a flaky page; EVERY page failing to answer (both tries, both widths)
 * is the site being down. Without this a full outage would end as 'inconclusive' (digest only).
 */
export function escalateSiteDown(results) {
  if (results.length < 4 || !results.every((r) => r.neterr || r.outage)) return results;
  return results.map((r) => ({ ...r, verdict: 'broken', problems: ['the site did not answer at all, on any page, after two tries'] }));
}

/** 0 healthy, 1 something definitely broken, 2 could not tell (only if nothing is broken). */
export function exitCodeFor(results) {
  if (results.some((r) => r.verdict === 'broken')) return 1;
  return results.every((r) => r.verdict === 'ok') ? 0 : 2;
}

/** One plain sentence for the owner naming the pages and the first problem. */
export function plainSentence(results) {
  const broken = results.filter((r) => r.verdict === 'broken');
  if (!broken.length) return '';
  const first = broken[0];
  const more = broken.length > 1 ? ` (and ${broken.length - 1} other page${broken.length > 2 ? 's' : ''})` : '';
  return `${first.label} on broadwayscorecard.com looks broken${more}: ${first.problems[0]}.`;
}
