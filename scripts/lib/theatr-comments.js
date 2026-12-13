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
        const content = (data && data.content) || data || {};
        const records = content.records || content.data || content.comments || content.items || [];
        return { rows: records.map(store.normalizeTheatr).filter(Boolean), total: content.total != null ? content.total : null, rawCount: records.length };
      };
      // Rows the normalizer drops (replies, deleted) still count as a page,
      // so an empty normalized page is not mistaken for the end.
      const pager = async (page) => {
        const r = await fetchPage(page);
        return { rows: r.rawCount === 0 ? [] : (r.rows.length ? r.rows : [{ id: `__empty-page-${page}` }]), total: r.total };
      };
      const res = await store.collectPaged({
        fetchPage: pager,
        knownIds: (prev && prev.reviews || []).map(r => r.id),
        storedCount: (prev && prev.count) || 0,
        complete: !!(prev && prev.complete),
        resumePage: prev && prev.resumePage,
        cap,
        deadline,
        now,
      });
      const rows = res.rows.filter(r => !r.id.startsWith('__empty-page-'));
      const { added, total } = store.writeShowText(dir, 'theatr', show.id, rows, {
        sourceRef: theatr.id, totalOnSource: res.total, complete: res.complete, resumePage: res.resumePage,
      }, { cap });
      summary.shows++;
      summary.added += added;
      if (added > 0) log(`  text ${show.id}: +${added} comments (${total} stored)`);
    } catch (e) {
      summary.errors++;
      log(`  text ${show.id}: skipped (${e.message})`);
    }
  }
  return summary;
}

/** Running shows first, so a tight time budget is spent where the Take shows. */
const STATUS_RANK = { open: 0, previews: 1 };
function orderForText(matches) {
  return [...matches].sort((a, b) => (STATUS_RANK[a.show.status] ?? 2) - (STATUS_RANK[b.show.status] ?? 2));
}

module.exports = { theatrTextPlan, collectTheatrText, orderForText, PAGE_SIZE };
