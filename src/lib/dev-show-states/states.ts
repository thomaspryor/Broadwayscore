// BRO-9787: made-up show records for the dev-only "unusual show states" page.
//
// Each state is a fake show that puts the REAL show page (src/app/show/[slug])
// into a situation the live data may not hold today: no reviews yet, a split
// verdict, a broken ticket link, a show that closed yesterday, and so on.
// Visual checks (scripts/visual-qa.mjs) and workers sweep /dev/show-states and
// /show/dev-state-<id> on a local `next dev` server.
//
// This module is only ever loaded from inside a `NODE_ENV === 'development'`
// branch (src/lib/show-render.ts), so production builds never bundle it.
// scripts/check-dev-only-routes.js (postbuild) fails the build if the marker
// below, or the /dev/show-states route, ever appears in a production .next.
//
// Dates are relative to `now`, so "closed yesterday" stays true every day.
import type { RawShow, RawReview } from '@/lib/engine';
import type { AudienceBuzzData } from '@/lib/data-types';

/** Production-build leak marker. scripts/check-dev-only-routes.js greps .next for it. */
export const DEV_SHOW_STATES_MARKER = '__DEV_SHOW_STATES_FIXTURE__';

/** Slug prefix the show page hook recognises. Keep in sync with show-render.ts. */
export const DEV_STATE_SLUG_PREFIX = 'dev-state-';

export interface DevShowStateData {
  show: RawShow;
  reviews: RawReview[];
  audienceBuzz?: AudienceBuzzData;
}

export interface DevShowState {
  /** URL part after the prefix: /show/dev-state-<id>. */
  id: string;
  /** Short name shown on the index page. */
  label: string;
  /** What this situation is and why it is easy to break. */
  why: string;
  /** What to look at on the page. */
  lookFor: string[];
  build: (now: number) => DevShowStateData;
}

const DAY = 86_400_000;
const isoDay = (now: number, offsetDays: number) => new Date(now + offsetDays * DAY).toISOString().slice(0, 10);

function bucketFor(score: number): { bucket: string; thumb: string } {
  if (score >= 85) return { bucket: 'Rave', thumb: 'Up' };
  if (score >= 70) return { bucket: 'Positive', thumb: 'Up' };
  if (score >= 55) return { bucket: 'Mixed', thumb: 'Flat' };
  if (score >= 40) return { bucket: 'Negative', thumb: 'Down' };
  return { bucket: 'Pan', thumb: 'Down' };
}

type ReviewSpec = [outletId: string, outlet: string, critic: string, score: number, quote: string, designation?: string];

function reviewsFor(showId: string, publishDate: string, specs: ReviewSpec[]): RawReview[] {
  return specs.map(([outletId, outlet, criticName, score, quote, designation]) => ({
    showId,
    outletId,
    outlet,
    criticName,
    url: `https://example.com/${showId}/${outletId}`,
    publishDate,
    assignedScore: score,
    ...bucketFor(score),
    verdict: bucketFor(score).bucket.toLowerCase(),
    quote,
    scoreSource: 'human-review',
    contentTier: 'complete',
    scoreConfidence: 'high',
    designation: designation ?? undefined,
  }));
}

function baseShow(id: string, overrides: Partial<RawShow>): RawShow {
  return {
    id,
    title: 'Untitled Test Show',
    slug: `${DEV_STATE_SLUG_PREFIX}${id}`,
    venue: 'Imaginary Theatre',
    openingDate: '2026-01-01',
    closingDate: null,
    status: 'open',
    type: 'musical',
    category: 'broadway',
    runtime: '2h 30m',
    intermissions: 1,
    synopsis: `A made-up show used to test how show pages look in unusual situations. It is not a real production.`,
    images: undefined,
    ticketLinks: [
      { platform: 'TodayTix', url: 'https://www.todaytix.com/nyc', priceFrom: 79 },
      { platform: 'Telecharge', url: 'https://www.telecharge.com/', priceFrom: 89, isOfficial: true },
    ],
    creativeTeam: [
      { name: 'Pat Example', role: 'Director' },
      { name: 'Sam Placeholder', role: 'Music & Lyrics' },
    ],
    ...overrides,
    // Leak marker: a field nothing renders, so it stays off the page but in any bundle.
    devFixture: DEV_SHOW_STATES_MARKER,
  } as RawShow;
}

