---
name: visual-qa
version: "1.0.0"
description: "MANDATORY for any UI change before push. Sweeps localhost at 5 widths (360-1440), takes element-cropped legibility shots (full pixel resolution — NOT thumbnail), runs structural overflow probe (scrollWidth > clientWidth), and has ChatGPT and Gemini look at the finished pictures (or compare them with reference designs). Writes verdict.json with contentHash. Always run the sweep. Review all crops at full size and show screenshots inline for owner choices. Follow Step 5 for the existing fix-only exception and prior approvals. Ask only about unapproved items. Never ask the owner for a hash."
allowed-tools: Bash, Read, Write
user-invocable: true
---

# /visual-qa — Local visual sweep + two-model review + user-approval gate

## When this is mandatory

ALWAYS run before pushing any change touching:
- `src/**/*.{tsx,jsx,css,scss,module.css}`
- `tailwind.config.*`, `postcss.config.*`
- `src/app/**` (anything rendering HTML — including server components)

No exceptions for "obvious" or "small" changes. Perf refactors, prop renames, and code moves all change rendering surface. If it can change a pixel, run this. The pre-push gate enforces.

## The flow (do not skip steps)

### 1. Start the dev server

```bash
nohup npm run dev > /tmp/dev.log 2>&1 &
# Wait for "Ready in" in the log before continuing
```

**Never run `npm run build` while this dev server is up** — the build wipes
`.next` out from under it and the sweep captures unstyled HTML (both LLM
reviewers then report "total CSS failure / plain text"). If a build ran,
restart the dev server before re-running the sweep (2026-07-20 incident).

```bash
```

### 2. Run the skill

```bash
node scripts/visual-qa.mjs \
  --url http://localhost:3000 \
  --paths "/,/affected-route" \
  --elements ".tony-card,.score-badge,.featured-spot" \
  --refs /path/to/design-ref.png
```

