/**
 * BRO-9787: status words come from src/lib/show-status-label.ts.
 *
 * Hand-written `status === 'open' ? ... : 'Closed'` chains read every status
 * they forgot as "Closed": announced shows (Dreamgirls revival) said
 * "Status: Closed" in Quick Facts, and shows in previews read "Closed" in the
 * all-time box office table. This fails on any new chain that ends in 'Closed'
 * without naming 'announced'.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
// A status chain that falls through to 'Closed' on one line.
const CHAIN_RE = /(status\s*===\s*'(open|previews)'|isShowRunning\()[^\n]*:\s*'Closed'/;

export function findStatusChains(text) {
  return text.split('\n').map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => CHAIN_RE.test(line) && !line.includes("'announced'"));
}

test('the scan catches the old Quick Facts chain (red) and passes the helper call (green)', () => {
  assert.equal(findStatusChains(`{show.status === 'open' ? 'Now Playing' : show.status === 'previews' ? 'In Previews' : show.status === 'upcoming' ? 'Upcoming' : 'Closed'}`).length, 1);
  assert.equal(findStatusChains(`{item.show.status === 'open' ? 'Running' : 'Closed'}`).length, 1);
  assert.equal(findStatusChains(`{isShowRunning(item.show.status) ? 'Running' : 'Closed'}`).length, 1);
  assert.equal(findStatusChains(`{showStatusLabel(show.status)}`).length, 0);
  assert.equal(findStatusChains(`show.status === 'announced' ? 'Announced' : 'Closed'`).length, 0);
});

test('no component hand-writes a status chain that reads unknown statuses as Closed', () => {
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(tsx|ts)$/.test(e.name)) {
        for (const h of findStatusChains(fs.readFileSync(p, 'utf8'))) hits.push(`${path.relative(ROOT, p)}:${h.n}`);
      }
    }
  };
  walk(path.join(ROOT, 'src'));
  assert.deepEqual(hits, [], 'use showStatusLabel() / isShowRunning() from src/lib/show-status-label.ts');
});

test('helper names every status the data uses', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/show-status-label.ts'), 'utf8');
  for (const s of ['open', 'previews', 'upcoming', 'announced', 'closed']) assert.match(src, new RegExp(`\\b${s}: '`), s);
});
