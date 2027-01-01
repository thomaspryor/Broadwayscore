/**
 * Profitability + Box Office extras for the mobile show-detail JSON (BRO-9111).
 *
 * The app's show page mirrors the website's phone layout, so this module builds
 * the two cards from the SAME helpers the website renders with:
 *   - `pf`  ← BizBuzzCard (src/components/BizBuzzCard.tsx) via
 *            src/lib/commercial-display.ts + src/lib/data-commercial.ts
 *   - `bh`  ← BoxOfficeStats (src/components/BoxOfficeStats.tsx) via
 *            src/lib/data-grosses-history.ts (getBoxOfficeHistoryStats)
 *
 * Every label is pre-rendered here, so the app never re-derives a hedge,
 * confidence grade or recoupment claim: it prints what the website prints.
 * recouped:true is only ever reported from the record (getRecoupmentAttribution).
 *
 * Loaded from plain node through tsx (scripts/generate-mobile-show-details.js),
 * like scripts/lib/prod-data-parity.js does for canonical-critic-scores.ts.
 */
import type { ShowCommercial } from '@/lib/data-types';
import { getShowCommercial, getRecoupmentTrend, getClosingOutlook } from '@/lib/data-commercial';
import { getShowGrosses } from '@/lib/data-grosses';
import { getBoxOfficeHistoryStats } from '@/lib/data-grosses-history';
import { isLondonMarket } from '@/lib/market-utils';
import { getTrendIcon } from '@/config/commercial';
import { formatMonthYear, formatCapitalization, weeklyCostLabel } from '@/lib/biz-format';
import { isRunningStatus } from '@/lib/commercial-metrics';
import {
  toPublicShowCommercial,
  hasCommercialCard,
  getRecoupmentDisplayMode,
  getReportedReturnLine,
  getEstimatedReturnRange,
  getModelHoldLabel,
  meetsModelQualityFloor,
  getBreakEven,
  getRecoupmentAttribution,
  getDesignationDisplay,
  publicSourceText,
  sourceTextSegments,
  sourceTextLink,
  isEstimatedRunningCost,
  weeklyCostRangeText,
  isEstimatedCapitalization,
  isMaximumCapitalization,
  getWeeklyCostSourceLabel,
  getNonprofitProducerLine,
  lossBasisCaveat,
  lossCanChangeNote,
  LIKELY_OUTCOME_BASIS,
  publicNotesText,
  getDisplayableEstimateRange,
  hasNoInvestorsToRepay,
  getModelRecoupmentLabels,
  formatReturnRange,
  formatEstimateDate,
  ANALYST_FULL_LABEL,
  MODEL_METHOD_LABELS,
} from '@/lib/commercial-display';
import { returnSnapshotLabel } from './commercial-return-snapshot';
import { ourRecoupRangePct } from './our-recoup-estimate';

/** App palette keys (constants/theme.ts): the app maps these, never a raw hex. */
export type MobileTone = 'gold' | 'green' | 'teal' | 'amber' | 'red' | 'muted';

/** Tailwind text class on the website → the nearest app palette key. */
export function toneFromTextClass(cls: string | null | undefined): MobileTone {
  const c = cls ?? '';
  if (/yellow/.test(c)) return 'gold';
  if (/emerald|lime|status-open|green/.test(c)) return 'green';
  if (/teal|cyan/.test(c)) return 'teal';
  if (/amber|orange/.test(c)) return 'amber';
  if (/red|rose/.test(c)) return 'red';
  return 'muted';
}

