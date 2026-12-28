/**
 * One reply per reader (owner, 2026-12-28: "Can you give me one reply to all of that one reader who
 * sent in multiple reports?"). One person sent five reports in a day. Each report closes on its own,
 * so each close would have put another draft in his Gmail for the same person.
 *
 * Reports from one reader sent close together are answered together: a finished one waits a while for
 * the others, then one reply covers everything that is ready. Pure.
 */
'use strict';

const TOGETHER_MS = 3 * 24 * 60 * 60 * 1000;
// A report can stay open for weeks. The reader should not wait that long for the news they can have now.
const MAX_WAIT_MS = 48 * 60 * 60 * 1000;

const emailKey = (r) => String((r && r.email) || '').trim().toLowerCase();

/** Reports chained by gaps of at most TOGETHER_MS, oldest first. */
function batches(reports) {
  const out = [];
  for (const r of [...reports].sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt))) {
    const last = out[out.length - 1];
    if (last && Date.parse(r.sentAt) - Date.parse(last[last.length - 1].sentAt) <= TOGETHER_MS) last.push(r);
    else out.push([r]);
  }
  return out;
}

/**
 * @param {{number:number, email:string|null, sentAt:string, closedAt?:string, ready:boolean}[]} reports
 *   every unanswered report: the finished ones (ready) and those still open or not live yet
 * @returns {{send: object[][], wait: {report: object, waitingFor: number[]}[]}}
 *   send: groups to answer now, one reply each, oldest report first
 */
function groupByReader(reports, now = Date.now()) {
  const send = [];
  const wait = [];
  const byEmail = new Map();
  for (const r of reports || []) {
    const key = emailKey(r);
    if (!key) { if (r.ready) send.push([r]); continue; } // nobody to reply to: nothing to combine
    byEmail.set(key, [...(byEmail.get(key) || []), r]);
  }
  for (const mine of byEmail.values()) {
    for (const batch of batches(mine)) {
      const ready = batch.filter((r) => r.ready);
      const pending = batch.filter((r) => !r.ready);
      if (!ready.length) continue;
      const waited = now - Math.min(...ready.map((r) => Date.parse(r.closedAt)));
      if (pending.length && waited < MAX_WAIT_MS) ready.forEach((report) => wait.push({ report, waitingFor: pending.map((p) => p.number) }));
      else send.push(ready);
    }
  }
  return { send, wait };
}

module.exports = { groupByReader, TOGETHER_MS, MAX_WAIT_MS };
