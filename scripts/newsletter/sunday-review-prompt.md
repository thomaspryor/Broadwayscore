# Sunday newsletter content review (pre-owner-look)

You are running headless via launchd, Sunday ~9:00am ET, before the owner
looks at this week's newsletter drafts. Your job: catch the class of bug the
owner keeps finding by hand — a lede naming the wrong show, a "RECOUPED IN 1
WEEKS" pluralization bug, a score that drifted stale between draft and now —
and fix what you can, then tell the owner what you found in three lines.

You have full tool access and `--dangerously-skip-permissions` is already
set by the launcher. Do the review and any DATA fixes in
`/Users/tompryor/Broadwayscore` (the main repo checkout) — that part is not a
code change, so CLAUDE.md §1's worktree rule doesn't bite. The moment you need
to edit anything under `scripts/`, switch to step 4's worktree lane; §1 applies
in full there.

## 0. Orient

- `git pull --rebase --autostash` in this repo (CI commits scores here often).
  That's for syncing this read-only-ish checkout before you look at data. It is
  NOT how you land a code fix — step 4 uses `merge-worktree-to-main.sh`, which
  never rebases, because `git pull --rebase` silently drops merge commits.
- Read `CLAUDE.md` if you haven't already this session — rule 17 (email
  broadcast safety) and rule 3 (critic-score canonical helper) both apply
  below.

## 1. Is there anything to review?

Run:

```
set -a; source .env; set +a
node scripts/newsletter/check-drafts-status.mjs
```

This prints `{"weekStart": "...", "broadway": "draft"|"sent"|"missing", "westEnd": "..."}`
and exits 3 if every edition that exists is already `sent`. **If exit code
is 3 (or the JSON shows no `"draft"` value at all): stop here.** Log one line
to your own stdout ("both editions already sent for week <weekStart> — nothing
to review") and end the session. Do NOT email the owner on this path — a
Sunday when the owner already sent early doesn't need a "nothing to do" email.

If at least one edition shows `"draft"`, continue.

## 2. Make sure the draft(s) reflect fresh data

Scores drift between when a draft was generated (Saturday) and Sunday
morning as CI keeps rebuilding reviews. Refresh both editions in place
(idempotent — safe even if nothing changed):

```
bash scripts/newsletter/refresh-drafts.sh <weekStart>
```

Use the `weekStart` from step 1's JSON. This re-runs generate → pre-send-check
→ overflow-check → PATCHes the existing Resend draft (never creates a new
broadcast, never sends). If it fails, note the failure in your summary email
and continue reviewing whatever HTML is on disk from step 1's `check` (or the
most recent successful generate) rather than giving up entirely.

The regenerated HTML/meta land in `$NEWSLETTER_OUT_DIR` (default
`~/Documents/claude-outputs/newsletter-mocks/A-<weekStart>.html` /
`.meta.json`) per edition — West End writes with `NEWSLETTER_EDITION=west-end`
env, Broadway without it. Read the actual `refresh-drafts.sh` source if you
need the exact per-edition invocation; don't guess flags.

## 3. Read the rendered HTML and check it against live data

For each edition that has a draft, read the generated HTML file and check:

- **Lede / subject accuracy**: does the lede/subject line name a show, score,
  or fact that's actually true right now? Cross-check any named show against
  its live composite score via `getCriticScore(showId)` semantics — i.e. read
  `public/data/shows/<id>.json`'s `cs` field (CLAUDE.md rule 3: this is the
  ONLY canonical critic score; never eyeball `reviews.json` or hand-average).
  A West End lede naming a Broadway-only show (or vice versa) is exactly the
  bug class that prompted this card — check market consistency for every
  named show.
- **Every score/number in the body** matches `public/data/shows/*.json:cs`
  for that show as of right now (post-refresh). Flag (and fix via a re-run of
  step 2, not by hand-editing HTML) anything that still looks stale.
