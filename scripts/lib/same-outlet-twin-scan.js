'use strict';

const { findSameOutletTwins, settleSameOutletTwin, matchPublishedFiles, criticOf } = require('./same-text-across-outlets');

/** Resolve every published row in its actual source folder, retaining unmatched rows for quote-only alerts. */
function publishedTwinFiles(rows, loadFiles) {
  // Prefilter by row count only: published names can be stale or still Unknown.
  // Compare current credits after resolving the files, including inherited ones.
  const counts = new Map();
  const slot = (row) => JSON.stringify([row.showId, row.outletId]);
  for (const row of rows) {
    counts.set(slot(row), (counts.get(slot(row)) || 0) + 1);
  }
  const groups = new Map();
  for (const row of rows) {
    if (counts.get(slot(row)) < 2) continue;
    const source = row.inheritedFromShowId || row.showId;
    const key = JSON.stringify([row.showId, source]);
    if (!groups.has(key)) groups.set(key, { source, rows: [] });
    groups.get(key).rows.push(row);
  }
  const byShow = new Map();
  for (const { source, rows: group } of groups.values()) {
    const files = loadFiles(source);
    const matches = matchPublishedFiles(files, group);
    for (const row of group) {
      const match = files.find((f) => matches.get(f.file) === row);
      const f = match
        ? { ...match, file: `${source}/${match.file}`, row }
        : { file: `unmatched:${source}:${row.outletId}:${String(row.criticName || 'unknown').trim().toLowerCase()}`, outletId: row.outletId, data: {}, row, unmatched: true };
      if (!byShow.has(row.showId)) byShow.set(row.showId, []);
      byShow.get(row.showId).push(f);
    }
  }
  return byShow;
}

/** All effects are injected so fixture tests exercise the real decision and writer path without live data or services. */
async function scanSameOutletTwins({ rows, loadFiles, dryRun = true, readPageAuthor, writeReview, canFlag = () => true }) {
  const findings = [];
  const plans = [];
  const sourceFiles = new Map();
  const pageCache = new Map();
  const hidden = new Set();
  let pageReads = 0;
  let written = 0;
  // This daily audit must not turn a backlog into unlimited fetches. No paid fallbacks are used by the caller.
  const MAX_PAGE_READS = 10;
  for (const [showId, files] of publishedTwinFiles(rows, loadFiles)) {
    const byFile = new Map(files.map((f) => [f.file, f]));
    for (const f of files) sourceFiles.set(f.file, f);
    for (const pair of findSameOutletTwins(files)) {
      const a = byFile.get(pair.a), b = byFile.get(pair.b);
      let verdict = settleSameOutletTwin(a, b, { overlap: pair.overlap, allowBlank: false });
      if (verdict.reason === 'no-byline-evidence') {
        const authors = [];
        for (const f of [a, b]) {
          const url = f.row.url || f.data.url;
          if (!dryRun && readPageAuthor && /^https?:\/\//i.test(url || '')) {
            const key = JSON.stringify([f.outletId, url]);
            if (!pageCache.has(key) && pageReads < MAX_PAGE_READS) {
              pageReads++;
              try { pageCache.set(key, await readPageAuthor({ url, outletId: f.outletId })); }
              catch { pageCache.set(key, null); }
            }
            const author = pageCache.get(key);
            if (author) authors.push(author);
          }
        }
        verdict = settleSameOutletTwin(a, b, { overlap: pair.overlap, pageAuthors: authors });
      }
      if (verdict.copy && [a, b].some((f) => f.unmatched)) verdict = { copy: null, keep: null, reason: 'source-file-unmatched' };
      if (verdict.copy && !canFlag(byFile.get(verdict.copy).data)) verdict = { copy: null, keep: null, reason: 'protected-review' };
      plans.push({ showId, outletId: a.outletId, critics: [criticOf(a) || 'Unknown', criticOf(b) || 'Unknown'], ...pair, ...verdict });
    }
  }
  // Include inherited rows in this check: a source file must not be kept on one show and hidden on another.
  const losers = new Set(plans.map((p) => p.copy).filter(Boolean));
  for (const p of plans) {
    if (p.keep && losers.has(p.keep)) Object.assign(p, { copy: null, keep: null, reason: 'conflicting-pairs' });
    if (p.copy && !hidden.has(p.copy)) {
      if (!dryRun) {
        const file = sourceFiles.get(p.copy);
        const result = await writeReview(p.copy, { ...file.data, wrongAttribution: true,
          wrongAttributionReason: `Same-outlet twin of ${p.keep}; ${p.reason} (BRO-10455)` });
        if (result === false) Object.assign(p, { copy: null, keep: null, reason: 'write-held' });
        else written++;
      }
      if (p.copy) hidden.add(p.copy);
    }
    findings.push(p);
  }
  return { findings, pageReads, written };
}

