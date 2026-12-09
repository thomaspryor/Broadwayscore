'use strict';
// scripts/lib/codex-runner-card.js (BRO-9058): where the Codex runner's "## Codex runner" summaries live.
//
// Linear caps an issue at 2000 comments (commentCreate -> QUOTA_EXCEEDED, "max-comments-per-issue"). The runner posts
// about 32 summaries a day to one card (BRO-4745), so that card filled on 2026-12-07 and every later summary failed to
// post. The runner kept running, but runnerHealth read an empty window and reported "No Codex runner summary".
//
// So the runner's card is not a constant any more:
//   - The active card is the NEWEST issue whose title starts with TITLE_PREFIX. The legacy card BRO-4745 is always read last
//     (its old summaries stay in the 28-day windows until they age out). Rotation needs no deploy: a new card is found by title.
//   - postWithRotation() posts to the active card and, when Linear says the card is full, creates the next one and posts there.
//     A failure that is not the cap is returned to the caller, never swallowed.
//   - readRunnerComments() is the one reader every consumer uses: one windowed query per card, newest card first.
// I/O is injected (graphql, post, createCard), so the rules are unit-tested against the real code (CLAUDE.md rule 15).

const LEGACY_CARD = 'BRO-4745';
const TITLE_PREFIX = 'Codex runner log';
const TEAM_KEY = 'BRO';

// What Linear and linear-brain print when a card has 2000 comments ("An issue can have a maximum of 2000 comments").
const QUOTA_RE = /QUOTA_EXCEEDED|quota exceeded|maximum of \d+ comments|max-comments-per-issue/i;
/** PURE. Is this error text Linear's per-issue comment cap? */
function isCommentQuotaError(text) { return QUOTA_RE.test(String(text && text.message ? `${text.message} ${JSON.stringify(text.linearErrors || '')}` : text || '')); }

const CARD_LIST_QUERY = `query RunnerCards($prefix: String!) {
  issues(first: 25, orderBy: createdAt, filter: { team: { key: { eq: "${TEAM_KEY}" } }, title: { startsWith: $prefix } }) { nodes { identifier title createdAt } }
}`;

// A null `gte` matches nothing in Linear, so the unwindowed read (sinceIso null) is its own query.
const commentsQuery = (windowed) => `query RunnerComments($id: String!, ${windowed ? '$since: DateTimeOrDuration!, ' : ''}$after: String) {
  issue(id: $id) { comments(first: 100, after: $after${windowed ? ', filter: { createdAt: { gte: $since } }' : ''}) { pageInfo { hasNextPage endCursor } nodes { body createdAt } } }
}`;

/**
 * PURE. Card ids to read, newest first, from the listed runner-log cards. An explicit CODEX_RUNNER_CARD (a test or dry run
 * pointed at one card) wins and disables discovery. The legacy card is always last.
 */
function pickCardIds(nodes, env = {}) {
  if (env.CODEX_RUNNER_CARD) return [env.CODEX_RUNNER_CARD];
  const found = (Array.isArray(nodes) ? nodes : [])
    .filter((n) => n && /^BRO-\d+$/.test(String(n.identifier)) && String(n.title || '').startsWith(TITLE_PREFIX))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((n) => n.identifier);
  return [...new Set([...found, LEGACY_CARD])];
}

/** The runner cards, newest first (legacy last). Throws when Linear cannot be read: callers treat that as unknown. */
async function runnerCardIds(graphql, env = process.env, opts) {
  if (env.CODEX_RUNNER_CARD) return [env.CODEX_RUNNER_CARD];
  const d = await graphql(CARD_LIST_QUERY, { prefix: TITLE_PREFIX }, opts);
  return pickCardIds(d && d.issues && d.issues.nodes, env);
}

/**
 * Every runner comment created at or after sinceIso (null: all of them), newest first, across all runner cards.
 * One windowed query per card, so a card whose comments are all older than the window costs one request.
 * Throws on a partial read (maxPages reached): a count built on part of the window would be wrong, not small.
 */
async function readRunnerComments(graphql, { sinceIso = null, ids = null, maxPages = 30, opts } = {}) {
  const cards = ids || await runnerCardIds(graphql, process.env, opts);
  const out = [];
  for (const id of cards) {
    let after = null;
    for (let page = 0; ; page++) {
      if (page >= maxPages) throw new Error(`more than ${maxPages * 100} comments on ${id} in the window; refusing a partial read`);
      const d = await graphql(commentsQuery(!!sinceIso), sinceIso ? { id, since: sinceIso, after } : { id, after }, opts);
      const c = d && d.issue && d.issue.comments;
      if (!c || !Array.isArray(c.nodes)) throw new Error(`Linear returned no comments for ${id}`);
      out.push(...c.nodes);
      if (!c.pageInfo || !c.pageInfo.hasNextPage) break;
      after = c.pageInfo.endCursor;
    }
  }
  return out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** PURE. Title for the next card, dated so two rotations never collide on a title. */
function nextCardTitle(now = new Date()) { return `${TITLE_PREFIX} ${now.toISOString().slice(0, 10)} (summaries only, no work)`; }

/**
 * Post one comment to the active runner card; when that card is full, make the next card and post there.
 *   post(cardId, body)   -> { ok: boolean, out: string }
 *   createCard(title)    -> new card id (throws when it cannot)
 *   cards()              -> card ids, newest first (runnerCardIds)
 * -> { ok, card, rotated, out }. ok:false carries the failing output: the caller must say so loudly (the summary is lost
 * otherwise, which is exactly how BRO-9058 stayed invisible).
 */
async function postWithRotation({ body, post, createCard, cards, now = new Date(), env = process.env }) {
  const ids = await cards();
  const active = ids[0];
  const first = await post(active, body);
  if (first.ok) return { ok: true, card: active, rotated: false, out: first.out };
  if (!isCommentQuotaError(first.out) || env.CODEX_RUNNER_CARD) return { ok: false, card: active, rotated: false, out: first.out };
  // Another runner may have rotated a moment ago (parallel slots): use its card rather than make a second one.
  const fresh = (await cards())[0];
  if (fresh && fresh !== active) {
    const again = await post(fresh, body);
    if (again.ok || !isCommentQuotaError(again.out)) return { ok: again.ok, card: fresh, rotated: true, out: again.out };
  }
  const created = await createCard(nextCardTitle(now));
  const next = created || (await cards())[0];
  if (!next || next === active) return { ok: false, card: active, rotated: false, out: `${first.out}\nrotation made no new card` };
  const second = await post(next, body);
  return { ok: second.ok, card: next, rotated: true, out: second.out };
}

module.exports = {
  LEGACY_CARD, TITLE_PREFIX, isCommentQuotaError, pickCardIds, runnerCardIds, readRunnerComments, nextCardTitle, postWithRotation,
};
