// BRO-9742: Google "<show> broadway reviews" searches landed on a closed US tryout page (Dolly's
// Nashville run, "Nashville Reviews: Rave 84/100") while the Broadway page, still in previews, had
// nothing for a reviews search. These helpers feed the show page's <title>/meta description only:
// a tryout says "Tryout", and a Broadway page with no reviews yet names its tryout's score.
//
// Only a link both rows confirm: each row points at the other (the settler unlinks a pair by clearing
// both sides) and they share a director. Some older links were made on the title alone and point at
// another production (Marriott's Gypsy 2023 -> Audra's 2024); settle-transfers.js removes those.
import { getShowById } from '@/lib/data-core';
import type { ComputedShow } from '@/lib/engine';
import { getRegionalTitleCity, isUsRegionalShow } from '@/lib/market-utils';
import { computeShowTBD } from '@/lib/show-score-tbd';
import { directorRule } from '../../scripts/lib/transfer-vote';

/** True when this US regional show is a confirmed tryout of a Broadway production. A tour leg uses its parent's link. */
export function isConfirmedBroadwayTryout(show: ComputedShow): boolean {
  if (!isUsRegionalShow(show)) return false;
  const parent = show.tourParent ? getShowById(show.tourParent) : undefined;
  const source = parent ?? show;
  const targetId = show.transferredTo || parent?.transferredTo;
  const target = targetId ? getShowById(targetId) : undefined;
  return target?.category === 'broadway' && target.transferOf === source.id && directorRule(source, target) === 'same';
}

/**
 * " Its Nashville tryout scored 84/100 from 6 critics." for a Broadway show with no reviews yet whose
 * confirmed US tryout shows a score; '' otherwise.
 */
export function tryoutScoreSentence(show: ComputedShow, reviewCount: number): string {
  if (show.category !== 'broadway' || reviewCount > 0 || !show.transferOf || !computeShowTBD(show)) return '';
  const src = getShowById(show.transferOf);
  if (!src || !isUsRegionalShow(src) || src.transferredTo !== show.id || directorRule(src, show) !== 'same') return '';
  const score = src.criticScore?.score;
  if (!score || computeShowTBD(src)) return '';
  const n = src.criticScore?.reviewCount ?? 0;
  const city = getRegionalTitleCity(src);
  return ` Its ${city ? `${city} tryout` : 'pre-Broadway tryout'} scored ${Math.round(score)}/100 from ${n} ${n === 1 ? 'critic' : 'critics'}.`;
}