**Flag notes:**
- `--url` — **must be `http://localhost:*`**. Production URLs are rejected — gate is "local preview before push."
- `--paths` — comma-separated routes you touched. Defaults to `/`.
- `--elements` — comma-separated CSS selectors. **PASS THIS.** Without it, the runner only takes full-page screenshots, which render as thumbnails when you Read them and silently hide clipping/overflow ("HISTORICAL ACCURA" class of bug). Element crops are tight, viewport-sized images per breakpoint that you can actually legibility-check at full pixel resolution.
- `--refs` — comma-separated paths to reference design images the user provided. When set, both gpt-5.4-mini and Gemini (`GEMINI_PRO` in `scripts/lib/models.js`) diff the implementation against the reference. Both must PASS for `overallPass=true`. If the user did NOT supply a reference, omit it: ChatGPT and Gemini then review the finished pictures themselves (next bullet).
- **Outside look (BRO-10228, automatic without `--refs`)**: gpt-5.6-sol and gemini-4-neon look at the crops at 360/768/1440 plus one whole phone page and list what is broken and what could be better. Neither looked: the run fails. One down: it passes and says which. Both list something broken: it fails until you fix it, or re-run with `--review-answer="<point by point, why it is not a real problem>"`. Saved in `verdict.json` as `finishedReview` (outside the content hash) and shown with the approval request. Your own look and a Claude reviewer do not replace it.
- `--ref-roles` — per-reference role aligned with `--refs`. Values: `goal` (default; impl MUST match this reference) or `before` (impl MUST differ from this reference; the diff IS the user's requested change). **If the user attaches a screenshot and asks for a change away from it (e.g. "move Choreography from A tier to B tier"), the attached image is a `before` reference. ASK the user once if the role is not obvious from context; passing the wrong role will mark the requested change as a regression.**

### 3. Read every element crop at FULL RESOLUTION

The runner prints `Read <path>` instructions. Run them. The Read tool surfaces the PNG inline at full pixel resolution — that's the only way to catch clipping, glow intensity, copy mismatches.

**Do not skip this.** Reading the full-page screenshot at thumbnail size is the documented root cause of the FeaturedSpot incident — agent said "Live on production" with `HISTORICAL ACCURA` clipped because the thumb made the gold pill look fine.

Then compare what you see with `docs/owner-design-decisions.md`, row by row for the pieces on screen. If your change adds or alters something listed under "Rejected", fix it before you show the owner. Leave older leftovers you did not touch.

### 4. Record the manifest and show the owner the page

Keep this full manifest with the review evidence for every sweep.
Use all five widths. Keep raw paths for inspection. Check Step 5 first and ask
only about items that still need approval.

```
Visual QA — branch <branch>, URL <url>

Element crops (full resolution):
  - <path-1> @ 360px  [reads the image]
  - <path-1> @ 768px  [reads the image]
  - <path-1> @ 1440px [reads the image]

Overflow findings: <N>
[if non-empty, list 3-5 with selector + dims + text preview]

Outside look:
  - ChatGPT: <what it flagged, and what you did about it>
  - Gemini: <what it flagged, and what you did about it>
```

For each change, name the page, say what changed and what stayed the same, and
distinguish a preview from a live result. Show its real screenshot inline and link
the full-size view. Check that the owner can open it. Use a reachable preview URL
when available. A cloud localhost link will not open on the owner's device.
Show before and after for visible changes. Include any required video.

**Routine sign-off for one item only.** Use this only when Step 5 calls for a
decision on one specific preview. Say what passed, flag any problem and name
the actual page and change in place of both brackets.

> Reply "yes" to ship only the [specific change] shown here on [page], or tell me what to fix.

Never use this single-item prompt for a group.

**Only when there is a choice between options or separate changes**, put a short
`DECISION NEEDED:` block above the final verdict. Explain why the owner decides.
For each choice, pair the page and screenshot with its benefit and downside.
Give your recommendation and why. Offer either change, both or neither for a pair. Ask for a plain affirmative naming exactly
what to ship, so the owner can answer in one reply. State the default explicitly.
Without approval, the affected change stays on hold.

For both cases, include the running work and owner action lines from `/wrap-up`.
Keep links above the final four plain lines. A preference, a recommendation or
silence never authorizes a push. Never infer approval for another item. If an answer is
missing or unclear, hold only that item and continue independent work.

**In a project thread** (website or iPhone app pictures) `visual-compare.mjs` gets the same outside look, and the message must say in one line what ChatGPT and Gemini said. Word the go-live card "Put these screens live?" or "Put the "<name>" page live on the website and app?" with the yes option "Ship it"; other wordings are sent back because the landing check cannot read the yes.

**Check the scope before asking.** Follow Step 5 first. When sign-off is
needed, never ask the owner to type or copy a hash. Keep it out of chat.

### 5. Check what the release needs. STOP for outstanding owner approval.

1. For missing, failed or stale checks, fix the issue and rerun the review on
   the exact change before asking. Check the actual source ref you will push.
   For an intentionally demo-only change, confirm that scope separately
   with the owner if unresolved. This does not authorize release.
   A passing sweep, model review or identical screenshots cannot grant approval.
2. For the existing fix-only exception, use the same inputs as the pre-push hook.
   Run `node scripts/lib/visual-design-diff.js --self-clear --range="origin/main...$DIFF_REF" --verdict="$VERDICT_PATH"`
   with the actual push source ref and its current passing verdict. Require
   exit 0 and JSON with `"allowed":true`. Only then can a fix-only change
   proceed without asking under this exception. The pre-push hook still applies.
   `--explain` is informational and never proves clearance. If the check is
   disabled, fails or is unclear, do not assume clearance. Resolve any error
   and follow the ordinary gate.
3. For approval already valid for these exact items, do not ask again.
   Otherwise STOP and wait for a plain affirmative from the owner for each
   outstanding design choice. A bare yes can confirm one unambiguous item.
   It cannot select among separate choices. Match the answer to the question
   and reviewed version. For changed evidence, recheck the affected item.
   A conditional or negative answer does not approve the change.
   Continue independent work while any item is held.

## What the user can say to unlock

- For a single named preview, `yes`, `ship it` or `looks good` is enough. For separate choices, request one answer identifying which items to ship. A clear `ship both` applies to that pair only. Do not apply it to another release. The existing `APPROVED: <hash>` form still applies only to that hash. Never request it. The existing approval ledger stays in force.
- `ship immediately for: <reason>` — one-shot override. Use when user wants to skip preview entirely (hotfix, etc.). Consumed after one push; subsequent pushes require fresh approval.

Otherwise the gate is firm. If you genuinely cannot run /visual-qa (cloud sandbox with no Playwright, dev server can't boot due to data issue, etc.), put `NO-VERIFY: <specific reason>` in **the same assistant message** as the `git push` Bash call — the pre-push hook scans the in-flight turn (the message containing the gated tool_use), not the prior turn. **Expect the user to ask why.** Stale NO-VERIFY from earlier turns no longer bypasses the push gate.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | overallPass=true (with refs: both models PASS; without: the outside look is settled) |
| 1 | bad args (missing --url, missing ref file, etc.) |
| 2 | dev server unreachable, localhost-only violation, LLM review returned FAIL, or the outside look is missing or unsettled |

## See also

- `scripts/visual-qa.mjs` — the runner. Anti-hallucination prompt + element-crop preference + structural overflow probe inline.
- `.claude/hooks/pre-push-visual-gate.sh` — PreToolUse Bash hook that checks the exact change under Step 5.
- `.claude/hooks/verify-edits.sh` — Stop hook with `is_ui_edit` branch.
- `memory/feedback_local_preview_before_push.md` — why this gate exists (FeaturedSpot post-mortem).
- `memory/feedback_two_model_ui_review.md` — original two-model rationale.

## Optional before/after check (BRO-7491, trial run only)

With a dev server on origin/main and one on your change, `node scripts/visual-identical.mjs --base-url=<main> --head-url=<change> --paths=/,/x [--states=states.json]` screenshots both at every width (and in listed states such as a panel open) and writes `identical.json`. `visual-approval.js request` then notes the result on the card. This phase only collects evidence. Follow Step 5 for the actual change. States JSON: `{ "/route": [ { "name": "panel open", "click": "<selector>", "waitFor": "<selector>" } ] }`.

## Interactive flows: before/after video (BRO-9788, owner ask 2026-12-22)

When the change touches the rating editor, the diary (My Shows) or the importer, the owner also gets a short phone-width video of the flow on the live code and on the change, side by side. `visual-qa.mjs` prints a 🎬 line with the exact command when the changed files match a flow (advice only; it gates nothing).

```bash
# Live-code server on 3001 (run from your change's worktree; tested in cloud 2026-12-22, about 1 minute to first page):
git fetch origin main && git worktree add --detach ../qa-base origin/main
(cd ../qa-base && ln -s "$(git rev-parse --path-format=absolute --git-common-dir)/../node_modules" node_modules && ./scripts/setup-local-data.sh --link-only && NEXT_TELEMETRY_DISABLED=1 nohup npx next dev --webpack -p 3001 > /tmp/qa-base.log 2>&1 &)
# This change on 3000 the same way (`npx next dev --webpack -p 3000`; `cloud:visual-qa` stops its own server when it ends).
# Both must be http://localhost (mock pages need it). Afterwards stop both servers and `git worktree remove --force ../qa-base`.
node scripts/visual-record.mjs --base-url=http://localhost:3001 --head-url=http://localhost:3000 --flow=rating   # or diary, import, or a flow .json
```

- Presets and the flow format: `scripts/lib/flow-recording.js` (mock/fixture pages only, never a signed-in account). For another flow, write a small `.json` with `route`, `ready`, `steps`.
- Output: `.claude/visual-qa/<branch>/videos/<flow>-side-by-side.mp4` (plus before/after files). H.264, plays on an iPhone.
- Look at a few frames before sending (`ffmpeg -i <video> -vf fps=1,scale=600:-1,tile=4x3 -frames:v 1 /tmp/contact.png`, then Read it).
- **In a project thread:** copy the side-by-side mp4 into `/mnt/project-files/<topic>/` and attach it to the same message as the screenshots (next to the decision card). One video per flow, not per width.
- If the live side fails because the flow is new, send only the after video and say so. If the change side fails, fix the flow or the code; never send a video of an error page.
