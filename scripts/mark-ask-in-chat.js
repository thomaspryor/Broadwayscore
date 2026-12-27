#!/usr/bin/env node
/**
 * mark-ask-in-chat.js (BRO-9470): record on a board card that its owner ask was posted to the
 * project chat as a one-tap decision card. The decision email then waits 5 hours for an answer
 * there and only then emails the owner as a backup (scripts/lib/owner-ask-chat-first.js).
 *
 *   node scripts/mark-ask-in-chat.js BRO-N --thread <project thread url> [--dry-run]
 *
 * Marks the card's CURRENT question only: a later, different question on the same card is
 * not covered and comes back in `call-sheet-rows.js --not-in-chat`.
 * Exit: 0 marked (or already marked), 1 nothing to mark / write failed, 2 bad arguments.
 */
'use strict';

const { hasHelpFlag } = require('./lib/cli-help.js');
const { findOwnerDecisions } = require('./lib/owner-decision-notify.js');
const chatFirst = require('./lib/owner-ask-chat-first.js');

const USAGE = 'Usage: node scripts/mark-ask-in-chat.js BRO-N --thread <project thread url> [--dry-run]';

function parseArgs(argv) {
  const id = argv.find((a) => /^BRO-\d+$/.test(a)) || null;
  const i = argv.indexOf('--thread');
  const eq = argv.find((a) => a.startsWith('--thread='));
  const thread = eq ? eq.slice(9) : i >= 0 ? argv[i + 1] : null;
  if (!id) throw new Error('need a card id like BRO-123');
  if (!thread || !/^https:\/\/\S+$/.test(thread)) throw new Error('need --thread <https url of the project thread>');
  return { id, thread, dryRun: argv.includes('--dry-run') };
}

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  let opts;
  try { opts = parseArgs(argv); } catch (e) { console.error(`[mark-ask-in-chat] ${e.message}\n${USAGE}`); return 2; }
  const linear = require('./lib/linear-client');
  const data = await linear.graphql(`query($id: String!) { issue(id: $id) { id identifier title description priority url createdAt updatedAt state { name type }
    labels { nodes { id name } } comments(first: 100) { nodes { id body createdAt } } } }`, { id: opts.id });
  const issue = data && data.issue;
  if (!issue) { console.error(`[mark-ask-in-chat] ${opts.id} not found`); return 1; }
  // The same row the sweep posted (BRO-9470, Dec 17): includes held-as-unclear asks and owner review-queue
  // cards, so the mark's revision always matches the question that went to the chat.
  // reviewIdleAfterMs 0: a comment between the sweep and this mark must not drop the review-queue row.
  const row = require('./call-sheet-rows.js').buildRows([issue], { allSources: true, reviewIdleAfterMs: 0 })[0];
  const d = row ? null : findOwnerDecisions([issue])[0];
  if (!row && !d) { console.error(`[mark-ask-in-chat] ${opts.id} has no open owner ask (no decision line or awaiting-owner tag)`); return 1; }
  const rev = row ? row.chatRevision : chatFirst.revisionOf(d.question || d.title);
  if (chatFirst.postedAt(issue.comments.nodes, rev) != null) { console.log(`[mark-ask-in-chat] ${opts.id}: already marked for this question (${rev})`); return 0; }
  if (opts.dryRun) { console.log(`[mark-ask-in-chat] would mark ${opts.id} (${rev}) with ${opts.thread}`); return 0; }
  const w = await linear.graphql('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }',
    { input: { issueId: issue.id, body: chatFirst.postedComment(rev, opts.thread) } });
  if (!(w && w.commentCreate && w.commentCreate.success === true)) { console.error(`[mark-ask-in-chat] ${opts.id}: Linear did not save the mark`); return 1; }
  console.log(`[mark-ask-in-chat] ${opts.id}: marked (${rev}); the email now waits ${chatFirst.CHAT_WAIT_MS / 3600000}h for an answer in the chat`);
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => { console.error(`[mark-ask-in-chat] ${err.message}`); process.exitCode = 1; });
}

module.exports = { main, parseArgs };