/** The credentialed post-rebuild step delivers alerts from the completed detector report.
 * A previous run, retry attempt, dry run or partial scan cannot prove an open condition cleared.
 * No review writes occur here; failed delivery leaves the report available for retry.
 */
async function routeSameOutletTwinReport({ report, currentRunId, currentRunAttempt, dryRun = false,
  routeAlert, loadLedger, resolveCondition }) {
  if (dryRun || !currentRunId || !currentRunAttempt || !report || report.dryRun !== false || report.fullScan !== true ||
      report.runId !== currentRunId || report.runAttempt !== currentRunAttempt || !Array.isArray(report.sameOutletTwins)) return;
  const unresolved = new Map();
  for (const p of report.sameOutletTwins) {
    if (!p.copy) unresolved.set(`same-outlet-twins:${[p.a, p.b].sort().join('|')}`, p);
  }
  for (const [conditionKey, p] of unresolved) {
    const result = await routeAlert({ conditionKey, title: `Check two credits for one ${p.outletId} review of ${p.showId}`,
      // BRO-10570: this used to ask the owner. A byline is a fact on the page, so a worker reads both pages and settles it.
      description: `One ${p.outletId} review of ${p.showId} is on the site under two critics.\n\n${p.a}: ${p.critics[0]}\n${p.b}: ${p.critics[1]}\n\nEvidence so far: ${p.signal}; ${p.reason}. Both rows remain visible.`,
      disposition: 'auto', severity: 'warning', category: 'Data Quality',
      hint: 'Read both saved texts and both links. Printed signature or byline first, then the printed archive (source theatre-record prints the critic), then the page author; never choose by score, file length or alphabetical order. Fix it through a pending-fix plan and keep the copy that has the link and the star rating: when that copy has the wrong name, correct its critic and delete the other. If these are two different reviews, or the scan missed evidence that is there, fix same-text-across-outlets.js with this pair as its test. Do not ask the owner.' });
    if (!result || result.dispatchOk === false || result.delivered === false) throw new Error(`Twin alert delivery failed: ${conditionKey}`);
  }
  for (const [key, condition] of Object.entries(loadLedger().conditions || {})) {
    if (key.startsWith('same-outlet-twins:') && condition.status === 'open' && !unresolved.has(key)) {
      resolveCondition(key, { reason: 'Complete same-outlet scan no longer finds an unresolved pair' });
    }
  }
}

// Free HTTP only. A blocked page stays unresolved; a response must actually contain a review before its author counts.
async function readTwinPageAuthor({ url, outletId }) {
  const { fetchPage } = require('./scraper');
  const { readPageByline, articleWasRead } = require('./page-byline');
  const { extractFromJsonLd, extractParagraphText } = require('./html-article-text');
  const result = await fetchPage(url, { directOnly: true });
  const html = result.content;
  const text = extractFromJsonLd(html) || extractParagraphText(html);
  if (!articleWasRead(text.length)) return null;
  const byline = readPageByline({ html, text, url, outletId });
  // A conflict must not silently fall back to preferring a real name over a blank one.
  return byline.bylineConflict ? 'conflicting page bylines' : byline.criticName;
}

module.exports = { publishedTwinFiles, scanSameOutletTwins, readTwinPageAuthor, routeSameOutletTwinReport };