export interface MobileProfitability {
  /** Designation hero: icon, label, palette tone, optional "as of" snapshot label. */
  ds: { ic: string; l: string; tn: MobileTone; sn?: string };
  /** Status chips (recoupment badge, grosses trend, break-even position). */
  ch?: { t: string; tn: MobileTone }[];
  /** Lines under the designation, in website order. m = muted (small) text. */
  ln?: { t: string; m?: 1 }[];
  /** Closing Watch / Close to break-even note. */
  co?: { h: string; t: string };
  /** Stat tiles. */
  st?: { v: string; l: string; tn?: MobileTone }[];
  /** Recoupment record (recouped:true only): headline + source label/link. */
  rc?: { h: string; s?: string; u?: string };
  /** Estimated recoupment bar (analyst or model): headline value, bar 0-100, notes. */
  eb?: { v: string; w: number; n?: string; r?: string; mt?: string };
  /** BRO-9399: a trade-reported "paid back" figure that replaces the estimate: value ("0%", "55–60%"), cite. */
  rp?: { v: string; c: string; running: boolean };
  /** Plain estimate lines (credit, caveats, hold label). */
  nt?: string[];
  /** Latest week's gross vs estimated break-even. */
  be?: { g: string; b: string; ab: 1 | 0; w: number };
  /** "Show details" rows: label, text (links shown as their host), first link. */
  dt?: { l?: string; t: string; u?: string }[];
  /** Confidence label: level (h/m/l), label, basis. */
  cf?: { lv: 'h' | 'm' | 'l'; l: string; b?: string };
  /** Footer source line. */
  src: string;
}

