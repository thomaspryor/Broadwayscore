import { extractVenueBoxSectionForShowId } from './venue-box-sections';
const { countTitleMentions, getTitleVariants, trimByAsteriskDivider } = require('../lib/multi-show-asterisk-divider');
const { scoreTimeColumnSection } = require('../lib/column-section-extract');
const fs = require('fs');
/**
 * Multi-Show Text Trimmer
 *
 * Extracts the relevant section of a multi-show review article for a target show.
 * Uses deterministic section boundaries (no LLM). If no clear section boundary
 * is found, returns the original text with trimFailed: true.
 */

export interface TrimResult {
  text: string;
  trimmed: boolean;
  trimFailed: boolean;
  method: 'heading' | 'asterisk-divider' | 'venue-box' | 'column-section' | 'none';
  originalLength: number;
  trimmedLength: number;
}

export interface ReviewColumnSource {
  outletId?: string;
  criticName?: string;
  url?: string | null;
}

let cachedShows: any[] | null = null;
function loadShows(): any[] {
  if (cachedShows) return cachedShows;
  try {
    const raw = JSON.parse(fs.readFileSync(require('../lib/shows-json-path').showsJsonPath(), 'utf-8'));
    cachedShows = (raw.shows || raw) as any[];
  } catch { cachedShows = []; }
  return cachedShows;
}

/**
 * This show's section of a stored critic column on a column host (Vulture, Washington Post), from paragraph
 * openers that name the show (BRO-7877). null when the page is not such a column or cannot be split.
 */
export function trimByColumnSection(fullText: string, targetShowId: string, source?: ReviewColumnSource): TrimResult | null {
  if (!fullText || !targetShowId || !source?.url) return null;
  const shows = loadShows();
  const show = shows.find((s: any) => s && s.id === targetShowId);
  if (!show) return null;
  const r = scoreTimeColumnSection({ url: source.url, text: fullText, show, allShows: shows });
  if (!r.isolated || !r.text) return null;
  return {
    text: r.text,
    trimmed: true,
    trimFailed: false,
    method: 'column-section',
    originalLength: fullText.length,
    trimmedLength: r.text.length,
  };
}

/**
 * Check if a line looks like a section heading
 */
function isHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;

  // Markdown headings: ## Title, ### Title
  if (/^#{1,4}\s+/.test(trimmed)) return true;

  // HTML headings
  if (/<h[1-4][^>]*>/i.test(trimmed)) return true;

  // Bold text as heading: **Title** or __Title__
  if (/^\*\*[^*]+\*\*\s*$/.test(trimmed)) return true;

  // ALL CAPS line (at least 3 words, ≤100 chars — likely a heading)
  if (trimmed.length <= 100 && trimmed.length >= 5 && trimmed === trimmed.toUpperCase() && /[A-Z]/.test(trimmed)) {
    const words = trimmed.split(/\s+/).filter(w => w.length > 1);
    if (words.length >= 2) return true;
  }

  // Short standalone line that looks like a title (starts with capital, no trailing punct,
  // and is very short — under 50 chars). Only match if preceded/followed by blank lines
  // to reduce false positives on dialogue or short prose sentences.
  // This is checked at the caller level via context, so we keep this conservative.
  if (trimmed.length <= 50 && trimmed.length >= 5 && !/[.!?,;:"]$/.test(trimmed) && /^[A-Z"']/.test(trimmed)) {
    // Must look title-like: at least 2 capitalized words or contain quotes
    const capWords = trimmed.match(/\b[A-Z][a-z]+/g);
    if (capWords && capWords.length >= 2) return true;
  }

  return false;
}

/**
 * Check if a heading line contains any of the title variants
 */
function headingContainsTitle(heading: string, titleVariants: string[]): boolean {
  const lower = heading.toLowerCase();
  return titleVariants.some(variant => lower.includes(variant));
}

/**
 * Trim multi-show review text to the section about the target show.
 *
 * Strategy: Try source-specific dividers, then heading breaks with show titles,
 * extract the section for the target show. If no clear headings found,
 * returns original text with trimFailed: true.
 */
export function trimMultiShowText(
  fullText: string,
  targetShowTitle: string,
  targetShowId: string,
  source?: ReviewColumnSource,
): TrimResult {
  if (!fullText) {
    return { text: fullText, trimmed: false, trimFailed: true, method: 'none', originalLength: 0, trimmedLength: 0 };
  }
  const byDivider = trimByAsteriskDivider(fullText, targetShowTitle, source);
  if (byDivider.trimmed) return byDivider;
  const byHeading = trimByHeading(fullText, targetShowTitle);
  // A heading "trim" that keeps (nearly) the whole text removed nothing
  // (master-class-2011: 5693 -> 5693); let the box method try.
  const headingRemovedText = byHeading.trimmed && byHeading.trimmedLength < byHeading.originalLength * 0.95;
  if (headingRemovedText || !targetShowId) return byHeading;
  // WSJ-style columns carry no headings; each review has a production box (BRO-5294).
  const box = extractVenueBoxSectionForShowId(fullText, targetShowId);
  if (!box.ok || !box.text) return trimByColumnSection(fullText, targetShowId, source) || byHeading;
  return {
    text: box.text,
    trimmed: true,
    trimFailed: false,
    method: 'venue-box',
    originalLength: fullText.length,
    trimmedLength: box.text.length,
  };
}

// Longer than any single review on file; pages past this are columns or transcripts, where naming the
// show outside its own section is ordinary.
const SINGLE_REVIEW_MAX_CHARS = 25000;

/**
 * True when the text a heading cut would throw away is still about the target show (BRO-10055). A photo
 * caption, credits box or subhead naming the show also passes isHeadingLine; cutting there kept only the
 * closing credits of the NYT Next to Normal review (839 of 7748 chars). In a real roundup the rest of the
 * page is about other shows and hardly names this one.
 */
function removedTextIsSameReview(section: string, removed: string, titleVariants: string[]): boolean {
  if (section.length + removed.length > SINGLE_REVIEW_MAX_CHARS) return false;
  const outside = countTitleMentions(removed, titleVariants);
  return outside > 0 && outside * 2 >= countTitleMentions(section, titleVariants);
}

/**
 * True for a short section that opens with production credits right under the heading. A critic who only
 * writes "this show" leaves no title mentions for removedTextIsSameReview to count (Bronx Bombers, Front
 * Row Center: 959 of 6182 chars kept). Under 1000 chars the scorer's body gate would refuse it anyway.
 */
function isCreditsBox(section: string): boolean {
  if (section.length >= 1000) return false;
  const firstBodyLine = section.split('\n').slice(1).find(l => l.trim()) || '';
  return /^\s*(?:(?:[Ww]ritten|[Dd]irected|[Cc]onceived|[Aa]dapted|[Mm]usic|[Bb]ook|[Ll]yrics)\b.{0,60}\bby\b|By\s+[A-Z]|W(?:ITH|ith):)/.test(firstBodyLine);
}

function trimByHeading(
  fullText: string,
  targetShowTitle: string,
): TrimResult {
  const originalLength = fullText.length;
  const fail = { text: fullText, trimmed: false, trimFailed: true, method: 'none' as const, originalLength, trimmedLength: originalLength };

  if (!targetShowTitle || !fullText || fullText.length < 500) {
    return fail;
  }

  const titleVariants = getTitleVariants(targetShowTitle);
  const lines = fullText.split('\n');

  // Find heading lines that look like section breaks for different shows
  const headingIndices: Array<{ lineIndex: number; containsTarget: boolean }> = [];

  for (let i = 0; i < lines.length; i++) {
    if (!isHeadingLine(lines[i])) continue;

    const containsTarget = headingContainsTitle(lines[i], titleVariants);

    // Only count headings that contain a show-like title (capitalized words, not generic)
    // We can't check all show titles here without loading shows.json, so we look for
    // headings that are short and title-cased (likely show names)
    const trimmed = lines[i].trim().replace(/^#{1,4}\s+/, '').replace(/\*\*/g, '');
    const looksLikeShowTitle = trimmed.length <= 80 && trimmed.length >= 3;

    if (containsTarget || looksLikeShowTitle) {
      headingIndices.push({ lineIndex: i, containsTarget });
    }
  }

  // Find the target show's heading
  const targetHeadingIdx = headingIndices.findIndex(h => h.containsTarget);
  if (targetHeadingIdx === -1) {
    return fail;
  }

  // Extract from target heading to next heading (or end of text)
  // A "* * *" rule above the heading starts the section: a photo caption can sit below the lead paragraph
  // (WSJ God of Carnage / Exit the King column). Not past another heading, which has its own section.
  let startLine = headingIndices[targetHeadingIdx].lineIndex;
  const previousHeadingLine = targetHeadingIdx > 0 ? headingIndices[targetHeadingIdx - 1].lineIndex : -1;
  for (let i = startLine - 1; i > previousHeadingLine; i--) {
    if (/^\s*(?:\*\s*){3,}$/.test(lines[i])) { startLine = i + 1; break; }
  }
  const nextHeading = headingIndices[targetHeadingIdx + 1];
  const endLine = nextHeading ? nextHeading.lineIndex : lines.length;

  const section = lines.slice(startLine, endLine).join('\n').trim();

  // Validate: must be ≥500 chars and contain target title
  if (section.length < 500) {
    return fail;
  }
  // BRO-9452: a section under 1000 chars is refused by the scorer, which lost whole reviews: "Diana" is
  // a character in Next to Normal and also a musical, so the NYT review was cut to its 839-char opening.
  // When the rest of the page keeps naming the target show, this heading is not where its review ends.
  if (section.length < 1000) {
    const rest = [...lines.slice(0, startLine), ...lines.slice(endLine)].join('\n').toLowerCase();
    if (rest.split(targetShowTitle.toLowerCase()).length - 1 >= 2) return fail;
  }

  const sectionLower = section.toLowerCase();
  const hasTitle = titleVariants.some(v => sectionLower.includes(v));
  if (!hasTitle) {
    return fail;
  }

  const removed = [...lines.slice(0, startLine), ...lines.slice(endLine)].join('\n');
  if (isCreditsBox(section) || removedTextIsSameReview(section, removed, titleVariants)) {
    return fail;
  }

  return {
    text: section,
    trimmed: true,
    trimFailed: false,
    method: 'heading',
    originalLength,
    trimmedLength: section.length,
  };
}
