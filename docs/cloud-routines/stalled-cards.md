# Stalled cards, one run (every 4 hours)

Read by the scheduled task "Work stalled site fix tickets" (BRO-9530, widened by BRO-10028). No person
is watching. Follow CLAUDE.md and .claude/CLOUD.md. Land through `land/<name>`, never a PR. Never ask
the owner to do anything; a real owner question goes on the card as a DECISION NEEDED block.

Why it covers the whole board: earlier versions read only "BSC Daily:" cards, so any other card that
no worker, date or owner question would ever move sat for weeks until the owner noticed (35 of 302 open
cards on 2026-12-26).

## 0. Setup

Each run has its own fresh container, so the checkout is yours. In /home/user/Broadwayscore: `git fetch -q origin main && git checkout -q --detach origin/main`, then
`npm ci --no-audit --no-fund --ignore-scripts` if node_modules is missing. Read the newest BRO-9530 comments first.

## 1. Site fix tickets first

1. List open Linear cards in team BRO titled "BSC Daily:". Keep the visitor-facing ones: the title minus
   the prefix returns 'visitors' from `classifyHealthCheck({name})` in scripts/lib/digest-audience.js. Also
   keep any card whose title says landing or tests are red ("Landing blocked", "Test red", "unit-tests-node
   red", "rebase red"): those block every fix.
   Also keep the "Auto-filed by owner-alert-router" cards whose alarm is about what a visitor sees (a star,
   score, byline, date, duplicate or missing review). They sit in Backlog with their own check command, no
   worker takes them, and the title filter above misses them: 7 were untouched for 3 days on 2026-12-29.
2. Stalled means no real progress for 48 hours. Real progress is a commit naming the card on main, a
   non-machine comment reporting work, or a state change by a person or session. Skip a card another
   session claimed or reported on in the last 24 hours.
3. Work them oldest first: claim (`node scripts/linear-session.js claim --issue=BRO-N`), read every comment,
   fix the root cause per CLAUDE.md rule 21, land, close with the Outcome comment. Too big for this run:
   finish the smallest useful slice and file the rest as cards with runnable VERIFY lines. Problem gone
   from data/audit/health-digest-snapshot.json: close with that evidence.

## 2. Then every card nothing will move

`node scripts/stuck-cards.js` lists open cards that no worker, date, owner question or job will ever pick
up, longest quiet first, with the reason. Take up to 6 (all of them when there are 6 or fewer). Read the
card and all its comments, check today's state, then leave each one in exactly one of these states:

| What you find | What to do |
| --- | --- |
| Already done, obsolete, or a duplicate | Close it with the evidence (commit, live check, the other card) |
| Small enough to do now | Claim it, do it, land it, close it |
| Real work, but no runnable check | Write the check as a `VERIFY:` line a worker can run (`node --test <file>`; add `CREATES: <file>` when the work must write it), state Todo. The check must fail today |
| A fix is live and the card only waits to see that the problem stays away ("needs 21 quiet days") | Never wait. Replay the fix on every past case today, write CASES-COVERED and EFFECT, close with PR-EVIDENCE. A past case it misses is work: fix it now. A return reopens the card by itself |
| Waits for a real event with a date (an opening, a send, a publication) | `RECHECK-AFTER: <date>` at most 60 days off plus a runnable check, in a paused report |
| Only the Mac Studio can do it | Keep the MAC-ONLY line, state Todo (the Mac job reads Todo only) |
| Only the owner can answer | A DECISION NEEDED question with options and a recommendation, never one he already answered |

Never do or approve the held step itself when it is money, a login or password, publishing, a post, an
email to a real person, a deletion or a taste call. A card that says it waits for one of those keeps its hold.

A comment alone fixes nothing, and neither does claiming and pausing. Prove it at the end:
`node scripts/stuck-cards.js --check BRO-1,BRO-2` gives no credit for a fresh comment and exits 1 while any
of them is still stuck.

**The same reason twice means a broken route, not a bad card.** When 3 or more cards on the list share a
reason, or a card you gave a next step is back within 30 days (the `stranded` ids per night are in
data/audit/board-targets.jsonl), fix the code that strands them instead of only the cards.

## 3. Read the score

The newest `idle` in data/audit/board-targets.jsonl counts cards nobody worked for 7 days, or
open for 21, with nothing scheduled. It does not read the list above, so it can disagree with it. When it is above 5, or has risen
for 3 nights, find the cards in `idle.ids` that `stuck-cards.js` does not list, work out which rule in
scripts/lib/card-next-step.js wrongly calls them fine, and fix that rule with a test.

## 4. Finish

One comment on BRO-9530 (`node scripts/linear-brain.js update BRO-9530 --comment "..."`): each card
touched and its new state, the number left on the list, the newest `idle` count. Nothing to do: one line saying so.