// A normal mixed bag of critics, reused where the reviews are not the point.
const STEADY: ReviewSpec[] = [
  ['nytimes', 'The New York Times', 'Test Critic A', 82, 'A confident, crowd-pleasing evening that mostly earns its big moments.', 'Critics_Pick'],
  ['variety', 'Variety', 'Test Critic B', 76, 'Sturdy craft and a winning lead carry it past a saggy second act.'],
  ['vulture', 'Vulture', 'Test Critic C', 70, 'Fun while it lasts, though it rarely surprises.'],
  ['theatermania', 'TheaterMania', 'Test Critic D', 74, 'The ensemble is a joy and the design is gorgeous.'],
  ['nypost', 'New York Post', 'Test Critic E', 64, 'Pleasant, polished and a little forgettable.'],
  ['amny', 'amNewYork', 'Test Critic F', 72, 'A good night out with one great song.'],
  ['nysr', 'New York Stage Review', 'Test Critic G', 78, 'Smart staging lifts familiar material.'],
  ['theatrely', 'Theatrely', 'Test Critic H', 80, 'The cast sells every beat.'],
];

export const DEV_SHOW_STATES: DevShowState[] = [
  {
    id: 'announced-bare',
    label: 'Announced, almost nothing known',
    why: 'A show we just heard about: no dates, no poster, no synopsis, no tickets, no runtime. Every optional section must hide cleanly.',
    lookFor: ['"Image coming soon" poster box', 'no empty headings or stray dots in the date line', 'no ticket button'],
    build: (now) => ({
      show: baseShow('announced-bare', {
        title: 'Untitled Test Show (Announced)',
        venue: 'TBA',
        status: 'announced',
        openingDate: null as unknown as string,
        previewsStartDate: undefined,
        runtime: '',
        intermissions: undefined as unknown as number,
        synopsis: undefined,
        ticketLinks: [],
        creativeTeam: [],
        announcedRunWindow: { start: isoDay(now, 200), end: isoDay(now, 320), sourceUrl: 'https://example.com/announcement' },
      }),
      reviews: [],
    }),
  },
  {
    id: 'previews-no-reviews',
    label: 'In previews, no reviews yet',
    why: 'Previews started, opening night is coming, critics have not published. The score must read as "coming", never as a zero.',
    lookFor: ['no score number', 'opening date shown as upcoming', 'ticket button still works'],
    build: (now) => ({
      show: baseShow('previews-no-reviews', {
        title: 'Test Show in Previews',
        status: 'previews',
        previewsStartDate: isoDay(now, -10),
        openingDate: isoDay(now, 12),
      }),
      reviews: [],
    }),
  },
  {
    id: 'opening-night-two-reviews',
    label: 'Opened last night, only 2 reviews in',
    why: 'Reviews are still arriving. Two reviews are below the minimum for a score, so the page should say more are coming instead of showing a shaky number.',
    lookFor: ['score held back (TBD or reviews-needed note)', 'the 2 reviews still listed', 'review count reads 2'],
    build: (now) => {
      const id = 'opening-night-two-reviews';
      return {
        show: baseShow(id, {
          title: 'Test Show, Opening Night',
          status: 'open',
          previewsStartDate: isoDay(now, -30),
          openingDate: isoDay(now, -1),
        }),
        reviews: reviewsFor(id, isoDay(now, -1), [
          ['nytimes', 'The New York Times', 'Test Critic A', 88, 'An exhilarating new musical that arrives fully formed.', 'Critics_Pick'],
          ['variety', 'Variety', 'Test Critic B', 72, 'Charming and well sung, if a touch long.'],
        ]),
      };
    },
  },
  {
    id: 'split-verdict',
    label: 'Critics split, audiences love it',
    why: 'Half the critics rave and half pan it, while audiences score it very high. The score, breakdown bar and audience grade disagree on purpose.',
    lookFor: ['breakdown bar shows both ends', 'critic score and audience grade both readable side by side', 'no contradictory labels'],
    build: (now) => {
      const id = 'split-verdict';
      const show = baseShow(id, {
        title: 'Test Show That Divides Critics',
        status: 'open',
        previewsStartDate: isoDay(now, -50),
        openingDate: isoDay(now, -21),
      });
      return {
        show,
        reviews: reviewsFor(id, isoDay(now, -21), [
          ['nytimes', 'The New York Times', 'Test Critic A', 92, 'Thrilling, strange and unforgettable.', 'Critics_Pick'],
          ['vulture', 'Vulture', 'Test Critic C', 90, 'The boldest thing on Broadway this season.'],
          ['guardian', 'The Guardian', 'Test Critic I', 88, 'A daring, gorgeous swing for the fences.'],
          ['theatrely', 'Theatrely', 'Test Critic H', 91, 'I have not stopped thinking about it.'],
          ['ew', 'Entertainment Weekly', 'Test Critic J', 86, 'Big, weird and wonderful.'],
          ['nysr', 'New York Stage Review', 'Test Critic G', 87, 'Exhilarating from start to finish.'],
          ['variety', 'Variety', 'Test Critic B', 35, 'A noisy, incoherent mess.'],
          ['wsj', 'The Wall Street Journal', 'Test Critic K', 30, 'Two and a half hours I will never get back.'],
          ['deadline', 'Deadline', 'Test Critic L', 38, 'All spectacle, no heart.'],
          ['nypost', 'New York Post', 'Test Critic E', 25, 'Skip it.'],
          ['amny', 'amNewYork', 'Test Critic F', 40, 'Ambitious, but it never comes together.'],
          ['observer', 'Observer', 'Test Critic M', 34, 'Exhausting and empty.'],
        ]),
        audienceBuzz: {
          title: show.title,
          designation: 'Loving',
          combinedScore: 93,
          sources: {
            showScore: { score: 93, reviewCount: 1840, lastUpdated: new Date(now - DAY).toISOString() },
            mezzanine: { score: 94, reviewCount: 960, starRating: 4.7 },
          },
        } as unknown as AudienceBuzzData,
      };
    },
  },
  {
    id: 'broken-ticket-link',
    label: 'Ticket links are broken or missing a price',
    why: 'One ticket link has an empty address, one is not a web address at all, and neither has a price. The ticket area must not show a dead button or "$0".',
    lookFor: ['no button that goes nowhere', 'no "from $0" or "from $undefined"', 'page still offers some way to find tickets, or hides the box'],
    build: (now) => {
      const id = 'broken-ticket-link';
      return {
        show: baseShow(id, {
          title: 'Test Show With Broken Tickets',
          status: 'open',
          previewsStartDate: isoDay(now, -80),
          openingDate: isoDay(now, -60),
          officialUrl: undefined,
          ticketLinks: [
            { platform: 'TodayTix', url: '', priceFrom: 0 },
            { platform: 'Telecharge', url: 'not-a-real-address', isOfficial: true },
          ],
        }),
        reviews: reviewsFor(id, isoDay(now, -60), STEADY.map(r => [...r] as ReviewSpec)),
      };
    },
  },
  {
    id: 'just-closed',
    label: 'Closed yesterday',
    why: 'The final performance was yesterday. The page must say it closed, drop "buy tickets" calls, and keep the score and reviews.',
    lookFor: ['Closed status, not Open or Closing soon', 'no ticket buttons', 'score and reviews still shown'],
    build: (now) => {
      const id = 'just-closed';
      return {
        show: baseShow(id, {
          title: 'Test Show That Just Closed',
          status: 'closed',
          limitedRun: true,
          previewsStartDate: isoDay(now, -140),
          openingDate: isoDay(now, -120),
          closingDate: isoDay(now, -1),
        }),
        reviews: reviewsFor(id, isoDay(now, -120), STEADY.map(r => [...r] as ReviewSpec)),
      };
    },
  },
  {
    id: 'closing-this-week',
    label: 'Closing in 4 days',
    why: 'A limited run in its last week. Closing labels, countdown wording and urgency badges all switch on here.',
    lookFor: ['closing date and "closing soon" style label', 'label fits on a phone', 'tickets still offered'],
    build: (now) => {
      const id = 'closing-this-week';
      return {
        show: baseShow(id, {
          title: 'Test Show in Its Final Week',
          type: 'play',
          status: 'open',
          limitedRun: true,
          previewsStartDate: isoDay(now, -100),
          openingDate: isoDay(now, -80),
          closingDate: isoDay(now, 4),
        }),
        reviews: reviewsFor(id, isoDay(now, -80), STEADY.map(r => [...r] as ReviewSpec)),
      };
    },
  },
  {
    id: 'unanimous-pans',
    label: 'Every critic hated it',
    why: 'All reviews are pans, so the score sits at the bottom of the scale. Checks the lowest score color and wording.',
    lookFor: ['low score color (not the middle tier)', 'breakdown bar all on the negative end', 'quotes still readable'],
    build: (now) => {
      const id = 'unanimous-pans';
      return {
        show: baseShow(id, {
          title: 'Test Show Nobody Liked',
          type: 'play',
          status: 'open',
          previewsStartDate: isoDay(now, -45),
          openingDate: isoDay(now, -30),
        }),
        reviews: reviewsFor(id, isoDay(now, -30), [
          ['nytimes', 'The New York Times', 'Test Critic A', 22, 'A baffling misfire.'],
          ['variety', 'Variety', 'Test Critic B', 28, 'Flat, airless and very long.'],
          ['vulture', 'Vulture', 'Test Critic C', 20, 'Truly hard to sit through.'],
          ['theatermania', 'TheaterMania', 'Test Critic D', 30, 'Even the cast looks lost.'],
          ['nypost', 'New York Post', 'Test Critic E', 15, 'Run.'],
          ['amny', 'amNewYork', 'Test Critic F', 33, 'Not without effort, but without joy.'],
          ['observer', 'Observer', 'Test Critic M', 26, 'A long night.'],
        ]),
      };
    },
  },
  {
    id: 'long-everything',
    label: 'Very long title, venue and runtime',
    why: 'A title, venue name and runtime far longer than usual, plus a single review. Text must wrap, never overflow or push the score badge out of place.',
    lookFor: ['title wraps without cutting off', 'score badge keeps its size and position', 'date and runtime line wraps cleanly'],
    build: (now) => {
      const id = 'long-everything';
      return {
        show: baseShow(id, {
          title: 'The Extraordinarily Long and Unnecessarily Wordy Test Show Title: A Musical Adventure in Two Acts and an Epilogue',
          venue: 'The Very Long Named Memorial Performing Arts Center Main Stage Theatre',
          status: 'open',
          runtime: '3h 55m',
          intermissions: 2,
          previewsStartDate: isoDay(now, -40),
          openingDate: isoDay(now, -14),
          ticketLinks: [
            { platform: 'TodayTix', url: 'https://www.todaytix.com/nyc', priceFrom: 1249 },
          ],
        }),
        reviews: reviewsFor(id, isoDay(now, -14), [
          ['one-minute-critic', '1 Minute Critic', 'Test Critic N', 81, 'A sprawling, generous evening with a cast that never flags, a design that keeps topping itself, and an ending that earns every one of its many, many minutes.'],
        ]),
      };
    },
  },
];

export function findDevShowState(slug: string): DevShowState | undefined {
  if (!slug.startsWith(DEV_STATE_SLUG_PREFIX)) return undefined;
  const id = slug.slice(DEV_STATE_SLUG_PREFIX.length);
  return DEV_SHOW_STATES.find(s => s.id === id);
}
