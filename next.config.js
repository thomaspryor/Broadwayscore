/** @type {import('next').NextConfig} */
const isGitHubPages = process.env.GITHUB_PAGES === 'true';

// BRO-5592: `vercel build` has no platform deployment ID before --prebuilt
// uploads. Next writes this custom ID into its routes manifest, which Vercel
// carries into the deployment so ?dpl= pins assets to the matching build.
// A fresh 32-character ID also distinguishes rebuilds of the same commit.
const deploymentId = process.env.NEXT_DEPLOYMENT_ID || process.env.VERCEL_DEPLOYMENT_ID ||
  (process.env.VERCEL === '1' ? require('node:crypto').randomBytes(16).toString('hex') : undefined);

// BRO-6197: prepare versions before next dev/build compiles any site data.
// The manifest also ships to ISR functions, where public/ is not on disk.
require('./scripts/lib/site-image-versions').writeSiteImageVersions();

// BRO-5007: inlined as a literal, so `process.env.HELD_BOX_OFFICE_BUILD === 'true'`
// folds at build time and a flag-off build never emits the held sections'
// chunks (a dynamic() import still emits its chunk even when nothing renders it).
// The held sections need commercial AND boxOfficeV2; commercial is always on
// since its release (BRO-6192), so boxOfficeV2 alone decides.
const builtFeatures = (process.env.NEXT_PUBLIC_FEATURES || '').split(',').map((s) => s.trim());
const heldBoxOfficeBuild = builtFeatures.includes('boxOfficeV2');

const { swapRuntimeJson } = require('./scripts/lib/runtime-json');

// BRO-9809: page-frame numbers worked out at prebuild, compiled in only when they
// match the data and code of this build. '' = src/lib/site-shell.ts computes them live.
const siteShellSnapshot = require('./scripts/lib/site-shell/snapshot')
  .inlineSnapshot({ production: process.env.NODE_ENV === 'production' });

