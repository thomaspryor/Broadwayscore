#!/usr/bin/env bash
# prebuild.sh: Prepare ignored prerequisites for every build. Local builds use
# the committed published artifacts; CI/Vercel regenerate them for deployment.
# REGENERATE_BUILD_DATA=true opts a local build into those tracked data writes.
#
# On the publishing path, SKIP_HEAVY_PREBUILD=true skips heavy scripts but runs:
#   - validate-shows-prebuild.js (fast validation gate)
#   - generate-show-lookup.js (output is gitignored, must always regenerate)
#   - generate-diary-data.js, build-slug-redirects.js
#   - generate-mobile-show-details.js (public show JSONs must match this build's data)
#
# The remaining scripts produce committed output files that are already current
# in the repo from the last data push. Skipping them for code-only changes
# saves ~1-2 minutes.

set -e

# BRO-8056: show-refresh manifest (gitignored data/show-refresh-manifest.json).
# Last step on every path, after every data file it hashes is final. Fail-soft:
# the runner always exits 0 and leaves no manifest on any failure.
build_show_refresh_manifest() {
  # `|| echo`: even a runner that fails to load must not stop the site build under set -e.
  node scripts/run-show-refresh-manifest.js scripts/build-show-refresh-manifest.ts \
    || echo '[show-refresh-manifest] WARNING: runner failed to start; show refresh is off for this build.'
}

# BRO-9116: the app's ranked-list feeds (box-office-mobile.json,
# audience-buzz-mobile.json, browse/, gold/, theaters/, tours/; gitignored). Runs on BOTH CI paths
# (the fast path's gold feed reads the committed data/gold-lists-computed.json).
# Warn-only: a failed app feed must not stop the site build under set -e. The
# budget check then warns when a screen's first load passes 30 KB gzipped.
generate_mobile_collections() {
  node scripts/generate-mobile-collections.js \
    || echo '::warning::[mobile-collections] generate-mobile-collections.js failed; some app list feeds (Box Office, Audience Buzz, Collections, Gold Lists, Theaters, Tour cities) are missing or stale in this build.'
  node scripts/check-mobile-json-budget.js \
    || echo '::warning::[mobile-json-budget] an app screen feed is missing or over its 30 KB gzip first-load budget (see the lines above).'
}

# BRO-9111: app person files (gitignored public/data/people/). Optional app
# feed: the script warns and keeps the previous files on any failure, and the
# `|| echo` keeps even a crash (OOM, missing tsx) from stopping the site build
# under set -e or skipping the steps after it.
build_people_mobile() {
  node scripts/generate-people-mobile.js \
    || echo '::warning::[people-mobile] generator failed; previous person files kept.'
}

# BRO-9116: app critic + outlet files (gitignored public/data/critics/ and
# public/data/outlets/). Same contract as build_people_mobile: warns and keeps
# the previous files on any failure, never stops the site build.
build_critics_mobile() {
  node scripts/generate-critics-mobile.js \
    || echo '::warning::[critics-mobile] generator failed; previous critic/outlet files kept.'
}

# BRO-9809: page-frame numbers (footer review total, market menu) worked out once
# here so cold servers do not score every show (gitignored). Hashes the data and code
# it read, so it runs after every step that writes data. Always exits 0.
build_site_shell_snapshot() {
  node scripts/lib/site-shell/run-site-shell-snapshot.js \
    || echo '::warning::[site-shell] runner failed to start; the build computes these numbers live.'
}

# Pin the page-parity reference to this build's canonical scores and review data
# and to this build's show-refresh manifest (refreshBuildInstant). Must run
# after build_show_refresh_manifest.
# BRO-9678: who is in each followable thing (NYT pick, theaters, performers) for the
# daily follow_events writer (detect-show-events.yml). Gitignored; reads the theater,
# person and mobile-show files written above, so it runs after them. Warn-only.
build_follow_membership() {
  node scripts/generate-follow-membership.js \
    || echo '::warning::[follow-membership] generator failed; no file this build.'
}

pin_parity_snapshot() {
  node scripts/lib/prod-data-parity.js --snapshot
}

# Always run: validation + gitignored output
node scripts/validate-shows-prebuild.js
node scripts/generate-show-lookup.js
node scripts/generate-diary-data.js
# App recommendations: slim copy of data/related-shows.json (gitignored, served at /data/related-shows-mobile.json)
node scripts/generate-related-shows-mobile.js
# App showtime picker: weekly schedules (gitignored, served at /data/show-schedules.json, BRO-6783)
node scripts/generate-show-schedules-mobile.js
# Actor slug manifest — collapses ~2400 data/cast/ files into a single ~1MB
# JSON to keep Vercel's serverless bundle under the 300MB NFT limit.
node scripts/build-actor-slugs-manifest.js
# Cast manifest — same purpose, feeds src/lib/data-actors.ts (which builds
# /cast/[slug] profile pages). Without this, every /cast/[slug] 404s because
# next.config.js excludes data/cast/** from the serverless bundle.
node scripts/build-cast-manifest.js
# Coverage-floor snapshot — data/audit/** is excluded from the server
# functions, so pages re-rendered at runtime read this slim copy of the
# floor's verdicts/stamps/acks instead (BRO-5811; traced via next.config.js).
node scripts/build-coverage-floor-snapshot.js

