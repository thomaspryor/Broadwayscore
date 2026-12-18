# Profitability Scorecard email: Tom's rules

Every note Tom has given on this email, in one list (BRO-9171, collected Dec 16 after 10+ revision
rounds). The checkable ones are enforced in `owner-rules.js`: `generate.mjs` will not write a draft
and `send-preview.mjs` will not send one that breaks them. Start every round by reading this file.
When Tom gives a new note, add it here and as a rule in `owner-rules.js` (with a red case in
`tests/unit/money-monthly-owner-rules.test.mjs`) in the same change.

## Enforced (owner-rules.js)
- No caveat or explainer text: no footnotes on how numbers are made, no "our estimate where...", no season definitions. (Dec 15, Dec 16)
- Section intro lines stay short (14 words at most).
- No em dashes.
- Big totals are whole numbers: $981M, $1,044M, 7,792,000 tickets. Never $980.6M, $1.04B or 7.79M. (Dec 16)
- Designations are capitalized as the site names them: Flop, Fizzle, Recouped. (Dec 16)
- Every recouped show keeps its clear green RECOUPED pill. (Dec 15)
- Show pictures are square thumbnails, 56px. (Dec 16: "Do thumbnails. It's tighter")
- A show closing within 120 days that has not recouped shows its likely outcome, read from the same figure its row shows. (Dec 16)
- A show appears in one card only; the running list is "Every other running show". (Dec 16)
- Recoupment time reads "after 21 mos". (Dec 16)
- Brand is "Profitability Scorecard", Broadway Scorecard wordmark at the top, no button at the top (Dec 18: "Remove the button from the top", replacing the Dec 15 top button); the button sits at the end.
- "not recouped" is bold in the running list. (Dec 15)
- "Why gross moved" reads like a Broadway analyst, in plain sentences (Dec 17: "BE BETTER", "lacking any new real insight", "a wall of text again", "I don't understand this sentence", "Jesus this is still so unclear in general"). One grey line says where the season stands against past seasons. Then up to four findings, each a short bold lead and short sentences, one fact each (40 words at most). The count of shows averaging $200+ a ticket leads when it moved ("2 shows over 200/ticket vs 7 is really the lead insight"). Then crowds against prices, musicals against plays, the one show that moved most, and a line that the reasons overlap. Then "By how long shows have been running": long runners (fourth season or later), shows in their third season, second-season shows, new shows with no set closing date, new limited runs, each against the same kind last season ("Why is there no comp for this?") as "$X last season, $Y now", with show counts ("were there really only two shows?") and names. Three or fewer shows are all named, never "and 1 more" ("Why say '+1 more' when could just say the 1 show?"). The old long-runner row is split because the shows already long runners fell while the shows newly in their third season rose ("Should we split this group out further then?"). Rows add up to the total. Order: season tiles, why, rows, latest week. A fresh reader with no context checks the section before Tom sees it.
- Get straight to the content (Dec 18, "Remove this"): no definitions box at the top. The term definitions sit in a short "What the terms mean" card at the end, above the bottom button.
- Subject (Dec 18): "Profitability Scorecard, Nov–Dec: 3 new recoupments and 1 new closing": short month names with an en dash, counts of what is new, no show titles.
- The season table opens the email ("Why isn't the table at the top or the bottom?", Dec 18). Each show sits in one row and the rows add up to Opened ("Is this table MECE?", "how are only 10 still running?"): Recouped (running or closed), Closed not recouped, Closed result not in yet, Running not recouped with a closing date set (where Galileo sits until it closes), Running not recouped with no closing date.
- Limited vs open-ended comes from each show's record (checked by two models with web search, Dec 17). An open-ended show that closes early (Galileo) is never a limited run; a limited run extended past a year counts as open-ended.

## Enforced elsewhere
- Weekly costs from Tom's private sources show only as ranges: `tests/unit/bro-9171-private-cost-range.test.mjs`.
- Date sits centered under the RECOUPED pill; card details span the full card width: `tests/unit/money-monthly.test.mjs`.
- Seasons start the week after Memorial Day; box office compares season so far with the same weeks last season: `tests/unit/money-monthly.test.mjs`.
- Shows with an announced closing get 2 full weeks (not 3) for their health reading: `tests/unit/commercial-metrics.test.ts`.
- Sends only as a transactional preview to Tom, never a broadcast (CLAUDE.md section 17).

## Content Tom asked for (keep)
- Every running commercial show, not a top five, each read the way its page reads (ranges, never sharper than the site).
- Closing dates on every row with one; what's next for a show (national tour, Off-Broadway or West End move).
- This season vs last season, including the same point last season, capital raised and paid back (our estimates fill undisclosed caps, no footnote about it).
- Cap and weekly cost numbers in bold. Laid out like the website (tiles, cards), visuals over prose, context for numbers.

## Dec 18 full audit (Tom: "Every time I look there's an error")
- A weekly cost from Tom's industry documents shows only as a range, even if the record still holds the figure (`privateCostRange`).
- One show's swing says what its average ticket did AND how many tickets it sold (`swing-why`).
- The $200+ finding leads with a show that left (or joined) the group, and names the 1 to 3 on the small side.
- Season table's first row is "Commercial shows opened" (`season-table-commercial`); the open-ended group is "New open-ended shows" (`group-labels-true`).
- A show in previews reads "In previews, opens ...", never a paid-back figure.
- Closing Watch counts weeks under break-even in the last 8, not the latest run alone.
- The season line says "the first N weeks of each season (late May to ...)".

## Dec 18 personal note
- The email ends with Tom's own note, signed "Tom": "Many of these numbers are estimates or guesstimates. If you know or think a number is wrong, let me know. Together we're making sense of making cents-on-the-dollar on Broadway," (`personal-note`).

## Before Tom sees a draft (by hand)
- A fresh reviewer checks EVERY number against the data and every table's sums, on the full email, before Tom sees it.
- Width check at 375 and 390px shows no overflow; screenshots of the WHOLE email at phone width, looked at.
- An independent reviewer looked at the screenshots.
- Show Tom images, never descriptions, with a decision card in the same turn.
- One fresh [DRAFT] per round, through `send-preview.mjs`.
- **Tom sends this email to readers himself, by hand.** A session never sends it, never offers to, and never puts a "send it?" card in front of him. It asks only whether the draft is ready (Tom, Dec 16).

## Dec 18 table explainers
- No sentence explaining how rows or reasons add up ("Each show counts in one row...", "Some shows count in more than one of these reasons..."). Tom: "How did this stupid caveat language sneak in again?!" A table that needs an explainer line gets better labels instead.
