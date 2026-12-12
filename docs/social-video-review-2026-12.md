# Social video and copy review, December 2026 (BRO-9053)

Artifact: https://claude.ai/artifact/XQPRjMVxvJLdsJHgxfwaw3

Read-only review of what the autopost lanes actually published between 2026-10-10 and 2026-12-09, judged against Buffer's own per-post metrics and current short-form practice. Nothing was posted or changed on any channel. No review text is reproduced here.

## What we looked at

- Code: `scripts/social-autopost/` (text lane, `ai-captions.js` + `facts.js` fact pool, `video-run.js`), `scripts/video-proto/` (`voscript.js` voiceover script, `stage.js` render), `VOICE.md`.
- Buffer: every sent post on all 7 channels for 60 days, with the `metrics` field (views, average time watched, impressions, clicks, engagement rate). 21 TikTok videos, 20 YouTube Shorts, ~40 posts each on X, Instagram, Threads, Facebook, Bluesky.
- Frames pulled from the Downstate, Galileo and Here There Are Blueberries videos.
- Outside research: `/last30days` returned almost nothing in this container (X 403, Reddit blocked, no TikTok key), so web search filled in.

## Findings (from our own numbers)

1. **People leave before the video says anything.** TikTok average watch time is 1.2 to 6.7 seconds on 39 to 43 second videos (median about 3 s). The first 3 seconds show the poster, the title and a blank score box; the score lands at about 6 s. Content fills the top third of a 9:16 frame.
2. **Angles beat templates.** The three best posts across platforms all had a sharp angle:
   - Galileo, lowest Critic Score of the 15 new Broadway shows (Dec 7): 765 TikTok views at 13 s average watch, 1,334 X impressions, top Facebook and Instagram post of the period.
   - Two-show face-off, Maybe Happy Ending vs The Great Gatsby (Oct 29): 560 TikTok views, 6.3 s watch.
   - Inter Alia, London score vs Broadway score plus Rosamund Pike's name (Dec 2): 64 link clicks on X, more than every other X post combined in December.
   Plain "N critics, one score" videos sit at 115 to 175 views.
3. **The videos ignore the good facts.** The text lane's AI captions lead with "went 8 for 8 with top-tier critics" or "lowest of 15 shows". The same day's video for the same show says "18 critics weighed in. One score: 88" and asks "Is 88 fair? What would you give it?" (one of three rotating templates).
4. **A wrong grade went out.** On 2026-12-07 Show Score briefly served a 5-star scale and 24 shows were stored as 3.3 to 4.9 out of 100. The scraper was fixed the next day (BRO-8960, `scripts/lib/show-score-rating-scale.js`), but in that window the Galileo video posted "Audiences give it an F" to TikTok and YouTube. The site grade is B-. Nothing in the video lane checks that a grade is stable before it posts.
5. **Channel reach is lopsided.** Median per post: TikTok 148 views, YouTube 43, Instagram 48, X 21 impressions, Threads 18, Facebook 3 impressions, Bluesky 0 reactions.

## Outside practice (Dec 2026)

- State the payoff in the first 1 to 3 seconds; TikTok's own guidance (secondhand) is to put the content proposition in the first 3 seconds. 3-second hold above about 60% is the common bar.
- Faceless, AI-voiced accounts are not penalized for the AI label; they lose reach on retention, the same failure our numbers show.
- Review accounts that grow use a bold opener, rankings and lists, and a reply prompt tied to a specific take.

## Ranked improvements

1. **Hook-first video (biggest lever).** The verdict is on screen and spoken at 0.0 s, the reveal animation goes, and the video is cut to 15 to 20 s. Example openings: "Fifteen new Broadway shows this fall. Galileo came in dead last." / "Eight top critics. Eight good reviews. Seven raves." Sample frames are in the Artifact.
2. **Feed videos from the same fact pool as text posts, and skip shows with no angle.** Use `facts.js`'s highest-weight fact as the video's first line. When the pool has nothing unusual (no season rank extreme, no top-tier split, no London gap, no critic/audience disagreement), post the text post only.
3. **Rewrite video captions from the facts (examples below).**
4. **Two recurring formats that already won:** a weekly face-off (best vs worst reviewed of the week) and a monthly "best and worst of the season so far" ranking.
5. **Grade stability guard:** refuse a video when a show's audience grade moved two or more letters in the last 48 hours, and log it to the digest.
6. **Use the full frame:** poster and score at least twice today's size, centered, inside the existing safe zones.
7. **Channel effort:** keep Facebook and Bluesky on autopilot, design for TikTok, Instagram and X.

## Caption rewrites (real posts)

| Show (date) | Posted on TikTok | Rewrite |
|---|---|---|
| Galileo (Dec 7) | Galileo: 21 critics, one Critic Score of 46 (Critical Miss). Audiences give it an F. ... Seen it? Does 46 sound right to you? | Of the 15 new Broadway shows since Sept 1 with at least 8 reviews, Galileo has the lowest Critic Score: 46 (Critical Miss). None of the 6 top-tier critics was positive. If you saw it, what didn't land for you? |
| Downstate (Nov 16) | 18 critics weighed in on Downstate. One score: 88, Critical Gold. ... Is 88 fair? What would you give it? | Downstate went 8 for 8 with top-tier critics: 7 raves, 1 positive. Critic Score 88 (Critical Gold), the highest of the 8 new Broadway shows since Sept 1 with at least 8 reviews. What is this play doing that critics can't stop raving about? |
| The Fantasticks (Nov 17) | 22 reviews of The Fantasticks, one number: 79, Recommended. ... would you score it higher or lower than 79? | All 7 top-tier critics liked The Fantasticks. Not one raved. Critic Score 79 (Recommended). What makes a show easy to like but hard to love? |
| Much Ado About Nothing (Nov 20) | Much Ado About Nothing: 23 critics, one Critic Score of 79 (Recommended). ... Does 79 sound right to you? | 4 of 7 top-tier critics raved about Much Ado About Nothing. Vulture panned it. Critic Score 78 (Recommended), and it sold every seat last week. Who read this one right? |
| Inter Alia (Dec 3) | 25 critics weighed in on Inter Alia. One score: 73, Worth Seeing. ... Is 73 fair? | London critics gave Inter Alia 81. Broadway critics gave it 74 (Worth Seeing). Critics praised Rosamund Pike. What changed on the way across the Atlantic? |

Numbers are as posted on the original date; a live version takes them from `facts.js` at render time.