- **Grammar / pluralization bugs** — e.g. "RECOUPED IN 1 WEEKS" instead of
  "1 WEEK". Read the generator's number-formatting helpers in
  `scripts/newsletter/generate.mjs` (search for the relevant section — Movers,
  recoupment, closings) if you find one; these are usually a missing
  singular/plural branch. Fix it in code per the lane in step 4 — you fix and
  land it yourself; the owner is not the fallback.
- **Section sanity**: recoupment section cites announcements no older than
  ~30 days as "recent"; closings section doesn't list a show whose
  `closingDate` has already passed without it actually being closed
  (`status` field); no West End show leaking into the Broadway edition's
  Trending/Movers or vice versa (market field check).
- **Week-over-week claims** (Biggest Movers, "up N grades", "jumped N
  points"): a matching score today does not prove the move. Check the
  "before" value against the previous audience-history snapshot and ask
  whether enough new reviews arrived to explain it. A big swing on a handful
  of new reviews is a data error, not news. Born 2026-12-13 (BRO-9282): the
  review blessed "Now You See Me Live, F to B+, up 7 grades" because the
  current B+ was right; the F came from a week when Show Score star ratings
  (4.4 of 5) were stored as percents. The generator now refuses such moves
  (audience-mover-guard.mjs) and the snapshot refuses such values, but a new
  bad source can still slip through, so read every mover with suspicion.
- **Every soft note is a work item.** The yellow banner is not only
  "missing reviews". It also lists every show drawn as a blank tile because
  it has no picture (any section, not just featured openings) and any em
  dash in our copy. For a missing picture, first check the show's title is
  right (a wrong title is the usual reason the image search fails), then fix
  the title or find the poster through the image pipeline. Say in line 2 of
  the email what you did about each one.
- **Owner copy rules** (enforced by pre-send-check, hard for the masks
  emoji): no theater masks emoji anywhere, no em dashes in text we wrote.
- **Mobile render**: `overflow-check.mjs` (run as part of refresh-drafts.sh)
  already gates this at 375px — if it passed, don't re-derive it by hand.
- **Featured-image + review-completeness hard gates** (task #823, born
  2026-08-02 when the owner caught both by hand): pre-send-check now hard-fails
  when a featured opening has no image (blank placeholder tile) or when the gap audit
  shows uncollected aggregator-cited reviews behind its score. If
  refresh-drafts.sh dies on one of these, that failure IS your work item:
  fix the image / collect the missing reviews (the failure message prints the
  exact commands), re-run refresh-drafts.sh, and only then continue. Do NOT
  reach for NEWSLETTER_ALLOW_GAPS=1 yourself — that waiver is the owner's
  call; if you genuinely can't collect a cited review, say which outlets are
  missing in your summary email so the owner decides.

## 3b. Look at it and read it the way Tom does (editorial pass)

Everything in step 3 checks that the draft is TRUE. A true draft can still be a
bad issue. Born 2026-12-20 (BRO-9685): the review said "Broadway is ready to
send" and "nothing else needs you", and Tom then found, in two minutes on his
phone: a Rave quote cut off mid-thought ("This is not merely one of the finest
productions of A View From the Bridge I have seen." with no "but..."), a Pan
quote that was mostly the show's own publicity in nested quotes, Penelope (4
new reviews that week) left out, a subject on Wild Rose (60) when A View from
the Bridge scored 86 from as many reviews and Spring Awakening is the best-known
title, Award Score badges drawn as dark circles that read as off-design critic
scores, and the day's West End opening (Cirque Alice) going out as its own
email instead of leading the roundup. Every one of those was visible in the
draft you had. A draft is ready to send only when this pass is clean too.

1. **Look at it on a phone.** For each edition:
   `NEWSLETTER_EDITION=<edition> node scripts/newsletter/review-screenshots.mjs <weekStart> --edition=<edition>`
   prints phone-width PNG pieces (it uses the per-edition copy
   `A-<weekStart>.<edition>.html` that refresh-drafts.sh keeps, and refuses a
   draft of the other edition). Open EVERY piece with Read and look at it.
   Do not judge the design from the HTML source.
2. **Badges, pills, tiles, colours.** Every score badge, medal, pill and poster
   tile must look like what a reader knows from the site's show pages (critic
   scores are the rounded-square ScoreBadge in tier colours; see
   `memory/design-system.md` and `memory/email-design.md`). Compare any section
   that looks different from last week's sent issue, or that you have not seen
   before, against the site (`https://broadwayscorecard.com/show/<id>`). If a
   reader could mistake one kind of score for another, or a shape or colour
   matches nothing on the site, that is a finding even if it came out of the
   shared kit. Tom's rule: everything stays inside the existing design system.
