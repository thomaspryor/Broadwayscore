export type SortDirection = 'asc' | 'desc';

/** Why a show can sell over 100%. Capacity already divides by the performances
 *  played and never sees prices, so neither can cause it (BRO-10235). */
export const CAPACITY_OVER_100_NOTE = 'Capacity above 100% means standing room or extra seats were sold.';

/**
 * The owner's rule (Dec 2026): no em dashes in reader-facing prose (BRO-9347).
 * Same rules as scripts/lib/strip-inline-markdown.js replaceEmDashes: a number
 * range gets a hyphen, a dash before punctuation or at an end goes, any other
 * dash (single or paired) becomes a comma.
 */
export function replaceEmDashes<T extends string | null | undefined>(text: T): T {
  if (!text) return text;
  return text
    .replace(/(\d)\u2014(\d)/g, '$1-$2')
    .replace(/[ \t]*\u2014[ \t]*(?=[.!?,;:)\]"'\u201D\u2019]|$)/gm, '')
    .replace(/^[ \t]*\u2014[ \t]*/gm, '')
    .replace(/([.!?;:])[ \t]*\u2014[ \t]*/g, '$1 ')
    .replace(/,?[ \t]*\u2014[ \t]*/g, ', ') as T;
}

/** Reader-ready plain prose from LLM/press-copy fields: no inline markdown, no em dashes. */
export function toPlainProse<T extends string | null | undefined>(text: T): T {
  return replaceEmDashes(stripInlineMarkdown(text));
}

/**
 * Strip inline markdown that leaks from LLM/press-copy sources (synopses,
 * critic consensus) into plain-text UI, meta descriptions, and JSON-LD:
 * **bold**, *italic*, [text](url), `code`. Not a markdown parser — these
 * fields are single-paragraph prose that should render as plain text.
 */
export function stripInlineMarkdown<T extends string | null | undefined>(text: T): T {
  if (!text) return text;
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1') as T;
}

export function formatCurrency(amount: number | null | undefined): string {
  if (amount === null || amount === undefined) return '\u2014';
  if (amount >= 1_000_000_000) return `$${(amount / 1_000_000_000).toFixed(1)}B`;
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(1)}M`;
  if (amount >= 1_000) return `$${(amount / 1_000).toFixed(0)}K`;
  return `$${amount.toLocaleString()}`;
}

/**
 * Season-level money totals (headline tiles, "about $X back of $Y in", season
 * history rows): whole millions, "$231M". Per-show averages in the comparison
 * tables keep one decimal, where $18.4M vs $18.0M matters. Lives here, not in
 * season-profile, so client components importing biz-format stay light.
 */
export function formatSeasonMoney(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '\u2014';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  // 999.5M and up prints as billions; 999,500 and up would round to "$1000K".
  if (abs >= 999_500_000) return `${sign}$${(abs / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 999_500) return `${sign}$${Math.round(abs / 1_000_000)}M`;
  return `${sign}$${Math.round(abs / 1000)}K`;
}

export function formatNumber(num: number | null | undefined): string {
  if (num === null || num === undefined) return '\u2014';
  return num.toLocaleString();
}

export function formatPercent(pct: number | null | undefined): string {
  if (pct === null || pct === undefined) return '\u2014';
  return `${pct.toFixed(1)}%`;
}

/**
 * Market used when rendering a ticket price. Broadway / Off-Broadway use USD ($);
 * West End / Off-West End use GBP (£). The data/lottery-rush.json file stores raw
 * numbers (e.g. 29.5 for £29.50) — this helper is the single place that knows
 * how to render them with the right symbol and decimal handling.
 *
 * Keep the API narrow: callers pass the show's `category` or a `MarketKey`-like
 * string; null/undefined is treated as USD (default Broadway) so legacy call
 * sites that don't thread market through stay safe.
 */
export type TicketPriceMarket =
  | 'broadway'
  | 'off-broadway'
  | 'west-end'
  | 'off-west-end'
  | 'london'
  | undefined
  | null;

export function isLondonTicketMarket(market: TicketPriceMarket): boolean {
  return market === 'west-end' || market === 'off-west-end' || market === 'london';
}

/**
 * Format a ticket price (lottery/rush/SRO/face-value) with the correct currency.
 * London uses £ with 2 decimals when non-integer (£29.50), integer otherwise (£25).
 * US uses $ with no decimals for whole numbers, 2 decimals otherwise ($12.50).
 *
 *   formatTicketPrice(45, 'broadway')         // "$45"
 *   formatTicketPrice(29.5, 'west-end')       // "£29.50"
 *   formatTicketPrice(12, 'off-west-end')     // "£12"
 *   formatTicketPrice(null, 'broadway')       // "—"
 */
export function formatTicketPrice(
  amount: number | null | undefined,
  market: TicketPriceMarket = 'broadway'
): string {
  if (amount === null || amount === undefined || Number.isNaN(amount)) return '\u2014';
  const symbol = isLondonTicketMarket(market) ? '£' : '$';
  const isInteger = Number.isInteger(amount);
  return `${symbol}${isInteger ? amount.toString() : amount.toFixed(2)}`;
}

/**
 * Format a range of ticket prices with the correct currency (e.g. "$10-60" /
 * "£15-45"). Used in FAQ schema and intro copy.
 */
export function formatTicketPriceRange(
  low: number,
  high: number,
  market: TicketPriceMarket = 'broadway'
): string {
  const symbol = isLondonTicketMarket(market) ? '£' : '$';
  return `${symbol}${low}-${high}`;
}

/** First sentence of an entry-time note, without its final period. Splits only
 *  before a new sentence, so "9 a.m. to 3 p.m." stays whole. */
export function firstSentence(text: string): string {
  const t = text.trim();
  // The end of the first sentence, skipping the period of "a.m."/"p.m.". No lookbehind: old Safari cannot parse it.
  const end = Array.from(t.matchAll(/\.\s+(?=[A-Z])/g)).find((m) => !/\b[ap]\.m$/i.test(t.slice(0, m.index)));
  return (end ? t.slice(0, end.index) : t).replace(/\.$/, '');
}
