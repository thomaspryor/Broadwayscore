# What the owner picked, what they rejected, and why

Read this before any UI work and compare finished screenshots with it. `cloud-memory/design-system.md` holds the
tokens and components; this file holds taste. A change that brings back something under "Rejected" is a defect
even when every test passes. Older leftovers are not part of your change: do not redesign them on the way past. The website and the iPhone app are one product: a choice made on one applies to both.

This repo is public. Keep entries about the product: no reader details, no private figures, no quotes from people.

| Where | Picked | Rejected, and why | Checked by |
|---|---|---|---|
| Everywhere | A plain ticket outline when a small icon is needed | The theater masks emoji, in any spot. Banned more than once before a check existed | `tests/unit/no-theater-emoji.test.mjs` |
| Missing posters | A tile that says "Image coming soon" | An icon or emoji in place of the poster: it does not say why the picture is missing | `PosterPlaceholder` (use it, never a new tile) |
| Score badges | Same size, shape and place everywhere | Any restyle or resize to make room for something else | review |
| Any list of shows | The shared show card, as on the home page: card, picture with bookmark, labels, amber closing date, full-size score with its rating word, colored Audience pill. Extra lines or buttons go in the card's `footer` strip, no divider; phones show only the closing date. Picked for you keeps a labelled To See button with its bookmark beside Seen it, so the picture there has none (Dec 2026, site and app) | A row drawn for one page: shows ran together and the score and Audience Grade looked different from everywhere else; tall cards with a divided strip; dropping the To See button | `tests/unit/picks.test.ts` (Picked for you), review elsewhere |
| Text size | 12px at the smallest for text you add or change | New 10px or 11px labels: too small to read. Many older small labels remain; they are their own job | review |
| Year picture (My 2026 in theater) | Approved from finished screenshots, Dec 29 2026: dark Story-shaped picture with a poster wall, shows and theaters, top show with yellow stars, critic agreed with most (counted on shows both rated), title kept clear of the Instagram Story header, site name at the bottom. Neutral "Share my 2026" button at the top of Stats, one gold button in the sheet. Site and app draw the same picture | None shown | `tests/unit/stats-year-recap.test.mjs` |
| Main button | One gold button per screen, every other action neutral | Several gold buttons, or bright yellow buttons (yellow is for stars and scores) | `tests/unit/button-hierarchy.test.mjs` |
| Buttons in slim bars | 32px tall, with an invisible 44px tap area around it | A visible 44px button in the bar that follows you down a show page: too tall | review |
| Rating a show you have not rated (show and diary pages) | Five empty stars at every width. Desktop: one slim bar under Get Tickets, "Seen it? Rate it" beside the stars (Dec 31 2026). Phones: "Tap to rate" over bigger stars | A "Rate it" button: weak call to action | `tests/unit/desktop-star-row.test.mjs` |
| Sign-in buttons | Google and Apple in their official light styles, with logos | Our own restyled versions | review |
| Pop-up messages (toasts) | A light gray bar at the bottom with dark text, a small icon, and Undo or View on the right. Bottom right on desktop, full width on phones | A dark message behind the status bar, pills, top banners, a centered check, no message at all | `scripts/toast-light-bar.test.mjs` |
| Tables | Flat rows, one fact per cell. On phones, swipe sideways with a hint | New extra lines stacked inside a cell; turning rows into stacked cards on phones. Existing phone-only lines that stand in for a hidden column stay | review |
| Phone ticket lists and Box Office | Square thumbnails, full titles, ticket provider or venue close below the title. Keep Gross and its change visible together before swiping | Tall posters, a gap above the provider, or a clipped first amount. Keep desktop sizes | `tests/unit/ticket-table-show.test.mjs` and phone review |
| Status tags | Keep the clear colored tag (for example RECOUPED), even when a heading says the same | Dropping the tag to save space. Shorten the text lines instead | review |
| Theater tracker in Stats | One card with a Broadway / West End switch, each side with its own ring, checklist and records; opens on the side visited more. Approved Dec 2026, site and app. "Home theater" shows only after two visits to the same place | London lumped in as "venues beyond Broadway"; an arbitrary home theater when every theater has one visit | `tests/unit/stats-west-end-theaters.test.mjs` |
| Best Musicals list page (guides) | Poster size, corners and spacing as they are today, chosen on an adjustable mockup in Dec 2026 | Larger, smaller and rounder versions. Do not offer them again | review |
| Plan a trip (To See) | A quiet full-width row under the To See controls opening its own page: small city pills, two date buttons, then one flat list per day, best reviewed first, with a chip per showtime (Dec 2026) | None offered. Keep rows still when a time is tapped | review |
| Plan a trip, second round | Trips of 3+ days get a row of day tiles that stays on screen and jumps to a day, with a check on planned days; one message at a time naming the show and time; "Planned for" takes the theater's line (Dec 2026) | A filled gold time chip for the planned time (it stays tinted) | review |
| Diary extras: add a show yourself, this season, a year ago | Approved from finished screenshots, Dec 2026, site and app. "Add it yourself" appears only when search comes up short; the show shows its name on a plain tile and is private to the reader. "Broadway this season" is a poster shelf with one count in Stats. "A year ago today" is one quiet line above the diary, only on days with a match | Hand-added shows in shared links, the year picture or any count; a year-ago line on days with no match | `tests/unit/own-shows.test.ts` and review |
| Submit a show | Approved from finished screenshots, Dec 2026, site and app. A neutral button when search finds nothing, a quiet "Don't see it?" line under results, a box on Feedback, one short form. In the app the message sits at the top, above the keyboard | A text-only "Tell us" link | `tests/unit/show-submission.test.mjs` |
| Critics' year-end lists page, desktop | The publications take two rows that scroll sideways, and the "Top 10 seen" box sits beside the title, so the ranking starts on the first screen (Jan 2027). Phones keep one row | A full grid of every publication that pushed No. 1 off the first screen | review |
| Show timeline | One card just above Quick Facts, site and app: earlier run, first preview, opening, awards, recouped, biggest week, each extension with the day it was announced, and where today falls. Long runs of extensions fold into one line that opens (picked from rough screens, Jan 2027) | A plain table of dates, and a progress bar | `tests/unit/show-timeline.test.mjs` |
| Emails to readers | The site's real pieces: square number badge for critics, bookmark icon for To See, the site's star yellow | Look-alike pieces drawn for the email, and a "+" for To See | review |

## Adding to it

When the owner picks between options or sends a design back, add or change one row in the same land: what won, what
lost, and the reason in a few words. If a test can hold the choice, write the test and name it in the last column.
