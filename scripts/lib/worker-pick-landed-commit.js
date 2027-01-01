'use strict';

// BRO-10353: a session can land without claiming its card. Board state alone
// therefore cannot tell the picker whether a new build would repeat that work.
const RECENT_MAIN_MS = 7 * 24 * 60 * 60 * 1000;

/** Pure: index exact card IDs in recent main subjects, newest commit first. */
function recentMainCards(log, nowMs) {
  const cards = new Map();
  for (const line of String(log || '').split('\n')) {
    const [sha, seconds, ...parts] = line.split('\t');
    const age = nowMs - Number(seconds) * 1000;
    if (!/^[a-f0-9]{40}$/i.test(sha) || !seconds || !Number.isFinite(age)
      || age < 0 || age > RECENT_MAIN_MS) continue;
    const subject = parts.join('\t');
    for (const match of subject.matchAll(/\bBRO-\d+\b/gi)) {
      const id = match[0].toUpperCase();
      const commit = { sha, subject, committedAt: new Date(Number(seconds) * 1000).toISOString() };
      if (!cards.has(id) || cards.get(id).committedAt < commit.committedAt) cards.set(id, commit);
    }
  }
  return cards;
}

/** Pure: attach evidence without hiding unfinished work or changing queue order.
 * A mention is evidence to check, never proof that a card can be closed.
 */
function filterLandedCards(queue, cards) {
  return { queue: queue.map((entry) => {
    const commit = cards.get(String(entry.issue.identifier).toUpperCase());
    if (!commit) return entry;
    return { ...entry, recentCommit: { ...commit,
      instructions: 'Read this commit and the card\'s latest "what is left" note. Run the card VERIFY on fresh origin/main before building. Close the card if all work is done; otherwise do only what remains. A commit mention alone does not close the card.',
    } };
  }) };
}

/** Keep pick evidence in every Codex round, including retries after review. */
function recentCommitPrompt(commit) {
  if (!commit) return '';
  return `Recent origin/main commit naming this card: ${commit.sha} (${commit.committedAt})\n${commit.subject}\n${commit.instructions}\nThe runner handles closing: if already done, report the verification evidence without rebuilding.`;
}

/** One local read per firing, shared by the single-pick and list lanes.
 * Callers already manage origin/main freshness; this never fetches or writes.
 * If history is unavailable, keep the queue usable and report the failed check.
 */
function readRecentMainCards({ nowMs = Date.now(), cwd = process.cwd(), execFileSync = require('child_process').execFileSync,
  warn = (message) => console.error(message) } = {}) {
  try {
    const log = execFileSync('git', ['log', 'origin/main',
      `--since=${new Date(nowMs - RECENT_MAIN_MS).toISOString()}`, '--format=%H%x09%ct%x09%s'],
    { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    return recentMainCards(log, nowMs);
  } catch {
    warn('[cloud-worker-pick] recent main commit check unavailable; continuing without commit evidence');
    return new Map();
  }
}

module.exports = { RECENT_MAIN_MS, recentMainCards, filterLandedCards, readRecentMainCards, recentCommitPrompt };
