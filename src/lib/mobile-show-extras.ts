// Show-page sections the iOS app's detail files carry, computed by the same
// code the website's show page runs (BRO-9111). scripts/generate-mobile-show-details.js
// loads this module through tsx, so the app's FAQ and Cast Updates can never
// drift from the web: no logic is re-implemented in the generator.
//
// Inputs match page.tsx's baseline render (show-render.ts baselineRender):
// the build's ComputedShow, consensus and audience buzz for this show.

import { getShowById, getOtherProductions } from './data-core';
import { getCriticConsensus } from './data-consensus';
import { getAudienceBuzz } from './data-audience';
import { getLotteryRush } from './data-lottery';
import { getTourNowNextForShow } from './data-tour-schedule';
import { getCastChanges } from './data-cast';
import { computeShowTBD } from './show-score-tbd';
import { getShowFAQs, getShowFAQExtras } from './seo';
import { castEventDateParts, castEventLabel, castHistoryDateText, castShownRole, castUpdatesForDisplay } from './cast-updates-display';
import { hasEnoughReviews } from '@/config/score-buckets';
import { scoreDisplayArg } from '@/config/scoring';
import { versionedImagePath } from '../../scripts/lib/versioned-image-path';
import { getComparisonsForShow } from '@/config/comparisons';

/** `fq`: the show page's FAQ, one {q, a} per question (ShowFAQSection). */
export function mobileShowFAQs(showId: string): { q: string; a: string }[] {
  const show = getShowById(showId);
  if (!show) return [];
  const consensus = getCriticConsensus(show.id);
  const tour = show.category === 'tour' ? getTourNowNextForShow(show) : null;
  const extras = getShowFAQExtras(computeShowTBD(show), getAudienceBuzz(show.id), getLotteryRush(show.id));
  return getShowFAQs(show, consensus?.text ?? null, tour, extras).map(f => ({ q: f.question, a: f.answer }));
}

export interface MobileCastEvent {
  ty: string;        // event type (departure|arrival|absence|note|closure), picks the colour
  l: string;         // label ("Departing", "Joining (Limited)", ...)
  n?: string;        // person
  r?: string;        // role, omitted when unknown
  dt?: string[];     // date line parts, display-ready
  nt?: string;       // note
  u?: string;        // source URL
}

export interface MobileCastHistory {
  n?: string;
  r?: string;
  dt?: string;       // stint, display-ready ("Since Mar 3, 2025")
  nt?: string;
  u?: string;
}

/** `cu`: the Cast Updates card (CastUpdatesCard), display-ready; null when the card would not render. */
export function mobileCastUpdates(showId: string, showStatus: string): { up?: MobileCastEvent[]; hi?: MobileCastHistory[] } | null {
  const changes = getCastChanges(showId);
  if (!changes) return null;
  const shown = castUpdatesForDisplay(changes, showStatus);
  if (!shown) return null;
  const out: { up?: MobileCastEvent[]; hi?: MobileCastHistory[] } = {};
  if (shown.upcoming.length > 0) {
    out.up = shown.upcoming.map(e => {
      const row: MobileCastEvent = { ty: e.type, l: castEventLabel(e) };
      if (e.name) row.n = e.name;
      const role = castShownRole(e.role);
      if (role) row.r = role;
      const dt = castEventDateParts(e);
      if (dt.length > 0) row.dt = dt;
      if (e.note) row.nt = e.note;
      if (e.sourceUrl) row.u = e.sourceUrl;
      return row;
    });
  }
  if (shown.history.length > 0) {
    out.hi = shown.history.map(h => {
      const row: MobileCastHistory = {};
      if (h.name) row.n = h.name;
      const role = castShownRole(h.role);
      if (role) row.r = role;
      const dt = castHistoryDateText(h);
      if (dt) row.dt = dt;
      if (h.note) row.nt = h.note;
      if (h.sourceUrl) row.u = h.sourceUrl;
      return row;
    });
  }
  return out;
}

/**
 * `op`: "Other Productions of <title>" (getOtherProductions), tours included.
 * Each row has the app list's own row shape (MobileShow), so the app renders a
 * production it has no list row for (a tour) with its usual poster card.
 */
export interface MobileProductionRow {
  id: string; t: string; s: string; v: string; st: string; ty?: string; cat?: string;
  od?: string; cd?: string; img?: { th?: string; po?: string };
  cs?: number; cr?: { s: number; rc: number; l: string; t1: number; t2: number; q: 0 | 1 };
}

export function mobileOtherProductions(showId: string): MobileProductionRow[] {
  const show = getShowById(showId);
  if (!show) return [];
  return getOtherProductions(show).map(s => {
    const row: MobileProductionRow = { id: s.id, t: s.title, s: s.slug, v: s.venue || '', st: s.status };
    if (s.type) row.ty = s.type;
    if (s.category && s.category !== 'broadway') row.cat = s.category;
    if (s.openingDate) row.od = s.openingDate;
    if (s.closingDate) row.cd = s.closingDate;
    const img: { th?: string; po?: string } = {};
    if (s.images?.thumbnail) img.th = versionedImagePath(s.images.thumbnail);
    if (s.images?.poster) img.po = versionedImagePath(s.images.poster);
    if (img.th || img.po) row.img = img;
    const c = s.criticScore;
    if (c) {
      // Same gate as the web's Other Productions card (MiniShowCard): review
      // count only, so the app shows a score exactly where that card does.
      const q = hasEnoughReviews(c.reviewCount, s.category, (c.tier1Count || 0) + (c.tier2Count || 0), scoreDisplayArg(s));
      row.cs = c.score;
      row.cr = { s: c.score, rc: c.reviewCount, l: c.label, t1: c.tier1Count || 0, t2: c.tier2Count || 0, q: q ? 1 : 0 };
    }
    return row;
  });
}

/** `cmp`: the page-bottom "Compare: vs X" links (first six), `o` = the label after "vs". */
export function mobileComparisons(showSlug: string): { s: string; o: string }[] {
  return getComparisonsForShow(showSlug).slice(0, 6).map(c => ({
    s: c.slug,
    o: c.otherSlug.replace(/-\d{4}$/, '').replace(/-/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()),
  }));
}
