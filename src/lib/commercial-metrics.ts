// Pure calculation helpers for the commercial scorecard (/biz, season pages,
// show-page Profitability Scorecard). No data imports: data-commercial.ts feeds
// these from commercial.json / grosses-history.json, and the unit tests
// (tests/unit/commercial-metrics.test.ts) call them with fixtures.

import type { RecoupmentTrend } from '@/config/commercial';
import { hasNoInvestorsToRepay } from '../../scripts/lib/commercial-designations';
import { recoupReportedAfterClosing } from '../../scripts/lib/recoup-reported-after-closing';

// One rule for the site and the newsletter (scripts/lib/recoup-reported-after-closing.js).
export { recoupReportedAfterClosing };

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function parseIsoDay(date: string | null | undefined): Date | null {
  if (!date) return null;
  const d = new Date(date);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Weeks from opening night to the reported recoupment month.
 *
 * recoupedDate is "YYYY-MM" or "YYYY". Method:
 *  - "YYYY-MM": the 15th of that month (mid-month), never later than the
 *    closing date or today.
 *  - "YYYY" only: null. A year alone cannot place the date within ~52 weeks
 *    (Dec 31 made Lion King "~111 weeks" and Ragtime "~63 weeks").
 *  - null when the recoupment month starts after the closing date
 *    (recoupReportedAfterClosing: the report month is the only date known and
 *    it falls after the run ended, so weeks from opening cannot be measured) or
 *    after today (a data error, not a number to publish), or precedes opening.
 */
export function calculateWeeksToRecoup(
  openingDate: string | null | undefined,
  recoupedDate: string | null | undefined,
  closingDate?: string | null,
  now: Date = new Date(),
): number | null {
  const open = parseIsoDay(openingDate);
  if (!open || !recoupedDate) return null;

  const m = /^(\d{4})-(\d{2})$/.exec(recoupedDate.trim());
  if (!m) return null; // year-only or malformed
  const year = parseInt(m[1], 10);
  const monthIdx = parseInt(m[2], 10) - 1;
  if (monthIdx < 0 || monthIdx > 11) return null;

  const monthStart = new Date(year, monthIdx, 1);
  const close = parseIsoDay(closingDate);
  if (monthStart.getTime() > now.getTime()) return null;
  if (recoupReportedAfterClosing(recoupedDate, closingDate)) return null;

  let recoup = new Date(year, monthIdx, 15);
  if (recoup.getTime() > now.getTime()) recoup = now;
  if (close && recoup.getTime() > close.getTime()) recoup = close;

  const diffMs = recoup.getTime() - open.getTime();
  if (diffMs < 0) return null;
  return Math.round(diffMs / WEEK_MS);
}

/** Weeks from the start date to the closing date, rounded; null when either is missing or closing is first. */
export function weeksOpenToClose(
  startDate: string | null | undefined,
  closingDate: string | null | undefined,
): number | null {
  const start = parseIsoDay(startDate);
  const close = parseIsoDay(closingDate);
  if (!start || !close || close.getTime() < start.getTime()) return null;
  return Math.round((close.getTime() - start.getTime()) / WEEK_MS);
}

/**
 * Weeks to recoup as the /biz tables show them: the measured figure, else, only
 * when the show is on the owner's RECOUPED_DURING_RUN_ESTIMATE list
 * (`allowEstimate`) and its recoupment was reported after closing, opening
 * night (or the commercial start) to closing marked as an estimate, else null.
 * A recoupedDate we estimated ourselves (`dateIsEstimate`, isEstimate.recoupedDate)
 * never anchors a count: it is null (BRO-5568, Chicago "March 1997").
 */
export function resolveRecoupWeeks(args: {
  startDate: string | null | undefined;
  recoupedDate: string | null | undefined;
  closingDate: string | null | undefined;
  allowEstimate: boolean;
  dateIsEstimate?: boolean;
  now?: Date;
}): { weeks: number | null; isEstimate: boolean } {
  const { startDate, recoupedDate, closingDate, allowEstimate, dateIsEstimate = false, now = new Date() } = args;
  if (dateIsEstimate) return { weeks: null, isEstimate: false };
  const measured = calculateWeeksToRecoup(startDate, recoupedDate, closingDate, now);
  if (measured !== null) return { weeks: measured, isEstimate: false };
  if (allowEstimate && recoupReportedAfterClosing(recoupedDate, closingDate)) {
    const estimate = weeksOpenToClose(startDate, closingDate);
    if (estimate !== null) return { weeks: estimate, isEstimate: true };
  }
  return { weeks: null, isEstimate: false };
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function presentValues(values: Array<number | null | undefined>): number[] {
  return values.filter((v): v is number => typeof v === 'number' && v > 0);
}

/** Weeks of data a 4-week window needs before we trust its average. */
export const MIN_WEEKS_PER_WINDOW = 3;

/**
 * A show that has announced its closing needs only 2 full weeks (owner, 2026-12-16):
 * Galileo announced its closing with 2 full weeks reported (its first week had 6
 * performances and does not count), and the 3-week rule kept it off Closing Before
 * Recouping, the one list it belonged on. The 3-week rule guards against a noisy
 * start deciding a show's fate; a closing announcement has already decided it.
 */
export const MIN_WEEKS_CLOSING_ANNOUNCED = 2;

/** % change in the 4-week mean gross that the display badge calls a trend. */
export const DISPLAY_TREND_THRESHOLD_PCT = 3;

/**
 * Average weekly gross over the most recent `window` weeks.
 * `grossesNewestFirst[0]` is the latest reported week across Broadway; a
 * missing entry means the show did not report that week. Returns null when
 * fewer than MIN_WEEKS_PER_WINDOW weeks reported (new or closed shows).
 */
export function trailingAverageGross(
  grossesNewestFirst: Array<number | null | undefined>,
  window = 4,
  minWeeks = MIN_WEEKS_PER_WINDOW,
): number | null {
  const recent = presentValues(grossesNewestFirst.slice(0, window));
  if (recent.length < Math.min(minWeeks, window)) return null;
  return mean(recent);
}

/**
 * Box office trend: trailing 4-week mean gross vs the prior 4-week mean.
 * (It used to average week-over-week % changes, which one holiday week could
 * swing.) `thresholdPct` is the % change that counts as a trend rather than
 * 'steady'. 'unknown' when either window has fewer than MIN_WEEKS_PER_WINDOW
 * reported weeks, which is also what a closed show gets.
 */
export function computeGrossTrend(
  grossesNewestFirst: Array<number | null | undefined>,
  thresholdPct: number = DISPLAY_TREND_THRESHOLD_PCT,
): RecoupmentTrend {
  const recent = presentValues(grossesNewestFirst.slice(0, 4));
  const prior = presentValues(grossesNewestFirst.slice(4, 8));
  if (recent.length < MIN_WEEKS_PER_WINDOW || prior.length < MIN_WEEKS_PER_WINDOW) return 'unknown';
  const priorMean = mean(prior);
  if (priorMean <= 0) return 'unknown';
  const changePct = ((mean(recent) - priorMean) / priorMean) * 100;
  if (changePct > thresholdPct) return 'improving';
  if (changePct < -thresholdPct) return 'declining';
  return 'steady';
}

export interface CapitalSummary {
  /** Sum of the capitalizations we know. */
  knownTotal: number;
  /** Shows counted. */
  showCount: number;
  /** Shows counted whose capitalization is not public. */
  undisclosedCount: number;
}

/** Sum capitalizations without treating an unknown figure as $0. */
export function summarizeCapital(caps: Array<number | null | undefined>): CapitalSummary {
  let knownTotal = 0;
  let undisclosedCount = 0;
  for (const cap of caps) {
    if (typeof cap === 'number' && cap > 0) knownTotal += cap;
    else undisclosedCount++;
  }
  return { knownTotal, showCount: caps.length, undisclosedCount };
}

/**
 * Left out of season recoupment math and capital at risk (BRO-4623 P0-6):
 * pure nonprofits and tour stops carry no commercial investor capital.
 * Enhancement deals (e.g. LCT's Floyd Collins 2025) keep designation
 * 'Nonprofit' for taxonomy but carry commercial co-producer capital, so they
 * stay in, as does a nonprofit run that switched to a commercial run (BRO-5508,
 * Ragtime 2025), which carries a commercial designation.
 */
export function isExcludedFromSeasonStats(commercial: {
  designation?: string | null;
  productionType?: string | null;
}): boolean {
  // One rule with the % recouped column (BRO-5502).
  return hasNoInvestorsToRepay(commercial);
}

/** Running = capital still exposed (open or in previews). */
export function isRunningStatus(status: string | null | undefined): boolean {
  return status === 'open' || status === 'previews';
}

export interface AtRiskInput {
  status: string | null | undefined;
  recouped: boolean | null | undefined;
  /** Model range [pessimistic, central, optimistic] that clears the display quality floor, else null. */
  recoupmentRange: [number, number, number] | null;
  /** Trailing 4-week average gross, null when not enough weeks reported. */
  avgGross: number | null;
  /** Weekly break-even (getBreakEven), null when unknown. */
  breakEven: number | null;
}

/** Optimistic-case recoupment below this (%) counts as "less than 30% recouped". */
export const AT_RISK_MAX_RECOUPED_PCT = 30;

/**
 * A running, unrecouped show is "at risk" only when we can show both halves of
 * the claim: its 4-week average gross is under break-even AND even the
 * optimistic model case has it under 30% recouped. A show with no estimate is
 * skipped (a missing estimate used to default to 0 and list Maybe Happy
 * Ending as "<30% recouped" with no data).
 */
export function isAtRisk(input: AtRiskInput): boolean {
  if (!isRunningStatus(input.status) || input.recouped === true) return false;
  if (!input.recoupmentRange) return false;
  if (input.avgGross == null || input.breakEven == null || input.breakEven <= 0) return false;
  if (input.avgGross >= input.breakEven) return false;
  return input.recoupmentRange[2] < AT_RISK_MAX_RECOUPED_PCT;
}

/**
 * Current health tier (BRO-825): "how is this show doing right now", separate
 * from the run-outcome designation ("how did the run go"). One plain rule anyone
 * can recompute: trailing 4-week average gross divided by weekly break-even
 * (getBreakEven, the same figure as the at-risk list and the show page). No
 * weighting, no blend. Shown on /biz only (owner, 2026-12-05).
 *
 * One vocabulary across /biz (owner, 2026-12-15: "Why do we say Healthy and
 * Critical here, but not use the term Critical elsewhere?" and "Make sure the
 * terms we use are clearly 'Now' terms"): every ratio tier names where this
 * month's grosses sit against break-even, in the section words ("Close to break-even" is the section's own 0.9x to 1.1x
 * band), and a show listed in a section reads that section's name instead
 * (HEALTH_SECTION_LABELS, applied in data-commercial).
 */
export type HealthRatioTier = 'Raking it in' | 'Making money' | 'Close to break-even' | 'Below break-even' | 'Bleeding money';
/** A /biz section a running show can be listed in; the table's label then names it. */
export type HealthSectionLabel = 'Closing Watch' | 'Closing Before Recouping' | 'At Risk';
export type HealthTier = HealthRatioTier | HealthSectionLabel;

/** Lowest gross-to-break-even ratio for each tier, best first. "Bleeding money" is everything under 0.8x (the old Critical cutoff). */
export const HEALTH_TIER_CUTOFFS: ReadonlyArray<{ tier: HealthRatioTier; minRatio: number }> = [
  { tier: 'Raking it in', minRatio: 2 },
  { tier: 'Making money', minRatio: 1.1 },
  { tier: 'Close to break-even', minRatio: 0.9 },
  { tier: 'Below break-even', minRatio: 0.8 },
  { tier: 'Bleeding money', minRatio: 0 },
];

/** Section names that replace the ratio tier, in the order the page lists them. */
export const HEALTH_SECTION_LABELS: ReadonlyArray<HealthSectionLabel> = ['Closing Watch', 'Closing Before Recouping', 'At Risk'];

/**
 * The average behind the health tier, from the status window (newest first,
 * null = a week that does not count: unreported, a partial preview week, an
 * unknown performance count; see statusWindowGrosses). The newest week must
 * count, so a show that stopped reporting never shows an old month as "Now",
 * and at least MIN_WEEKS_PER_WINDOW of the 4 weeks must count
 * (MIN_WEEKS_CLOSING_ANNOUNCED once a closing date is announced).
 */
export function healthWindowAverage(
  windowNewestFirst: Array<number | null | undefined>,
  opts: { closingAnnounced?: boolean } = {},
): number | null {
  const window = windowNewestFirst.slice(0, 4);
  const newest = window[0];
  if (typeof newest !== 'number' || !(newest > 0)) return null;
  return trailingAverageGross(window, 4, opts.closingAnnounced ? MIN_WEEKS_CLOSING_ANNOUNCED : MIN_WEEKS_PER_WINDOW);
}

export interface HealthTierResult {
  tier: HealthTier;
  /** avgGross / breakEven, two decimals. */
  ratio: number;
}

/** Null for a show that is not running or lacks either figure: no tier is ever guessed. */
export function getHealthTier(input: {
  status: string | null | undefined;
  avgGross: number | null | undefined;
  breakEven: number | null | undefined;
}): HealthTierResult | null {
  if (!isRunningStatus(input.status)) return null;
  const { avgGross, breakEven } = input;
  if (typeof avgGross !== 'number' || !Number.isFinite(avgGross) || avgGross <= 0) return null;
  if (typeof breakEven !== 'number' || !Number.isFinite(breakEven) || breakEven <= 0) return null;
  const ratio = avgGross / breakEven;
  const tier = HEALTH_TIER_CUTOFFS.find((c) => ratio >= c.minRatio)!.tier;
  return { tier, ratio: Math.round(ratio * 100) / 100 };
}

/** Low end of the model range must reach this (%) to list a show as approaching recoupment. */
export const APPROACHING_MIN_LOW_PCT = 50;

/** "Approaching recoupment" needs the pessimistic case at 50%+, not just the central estimate. */
export function isApproachingRecoupment(range: [number, number, number] | null): boolean {
  return !!range && range[0] >= APPROACHING_MIN_LOW_PCT;
}

/**
 * Broadway season for a given date
 * Broadway seasons run July 1 - June 30
 * Returns format: "2024-2025"
 */
export function getSeason(dateString: string | null | undefined): string | null {
  if (!dateString) return null;

  // Read a "YYYY-MM-DD" string's own month. new Date("2025-07-01") is UTC
  // midnight, which local getters read as June 30 west of UTC, filing a
  // July 1 opening in the prior season (same bug fixed in
  // scripts/lib/broadway-seasons.js, BRO-5848).
  const iso = /^(\d{4})-(\d{2})-\d{2}(?:T.*)?$/.exec(dateString);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]) - 1;
    if (m < 0 || m > 11) return null;
    return m >= 6 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
  }

  const date = new Date(dateString);
  if (isNaN(date.getTime())) return null;

  const year = date.getFullYear();
  const month = date.getMonth();

  if (month >= 6) {
    return `${year}-${year + 1}`;
  } else {
    return `${year - 1}-${year}`;
  }
}