function formatCurrency(value: number | null | undefined): string {
  // BizBuzzCard's formatCurrency.
  if (value == null) return '–';
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(0)}K`;
  return `$${value.toLocaleString('en-US')}`;
}

function formatWeeksToRecoup(weeks: number | null): string {
  if (weeks === null) return '';
  if (weeks < 52) return `${weeks} weeks`;
  return `~${(weeks / 52).toFixed(1)} years`;
}

/** A source line as plain text (URLs shown as their host name, as on the web) plus its first link. */
function sourceRow(label: string | undefined, text: string): { l?: string; t: string; u?: string } {
  const segs = sourceTextSegments(text);
  const link = segs.find((s) => s.kind === 'link');
  const t = segs.map((s) => (s.kind === 'link' ? s.label : s.text)).join('');
  return { ...(label ? { l: label } : {}), t, ...(link && link.kind === 'link' ? { u: link.href } : {}) };
}

interface ShowLike {
  slug: string;
  category?: string;
  status?: string;
  closingDate?: string | null;
}

/** The website's Profitability Scorecard for one show, or null where the site shows none. */
export function buildMobileProfitability(show: ShowLike): MobileProfitability | null {
  // Same gate as ShowPageBelowFold: Broadway only (no London, no Off-Broadway).
  if (isLondonMarket(show.category) || show.category === 'off-broadway') return null;
  const raw = getShowCommercial(show.slug);
  if (!raw) return null;
  const commercial: ShowCommercial = toPublicShowCommercial(raw);
  if (!hasCommercialCard(commercial)) return null;

  const showStatus = show.status as 'open' | 'closed' | 'previews' | 'upcoming' | undefined;
  const closingDate = show.closingDate ?? null;
  const grosses = getShowGrosses(show.slug);
  const weeklyGross = grosses?.thisWeek?.gross ?? null;
  const allTimeGross = grosses?.allTime?.gross ?? null;
  const trend = getRecoupmentTrend(show.slug);
  // Intentionally NOT isBroadwayCategory: closing outlooks exist only for
  // Broadway rows in commercial.json, and a row with no category must not get one.
  const outlook = show.category === 'broadway' ? getClosingOutlook(show.slug) : null;

  // ---- Same derivations as BizBuzzCard (prod: no v3 break-even section) ----
  const designation = getDesignationDisplay(commercial.designation, showStatus, commercial.recouped);
  const running = isRunningStatus(showStatus);
  const snapshotLabel: string | null = returnSnapshotLabel(commercial, { status: showStatus, closingDate });
  const producerLine = getNonprofitProducerLine(commercial);
  const isNonprofit = commercial.designation === 'Nonprofit';
  const lossCaveat = lossBasisCaveat(commercial);
  const lossCanChange = lossCanChangeNote(commercial);
  const displayMode = getRecoupmentDisplayMode({ ...commercial, status: showStatus });
  const reportedReturnLine = getReportedReturnLine({ ...commercial, status: showStatus });
  // A reported figure replaces the estimate, so no "Recoupment estimate: ..." hold line beside it (BRO-9399).
  const holdLabel = displayMode === 'none' && !reportedReturnLine ? getModelHoldLabel({ ...commercial, status: showStatus }) : null;
  const estimatedReturnRange = !reportedReturnLine ? getEstimatedReturnRange(commercial, showStatus) : null;
  const estimateRange = displayMode === 'analyst' && !reportedReturnLine ? getDisplayableEstimateRange({ ...commercial, status: showStatus }) : null;
  const analystRange = estimateRange?.range ?? null;
  const showModelBar = displayMode === 'model' && !reportedReturnLine;
  const attribution = displayMode === 'announced' ? getRecoupmentAttribution(commercial, closingDate) : null;
  const attributionLink = attribution?.sourceText ? sourceTextLink(attribution.sourceText, attribution.sourceUrl) : null;
  const capSourceText = publicSourceText(commercial.capitalizationSource);
  const weeklyCostRange = weeklyCostRangeText(commercial);
  const weeklyCostSourceText = commercial.weeklyRunningCost || weeklyCostRange ? getWeeklyCostSourceLabel(commercial) : null;
  const notesText = publicNotesText(commercial);
  const hasDetails = !!(notesText || capSourceText || weeklyCostSourceText);
  const showTrend = !!trend && trend !== 'unknown' && running && commercial.designation === 'TBD' && !commercial.recouped;
  const breakEven = showModelBar ? getBreakEven(commercial) : null;
  const breakEvenIsModel = breakEven != null && breakEven === commercial.modelBreakeven && meetsModelQualityFloor(commercial);
  const breakevenComparison = breakEven && weeklyGross != null && running
    ? { gross: weeklyGross, breakeven: breakEven, above: weeklyGross >= breakEven }
    : null;
  const confidence = attribution
    ? attribution.confidence
    : showModelBar
      ? {
          level: commercial.modelDataQuality === 'high' ? 'high' : commercial.modelDataQuality === 'low' ? 'low' : 'medium',
          label: `${commercial.modelDataQuality === 'high' ? 'High' : commercial.modelDataQuality === 'low' ? 'Low' : 'Medium'} confidence`,
          basis: 'Scorecard commercial model (estimate)',
        }
      : null;

  const out: MobileProfitability = {
    ds: { ic: designation.icon, l: designation.label, tn: toneFromTextClass(designation.textClass), ...(snapshotLabel ? { sn: snapshotLabel } : {}) },
    src: '',
  };

  // Chips
  const chips: { t: string; tn: MobileTone }[] = [];
  if (!(hasNoInvestorsToRepay(commercial) && commercial.recouped !== true)) {
    chips.push(commercial.recouped === true ? { t: 'Recouped', tn: 'green' }
      : commercial.recouped === false ? { t: 'Not Recouped', tn: 'amber' }
        : { t: 'Not reported', tn: 'muted' });
  }
  if (showTrend) {
    const labels: Record<string, string> = { improving: 'Grosses up', steady: 'Grosses steady', declining: 'Grosses down' };
    chips.push({ t: `${getTrendIcon(trend, false)} ${labels[trend] || trend}`, tn: trend === 'improving' ? 'green' : trend === 'declining' ? 'red' : 'muted' });
  }
  if (breakevenComparison) {
    chips.push(breakevenComparison.above ? { t: 'Above est. break-even', tn: 'green' } : { t: '⚠ Under est. break-even', tn: 'amber' });
  }
  if (chips.length) out.ch = chips;

  // Lines under the designation
  const lines: { t: string; m?: 1 }[] = [];
  if (!lossCaveat) {
    const d = isNonprofit && producerLine ? producerLine : designation.description;
    if (d) lines.push({ t: d, m: 1 });
  } else {
    lines.push({ t: lossCaveat, m: 1 });
  }
  if (commercial.likelyOutcome) {
    lines.push({ t: `${commercial.likelyOutcome} · ${LIKELY_OUTCOME_BASIS[commercial.likelyOutcomeBasis ?? 'model']}` });
  }
  if (reportedReturnLine) lines.push({ t: reportedReturnLine });
  const rr = reportedReturnLine ? commercial.reportedReturn : null;
  if (rr) out.rp = { v: rr.lo === rr.hi ? `${rr.lo}%` : `${rr.lo}–${rr.hi}%`, c: rr.asOf ? `${rr.outlet}, ${rr.asOf}` : rr.outlet, running: !!rr.running };
  if (estimatedReturnRange) {
    lines.push({ t: `Est. ${formatReturnRange(estimatedReturnRange)} returned` });
    lines.push({ t: `Our model${commercial.modelDataQuality === 'low' ? ' · running cost assumed' : ''}`, m: 1 });
  }
  if (lossCanChange) lines.push({ t: lossCanChange, m: 1 });
  if (producerLine && !isNonprofit) lines.push({ t: producerLine });
  if (lines.length) out.ln = lines;

  // Closing Watch / Close to break-even (ClosingOutlookNote)
  if (outlook) {
    const pct = (outlook.kind === 'near' && (outlook.seasonCleared || (outlook.isNew && outlook.breakEvenRatio < 1)) ? Math.floor : Math.round)(outlook.breakEvenRatio * 100);
    const median = outlook.kind === 'watch' ? formatMonthYear(outlook.likelyClosing?.median) : null;
    const early = outlook.kind === 'watch' ? formatMonthYear(outlook.likelyClosing?.early) : null;
    const late = outlook.kind === 'watch' ? formatMonthYear(outlook.likelyClosing?.late) : null;
    const body = outlook.kind === 'watch'
      ? `No final closing date yet, but grosses are running at ~${pct}% of our estimated break-even. ` +
        (median
          ? `Our estimate: likely closes around ${median}${early || late ? ` (likely ${early ?? 'soon'} to ${late ?? 'later'})` : ''}.`
          : 'Too few past shows ran this far under break-even for us to estimate a date.')
      : outlook.isNew
        ? `New show, too early to judge. Its weeks so far, mostly previews, are running at ~${pct}% of our estimated break-even.`
        : `No final closing date yet. Grosses are running at ~${pct}% of our estimated break-even${outlook.seasonCleared ? ' in a slow time of year' : ''}, so it could tip either way.`;
    out.co = { h: outlook.kind === 'watch' ? 'Closing Watch' : 'Close to break-even', t: body };
  }

  // Stat tiles
  const tiles: { v: string; l: string; tn?: MobileTone }[] = [];
  tiles.push({
    v: commercial.capitalization == null
      ? 'Undisclosed'
      : formatCapitalization(commercial.capitalization, isEstimatedCapitalization(commercial), isMaximumCapitalization(commercial)),
    l: 'Capitalization',
  });
  if (weeklyCostRange) {
    tiles.push({ v: weeklyCostRange, l: weeklyCostLabel(commercial.weeklyRunningCostBasis) });
  } else if (commercial.weeklyRunningCost) {
    const v = formatCurrency(commercial.weeklyRunningCost);
    tiles.push({ v: isEstimatedRunningCost(commercial) ? `~${v}` : v, l: weeklyCostLabel(commercial.weeklyRunningCostBasis) });
  }
  if (commercial.recouped && commercial.recoupedWeeks) {
    tiles.push({ v: formatWeeksToRecoup(commercial.recoupedWeeks), l: 'To Recoup', tn: 'green' });
  }
  if (breakEvenIsModel && !breakevenComparison) {
    tiles.push({ v: `~${formatCurrency(breakEven)}`, l: 'Est. Break-even' });
  }
  if (showStatus === 'closed' && allTimeGross && !(commercial.recouped && commercial.recoupedWeeks)) {
    tiles.push({ v: formatCurrency(allTimeGross), l: 'Total Gross' });
  }
  out.st = tiles;

  // Recoupment record (recouped:true only; never an estimate)
  if (attribution) {
    out.rc = {
      h: `${attribution.headline}${attribution.qualifier ? ` · ${attribution.qualifier}` : ''}`,
      ...(attribution.sourceText && attributionLink?.label ? { s: attributionLink.label } : {}),
      ...(attribution.sourceText && attributionLink?.href ? { u: attributionLink.href } : {}),
    };
  }

  // Estimate bar + notes
  const notes: string[] = [];
  if (analystRange) {
    if (analystRange[0] >= 100) {
      notes.push(ourRecoupRangePct(commercial) ? 'Est. recouped, not yet announced' : 'Estimated to have recouped, not yet announced');
    } else {
      const labels = getModelRecoupmentLabels(analystRange);
      const headline = labels.low === labels.high ? labels.valueText : `${labels.low}–${labels.high >= 100 ? '100%+' : `${labels.high}%`}`;
      out.eb = { v: `~${headline}`, w: labels.barWidth };
    }
    // AnalystEstimateCredit (full form)
    const ours = !!ourRecoupRangePct(commercial) || !commercial.analystRecoupPct;
    if (ours) {
      notes.push('Our estimate');
    } else {
      const when = formatEstimateDate(commercial.analystRecoupAsOf, 'long');
      notes.push(`${estimateRange?.withModel ? 'Our model and an estimate' : 'Estimate'} by ${ANALYST_FULL_LABEL}${when ? `, ${when}` : ''}`);
      if (showStatus === 'closed') notes.push('Analyst estimate may exclude any NY tax credit (up to $3M) or unspent reserves returned after closing.');
    }
  }
  if (showModelBar && commercial.modelRecoupmentPct) {
    const labels = getModelRecoupmentLabels(commercial.modelRecoupmentPct, { belowCosts: commercial.modelBelowCosts, final: showStatus === 'closed' });
    const isModel = commercial.modelRecoupmentPct.length === 3;
    const headline = isModel || labels.low === labels.high ? labels.valueText : `${labels.low}–${labels.high >= 100 ? '100%+' : `${labels.high}%`}`;
    const method = commercial.modelMethod ? MODEL_METHOD_LABELS[commercial.modelMethod] : null;
    out.eb = {
      v: `~${headline}`,
      w: labels.barWidth,
      ...(labels.belowCostsNote ? { n: labels.belowCostsNote.charAt(0).toUpperCase() + labels.belowCostsNote.slice(1) } : {}),
      ...(labels.rangeLabel ? { r: labels.rangeLabel } : {}),
      ...(method ? { mt: method } : {}),
    };
    if (isMaximumCapitalization(commercial)) {
      notes.push(`Measured against the ${formatCurrency(commercial.capitalization)} maximum offering; the amount raised may be lower.`);
    }
    if (commercial.estimatedInputs?.length) {
      notes.push(`This estimate rests on guesses: ${commercial.estimatedInputs.join('; ')}. They are not disclosed figures.`);
    }
  }
  if (holdLabel) notes.push(`Recoupment estimate: ${holdLabel}`);
  if (notes.length) out.nt = notes;

  if (breakevenComparison) {
    out.be = {
      g: formatCurrency(breakevenComparison.gross),
      b: `~${formatCurrency(breakevenComparison.breakeven)}`,
      ab: breakevenComparison.above ? 1 : 0,
      w: Math.min(100, Math.round((breakevenComparison.gross / breakevenComparison.breakeven) * 100)),
    };
  }

  // Details (web: visible source line when there is nothing else to expand)
  const details: { l?: string; t: string; u?: string }[] = [];
  if (hasDetails) {
    if (notesText) details.push({ t: notesText });
    if (capSourceText) details.push(sourceRow('Capitalization source', capSourceText));
    if (weeklyCostSourceText) details.push(sourceRow('Weekly cost source', weeklyCostSourceText));
  } else if (capSourceText) {
    details.push(sourceRow('Source', capSourceText));
  }
  if (details.length) out.dt = details;

  if (confidence) {
    out.cf = {
      lv: confidence.level === 'high' ? 'h' : confidence.level === 'low' ? 'l' : 'm',
      l: confidence.label,
      ...(confidence.basis !== attribution?.qualifier ? { b: confidence.basis } : {}),
    };
  }

  const srcText = (showModelBar || estimatedReturnRange
    ? 'filings, press + our model'
    : estimateRange?.withModel
      ? (commercial.analystRecoupPct ? 'filings, press, analyst estimate + our model' : 'filings, press + our model')
      : analystRange
        ? (commercial.analystRecoupPct ? 'filings, press + analyst estimate' : 'filings, press + our estimate')
        : 'filings + press');
  out.src = `Source: ${srcText} · ~ marks an estimate`;
  return out;
}

export interface MobileBoxOfficeHistory {
  /** Week-ending date the card is labelled with, ISO (YYYY-MM-DD). */
  wk?: string;
  /** Rank by gross this week, and how many shows reported. */
  rk?: number;
  rn?: number;
  /** Market share label, exactly as the website prints it ("4.2% market share"). */
  ms?: string;
  /** Weeks played (reporting weeks), when known and > 1. */
  wp?: number;
  /** Trailing weekly grosses, oldest first (4-12 points). */
  sp?: { w: string; g: number }[];
  /** Attendance last week and a year ago (for WoW / YoY). */
  ap?: number;
  ay?: number;
  /** Partial-run totals when the history covers only part of the run. */
  pr?: { s: string; g: number | null; p: number | null; a: number | null };
}

/** "7/12/2026" or "2026-07-12" → "2026-07-12". */
function isoWeek(w: string | null | undefined): string | null {
  if (!w) return null;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(w);
  if (us) return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(w);
  return iso ? iso[1] : null;
}

/** BoxOfficeStats' history-driven extras for one show (week, rank, share, weeks played, sparkline, attendance deltas, partial run). */
export function buildMobileBoxOfficeHistory(slug: string, weekEnding: string | null | undefined): MobileBoxOfficeHistory | null {
  const grosses = getShowGrosses(slug);
  if (!grosses) return null;
  const history = getBoxOfficeHistoryStats(slug);
  const out: MobileBoxOfficeHistory = {};
  const hasThisWeek = !!grosses.thisWeek && (grosses.thisWeek.gross !== null || grosses.thisWeek.capacity !== null);
  const wk = isoWeek(weekEnding);
  if (hasThisWeek && wk) out.wk = wk;
  if (hasThisWeek && history) {
    if (history.rank) out.rk = history.rank;
    if (history.rank && history.rankedShows) out.rn = history.rankedShows;
    // Same rule as BoxOfficeStats: one decimal below 10%, none under 0.05%.
    if (history.marketSharePct != null && history.marketSharePct >= 0.05) {
      out.ms = `${history.marketSharePct >= 9.95 ? Math.round(history.marketSharePct) : history.marketSharePct.toFixed(1)}% market share`;
    }
    if ((history.weeksOnBoards ?? 0) > 1) out.wp = history.weeksOnBoards as number;
    if (history.sparkline.length > 0) out.sp = history.sparkline.map((p) => ({ w: p.weekEnding, g: p.gross }));
    if (history.attendancePrevWeek != null) out.ap = history.attendancePrevWeek;
    if (history.attendanceYoY != null) out.ay = history.attendanceYoY;
  }
  const hasAllTime = grosses.allTime != null && (grosses.allTime.gross !== null || grosses.allTime.performances !== null);
  const partial = !hasAllTime && grosses.partialRun?.gross != null ? grosses.partialRun : null;
  if (partial) out.pr = { s: partial.since, g: partial.gross ?? null, p: partial.performances ?? null, a: partial.attendance ?? null };
  return Object.keys(out).length ? out : null;
}