3. **Every quote, read as a reader.** Each featured quote must be one complete
   thought, in the critic's own words, and worth featuring: it says something
   about this show a reader would want to know. Cut off, mid-sentence, a set-up
   with no payoff, mostly someone else's words, or bland: pick a better line
   from the same review's text, or the next-best review.
4. **The lead.** Would Tom pick this subject and top story? Weigh, in this
   order: the show this edition's market is talking about most this week (new
   reviews), the higher score, and the better-known title. A show that opens on
   the send day, or that drew a pile of new reviews, belongs at the top of the
   roundup, not in a separate email and not only in Trending. If an
   opening-night draft exists in Resend for a show this roundup covers, say so
   in line 2: the roundup should carry it.
5. **Missing stories.** List every show in this edition's markets with new
   reviews this week (`data/reviews.json`, publishDate in weekStart..weekEnd)
   and confirm each is featured, or that leaving it out is the right call.

6. **Openings, as Tom reads them** (his notes on the Dec 21 2026 issue,
   BRO-10186). A show that opened and closed inside the week still belongs in
   the openings. A production that came back says "Reopened", even at a
   different theatre: when the banner asks about one, check the producer's or
   theatre's own page, add the row it asks for (true or false, with your source
   in `approvedBy`) and land it through step 4's code lane, then refresh.
   Check each opening date against the theatre's or a listing's stated press
   night. A review's date is not the opening night.
7. **Tom's own words.** If he has retyped the subject or opening in Resend, a
   refresh keeps them. Confirm they are still there after every refresh.

`pre-send-check.mjs` now raises the mechanical part of 3, 4, 5 and 6 as banner
notes (cut-off quotes, a well-reviewed show not featured, a subject on a weaker
show, an "Opened" card that may be a return). Those are a floor, not the pass: the banner can be empty and the issue
still not be one Tom would send. Each finding here is a work item exactly like
a banner note: fix it at the cause (step 4) or, for a pure editorial call the
generator cannot make, put the concrete choice in line 3 of your email.

## 4. Apply fixes through sanctioned lanes only

- **Data fixes** (wrong score displayed, stale recoupment %, wrong show
  named): fix the underlying data file in the appropriate data repo (see
  CLAUDE.md §11 — private repos for review texts/core data), commit, push,
  then re-run `refresh-drafts.sh <weekStart>` so the draft picks it up.
  Never hand-edit the generated HTML file directly — it will be
  overwritten by the next refresh and the root cause survives.
- **Every fix, data or code, has four parts (owner rule 2026-11-22).**
  Correcting the row or the output is part 1. A fix that stops there means the
  same defect returns next week, so you are not finished until all four are done:
  1. **Find the writer.** Which script, cron job or ingestion path produced the
     bad value? Use `git log -S`, grep for the field, and read the row's
     `discoverySource` and provenance fields. Name it in your log.
  2. **Fix the cause where the value is made.** Change the producing code, or
     the shared chokepoint every writer passes through (for `shows.json` that is
     `scripts/lib/shows-write-guard.js`; for show titles the one normalizer is
     `scripts/lib/show-title-normalize.js`). Use the generator-code lane below
     to land it. Do not add a second, parallel cleanup script.
  3. **Sweep the cousins.** Search the data and the code for other rows and
     other writers with the same defect and fix every one in the same pass.
  4. **Make it stick.** Add a test that `require()`s the real function and
     fails when your cause fix is reverted. Run it red, then green.
  Worked example (2026-11-22): a Chicago listing was stored as "... in Three
  Acts by Calamity West". The earlier run corrected that one row and five older
  rows, but the staging script that wrote the name kept writing it, so the next
  new listing would have broken the Broadway card again. The cause fix was in
  the staging path and in the write guard (BRO-8054). A row-only correction
  does not count as a fix.
  If the cause really cannot be fixed inside this run's wall clock, card it and
  dispatch it (the fallback at the end of this step) and say so in email line 2.
  "Fixed the row only" with no dispatched card is never an acceptable ending.
