#!/usr/bin/env node
/**
 * ingest-urls.js — Manual URL ingestion for opening night reviews
 *
 * "Break glass" fallback: paste a file of review URLs, and the system
 * fetches text, detects outlets, creates review files, and optionally
 * triggers scoring + rebuild + deploy.
 *
 * Usage:
 *   node scripts/ingest-urls.js --show=dog-day-afternoon-2026 --urls=urls.txt
 *   node scripts/ingest-urls.js --show=dog-day-afternoon-2026 --urls=urls.txt --dry-run
 *   node scripts/ingest-urls.js --show=dog-day-afternoon-2026 --urls=urls.txt --no-rebuild
 *
 * URL file format: one URL per line. Blank lines and lines starting with # are skipped.
 * Optionally, append outlet ID after a space: https://example.com/review outlet-id
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { pushReviewTexts, pushFailureAction, dispatchDownstream } = require('./lib/land-ingested-reviews');
const { resolveReviewTextsDir } = require('./lib/review-texts-dir');

const { createOrMergeReviewFile, classifyHeldOut } = require('./lib/review-file-writer');
const { applyMultiShowFanoutToFile } = require('./lib/multi-show-review-fanout');
const { findExistingReviewFile } = require('./lib/review-normalization');
const { findStaleFieldsAfterUpdate } = require('./lib/stale-merge-check');
const { extractArticleTextFromUrl, extractPublishDate, extractPublishedAt } = require('./lib/article-extractor');
const { wpRestPublishDate } = require('./lib/wp-rest-publish-date');
const { unwrapWaybackUrl } = require('./lib/unwrap-wayback-url');
const { parseIngestLine, chooseIngestByline } = require('./lib/ingest-url-line');
const { isPlausiblePersonName } = require('./lib/byline-recovery');
const { classifyNewsPost } = require('./lib/news-post-guard');
const { readPageByline, bylineConflictStands } = require('./lib/page-byline');
const { isolateForIngest } = require('./lib/multi-show-section-extract');
const { findCrossShowOwners } = require('./lib/url-ownership');

// An override id is used verbatim, so an unregistered id is refused (BRO-8524), not just warned.
const { checkOutletOverride } = require('./lib/outlet-override-guard');
const { ingestOutletForUrl } = require('./lib/ingest-url-outlet');
const { chooseIngestUrl, movedFromFields } = require('./lib/ingest-stored-url');

// Parse CLI args
const args = process.argv.slice(2);
const getArg = (name) => {
  const arg = args.find(a => a.startsWith(`--${name}=`));
  return arg ? arg.split('=').slice(1).join('=') : null;
};
const hasFlag = (name) => args.includes(`--${name}`);

const showId = getArg('show');
const urlsFile = getArg('urls');
const dryRun = hasFlag('dry-run');
const noRebuild = hasFlag('no-rebuild');
// BRO-7082: the automated dispatcher that asked for this run (tic-daily, ...). Unset = a
// person or session dispatched it. Validated: it lands in a commit subject.
const ingestCaller = require('./lib/review-provenance').sanitizeCaller(getArg('caller') || process.env.INGEST_CALLER);
const noFetch = hasFlag('no-fetch');
const noPushReviewTexts = hasFlag('no-push-review-texts');
const defaultOutlet = getArg('default-outlet');
const verbose = hasFlag('verbose') || dryRun;

if (!showId || !urlsFile) {
  console.error('Usage: node scripts/ingest-urls.js --show=SHOW_ID --urls=FILE');
  console.error('');
  console.error('Options:');
  console.error('  --dry-run              Show what would happen without creating files');
  console.error('  --no-rebuild           Skip triggering scoring/rebuild/deploy after ingestion');
  console.error('  --no-push-review-texts Skip committing+pushing new review-text files to the private repo');
  console.error('  --no-fetch             Skip text fetching (create stub files for later collection)');
  console.error('  --default-outlet=ID    Fallback outlet ID for URLs that can\'t be auto-detected');
  console.error('  --verbose              Show detailed progress');
  console.error('');
  console.error('URL file format: one URL per line. # comments and blank lines ignored.');
  console.error('Optional: append outlet ID after space: https://example.com/review my-outlet');
  console.error('Optional: append " | Critic Name" when the byline is known: https://example.com/review | Jane Doe');
  process.exit(1);
}

// BRO-5874: read and write the review-texts git CHECKOUT, not a copy of it.
// data/review-texts IS the checkout on CI and in most worktrees — there
// resolveReviewTextsDir() returns exactly that path and nothing changes. On the
// owner's Mac it is a plain gitignored COPY and the clone is
// ~/broadway-review-texts, so the hardcoded join this replaced meant `git add`
// ran inside the Broadwayscore repo where that path is gitignored: every
// Mac-local ingest failed its push with "paths are ignored by one of your
// .gitignore files" and, because a failed push skips the dispatch, the reviews
// sat unscored behind one warning line (hit 2026-10-22 recovering 7 Bachtrack
// reviews).
//
// Writing INTO the checkout rather than writing to the copy and mirroring
// across is deliberate: the Mac copy lags the clone badly (1002 of 1857 sampled
// shared files differ, in llmScore, assignedScore, fullText, wrongProduction,
// duplicateOf and humanReviewScore), so copying from it would roll those back
// and resurrect upstream-deleted reviews — worse than the push failure being
// fixed. The merge, dedup and collision guards now read the FRESH corpus too.
// Trade-off: on the Mac data/review-texts does not receive the new file until
// ./scripts/setup-local-data.sh re-syncs. That copy is already 54% divergent.
const reviewTextsDir = resolveReviewTextsDir();

// Verify show exists
const showsData = require('../data/shows.json');
const { isTbObIndexUrl, resolveTbObIndexUrl } = require('./lib/tb-direct-url');
const { fetchWithArchiveFallback, archiveCopyDisposition } = require('./lib/fetch-archive-fallback');
const { htmlDateSourceFor } = require('./lib/publish-date-provenance');
const show = showsData.shows.find(s => s.id === showId);
if (!show) {
  console.error(`Show not found: ${showId}`);
  console.error('Hint: check data/shows.json for the correct show ID');
  process.exit(1);
}
// BRO-6648: while the opening-night lane holds this show, the lane writes its reviews; this run writes nothing.
// This script commits before it pushes, so push-time enforce cannot undo it: the check has to be here.
// BRO-7741: a hand dispatch for a leased show goes into the lane's manual inbox instead: the running lane publishes it
// on its next pass. Anything else (automated caller, unknown lease state, partial-ingest flags) is still refused.
{
  const heldBy = require('./lib/opening-night-lane/lease-guard').leaseSkipReason(showId);
  const route = require('./lib/lane-inbox-routing').ingestRouteDecision({ lease: heldBy, caller: ingestCaller || '', dryRun, noFetch, noRebuild });
  if (route.action === 'inbox') {
    if (!urlsFile || !fs.existsSync(urlsFile)) { console.error(`URL file not found: ${urlsFile}`); process.exit(1); }
    const lines = fs.readFileSync(urlsFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => parseIngestLine(l));
    if (!lines.length) { console.log('No URLs found in file (blank or all comments)'); process.exit(0); }
    const res = require('./lib/lane-inbox-routing').routeToInbox({ showId, entries: lines, repoDir: path.join(__dirname, '..'), addedBy: process.env.GITHUB_ACTOR ? `ingest-urls:${process.env.GITHUB_ACTOR}` : 'ingest-urls' });
    if (!res.ok) {
      console.log(`::error::ingest-urls: ${showId} is held by the opening-night lane and the lane inbox write failed (${res.reason}: ${res.detail || ''}). Nothing was added. Retry this dispatch, or add the URL with: node scripts/opening-night-lane-inbox.js add --show=${showId} --url=<URL>`);
      process.exit(1);
    }
    const settled = require('./lib/lane-inbox-routing').settleAfterInboxWrite({ showId, ids: res.added, repoDir: path.join(__dirname, '..') });
    if (!settled.ingestNow) {
      console.log(`::notice::ingest-urls: ${showId} is held by the opening-night lane, so ${res.added.length} URL(s) went to the lane inbox instead (${res.duplicates.length} already there${res.invalid && res.invalid.length ? `, ${res.invalid.length} invalid` : ''}). The lane fetches, scores and publishes them on its next pass (about 2 minutes). Check with: node scripts/opening-night-lane-inbox.js list --show=${showId}`);
      process.exit(0);
    }
    console.log(`::notice::ingest-urls: the opening-night lane released ${showId} while these URLs were being queued; ingesting them the regular way now.`);
  }
  if (route.action === 'refuse') {
    console.log(`::warning::ingest-urls: ${showId} is held by the opening-night lane; nothing ingested (${route.why}). To add a missed review tonight, dispatch ingest-urls by hand (no caller, no flags) or run: node scripts/opening-night-lane-inbox.js add --show=${showId} --url=<URL>`);
    process.exit(0);
  }
}

// Read and parse URL file
if (!fs.existsSync(urlsFile)) {
  console.error(`URL file not found: ${urlsFile}`);
  process.exit(1);
}

const rawLines = fs.readFileSync(urlsFile, 'utf8').split('\n');
const entries = rawLines
  .map(line => line.trim())
  .filter(line => line && !line.startsWith('#'))
  // "URL [outletId] [ | Critic Name ]" (BRO-6518: callers that know the byline pass it).
  .map(line => parseIngestLine(line));

if (entries.length === 0) {
  console.log('No URLs found in file (blank or all comments)');
  process.exit(0);
}

console.log(`\n╔══════════════════════════════════════════════╗`);
console.log(`║  URL Ingestion${dryRun ? ' (DRY RUN)' : ''}`)
console.log(`║  Show: ${show.title} (${showId})`);
console.log(`║  URLs: ${entries.length}`);
console.log(`║  Fetch text: ${noFetch ? 'no' : 'yes'}`);
console.log(`║  Trigger rebuild: ${noRebuild ? 'no' : 'yes'}`);
console.log(`╚══════════════════════════════════════════════╝\n`);

async function main() {
  // Lazy-load fetchPage only when needed (it has heavy dependencies)
  let fetchPage;
  if (!noFetch) {
    try {
      ({ fetchPage } = require('./lib/scraper'));
    } catch (e) {
      console.warn('Warning: scraper.js not available, running in --no-fetch mode');
      fetchPage = null;
    }
  }

  const results = { created: 0, updated: 0, skipped: 0, failed: 0, warnings: [], touchedPaths: [], fanShowIds: new Set(), heldOut: {}, refusals: [] };

  for (let i = 0; i < entries.length; i++) {
    let { url, outletOverride, listedCritic } = entries[i];
    // A Wayback snapshot url is fetched as given but stored under the original article url (BRO-6448).
    const { fetchUrl, url: unwrappedUrl } = unwrapWaybackUrl(url);
    url = unwrappedUrl;
    const prefix = `[${i + 1}/${entries.length}]`;

    // Resolve outlet
    let outletId = outletOverride;
    let outletName = outletOverride;
    const overrideCheck = checkOutletOverride(outletOverride, url);
    if (!overrideCheck.ok) {
      console.log(`${prefix} ⚠️  SKIPPED (refused outlet override): ${url}`);
      console.log(`::error::${overrideCheck.reason}`);
      results.warnings.push(`${prefix} ${overrideCheck.reason}`);
      results.failed++;
      continue;
    }

    if (!outletId) {
      const resolved = ingestOutletForUrl(url, { caller: ingestCaller, defaultOutlet, reviewTextsDir });
      if (resolved) {
        outletId = resolved.outletId;
        outletName = resolved.displayName;
        if (resolved.provisional) results.warnings.push(`${prefix} Unregistered site ${url}: filed under provisional outlet "${outletId}" (the rebuild registers or stages it)`);
      } else if (defaultOutlet) {
        outletId = defaultOutlet;
        outletName = defaultOutlet;
        results.warnings.push(`${prefix} Unknown domain for ${url} — using default outlet: ${defaultOutlet}`);
      } else {
        console.log(`${prefix} ⚠️  SKIPPED (unknown outlet): ${url}`);
        console.log(`    Hint: use "URL outlet-id" format or --default-outlet=ID`);
        results.warnings.push(`Unknown outlet: ${url}`);
        results.failed++;
        continue;
      }
    }

    if (verbose) {
      console.log(`${prefix} ${outletName} (${outletId}): ${url}`);
    }

    // Fetch text if requested
    let originalUrl = null; // set when a TB OB index url is swapped for its dated page (BRO-4437)
    let movedFrom = null; // the requested address, when the site moved the article and the new one is stored (BRO-10289)
    let fullText = null;
    let fetchMethod = null;
    let archiveSnapshot = null;
    let paywallHtml = null;
    let criticName = null;
    let bylineConflict = null;
    let publishDate = null;
    if (fetchPage && !noFetch) {
      try {
        if (verbose) console.log(`    Fetching text...`);
        // BRO-7147: live fetch, then the newest existing archive.org copy (same
        // helper ingest-review-from-url uses). An unlocker's 200 "Page not found"
        // template counts as a failed live fetch, so a removed or moved review
        // is read from its archive copy instead of ending with no text.
        let liveSource = null;
        let liveFinalUrl = null;
        const got = await fetchWithArchiveFallback(fetchUrl, {
          fetchPageFn: async (u) => { const r = await fetchPage(u); if (u === fetchUrl) { liveSource = r && r.source; liveFinalUrl = r && r.resolvedUrl; } return r; },
        });
        const result = got.html ? { content: got.html, source: got.via === 'archive' ? 'archive' : liveSource } : null;
        if (!result) throw new Error(got.error || 'no usable HTML');
        if (got.via === 'archive') archiveSnapshot = got.snapshot || null;
        if (got.via === 'live') { // the site moved the article: store its new address, unless a file already holds this one (BRO-10289)
          const chosen = chooseIngestUrl({ requestedUrl: url, finalUrl: liveFinalUrl, showId, outletId, reviewTextsDir });
          if (chosen.movedFrom && verbose) console.log(`    → Moved to ${chosen.url}`);
          ({ url, movedFrom } = chosen);
        }
        if (got.via === 'archive' && verbose) console.log(`    → Live fetch failed; read the archive.org copy from ${got.snapshot}`);
        if (result && result.content) {
          fetchMethod = result.source;
          paywallHtml = result.content;
          // Extract main article text from outlet HTML rather than storing
          // raw chrome. Falls back to raw HTML only if no extractor pattern
          // matched and the raw HTML doesn't look like a full page.
          const extracted = extractArticleTextFromUrl(result.content, url);
          // Name the critic now, the same way the collector does. Leaving every
          // ingest as 'Unknown' created an --unknown file that a later rebuild
          // merged into the named sibling and deleted (BRO-4185 follow-up).
          // BRO-7780: the same reader as the opening-night lane (page-byline.js). It also returns the
          // BRO-7745 guard: the page's JSON-LD/meta author was chosen while it prints a different byline.
          try { ({ criticName, bylineConflict } = readPageByline({ html: result.content, text: extracted || '', url, outletId })); } catch { criticName = null; bylineConflict = null; }
          // Page metadata date (article:published_time / JSON-LD / <time>),
          // from the HTML already in hand. Without it the file's date came
          // from a later LLM guess, which slipped years and tripped the date
          // guard on in-window reviews (BRO-4185 B). Merges fill it only
          // when the file has none.
          try { publishDate = extractPublishDate(result.content, url) || null; } catch { publishDate = null; }
          // A thin archive copy is refused, as in ingest-review-from-url (BRO-5874).
          const thinArchive = got.via === 'archive' && archiveCopyDisposition({ viaArchive: true, explicitSnapshot: false, stubOnFailure: false, textLength: extracted ? extracted.length : 0 }) !== 'ok';
          if (extracted && extracted.length >= 200 && !thinArchive) {
            // Share bars, related-story runs, widgets (BRO-7171 Stage 5).
            fullText = require('./lib/page-furniture').stripPageFurniture(extracted);
            if (verbose) console.log(`    ✓ Extracted ${fullText.length} chars (article body) via ${fetchMethod}`);
          } else {
            // No extractor matched. Skip rather than store raw HTML chrome.
            if (verbose) console.log(`    ⚠️  No article-body match for ${url}; skipping fullText`);
            results.warnings.push(`No article-body extractor matched ${url} — review created without fullText`);
          }
          // TB Off-Broadway index link (Show Score): swap in the dated review page so the
          // stored URL is not a listing page that never publishes (BRO-4437).
          // The index page shows whatever review TB ran last, often another show's, so its
          // body/critic/date are never kept: re-fetch the dated page and re-extract, or drop the text.
          if (isTbObIndexUrl(url)) {
            const ob = fullText
              ? await resolveTbObIndexUrl({ url, reviewText: fullText, showTitle: show.title, criticName, fetchPage })
              : { found: false, reason: 'no text extracted from index page' };
            let resolved = false;
            if (ob.found) {
              try {
                const dated = await fetchPage(ob.url);
                const datedText = dated && dated.content ? extractArticleTextFromUrl(dated.content, ob.url) : null;
                if (datedText && datedText.length >= 200) {
                  fullText = require('./lib/page-furniture').stripPageFurniture(datedText);
                  fetchMethod = dated.source;
                  paywallHtml = dated.content; // the page the text now comes from, not the index
                  try { criticName = readPageByline({ html: dated.content, text: datedText, url: ob.url, outletId }).criticName || null; } catch { criticName = null; }
                  bylineConflict = null;
                  try { publishDate = extractPublishDate(dated.content, ob.url) || null; } catch { publishDate = null; }
                  originalUrl = url;
                  url = ob.url;
                  resolved = true;
                  if (verbose) console.log(`    ✓ TB OB index resolved to ${ob.url}`);
                }
              } catch { /* falls through to drop */ }
            }
            if (!resolved) {
              fullText = null; criticName = null; publishDate = null; bylineConflict = null; paywallHtml = null;
              results.warnings.push(`TB OB index ${url} not resolved (${ob.reason || 'dated page re-fetch failed'}); stored without text so another show's review is never saved under it`);
            }
          }
          // BRO-8710: a WordPress page that prints no date anywhere (Around the Town Chicago)
          // is dated from the post's own REST record, which its <head> names. Live pages only.
          if (!publishDate && got.via !== 'archive') {
            publishDate = (await wpRestPublishDate(result.content, url).catch(() => null)) || null;
            if (publishDate && verbose) console.log(`    ✓ publishDate ${publishDate} from the WordPress REST record`);
          }
        }
      } catch (e) {
        if (verbose) console.log(`    ⚠️  Fetch failed: ${e.message}`);
        results.warnings.push(`Fetch failed for ${url}: ${e.message}`);
      }
    }

    // BRO-8433: a multi-show page (Nine "review wrap", Interested Bystander post) keeps only
    // this show's section and that section's critic, as ingest-review-from-url does; a page
    // where the section can't be found uniquely is refused rather than stored whole.
    let isolatedFields = {};
    let entryDated = false; // dated by its own entry, so the page's post time is not this review's
    let sectionOfPage = false; // the page then carries other shows' stars too (BRO-10032)
    if (fullText) {
      const cut = isolateForIngest({
        url, text: fullText, showTitle: show.title, showId, criticName,
        ownerShowIds: () => findCrossShowOwners(url, showId, reviewTextsDir).filter((o) => o.blocking).map((o) => o.showId),
      });
      if (cut.refuse) {
        results.failed++;
        results.warnings.push(`${prefix} Multi-show page with no unique "${show.title}" section, not stored: ${url}`);
        console.log(`    ⚠️  Refused: no unique "${show.title}" section in multi-show page`);
        console.log('');
        continue;
      }
      if (cut.isolated) {
        if (verbose) console.log(`    ✓ Isolated "${show.title}" section: ${fullText.length} -> ${cut.text.length} chars`);
        fullText = cut.text;
        criticName = cut.criticName;
        if (cut.publishDate) { publishDate = cut.publishDate; entryDated = true; }
        bylineConflict = null; // the page byline belongs to the page, not this section
        isolatedFields = cut.writeFields;
        sectionOfPage = true;
      }
    }

    // BRO-7817: an announcement (closing date, opening date, anniversary) is not a review. Refuse it
    // before any file is written. BRO-7874: also when no text was extracted (refused on an
    // announcement slug alone; Theater Pizzazz "assassins-cancels-remaining-performances" was a stub).
    {
      const news = classifyNewsPost({ url, text: fullText });
      if (news.news) {
        results.skipped++;
        results.warnings.push(`${prefix} News post, not a review (${news.reason}): ${url}`);
        console.log(`    ⏭  Skipped news post (${news.reason})`);
        console.log(`::warning::News post skipped, not a review: ${url}`);
        console.log('');
        continue;
      }
    }

    // A listed critic (BRO-6518: theatreinchicago.com names it beside the link) fills
    // in only where the page gave none: TIC has its own typos ("Carey Sullivan"), and
    // the two site-wide-author hosts now return no page byline. Joint or implausible
    // names stay out.
    if (!ingestCaller) criticName = require('./lib/creative-as-critic').dropCreditedByline(show, criticName);
    const byline = chooseIngestByline(criticName, listedCritic, isPlausiblePersonName);

    // Create/merge review file
    const input = {
      outletId,
      outlet: outletName,
      // Page byline, else the listed critic, else Unknown (collect-review-texts fills it in later).
      criticName: byline.criticName,
      // Read off this URL's own HTML, so the writer may fill an existing
      // Unknown file at the same URL with it (BRO-4485).
      bylineFromOwnPage: byline.bylineFromOwnPage,
      // Named for this exact URL by the listing the caller read it from (BRO-6518).
      bylineFromListing: byline.bylineFromListing,
      url,
      source: 'ingest-urls',
      html: paywallHtml,
      sectionOfPage,
      // BRO-7934: a run with no named dispatcher is a person or session: record that as 'manual'
      // instead of leaving the file with no caller (164 files in one week).
      fields: { ingestSource: ingestCaller || 'manual', ...isolatedFields },
    };
    if (publishDate) input.publishDate = publishDate;
    if (bylineConflictStands(byline.criticName, bylineConflict)) {
      input.fields.bylineConflict = bylineConflict;
      results.warnings.push(`Byline conflict at ${url}: credited "${byline.criticName}" (page structured author ${bylineConflict.structured}) but the page prints "${bylineConflict.visible}"`);
    }
    // A date read off an archive.org copy is not trusted over a live page date (BRO-7147, as ingest-review-from-url).
    if (publishDate && htmlDateSourceFor(fetchMethod) === 'html-archive') input.fields.dateSource = 'html-archive';
    // BRO-8035: exact post time, live pages only, never an archive.org copy (fallback or a pasted Wayback url).
    const pagePublishedAt = !entryDated && paywallHtml && fetchMethod !== 'archive' && fetchUrl === unwrappedUrl ? extractPublishedAt(paywallHtml, url) : null;
    if (pagePublishedAt) input.fields.pagePublishedAt = pagePublishedAt;
    if (fullText && archiveSnapshot) input.fields.archiveSnapshot = archiveSnapshot;
    // BRO-7131: a rescue retry exists to replace a bad stored body (a teaser or block page left by the fetch that
    // was abandoned). Without this the merge only fills blank fields and the retry ends in "Stale merge".
    // The writer still requires the same article and a better content tier.
    // BRO-10427: a hand dispatch names one explicit url too, like the submit form (BRO-4431). Without it a re-add of a
    // wrongly halved review fetched the whole article and ended in "no-changes".
    if (!ingestCaller || ingestCaller === 'rescue-abandoned-reviews') input.replaceBadBody = true;

    if (fullText) {
      input.fields.fullText = fullText;
      input.fields.textFetchedAt = new Date().toISOString();
      input.fields.fetchMethod = fetchMethod;
    }

    // BRO-3791: createOrMergeReviewFile's merge path only fills BLANK fields,
    // so a re-ingest onto a file holding a non-blank-but-wrong url/body reports
    // "updated" while the old value survives. Read the match BEFORE the write
    // and verify the intended values landed after it (same check as
    // ingest-manual-review.js / ingest-review-from-url.js).
    let preExisting = null;
    if (!dryRun) {
      try { preExisting = findExistingReviewFile(path.join(reviewTextsDir, showId), outletId, byline.criticName, originalUrl || url); } catch { preExisting = null; }
      // A pre-fix Stage West ingest stored the archive sidebar as the review text. The merge only
      // fills blank fields, so blank that text first and the re-fetch replaces it (BRO-8455).
      try {
        if (require('./lib/free-first-fetch').clearStageWestSidebarText(preExisting)) console.log('    ↻ Cleared Stage West sidebar text; re-fetching the review body');
      } catch { /* leave the file as is */ }
    }
    Object.assign(input.fields, movedFromFields({ movedFrom, url, preExisting }));
    const writeResult = createOrMergeReviewFile(showId, input, {
      dryRun, reviewTextsDir, knownShowIds: showsData.shows.map((s) => s.id),
    });
    if (!dryRun && writeResult.action === 'updated' && writeResult.filepath) {
      let staleFields = [];
      try {
        const landed = JSON.parse(fs.readFileSync(writeResult.filepath, 'utf8'));
        staleFields = findStaleFieldsAfterUpdate({ preExisting, url, fullText, landed });
      } catch { /* unreadable landed file: the writer's own result stands */ }
      if (staleFields.length > 0) {
        results.touchedPaths.push(writeResult.filepath);
        results.failed++;
        results.warnings.push(`Stale merge for ${url}: ${staleFields.join(', ')} still hold a pre-existing value at ${path.basename(writeResult.filepath)}; merge-into-existing only fills blank fields. Manual correction needed.`);
        console.log(`    ✗ Stale merge (${staleFields.join(', ')}): ${path.basename(writeResult.filepath)}`);
        console.log('');
        continue;
      }
    }

    if (writeResult.action === 'new') {
      results.created++;
      if (writeResult.filepath) results.touchedPaths.push(writeResult.filepath);
      if (verbose) console.log(`    ✓ Created: ${path.basename(writeResult.filepath || '')}`);
    } else if (writeResult.action === 'updated') {
      results.updated++;
      if (writeResult.filepath) results.touchedPaths.push(writeResult.filepath);
      // A page-read byline renamed outlet--unknown.json (BRO-4485): stage the
      // old path's deletion and the show dir, where sibling pointers may
      // have been rewritten, or the push carries both files.
      if (writeResult.renamedFrom) results.touchedPaths.push(writeResult.renamedFrom, path.dirname(writeResult.filepath));
      if (verbose) console.log(`    ✓ Updated: ${path.basename(writeResult.filepath || '')}`);
    } else {
      results.skipped++;
      if (writeResult.reason && !/^(no-changes|onMerge-aborted)/.test(writeResult.reason)) results.refusals.push(`${writeResult.reason}: ${url}`);
      if (verbose) console.log(`    — Skipped: ${writeResult.reason || 'already exists'}`);
    }

    // BRO-5895: a multi-show article is filed under every show it reviews,
    // same as ingest-review-from-url.js (BRO-4431).
    if (!dryRun && writeResult.filepath && (writeResult.action === 'new' || writeResult.action === 'updated')) {
      try {
        // BRO-5936: children go in the same resolved checkout as the parent,
        // for the reasons the BRO-5874 block above gives. No second root.
        const fan = applyMultiShowFanoutToFile(writeResult.filepath, { reviewTextsDir });
        if (fan.applied) {
          // The fan-out rewrote the parent: classify what is on disk now (BRO-7999).
          const after = classifyHeldOut(showId, writeResult.filepath);
          if (after) writeResult.heldOutRule = after; else if (after === null) delete writeResult.heldOutRule;
          // Only a child this run wrote: a skipped, held or refused one is not ours to push or score.
          const WROTE_CHILD = new Set(['create', 'fill', 'held-trim']);
          for (const c of fan.children) {
            const childFile = path.join(reviewTextsDir, c.showId, path.basename(writeResult.filepath));
            if (WROTE_CHILD.has(c.action) && fs.existsSync(childFile)) { results.touchedPaths.push(childFile); results.fanShowIds.add(c.showId); }
          }
          console.log(`    ↔ Multi-show article (${fan.strategy}): own section kept, ${fan.children.map((c) => `${c.showId}=${c.action}`).join(', ')}`);
        }
      } catch (e) {
        console.warn(`    ⚠ multi-show fan-out failed: ${e.message}`);
      }
    }

    // BRO-7999 R1: a record we hold but the site excludes is not "already live".
    // Say which rule holds it out, every run (not only --verbose), and count it.
    if (writeResult.heldOutRule) {
      results.heldOut[writeResult.heldOutRule] = (results.heldOut[writeResult.heldOutRule] || 0) + 1;
      console.log(`    ⊘ On file but held out of the site by rule: ${writeResult.heldOutRule}`);
    }

    console.log('');
  }

  // Summary
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  RESULTS${dryRun ? ' (DRY RUN)' : ''}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  Created: ${results.created}`);
  console.log(`  Updated: ${results.updated}`);
  console.log(`  Skipped: ${results.skipped}`);
  console.log(`  Failed:  ${results.failed}`);
  const heldOutTotal = Object.values(results.heldOut).reduce((a, b) => a + b, 0);
  if (heldOutTotal > 0) {
    const byRule = Object.entries(results.heldOut).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ${n}`).join(', ');
    console.log(`  On file but held out of the site: ${heldOutTotal} (${byRule})`);
  }
  if (results.warnings.length) {
    console.log(`  Warnings: ${results.warnings.length}`);
    results.warnings.forEach(w => console.log(`    ⚠️  ${w}`));
  }
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  // A dropped URL must show on the run page, not only in the log of a green
  // run (BRO-4185: Box Office Radio was skipped as an unknown outlet and the
  // workflow reported success). Not a job failure: the next step commits the
  // URLs that did succeed.
  // A refused write counts too (BRO-10427: two reader-sent reviews were refused
  // by a guard, "Skipped: 1", with nothing on the run page).
  const refused = results.refusals;
  if (process.env.GITHUB_ACTIONS && refused.length > 0) {
    console.log(`::warning::${refused.length} URL(s) refused for ${showId}, not on the site: ${refused.join(' | ').slice(0, 900)}`);
  }
  if (process.env.GITHUB_ACTIONS && results.failed > 0) {
    console.log(`::warning::${results.failed} URL(s) not ingested for ${showId} — ${results.warnings.join(' | ').slice(0, 900)} (for an unknown outlet, re-dispatch with "URL outlet-id")`);
  }

  // Push new review-text files to the private broadway-review-texts repo
  // BEFORE triggering workflows — CI checks out review-texts from GitHub, so
  // files that exist only locally are invisible to the first LLM + rebuild
  // pass and silently skipped. Fixed 2026-04-23 after 3 user-submitted
  // Schmigadoon reviews took 4 hours to land.
  const newReviews = results.created + results.updated;
  let pushFailed = false;
  if (newReviews > 0 && !noPushReviewTexts && !dryRun && results.touchedPaths.length > 0) {
    // reviewTextsDir IS the checkout the files were written into (BRO-5874,
    // see its definition at the top), so they are already staged where git
    // runs and a byline rename is a real git rename.
    console.log('\nPushing review-texts to private repo...');
    const push = pushReviewTexts({
      reviewTextsDir, touchedPaths: results.touchedPaths,
      // `ingest-urls:` (no caller) is what press-night-manual-actions counts as a hand fix;
      // a scheduled caller's run is `ingest-urls(<caller>):` and is not.
      message: `${ingestCaller ? `ingest-urls(${ingestCaller})` : 'ingest-urls'}: ${newReviews} review(s) for ${showId}`,
    });
    if (!push.pushed) {
      // BRO-5890: dispatching anyway scored a clone without the files (run
      // 39714821272 dispatched 50s before its files landed). Same contract as
      // landIngestedReviews(): a failed push never dispatches.
      pushFailed = true;
      console.log(`::warning::Review-texts push failed for ${showId}: the CI workflows will not see the new files, so scoring/rebuild are NOT dispatched yet. Push ${reviewTextsDir}, then: gh workflow run llm-ensemble-score.yml -f show_id=${showId}`);
      // In CI the workflow's commit step pushes the stranded commit and then
      // dispatches downstream from this marker (ingest-urls.yml).
      const action = pushFailureAction({ inCiWithCommitStep: !!process.env.INGEST_DISPATCH_MARKER, noRebuild });
      if (action === 'write-marker') fs.writeFileSync(process.env.INGEST_DISPATCH_MARKER, String(newReviews));
      else if (action === 'fail') process.exitCode = 1;
    }
  }

  // Trigger downstream pipelines
  if (newReviews > 0 && !noRebuild && !dryRun && !pushFailed) {
    console.log('\nTriggering downstream pipelines...');

    dispatchDownstream({ showId, newReviews });
    // Shows a multi-show article was fanned out to need their own scoring run;
    // scoring runs its own rebuild afterwards, so one rebuild dispatch is enough.
    for (const id of results.fanShowIds) dispatchDownstream({ showId: id, newReviews: 1, only: ['llm-ensemble-score.yml'] });

    console.log('\nMonitor with:');
    console.log(`  gh run list --workflow=llm-ensemble-score.yml --limit=1`);
    console.log(`  gh run list --workflow=rebuild-reviews.yml --limit=1`);
  } else if (newReviews > 0 && noRebuild) {
    console.log('\n--no-rebuild: skipping scoring/rebuild/deploy triggers');
    console.log('When ready, run:');
    for (const id of [showId, ...results.fanShowIds]) console.log(`  gh workflow run llm-ensemble-score.yml -f show_id=${id}`);
    console.log(`  gh workflow run rebuild-reviews.yml -f reason="Manual ingest for ${showId}"`);
  } else if (dryRun && newReviews > 0) {
    console.log(`\nWould trigger: scoring for ${showId}, rebuild, deploy`);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
