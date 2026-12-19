// BRO-7330: per-code tally of tagged Stop blocks ([VE:<CODE>], BRO-7315) from the committed retro ledger
// (data/audit/session-retro.jsonl, one row per session; `signals` carries `hook:[VE:CODE]`). Pure: rows in, table out.

import { isMainModule } from './is-main-module.mjs';

export const TAG_START = '2026-11-10T21:00:00Z'; // first session with tagged blocks (BRO-7315)

// Checks that guard email sends, spend, the landing path, private data or data loss are never cut on a count (owner rule on the card).
export const PROTECTED = new Set([
  'EFFECTPENDING', 'BYPASSBUDGET', 'LANDUNCHECKED', 'LANDREFUSED', 'OWNERMERGE', 'UNSHIPCHECKED', 'RCOV', 'SKEPTIC', 'FANOUT', 'STRANDEDKID', 'OWNERSTEPS', 'LIVERUN', 'ROOTCAUSE',
]);
// Checks whose block can only be cleared by rewording the closing message (no work changes).
export const FORMAT_ONLY = new Set(['CLEARCLOSE', 'VERDICTMISMATCH', 'NOSTATUSLINE', 'LOOSEENDS', 'PASSIVEOFFER', 'RECAP', 'RETROCOV', 'NOWRAPUP']);
// Deleted in e74a7a2ee (BRO-7315): a block naming either would mean the check came back.
export const DELETED = ['LENSES', 'TESTED'];

// One row per session: a later row for the same sessionId replaces the earlier one (a session can be retro'd twice).
const sessionRows = (rows) => {
  const byId = new Map();
  const when = (r) => r.endAt || r.recordedAt || '';
  for (const r of rows) {
    if (!r || !r.sessionId || !Array.isArray(r.signals)) continue;
    const prev = byId.get(r.sessionId);
    if (!prev || when(r) >= when(prev)) byId.set(r.sessionId, r); // newest wins, not file order (land merges union rows)
  }
  return [...byId.values()];
};

/** Sessions recorded at or after `since` (ISO). */
export function sampled(rows, since = TAG_START) {
  return sessionRows(rows).filter((r) => (r.endAt || r.recordedAt || '') >= since);
}

/** { CODE: sessions-it-fired-in } over `sample`, plus the sample size. */
export function tally(sample) {
  const fires = {};
  for (const r of sample) {
    for (const s of new Set(r.signals)) {
      const m = /^hook:\[VE:([A-Z_]+)\]$/.exec(s);
      if (m) fires[m[1]] = (fires[m[1]] || 0) + 1;
    }
  }
  return { sessions: sample.length, fires };
}

/** Sort fired codes and classify each: protected | format-only | other. */
export function table({ sessions, fires }) {
  return Object.entries(fires).sort((a, b) => b[1] - a[1]).map(([code, n]) => ({
    code, sessions: n, pct: Math.round((n / sessions) * 100),
    kind: PROTECTED.has(code) ? 'protected' : FORMAT_ONLY.has(code) ? 'format-only' : 'other',
  }));
}

/** Cut candidates: defined codes that never fired, or fired in at most `maxFires` sessions, and are not protected. */
export function cutCandidates(rowsTable, definedCodes, maxFires = 2) {
  const fired = new Map(rowsTable.map((r) => [r.code, r]));
  const never = definedCodes.filter((c) => !fired.has(c) && !PROTECTED.has(c));
  const rare = rowsTable.filter((r) => r.kind !== 'protected' && r.sessions <= maxFires && !/^(?:X|Y|WTX|TAG|FAKE)$/.test(r.code));
  return { never, rare: rare.map((r) => r.code) };
}

/** Codes verify-edits.sh can emit (`[VE:CODE]` in its printf lines). */
export function definedCodes(shellText) {
  const t = String(shellText);
  const all = [...t.matchAll(/\[VE:([A-Z_]+)\]\\?n?/g), ...t.matchAll(/_ve_block\s+["']([A-Z_]+)["']/g)];
  return [...new Set(all.map((m) => m[1]))].filter((c) => !/^(?:X|Y|WTX|TAG|FAKE|HUMAN_TIME_ESTIMATE)$/.test(c));
}

// CLI: `node scripts/lib/stop-block-tally.mjs` prints the per-code table over the committed retro ledger.
if (isMainModule(import.meta.url)) {
  const { readFileSync } = await import('node:fs');
  const rows = readFileSync(new URL('../../data/audit/session-retro.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const t = tally(sampled(rows));
  console.log(`sessions ${t.sessions}`);
  for (const r of table(t)) console.log(`${r.code.padEnd(16)} ${String(r.sessions).padStart(4)} ${String(r.pct).padStart(3)}%  ${r.kind}`);
}
