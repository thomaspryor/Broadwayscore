// BRO-9787: turns a dev show state into the same ShowRender the show page
// gets for a real show, computed by the build's own computeOneShow. Loaded
// only from the development-only branch in src/lib/show-render.ts.
import { computeOneShow } from '@/lib/compute-one-show';
import { normalizeAudienceBuzz } from '@/lib/data-audience';
import { REV_BASE } from '@/lib/show-refresh-core';
import type { ShowRender } from '@/lib/show-render';
import { buildCoverageFloorInputs } from '../../../scripts/lib/coverage-floor-inputs';
import { findDevShowState } from './states';

// Empty coverage-floor inputs: no coverage hold, no score stamps (made-up shows have no audit rows).
const NO_COVERAGE = buildCoverageFloorInputs({ gapAudit: { results: [] }, stamps: {}, acks: [] }, {} as NodeJS.ProcessEnv);

export function devStateRender(slug: string, now: number = Date.now()): ShowRender | null {
  const state = findDevShowState(slug);
  if (!state) return null;
  const { show: raw, reviews, audienceBuzz } = state.build(now);
  const show = computeOneShow(raw, reviews, {
    blogReviews: [],
    audience: [],
    buzz: [],
    coverageFloorInputs: NO_COVERAGE,
    versionImage: (p) => p,
    now,
  });
  const { category, status, closingDate, previewsStartDate, openingDate } = raw;
  return {
    show,
    consensus: undefined,
    audienceBuzz: audienceBuzz
      ? normalizeAudienceBuzz(audienceBuzz, { category, status, closingDate, previewsStartDate, openingDate } as Parameters<typeof normalizeAudienceBuzz>[1])
      : undefined,
    rev: REV_BASE,
  };
}
