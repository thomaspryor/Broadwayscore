#!/usr/bin/env node
/**
 * notify-owner-decisions.js — RETIRED (BRO-8925).
 *
 * This was the daily batched "N new decisions are waiting" email (BRO-4719).
 * No workflow ran it any more: the owner's live channel is
 * send-owner-decision-emails.js (owner-decision-emails.yml, every 20 minutes
 * plus a 3-day roundup), and its extra lines ("You answered something like
 * this") never reached the owner. Keeping a second notifier meant a second
 * idea of which cards wait on the owner; every surface now shares
 * openOwnerDecisions() in scripts/lib/owner-decision-notify.js.
 *
 * The digest's open-card read moved to scripts/lib/owner-decision-fetch.js.
 * CONDITION_KEY stays: send-owner-decision-emails.js still reads the old
 * told-set on that ledger condition so cards announced here are not re-sent.
 */

'use strict';

const CONDITION_KEY = 'owner-decisions:new';

function main() {
  console.error('[owner-decisions] retired (BRO-8925): owner decisions are emailed by scripts/send-owner-decision-emails.js');
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { main, CONDITION_KEY };