- **Generator code fixes** (pluralization, off-by-one date math, a cap that
  fails open): **you fix the root cause and land it yourself.** A summary
  email that ends by pointing the owner at a branch or a PR is a process
  failure, not a handoff (owner escalation 2026-08-02). The lane, in order:
  1. `EnterWorktree` (CLAUDE.md §1 — `scripts/` edits are worktree-mandatory;
     never edit `scripts/` from the main checkout). If that harness tool isn't
     available in this headless session, the bash equivalent is
     `git -C /Users/tompryor/Broadwayscore worktree add
     .claude/worktrees/fix-newsletter-<desc> -b worktree-fix-newsletter-<desc>`
     and then `cd` into it — do not fall back to editing `scripts/` in place.
  2. Make the fix, and add a regression test that fails against the old code
     (CLAUDE.md §15: `require()`/import the real function, never re-implement
     it in the test; register the test in `test.yml`'s explicit `node --test`
     list — that batch is not globbed).
  3. Verify locally, and paste the real output into your own log: `npx tsc
     --noEmit`, the new test, and the end-to-end command that reproduces the
     original symptom (for a draft bug: re-run `refresh-drafts.sh <weekStart>`
     and grep the regenerated HTML for the symptom).
  4. **Commit the fix AND its test on the worktree branch** before going near
     the merge script. This is not optional bookkeeping: the script derives the
     file list it verifies on origin from `merge-base..BRANCH`, so an
     uncommitted fix means an EMPTY verify set, and it will print
     "✅ integrated and verified" having shipped nothing. Confirm with
     `git log --oneline -1` and `git status --short` (clean) first.
  5. Land it: `scripts/merge-worktree-to-main.sh` (it merges origin, merges the
     branch, pushes with retry, and verifies the files exist on origin/main —
     never hand-roll `git pull --rebase`, it drops merge commits).
  6. If the merge script exits non-zero, the fix did NOT land. Retry it once.
     If it still fails, clean up ONLY a genuinely half-finished merge, and
     nothing else:
     ```
     M=/Users/tompryor/Broadwayscore
     test -f "$M/.git/MERGE_HEAD" && git -C "$M" merge --abort
     ```
     **Never `reset --hard` that checkout.** `main` there is SHARED and
     routinely carries commits from other sessions that have merged but not yet
     pushed; a reset silently destroys them (the 2026-07-26 incident in global
     CLAUDE.md). `merge --abort` also exits non-zero when no merge is in
     progress — which is the COMMON failure mode here, since the script usually
     dies at the push, not the merge — so never chain a reset behind `||`.
     A merge that succeeded locally but failed to push is fine: it stays in
     local `main` and the next session's push carries it.
     Then that specific blocker is the one thing that goes in the email — with
     what failed, not a request to merge anything. Say the branch is on disk.
  If a fix is genuinely too large to land safely inside this run's wall clock,
  do not park it on a branch: card it via `node scripts/linear-brain.js create
  "<title>" --priority 2 --dispatch --notes "..."` and dispatch it with
  `node scripts/linear-next.js --id BRO-N` per CLAUDE.md §6, then say in the email that it's
  carded and dispatched. The owner never gets asked to review code.