# A normal local build is a consumer of published data, like next dev. Rebuilding
# committed artifacts from a newer private-data snapshot dirties thousands of
# files (and timestamp-only changes dirty even an otherwise identical snapshot).
# Keep local builds read-only for those artifacts. Direct generator commands and
# the explicit refresh flag remain available for intentional data updates.
if [ "${CI:-}" != "true" ] && [ "${CI:-}" != "1" ] && \
   [ "${VERCEL:-}" != "1" ] && [ "${VERCEL:-}" != "true" ] && \
   [ "${REGENERATE_BUILD_DATA:-}" != "true" ]; then
  node scripts/generate-stats-shows.js
  # App person pages (gitignored, served at /data/people/, BRO-9111), from
  # the committed data a local build reads; CI builds them further down.
  build_people_mobile
  build_critics_mobile
  build_show_refresh_manifest
  build_site_shell_snapshot
  echo "Using committed build data (local build). Set REGENERATE_BUILD_DATA=true to refresh it."
  exit 0
fi

# Slug redirects — AFTER the cast manifest: the "cast:" family of
# data/slug-redirects-compact.json (retired pre-fold /cast/<slug> URLs, S7-T3
# follow-up) is derived from data/cast-manifest.json, so this build's manifest
# has to exist first or the map would carry the previous build's cast pages.
node scripts/build-slug-redirects.js
# Brand tokens — regenerate public/brand-tokens.json from canonical source
node scripts/generate-brand-tokens.js
# Outlet logos — regenerate src/config/outlet-logos-generated.json from the
# canonical outlet-registry.json. Cheap, and the registry is bot-updated ~daily
# (push-core-data), so always regenerate to keep review logos current without a
# manual step. The committed copy is a dev/tsc convenience that this overwrites.
node scripts/generate-outlet-logos.js
# Blog reviews (Tier 3 critic injection) — MUST run before generate-mobile-show-details.js
# and compute-gold-lists.js below, both of which read blog-reviews-for-scoring.json via
# scripts/lib/load-reviews-with-blog.js. This script only parses ~4 markdown files, so it's
# cheap enough to always run rather than risk the exact stale-read drift its own header
# comment documents (compute-gold-lists.js/generate-mobile-show-details.js showing a
# different score than the live show page — task #1908).
node scripts/generate-blog-reviews-for-scoring.js
# App person pages: /cast + /creative profiles as small bucketed files
# (gitignored, served at /data/people/, BRO-9111). Their show scores come from
# data-core, so this runs after the cast manifest, the slug redirects and the
# blog reviews above (else person pages carry the previous build's scores).
build_people_mobile
# App critic + outlet pages (BRO-9116): before the detail files, whose review
# rows link to them (cs/oi), and on both CI paths (this runs before the
# SKIP_HEAVY_PREBUILD branch). Scores come from data-reviews.ts, so after the
# blog reviews and slug redirects above.
build_critics_mobile
# Always regenerate public show JSONs — they must match the reviews.json
# used by show pages in THIS build. Skipping this causes 0.1-0.9 pt drift
# when rebuild workflows commit stale public JSONs between deploys. (~30s)
node scripts/generate-mobile-show-details.js
# ADVISORY (BRO-9116, CLAUDE.md §19: new gates land advisory first): every
# critic/outlet link (cs/oi) on the detail files' review rows should resolve
# to a file build_critics_mobile wrote above. A dangling link only shows the
# app's empty state, so it warns rather than stopping the site deploy.
node scripts/check-mobile-critic-links.js \
  || echo '::warning::[critics-mobile] some review rows link to critic/outlet files that were not written.'
# Page-parity reference: pinned by pin_parity_snapshot right after
# build_show_refresh_manifest on both CI paths below, because the snapshot
# records the manifest's buildInstant (BRO-8056 G1) and so must follow it.

# Web Stats catalog (gitignored): a slim projection of mobile-shows.json, so it
# runs on BOTH paths — here from the committed mobile-shows.json, and at the end
# of the full path from the freshly regenerated one.
if [ "$SKIP_HEAVY_PREBUILD" = "true" ]; then
  echo "Skipping heavy prebuild (code-only change — committed data files are current)"
  generate_mobile_collections
  build_follow_membership
  node scripts/generate-stats-shows.js
  build_show_refresh_manifest
  build_site_shell_snapshot
  pin_parity_snapshot
  exit 0
fi

# Full prebuild: regenerate all data files
node scripts/generate-search-shows.js
node scripts/compute-gold-lists.js
generate_mobile_collections
node scripts/generate-review-og-images.js
node scripts/generate-mobile-data.js
build_follow_membership
# BRO-9624: diary-search carries the catalogue shows the feed omits; rerun against the fresh feed.
node scripts/generate-diary-data.js
# After generate-mobile-data.js: projects its output (see the fast path above).
node scripts/generate-stats-shows.js
node scripts/generate-homepage-archive.js
node scripts/generate-off-broadway-archive.js
node scripts/generate-off-west-end-archive.js
node scripts/generate-west-end-archive.js
build_show_refresh_manifest
build_site_shell_snapshot
pin_parity_snapshot
