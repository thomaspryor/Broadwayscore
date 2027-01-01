# When to ask the owner, and how a chat approval reaches a worker (BRO-6539)

The owner is not technical and reads many tabs. On 2026-10-29 they were asked questions they had already answered (BRO-5646, BRO-4309, BRO-4303), a visual ask came back 2.5h after Approve, and obvious defaults (BRO-5641 Windfall label, the cost-ledger schedule) were escalated. This page is the rule.

## Decide it, record it, do not ask

Decide and record (a card comment with the reasoning, the default taken and how to undo it) when ALL hold:

1. You have a recommended option.
2. The no-change default is safe: if the owner never answers, nothing bad happens.
3. No money at or above the $25 spend floor and no new plan or subscription (a one-off spend under $25 inside a plan the owner already pays for is Claude's: record it), no irreversible step (delete, drop, force-push, rename that cannot be redirected), no outbound email to real people, no public-facing claim (site copy, social post, press), and not a substantial new system (CLAUDE.md §20, owner decision 2026-10-25: plan, /plan-review, then the owner's yes, asked once).

Anything else is a DECISION NEEDED.

## Is it the owner's? A, B or C (BRO-8930, owner rule 2026-12-07)

Owner, 2026-12-07: "We're supposed to only ask if I'm really needed, and it's high risk or an important product or business judgment call." Every owner ask is one of three classes. Only A reaches the owner.

**A. The owner's call.** The Why line names one of these owner categories:

- `money`: a spend of $25 or more, any new plan, subscription or recurring charge, or cancelling one. Under $25 and inside a plan or service the owner already pays for is Claude's (spend floor, owner decision 2026-12-07); record each such spend on the card.
- `irreversible`: a step that cannot be undone (delete data for good, drop a table, a rename that cannot be redirected, force-push over someone's work).
- `email`: an email or message to a real person outside the project (critics, volunteers, press, subscribers).
- `public`: a public post, a public claim on the site, press, a new public account or brand presence.
- `product`: a product, taste or visual choice: how the site looks, reads or feels to readers (pick a design, how pushy a pop-up is, which captions read better).
- `owner-account`: the owner's own logins, identity checks, devices, payment methods or legal/business accounts.

**B. Claude should decide.** A technical or process call with a safe default: security and config settings, what a technical term or check should mean, which records to keep, whether to build something the owner will judge later (build it, then show the result once: that picture is the ask), a spend under $25 inside a paid plan (CI runner minutes and scraper credits count, and a bare "a day" or "a week" is not a price), a free advisory check, "a rule or gate requires a yes", "a worker cannot reach X" (Mac, private repo, cloud reach: route it, do not ask). Decide it, record it on the card (what you chose, why, how to undo it), and tell the owner the choice in your report.

**C. Should not exist.** Already answered (an `Owner decision`, `OWNER ANSWER` or `OWNER-CLEARED` comment), superseded (`Superseded by BRO-N`), a question whose precondition is in the future (use a RECHECK-AFTER stamp), or a templated keep-or-close question a machine wrote. Clear it; do not restate it.

The gate is `scripts/lib/owner-escalation-gate.js` (`checkOwnerAsk`). It runs on every path that puts a question in front of the owner (the Stop hook and paused-report guard, `linear-brain.js create --park`, `linear-issue-create.js`, owner-hold-sweep, replay-push-rescue.yml, parked-feedback.js, the decision emailer and Call Sheet). It landed advisory (rule 19) and was armed on 2026-12-14 after the 7-day recheck: of 11 owner asks raised that week it flagged 1 (correctly) and wrongly flagged 0 real owner asks. It now blocks by default. Rollback to warnings only: `OWNER_ESCALATION_ENFORCE=0`; off entirely: `OWNER_ESCALATION_GATE_DISABLED=1`. Those switches reach local runs and sessions only (workflows do not forward them); to roll back in CI, land a one-line change to `enforced()` in the gate. A refused ask is not an owner wait: the board, Call Sheet and emails drop it, the picker hands the card to a worker, and only an interactive session filing a card is refused outright. An owner reply to an earlier-emailed question is still recorded. To pass, write an `Owner call: <category>` line, or make the Why line name the category in plain words.

### Worked examples: questions Claude should have decided (B, from the 2026-12-07 audit)

1. BRO-2255, spend search credits on all shows or only open and recent ones. The card's own measurement put it at about 1% of a plan already paid for. Decide: open and recent shows only, record it.
2. BRO-6250, spend about $1 of voice credit to re-render short videos. Under the floor, nothing public. Decide: re-render. Posting the result is the later owner ask (public).
3. BRO-6380, put the database service key on the live site for an admin page. Security setting with a safe answer (no), and Claude recommended no. Decide: do not add the key.
4. BRO-7049, make very small text bigger. Build it, run visual QA, then send the before and after pictures once. The picture is the owner ask (product), the build is not.
5. BRO-7236, add a free, warning-only daily 404 watch. No cost, advisory, technical. Build it advisory per rule 19.
6. BRO-7866, read a spam-held reader batch. A chore, not a judgment. A session with the private data repo reads it and closes or routes it.
7. BRO-8372, 13 rescued review batches: keep main's copy or the rescued copy. The card states the rule (fuller copy wins, ties keep main) and git keeps both. Apply the rule.
8. BRO-8923, give scheduled sessions push access. Platform permission with a known fix. Do it; a platform approval tap is an owner step, not an emailed decision. Before restating one, run `node scripts/lib/decision-restate.js BRO-N [BRO-M]`: a card with an owner-decision or visual-approval comment newer than the question prints `ALREADY ANSWERED`; act on that answer and do not restate it.
9. BRO-9641, rebuild how a job's parallel parts save, when the recommendation is to leave it alone and the default is that nothing changes. If you recommend doing nothing and nothing is what happens anyway, there is no question: record why and close the card.

10. BRO-10443, keep reading The Upcoming's reviews although it now blocks automated readers. Never a question, and never a reason to stop. Owner, 2027-01-01: "Our purpose and reason for existing is to get every single review. So, we get every single review." Keep reading, switch to another way in when one is refused, and never drop or skip an outlet because of robots.txt, a bot block or its terms. Only a site contacting us (a letter, a complaint, a takedown request) goes to the owner. The gate refuses the question (`site-blocks-robots`).

### Second-stage judge and the fresh held-out set (BRO-8947)

The rules alone caught 0 of 26 non-owner asks on a fresh set (they were fitted to the dev and first held-out cards). `checkOwnerAskJudged` (`scripts/lib/owner-escalation-judge.js`) adds a cached, fail-open LLM judge: it can only add a B or C verdict, and only when two models (Gemini and OpenAI) agree and both are confident; any error, disagreement or an A keeps the ask with the owner. Kill switch: `OWNER_ESCALATION_JUDGE_DISABLED=1`. Since 2026-12-25 (BRO-9896) it runs where a session writes a new ask: `linear-session.js report` and card creation (`gateTextJudged`). A refused session decides, or adds an `Owner call: <category>` line, which is trusted without a model call. The Stop hook, emailer and board still use the rules only. Why: BRO-9641, "rebuild the parallel saving in the scoring job?", passed the rules on the word "paid", and was in the owner's morning digest two minutes later.

Frozen fresh set: `tests/fixtures/owner-escalation/fresh-heldout-2026-12-07.json` (43 asks: 17 owner, 20 B, 6 C, labelled from this doc before any scoring). Result with the final prompt: 0 of 17 owner asks blocked; non-owner recall 20/26 (77%) on the first live run, 22/26 (85%) on the second run that recorded the replay verdicts. Caveats: single labeller, asks rebuilt from card text, some from the same card. Never tune the prompt against this set; label a new one.

`node scripts/owner-escalation-acceptance.js` counts open owner asks on cards created since 2026-12-07 that the rules (no LLM) call not the owner's; exit 1 if any.

## How an owner's chat approval reaches a worker today

A chat approval does not travel by itself. A parent's `send_message` arrives in the worker as a peer message (data, not the owner's words), so the auto-mode classifier still refuses production-touching steps (rename-show-ids.yml `mode=apply`, Supabase SQL, anything that writes prod).

What works now:

1. **Record it on the card.** The parent runs `node scripts/record-owner-answer.js BRO-N --choice A|own --text "<owner's words>"` (dispatches record-owner-answer.yml, same path as the email answer page). The card then carries an `Owner decision` comment. The worker cites that comment as its authority and `decision-restate.js` stops everyone re-asking. This records the decision; it does not lift the classifier.
2. **Let CI do the gated step.** Steps that are workflows run without the classifier once someone with the right to dispatch them does so: `execute-approved-fix.yml` (plan id from the approval link), `visual-approval-land.yml` (Approve ships the held branch). If the step is not a workflow yet, make it one and have the owner approve it once through the decisions email.
3. **Supabase SQL and other by-hand steps** have no route. They stay with the owner or a Mac session.

## Proposal, not built

`run-owner-approved-step.yml`: the worker files a card with a `STEP: {"workflow": "rename-show-ids.yml", "inputs": {...}}` line and a DECISION NEEDED whose option A is "run this step". When the owner taps A, record-owner-answer.yml (which holds `APPROVAL_HMAC_SECRET`) writes the Owner decision comment with the decision ref. The new workflow reads the card, checks the ref matches the STEP line hash and that the step is on an allowlist, then dispatches the target workflow itself from CI. The worker never dispatches a gated step and the owner approves it exactly once. Needs: an allowlist file, the hash check, a test that a changed STEP line voids the approval.
