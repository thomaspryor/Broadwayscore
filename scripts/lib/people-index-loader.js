/**
 * One shared, retrying loader for the site-search people index (BRO-9577).
 * Pure: the fetch function is passed in, so the unit test drives it directly
 * and src/hooks/usePeopleIndex.ts wires in the browser's fetch.
 * load() resolves the index, or null on any failure; a failure is never
 * cached, so the next load() tries again. Concurrent callers share one request.
 */
const PEOPLE_INDEX_URL = '/data/header-search-people.json';

function createPeopleLoader(fetchImpl) {
  let cached = null;
  let inflight = null;
  return function load() {
    if (cached) return Promise.resolve(cached);
    if (!inflight) {
      inflight = Promise.resolve()
        .then(() => fetchImpl(PEOPLE_INDEX_URL))
        .then(r => (r && r.ok ? r.json() : null))
        .then(j => {
          if (j && Array.isArray(j.critics) && Array.isArray(j.outlets)) { cached = j; return cached; }
          return null;
        })
        .catch(() => null)
        .finally(() => { inflight = null; });
    }
    return inflight;
  };
}

module.exports = { createPeopleLoader, PEOPLE_INDEX_URL };
