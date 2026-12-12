import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const P = require('./probe-url-find-routes.js');
const UF = require('./lib/gap-url-find.js');

const CC = P.ROUTES.find(([n]) => n === 'COMMON_CRAWL')[1];
const refused = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };

test('BRO-8823: refused index host + working file route = ok, no second-IP probe spent', async () => {
  let probed = 0;
  const r = await P.probeRoute('COMMON_CRAWL', CC, { fetchImpl: refused, ccFiles: async () => '[]', probe: async () => { probed++; return { ok: true }; } });
  assert.equal(r.cls, 'ok');
  assert.match(r.local, /file route ok/);
  assert.equal(probed, 0);
});

test('BRO-8823: index host and file route both failing is still classified', async () => {
  const r = await P.probeRoute('COMMON_CRAWL', CC, { fetchImpl: refused, ccFiles: async () => { throw Object.assign(new Error('HTTP 503 data.commoncrawl.org'), { status: 503 }); }, probe: async () => ({ ok: false }) });
  assert.equal(r.cls, 'down');
  assert.match(r.local, /file route HTTP 503/);
});

test('BRO-8823: the CLI wires the real file route (gap-url-find ccViaFiles)', async () => {
  assert.equal(typeof UF.ccViaFiles, 'function');
  const src = (await import('node:fs')).readFileSync(new URL('./probe-url-find-routes.js', import.meta.url), 'utf8');
  assert.match(src, /ccFiles: ccViaFiles/);
});
