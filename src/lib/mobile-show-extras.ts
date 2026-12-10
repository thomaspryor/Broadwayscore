// Show-page sections the iOS app's detail files carry, computed by the same
// code the website's show page runs (BRO-9111). scripts/generate-mobile-show-details.js
// loads this module through tsx, so the app's FAQ and Cast Updates can never
// drift from the web: no logic is re-implemented in the generator.
//
// Inputs match page.tsx's baseline render (show-render.ts baselineRender):
// the build's ComputedShow, consensus and audience buzz for this show.

import { getShowById } from './data-core';
import { getCriticConsensus } from './data-consensus';
import { getAudienceBuzz } from './data-audience';
import { getLotteryRush } from './data-lottery';
import { getTourNowNextForShow } from './data-tour-schedule';
import { getCastChanges } from './data-cast';
import { computeShowTBD } from './show-score-tbd';
import { getShowFAQs, getShowFAQExtras } from './seo';
import { castEventDateParts, castEventLabel, castHistoryDateText, castShownRole, castUpdatesForDisplay } from './cast-updates-display';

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