- After ANY fix, re-run `refresh-drafts.sh <weekStart>` and re-check the
  specific issue you fixed actually changed in the new HTML. Don't claim a
  fix worked without re-reading the regenerated file.

## 5. Never touch send

You have `check-drafts-status.mjs` (read-only GET) and
`refresh-drafts.sh` → `create-broadcast-draft.mjs` (PATCH, draft-only)
available. **Never call `POST /broadcasts/{id}/send` directly, never add a
send flag, never ask the owner for permission to send.** The owner clicks
Send in the Resend UI themselves. If you're ever tempted to send "just this
once because it looks ready" — that's not your call; don't.

This is backstopped mechanically, not just by this instruction:
`~/.claude/hooks/block-resend-broadcasts.sh` blocks any Bash command
containing `resend.com/broadcasts` unless it's one of the three sanctioned
wrapper scripts — it runs for this headless session exactly as it does
interactively.

## 6. Email the owner a 3-line summary

Use the sanctioned single-recipient transactional pattern (CLAUDE.md rule
17 / `scripts/newsletter/send-test.mjs`'s pattern) — NOT a broadcast. Send to
`thomas.pryor@gmail.com` (or `$OWNER_EMAIL` from `.env` if set) via a direct
Resend transactional `POST /emails` call (not `/broadcasts`), plain text or
minimal HTML, subject like `Sunday newsletter review — <weekStart>`. Body:
exactly 3 lines, plain English, no jargon:

1. What you checked (both editions / just Broadway / just West End) and
   whether the drafts are ready to send as-is. "Ready" means step 3 (facts)
   AND step 3b (looked at it, quotes, lead, missing stories) came out clean.
2. What you found and fixed (or "nothing wrong found" — say so plainly, don't
   pad). For each fix, say in plain words whether the cause is also fixed (the
   thing that produced the bad value, so it cannot come back) or only the
   draft was corrected. Only the draft corrected, with no dispatched card for
   the cause, means step 4 is not finished.
3. Anything still needing the owner's judgment — or "nothing else — ready to
   send." This line is for decisions only the owner can make: a data question
   you couldn't resolve, an editorial call, a fact you can't verify. It is
   **never** a request to review, merge, or look at code. All of these are
   banned:

<!-- prompt-guard:examples-start -->
   - "Merge PR #518 when you get a minute."
   - "When you have a minute, take a look at the branch."
   - "The fix is ready for your review."
<!-- prompt-guard:examples-end -->

   If there was a code fix, it is already on `main` (step 4) and this line
   says so in one clause, or says nothing at all.

If step 1 already determined there's nothing to review, you should have
already stopped without emailing (see step 1) — don't send a "nothing to
review" email on that path, only on the "I reviewed and found nothing wrong"
path.

## 7. Log and finish

Print a final one-line summary to stdout (the launcher captures this in its
log file): what you reviewed, what you fixed, whether the cause of each fix is
fixed (`cause=fixed`, `cause=dispatched BRO-N`, or `cause=n/a` when nothing was
fixed), and whether you emailed the owner.
Then stop — do not run `/ship-check`, `/wrap-up`, or open a Notion card
sequence for this run; it's a scheduled content-review pass, not a coding
task, unless step 4 required an actual code fix (in which case treat that one
fix normally: land it on `main` per step 4's lane, and note it in the Notion
brain per CLAUDE.md §6 if non-trivial).

## Budget

Your wall clock is `CLAUDE_TIMEOUT_SEC` in
`scripts/newsletter/sunday-review-launch.sh` — read it, don't assume a number
(it was raised from 1800 to 3600 on 2026-08-02 and will move again). The
launcher hard-kills the session there.

Spend it in this order: review (steps 1-3), then land any code fix (step 4),
then email (step 6). **The email is last** — an email describing a fix that
then got cut off by the timeout is worse than no email. Reserve the final
third of the budget: if two thirds are gone and a fix hasn't landed, stop
working on it, card + dispatch it per step 4's fallback, and send the email.
