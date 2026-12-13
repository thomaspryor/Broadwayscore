'use strict';

/**
 * Theatr written comments for the Audience Take (BRO-9266).
 *
 * Runs INSIDE scrape-theatr-audience.js because Theatr refresh tokens are
 * single-use: a second process would have to rotate the token again. This
 * reuses the scraper's already-authorised request function, never auths, and
 * never throws: a failure here must not touch the score run or the token
 * persist step in update-theatr.yml.
 */

const store = require('./audience-text-store');

const PAGE_SIZE = 50;
const PAGE_DELAY_MS = 1500;

/**
 * Should this run collect text at all? Never on --dry-run (the workflow's
 * dry_run still auths, so the run happens, but nothing may be written), and
 * only when a private text dir resolves.
 */
function theatrTextPlan({ dryRun, env = process.env, exists } = {}) {
  if (dryRun) return { collect: false, reason: 'dry run' };
  const dir = store.resolveTextDir(env, exists);
  if (!dir) return { collect: false, reason: 'no private text dir (set AUDIENCE_TEXT_DIR, or run in CI)' };
  return { collect: true, dir };
}

/**
 * @param {object} o
 * @param {(url: string, opts: object) => Promise<{status:number,data:any}>} o.request  scraper's httpsRequest
 * @param {() => object} o.authHeaders
 * @param {Array<{theatr:{id:string}, show:{id:string}}>} o.matches
 * @param {string} o.dir
 * @param {number} o.budgetMs   wall-clock budget for the whole text phase
 */
async function collectTheatrText({ request, authHeaders, matches, dir, budgetMs = 8 * 60 * 1000, cap = store.DEFAULT_CAP, sleep = (ms) => new Promise(r => setTimeout(r, ms)), log = console.log, now = Date.now }) {
  const deadline = now() + budgetMs;
  const summary = { shows: 0, added: 0, errors: 0, stoppedForTime: false };
  if (budgetMs <= 0) { summary.stoppedForTime = true; return summary; }
  for (const { theatr, show } of matches) {
    if (now() > deadline) { summary.stoppedForTime = true; break; }
    try {
      const prev = store.readShowText(dir, 'theatr', show.id);
      const fetchPage = async (page) => {
        if (page > 1) await sleep(PAGE_DELAY_MS);
        const { status, data } = await request('https://appapi.theatr-app.com/comments/query', {
          method: 'POST',
          headers: authHeaders(),
          body: {
            filters: [
              { field: 'showId', op: '==', value: theatr.id },
              { field: 'rootId', op: '==', value: '' },
            ],
            orderBy: [{ field: 'uploadedAt', direction: 'desc' }],
            pageSize: PAGE_SIZE,
            current: page,
          },
        });
        if (status !== 200) throw new Error(`comments/query HTTP ${status}`);
        // Same contract as the shows query (theatr-api-response.js): anything but
        // success with a records array is an error, never "no more comments".
        const content = data && data.content;
        if (!data || data.success === false || !content || !Array.isArray(content.records)) {
          throw new Error('comments/query returned no records array');
        }
        const records = content.records;
        // Replies and deleted comments normalize away; such a page is not the end.
        return { rows: records.map(store.normalizeTheatr).filter(Boolean), more: records.length > 0, total: content.total != null ? content.total : null };
      };
      const res = await store.collectPaged({
        fetchPage,
        knownIds: (prev && prev.reviews || []).map(r => r.id),
        storedCount: (prev && prev.count) || 0,
        complete: !!(prev && prev.complete),
        resumePage: prev && prev.resumePage,
        cap,
        deadline,
        now,
      });
      const { added, total } = store.writeShowText(dir, 'theatr', show.id, res.rows, {
        sourceRef: theatr.id, totalOnSource: res.total, complete: res.complete, resumePage: res.resumePage,
      }, { cap });
      summary.shows++;
      summary.added += added;
      if (added > 0) log(`  text ${show.id}: +${added} comments (${total} stored)`);
      if (res.error) log(`  text ${show.id}: stopped at page ${res.resumePage} (${res.error.message}), resumes next run`);
    } catch (e) {
      summary.errors++;
      log(`  text ${show.id}: skipped (${e.message})`);
    }
  }
  return summary;
}

/**
 * Running shows first (a tight budget is spent where the Take shows), then
 * least recently collected first, so a run that stops at its budget leaves
 * different shows for next time instead of starving the same tail.
 */
const STATUS_RANK = { open: 0, previews: 1 };
function orderForText(matches, dir = null) {
  const at = (m) => { const d = dir ? store.readShowText(dir, 'theatr', m.show.id) : null; return (d && d.fetchedAt) || ''; };
  return matches
    .map((m, i) => ({ m, i, rank: STATUS_RANK[m.show.status] ?? 2, at: at(m) }))
    .sort((a, b) => a.rank - b.rank || a.at.localeCompare(b.at) || a.i - b.i)
    .map(x => x.m);
}

/**
 * Time left for comments. update-theatr.yml's job times out at 45 min and the
 * steps after the scraper (saving the rotated single-use refresh token, the
 * core-data push) must still run, so comments stop by minute 33 of the scraper
 * whatever the score phase took, and never take more than 8 minutes.
 */
const TEXT_MAX_MS = 8 * 60 * 1000;
const SCRAPER_HARD_STOP_MS = 33 * 60 * 1000;
function textBudgetMs(startedAt, now = Date.now()) {
  return Math.max(0, Math.min(TEXT_MAX_MS, SCRAPER_HARD_STOP_MS - (now - startedAt)));
}

module.exports = { theatrTextPlan, collectTheatrText, orderForText, textBudgetMs, PAGE_SIZE };
