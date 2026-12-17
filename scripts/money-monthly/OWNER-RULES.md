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
- Brand is "Profitability Scorecard", Broadway Scorecard wordmark at the top, a button to the scorecard near the top (no scrolling to the bottom to click through). (Dec 15)
- "not recouped" is bold in the running list. (Dec 15)
- "Why gross moved" reads like a Broadway analyst (Dec 17: "You are a broadway analyst... BE BETTER", "lacking any new real insight", "a wall of text again"). It opens with up to four findings, each a bold lead plus one short sentence of numbers (40 words at most): where this stretch ranks against past seasons, crowds against prices, the $200+ ticket shows, the one show that moved most. Then "Each kind of show against last season's": long runners (third season or later), second-season shows, new open-ended plays and musicals, new limited runs. Every row is compared with the same kind last season ("Why is there no comp for this?"), with dollars, percent and names. Rows add up to the total. The box office section runs season so far, then why, then the latest week ("put the sections in an order that makes sense").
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

## Before Tom sees a draft (by hand)
- Width check at 375 and 390px shows no overflow; screenshots of the WHOLE email at phone width, looked at.
- An independent reviewer looked at the screenshots.
- Show Tom images, never descriptions, with a decision card in the same turn.
- One fresh [DRAFT] per round, through `send-preview.mjs`.
- **Tom sends this email to readers himself, by hand.** A session never sends it, never offers to, and never puts a "send it?" card in front of him. It asks only whether the draft is ready (Tom, Dec 16).
