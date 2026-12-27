/**
 * Minimal service-role PostgREST client for Node scripts (cron/CI). Mirrors
 * src/lib/supabase-rest.ts's shape but that module is client-only (pulls in
 * @/lib/supabase, which needs a browser auth session) — scripts need the
 * service role key instead, which bypasses RLS entirely.
 */
function baseUrl() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url) throw new Error('NEXT_PUBLIC_SUPABASE_URL not set');
  return url;
}

function serviceKey() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set');
  return key;
}

function headers(prefer) {
  const key = serviceKey();
  const h = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };
  if (prefer) h['Prefer'] = prefer;
  return h;
}

/** SELECT rows via PostgREST query params, e.g. "select=*&resolved_at=is.null". */
async function selectRows(table, params) {
  const res = await fetch(`${baseUrl()}/rest/v1/${table}?${params}`, { signal: AbortSignal.timeout(60000), headers: headers() });
  if (!res.ok) throw new Error(`selectRows ${table}: HTTP ${res.status} ${await res.text().catch(() => '')}`);
  return res.json();
}

/**
 * SELECT every row, a page at a time (PostgREST returns at most 1000). `params`
 * needs a stable order and no limit. Stops at maxRows and says so.
 */
async function selectAllRows(table, params, { pageSize = 1000, maxRows = 100000, select = selectRows } = {}) {
  const out = [];
  while (out.length < maxRows) {
    const page = await select(table, `${params}&limit=${pageSize}&offset=${out.length}`);
    out.push(...page);
    if (page.length < pageSize) return out;
  }
  console.warn(`selectAllRows ${table}: stopped at ${out.length} rows, there may be more`);
  return out;
}

/** UPDATE rows matching `filters` (query-string form) with `patch`. */
async function updateRows(table, filters, patch) {
  const res = await fetch(`${baseUrl()}/rest/v1/${table}?${filters}`, {
    signal: AbortSignal.timeout(60000),
    method: 'PATCH',
    headers: headers('return=minimal'),
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`updateRows ${table}: HTTP ${res.status} ${await res.text().catch(() => '')}`);
}

/** DELETE rows matching `filters` (query-string form). */
async function deleteRows(table, filters) {
  const res = await fetch(`${baseUrl()}/rest/v1/${table}?${filters}`, {
    signal: AbortSignal.timeout(60000),
    method: 'DELETE',
    headers: headers('return=minimal'),
  });
  if (!res.ok) throw new Error(`deleteRows ${table}: HTTP ${res.status} ${await res.text().catch(() => '')}`);
}

/**
 * INSERT one row, doing nothing if its primary key already exists
 * (ON CONFLICT DO NOTHING). Returns the inserted rows: [row] when this call
 * inserted it, [] when it already existed. Used as an atomic "claim".
 */
async function insertIgnoreDuplicates(table, row) {
  const res = await fetch(`${baseUrl()}/rest/v1/${table}`, {
    signal: AbortSignal.timeout(60000),
    method: 'POST',
    headers: headers('resolution=ignore-duplicates,return=representation'),
    body: JSON.stringify(row),
  });
  if (!res.ok) throw new Error(`insertIgnoreDuplicates ${table}: HTTP ${res.status} ${await res.text().catch(() => '')}`);
  return res.json();
}

/** Call a Postgres function through PostgREST (POST /rpc/<fn>). */
async function rpc(fn, args) {
  const res = await fetch(`${baseUrl()}/rest/v1/rpc/${fn}`, {
    signal: AbortSignal.timeout(60000),
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(args || {}),
  });
  if (!res.ok) throw new Error(`rpc ${fn}: HTTP ${res.status} ${await res.text().catch(() => '')}`);
  return res.json();
}

module.exports = { selectRows, selectAllRows, updateRows, deleteRows, insertIgnoreDuplicates, rpc };
