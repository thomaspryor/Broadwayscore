---
name: linear-board-workflow
description: "The board is Linear (Notion retired 2026-08). Card lifecycle for every session: create/claim at start, Outcome comment + close at end, dispatch P0/P1."
metadata:
  node_type: memory
  type: feedback
---

## Linear is the board (CLAUDE.md §6)

Notion is retired: `notion-brain.js create` exits 6, the mirror froze 2026-08-20, and a
Notion update no longer counts as a close-out in any gate (BRO-4274). Never use it.

**Session start** (one of):
- New work: `node scripts/linear-brain.js create "<title>" --dispatch|--park "<reason>" --notes "...## Acceptance criteria\n<safe-form command>"`. Output the URL.
- Dispatched onto an existing issue: `node scripts/linear-session.js claim --issue=BRO-N`.
- Pick the worker model at filing with `--model opus|sonnet` (stamps a `Model:` line the Mac dispatcher reads). Opus: multi-file, architectural, adversarial debugging. Sonnet: mechanical, single-file, data fixes. An Opus line spends the daily Opus budget (4/24h, lifted near the weekly reset with room left, BRO-6684); a retried card escalates to Opus whatever the line says. Omitted: Opus for P0s and retries, else Sonnet.
Keep the BRO-N from that output; it is the session's card (there is no "list In Progress" search).

**During:** new discoveries get their own issue (`linear-brain.js create ... --park`), batched, only if not fixable now. `linear-brain.js find "<phrase>"` returns the first open issue matching a title/body phrase (dedup check before filing).

**Session end:**
- Outcome + Key Files as a comment, then close: `node scripts/linear-brain.js update BRO-N --state Done --comment "<Outcome>\nPR-EVIDENCE: merged deployed checked (<commit or PR URL>)\nFOLLOW-UPS: none | BRO-N, ..."`. From 2026-12-21 the Done gate refuses a close without the FOLLOW-UPS line (each leftover filed as its own card).
- Claimed issue: `node scripts/linear-session.js report --issue=BRO-N --status=done --summary="..." --key-files="a,b" --verification="..."`.
- Pause / RECHECK-AFTER: Linear has no Paused state. `linear-session.js report --issue=BRO-N --status=paused --summary="RECHECK-AFTER: YYYY-MM-DD ..."` (sets Backlog), or `linear-brain.js update BRO-N --state Backlog --comment "..."`.
- Done is gated (exit 5) without `PR-EVIDENCE:` or a safe-form `VERIFY:` / `## Acceptance criteria` command. A refused update is not a close-out; the Stop hook (NOWRAPUP) checks for a successful one after the last work.

**P0/P1:** `--dispatch` does not launch. Run `node scripts/linear-next.js --id BRO-N` (Mac) and report `DISPATCHED:`. Cloud cannot launch cmux workers: start the card in its own session with `create_session` and follow it to a verified landing (`.claude/CLOUD.md`, Starting a worker session). Only a session with no human in it files a `START-NOW:` card for the board worker instead.

**Linear down:** warn, continue untracked, print the Outcome text in chat. Do NOT fall back to Notion.

**Board status (BRO-6442):** when anyone asks how the board looks, run `node scripts/board-report.js --markdown` and show its table (`--json` for every card, `--compare=<saved.json>` for before/after). Every open card lands in exactly one category; the rules live in `scripts/lib/board-categories.js`, which reuses the worker's own skip, park, date and owner-question helpers. Never hand-build categories, and read a card before saying it waits on the owner (BRO-6411). The morning email shows the same table.
