'use strict';
// BRO-9944: copies readers' private photo files into the backup directory.
const fs = require('node:fs');
const path = require('node:path');
const core = require('./supabase-backup-core');

// Object paths hold account ids, so messages give a position, never the name.
async function saveFiles(url, headers, objects, dir, get = fetch) {
  const result = { saved: 0, gone: 0, bytes: 0 };
  for (const [i, o] of objects.entries()) {
    if (!core.safeObjectPath(o.n)) throw new Error(`file ${i + 1} has an unsafe path`);
    const res = await get(`${url}/storage/v1/object/authenticated/${o.b}/${o.n}`, { headers, signal: AbortSignal.timeout(60000) });
    if (!res.ok) {
      // Only a file its owner deleted after the listing may be missing. Storage answers 400 or 404 for that.
      const body = await res.text();
      if (res.status === 404 || /not.?found/i.test(body)) { result.gone++; continue; }
      throw new Error(`file ${i + 1}: HTTP ${res.status}`);
    }
    const data = Buffer.from(await res.arrayBuffer());
    if (Number(o.s) >= 0 && data.length !== Number(o.s)) throw new Error(`file ${i + 1}: got ${data.length} bytes, expected ${o.s}`);
    const file = path.join(dir, o.b, o.n);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    result.saved++; result.bytes += data.length;
  }
  if (result.gone > core.countTolerance(objects.length)) throw new Error(`${result.gone} of ${objects.length} files could not be read`);
  return result;
}

module.exports = { saveFiles };