const nextConfig = {
  reactStrictMode: true,
  // BRO-9787: `page.dev.tsx` routes (e.g. /dev/show-states) exist only under
  // `next dev`. Production builds never see them, so they can't deploy.
  // Guard: scripts/lib/dev-only-routes.js (postbuild) + tests/unit/dev-show-states-guard.test.mjs.
  pageExtensions: require('./scripts/lib/dev-only-routes').pageExtensionsFor(process.env.NODE_ENV),
  // AGENTS.md contains project instructions. Next dev must not append its
  // generated agent rules to that tracked file (BRO-6568).
  agentRules: false,
  deploymentId,
  // NEXT_PUBLIC_BUILD_DATE: the "today" seat-note expiry is judged against, fixed per build so server HTML and client hydration agree (BRO-8057).
  env: { HELD_BOX_OFFICE_BUILD: heldBoxOfficeBuild ? 'true' : 'false', NEXT_PUBLIC_BUILD_DATE: new Date().toISOString().slice(0, 10), SITE_SHELL_SNAPSHOT: siteShellSnapshot,
    // Opera pages by id and slug, so the nav labels a newly added opera without a code change (BRO-9989).
    NEXT_PUBLIC_OPERA_SHOW_KEYS: require('./scripts/lib/opera-show-keys').operaShowKeysEnv() },
  trailingSlash: false,
  // Type checking and ESLint run separately in test.yml.
  // Next 16 no longer runs ESLint during builds.
  typescript: { ignoreBuildErrors: true },
  ...(isGitHubPages && { basePath: '/Broadwayscore' }),
  images: {
    // remotePatterns is the allow-list for /_next/image, which is a PUBLIC,
    // unauthenticated endpoint (the OG route at src/app/show/[slug]/
    // opengraph-image.tsx self-calls it for WebP->JPEG conversion, so it is
    // live on prod — it is not dead config). Every entry here is a host whose
    // bytes an anonymous caller can push through the image optimizer.
    //
    // Host-only entries on MULTI-TENANT CDNs are therefore an open door:
    // res.cloudinary.com/<anyone's-cloud>/... and s3 buckets under
    // **.amazonaws.com are attacker-controllable, so a host-only entry lets
    // anyone feed arbitrary image bytes (e.g. the AVIF of
    // GHSA-2xp9-vwfh-vxw4) into sharp/libheif. Verified 2026-09-13:
    // /_next/image?url=https://res.cloudinary.com/demo/image/upload/f_avif/...
    // returned 200 through prod. Rule: shared CDN hosts MUST carry a pathname
    // restriction scoping them to our own account.
    //
    // In practice every show image is a same-origin /images/shows/* path
    // (2372 of 2373 shows with a hero/poster; the one exception is an
    // assets.playbill.com URL that was never in this list), so scoping these
    // costs nothing at render time. See BRO-3202.
    remotePatterns: require('./scripts/lib/image-remote-patterns').imageRemotePatterns(),
    // Pin output negotiation to WebP (Next 14's default) so the optimizer
    // never ENCODES AVIF via libheif. This is the encode half only —
    // GHSA-2xp9-vwfh-vxw4 is about DECODING an AVIF input, which is closed
    // above by scoping remote input to our own Contentful space (plus
    // same-origin /images/**, which contains zero .avif files).
    formats: ['image/webp'],
  },
  // BRO-9804: server code reads the biggest data files from disk instead of
  // carrying them inside its JavaScript (~5 s of a cold server's first page).
  webpack(config, { dev, isServer, nextRuntime }) {
    if (!dev && isServer && nextRuntime === 'nodejs') swapRuntimeJson(config);
    // BRO-10137: sanity calls `React.captureOwnerStack?.()`, which React only
    // exports in development. The call is guarded, so for sanity's own files a
    // missing export is a warning, not a failed build.
    config.module.rules.push({
      test: /[\\/]node_modules[\\/]sanity[\\/]lib[\\/]/,
      parser: { importExportsPresence: 'warn' },
    });
    return config;
  },
  experimental: {
    // BRO-9170: `next dev` otherwise appends an "agent upgrade" block to the
    // tracked AGENTS.md, which then rides along in unrelated commits.
    agentUpgrade: false,
  },
  // Next 15 moved this out of `experimental` (BRO-3203).
  // Prevent NFT from tracing large/irrelevant files into serverless functions.
  // Primary root cause fixed in data-tony-nominees.ts (replaced process.cwd()
  // dynamic paths with static require()). This is a belt-and-suspenders guard
  // for any future dynamic data/ access: exclude .git pack files, audit logs,
  // and other files that are never needed at serverless runtime.
  // BRO-5811: data-core.ts reads the coverage floor at module load. Its raw
  // inputs live under data/audit/ (excluded below, ~10MB), so runtime
  // re-renders (show/[slug] revalidate, OG dynamicParams) read this ~200KB
  // prebuild snapshot instead. Without it the floor silently fails open and
  // a held show's score appears. Checked post-build by
  // scripts/lib/check-coverage-floor-trace.js.
  outputFileTracingIncludes: {
    // BRO-8056: the show-refresh manifest ships to ISR functions (read by phase 2).
    '**/*': ['data/coverage-floor-snapshot.json', 'data/site-image-versions.json', 'data/show-refresh-manifest.json'],
    // BRO-8056: the homepage is ISR and hashes these at render time (page.tsx archiveHash).
    '/': ['public/data/homepage-archive.json', 'public/data/west-end-archive.json'],
  },
  outputFileTracingExcludes: {
    '**/*': [
      // BRO-9787: dev-only made-up shows; the build drops the code that loads them.
      'src/lib/dev-show-states/**',
      'data/audit/**',
      'data/review-texts/**',
      // Award source lists: read by scripts only, never by a page (BRO-10106).
      'data/precursors/**',
      // ~2400 cast files (~300MB total). Tony pages now consume cast data
      // via data/actor-slugs.json (generated at prebuild). If any code path
      // re-introduces a dynamic data/cast/${showId}.json read, NFT will try
      // to bundle the whole directory again — this exclude blocks that.
      'data/cast/**',
      // BRO-6310: getServerImageSrcSet() does fs.existsSync(cwd/public/<dynamic>),
      // which makes NFT bundle all of public/images (~640MB) into every page
      // function ("off-broadway" hit 792MB > 250MB, 11 failed deploys 2026-10-26).
      // Vercel serves public/ from the CDN; the existsSync only runs at build time.
      // BRO-6277: show art (7k+ files, ~570MB with sm/ variants) is static
      // output only. A server module building an fs path from process.cwd()
      // once traced all of it into functions and broke every prod deploy
      // (2026-10-26, BRO-6305; tests/unit/trace-excludes-public.test.mjs).
      'public/images/**',
      // BRO-8136: backstop for the denylist. pending-intake.js once built
      // path.join(__dirname,'..','..','data'), and NFT bundled all of data/ (1.5GB)
      // into api/admin/ingest-review/detect (341MB > 250MB; every deploy failed
      // 2026-11-23). The module now names files, these trees are never read by a
      // function. tests/unit/trace-excludes-data-dirs.test.mjs guards both.
      'data/aggregator-archive/**',
      'data/video-reviews-transcripts/**',
      'data/pending-fixes/**',
      'data/archive/**',
      'data/*.pre-symlink-backup',
      'data/diary-shows.json',
      'data/broadway.db',
      'data/llm-scoring-runs.json',
      'data/mezzanine-productions-raw.json',
      'data/show-score.json', // BRO-10111: 8.3MB and growing towards the 10MB limit, scripts only
      // BRO-8147: more pipeline-only dirs (the BRO-8136 list above covers the
      // biggest). rebuild-all-reviews.js, gap-reference-sources.js and
      // lbo-roundup-discover.js also reach admin API functions via
      // review-completeness and name data/, so NFT can still pull all of it.
      // Guard: tests/unit/trace-excludes-bulk-data.test.mjs (every tracked
      // data/ dir is excluded here or a declared runtime read).
      'data/video-reviews-discovery/**',
      'data/llm-scores/**',
      'data/backups/**',
      'data/opening-night-monitor/**',
      'data/opening-night-timeline/**',
      'data/aggregator-archive/**',
      // BRO-9730: weekly pipeline outputs, never read by src/. aeo crossed 1MB
      // (aeo-visibility-tracker.js); the other two were next to cross it.
      'data/aeo/**',
      'data/seat-research-eval/**',
      'data/audience-snapshots/**',
      // BRO-10111: data/precursors crossed 1MB on a weekly update and turned main
      // red. Every data/ folder is now classified up front, whatever its size, so
      // growth alone cannot do that. None of these is opened by a server function
      // (the Grammy file in precursors is compiled into the JavaScript).
      'data/precursors/**',
      'data/award-score-history/**',
      'data/orphan-production-specs/**',
      'data/collection-state/**',
      'data/show-id-renames/**',
      'data/calibration/**',
      'data/methodology/**',
      'data/opening-night/**',
      'data/cache/**',
      'data/reviews/**',
      'data/review-sources/**',
      // BRO-8155: Vercel functions run on glibc. The musl sharp/libvips build
      // (~19MB of libvips) is never loaded there; Next's trace pulls in both.
      'node_modules/@img/sharp-libvips-linuxmusl-*/**',
      'node_modules/@img/sharp-linuxmusl-*/**',
      // BRO-8155: scraper.js lazy-requires playwright; Vercel has no browser, so it can never run there.
      'node_modules/playwright/**',
      'node_modules/playwright-core/**',
    ],
  },
}

module.exports = nextConfig
