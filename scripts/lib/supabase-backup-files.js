'use strict';
// BRO-9944: copies readers' private photo files into the backup directory.
// Object names hold account ids and the job log is public, so nothing here returns or
// throws a name, a path or a raw file-system error. Results are counts and fixed reasons.
const fs = require('node:fs');
const path = require('node:path');

const BUDGET_MS = 10 * 60000; // the job stops at 30 minutes, and the rows still have to be uploaded
const LANES = 6;

// Each part of the name is percent-encoded, on disk as in the URL. Decode it when restoring.
// Returns null for a name that cannot be a file under the backup directory.
function encodedPath(name) {
  if (typeof name !== 'string' || !name) return null;
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  let encoded;
  try { encoded = parts.map(encodeURIComponent); } catch { return null; }
  return encoded.some((p) => p.length > 255) ? null : encoded.join('/');
}

async function saveOne(url, headers, o, dir, get) {
  const rel = encodedPath(o.n);
  if (!rel) return { failed: 'unusable name' };
  let res; let data;
  try {
    res = await get(`${url}/storage/v1/object/authenticated/${o.b}/${rel}`, { headers, signal: AbortSignal.timeout(60000) });
    data = Buffer.from(await res.arrayBuffer());
  } catch { return { failed: 'download error' }; }
  // Storage answers 400 or 404 for a missing file. The caller checks whether it is really gone.
  if (!res.ok) return res.status === 404 || /not.?found/i.test(data.toString('utf8')) ? { missing: true } : { failed: `HTTP ${res.status}` };
  if (Number(o.s) >= 0 && data.length !== Number(o.s)) return { failed: 'wrong size' };
  try {
    const file = path.join(dir, o.b, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { flag: 'wx' });
  } catch { return { failed: 'could not write' }; }
  return { bytes: data.length };
}

// list() returns [{ b: bucket, n: name, s: size }]. One bad file never stops the others.
async function saveFiles(url, headers, list, dir, { get = fetch, budgetMs = BUDGET_MS } = {}) {
  const result = { saved: 0, bytes: 0, deleted: 0, failed: {} };
  const fail = (why) => { result.failed[why] = (result.failed[why] || 0) + 1; };
  const queue = [...await list()];
  const stopAt = Date.now() + budgetMs;
  const missing = [];
  await Promise.all(Array.from({ length: LANES }, async () => {
    while (queue.length) {
      const o = queue.shift();
      if (Date.now() >= stopAt) { fail('out of time'); continue; }
      const r = await saveOne(url, headers, o, dir, get);
      if (r.failed) fail(r.failed);
      else if (r.missing) missing.push(o);
      else { result.saved++; result.bytes += r.bytes; }
    }
  }));
  if (missing.length) {
    // Deleted by its owner since the listing is fine. Still listed but unreadable is not.
    const still = new Set((await list()).map((o) => `${o.b}/${o.n}`));
    for (const o of missing) if (still.has(`${o.b}/${o.n}`)) fail('listed but not found'); else result.deleted++;
  }
  return result;
}

module.exports = { saveFiles, encodedPath };
