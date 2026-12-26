---
description: "Use after a bug fix or finished feature, before closing out, and when the owner asks what else could have the same problem. Finds the same fault elsewhere and the quick wins next to it."
---

Every piece of work reveals something you didn't expect. Find the adjacent improvements, investigations, and quick wins before the context fades.

## When to use

Run `/what-else` at the end of a session (before or after `/wrap-up`) when you've done meaningful work and want to capture what it revealed. The best ideas come from noticing what's adjacent to what you just built — not from brainstorming in a vacuum.

## Instructions

### Phase 1: Inventory the session

Review what was done this session:
```bash
git log --oneline -10
git diff --stat origin/main
```

Identify the key changes: what was built, fixed, or discovered.

### Phase 2: Five lenses

Apply each lens to the session's work — ALL FIVE, every run, no exceptions.

**Output contract (MANDATORY):** your reply must contain a `LENSES:` block with
one line per lens, each citing the concrete check you ran (a grep/read/command
or the specific session artifact examined), ending in either a spark or an
explicit empty verdict:

```
LENSES:
1. Pattern recognition — grepped commercial.json writers for market/category scoping → 2 cousins found (fixed) / clean
2. Edges — [check] → [spark or "empty"]
3. User impact — [check] → [spark or "empty"]
4. Data/infra — [check] → [spark or "empty"]
5. Compounding — [check] → [spark or "empty"]
```

"Empty" is a legitimate verdict per lens; a **blanket "no new sparks" without
the five evidence lines is a violation** — it means the analysis didn't happen
(2026-07-15: a session invoked /what-else, asserted no-sparks from vibes, and
the user caught it; when re-run properly the lenses found real cousins to check).
"Skip lenses that don't produce insights" applies to what you REPORT as sparks,
never to whether a lens is run.

**1. Pattern recognition**
- Did we create something that solves a problem elsewhere too? (A component, script, helper, approach)
- Did we fix a bug that has cousins? (Same class of error in other files/workflows)
- Did we learn something about the data that changes assumptions elsewhere?

**2. Edges and boundaries**
- What did we almost build but decided against? Why? Has anything changed?
- What did we discover was harder than expected? What does that imply about adjacent work?
- Where did we hit the edges of the current architecture?

**3. User impact**
- Does this change how a user experiences something? What's the next thing they'd want?
- Does this create a new entry point, page, or flow? What's missing from it?
- Would a user notice this improvement? If not, what would they notice?

**4. Data and infrastructure**
- Did we touch data that revealed quality issues, gaps, or opportunities?
- Did we use a workflow or tool in a new way that could be generalized?
- Is there data we're now collecting that we're not yet using?

**5. Compounding improvements**
- What would make this change 10x more valuable? (Not 10x more complex — 10x more valuable)
- What's the "obvious next step" that someone would ask about?
- If we did this three more times, what pattern emerges?

### Phase 3: Filter and prioritize

**Read the current board** to avoid duplicating existing items (mandatory;
run the search: this read is what the Stop hook checks to tell a real
/what-else pass from a performative one; the LENSES block is for the reader). The board is Linear. The old
GitHub roadmap issue (issue 1 of `broadway-scorecard-data`) and `memory/roadmap.md`
are retired and stale: never use them.

For each spark, search open Linear issues for its keywords:
```bash
node scripts/linear-brain.js find "<spark keywords>"
```
`find` prints at most ONE hit and matches the exact substring (case-sensitive), so run it once per short keyword (one or two words), never a long phrase; `null` on a phrase proves nothing. In cloud, prefer `mcp__Linear__list_issues` (`query: "<keywords>"`, open states): it returns several matches. Quote the matching `BRO-N` titles in the "already covered" call. If a search fails, say so; do not substitute a file silently.

From all the sparks generated, keep only the ones that are:
- **Actionable** — someone could start on this in the next session
- **Valuable** — worth the effort, not just interesting
- **Non-obvious** — not already on the Linear board (check against what you just searched)

**Quality over quantity.** 3-5 sparks with depth beats 7 shallow ones. If you have more than 5, cut the weakest.

### Phase 4: Present

**Session:** [one-line summary of what was done]

Sort sparks into tiers with effort estimates:

**Do now** (this session — quick wins or things with active context advantage):
- [spark] — [why it matters] (~N min)

**Start now in parallel session** (worth doing today but independent):
- [spark] — [why it matters] (~N min). Prompt: "[ready-to-paste prompt for new session]"

**Board** (good ideas that don't need today's context; file each as a Linear issue):
- [spark] — [why it matters]

### Phase 5: File Linear issues (MANDATORY — do not ask, just do it)

**FILE ONLY WHAT THIS SESSION CANNOT FINISH (owner mandate 2026-09-08).** The
previous version of this step said "For EVERY spark ... create a card. Do not
ask permission." That instruction was measured as a live contributor to the
backlog it was meant to feed: on 2026-09-08 the BRO board held 1,107 open
issues at 3.1 filed per 1 closed, and of 361 created in seven days only 40
(11%) carried any automated-filer marker — the other 89% were session-authored
discovery, including one titled verbatim "Register remaining single-writer
data/audit/ files as apiFallbackSafe (BRO-345 what-else sweep)". Every session
that ended properly was required to file, so the session-close ritual was
manufacturing the backlog.

So, per spark, in this order:

1. **Can you fix it now, in this session?** Then fix it. A spark you can close
   in ten minutes is worth more fixed than filed. This is the default.
2. **Is it already covered** by an open Linear issue you just searched?
   Then say so and file nothing.
3. **Only if neither holds**, file it — and the notes MUST name why it needs
   its own session (a decision you cannot make, access you lack, or work that
   would exceed this session). "It's a good idea" is not a reason to file.

Batch related sparks into ONE issue rather than one per spark; four findings of
the same class are one piece of work, not four.

For each spark that survives all three tests, create a **Linear** issue via
`node scripts/linear-brain.js create "<spark title>" --dispatch --priority 1|2|3 --model opus|sonnet --notes "..."`
(`--model`: Opus for multi-file, architectural or hard-to-debug work; Sonnet for mechanical single-file or data fixes. The worker reads it at dispatch.)
Technical work with a safe `VERIFY:` line files with `--dispatch` at any priority, so it lands in Todo and the cloud workers pick it up.
Use `--park "<the block>"` only for a real block: an owner decision, a missing key or access, Mac work only the owner's hands can do (work a Mac session can do alone files `--dispatch --mac-only "<why>"`, BRO-6080), a date or event to wait for, or spend.
"Needs its own session" is not a block (BRO-5626: parked technical cards were never picked, 183 piled up). Notion is
retired: its create exits 6, so never use `notion-brain.js`.
- **Notes:** Self-contained handoff using this structure:
  ```
  ## Problem — [what's wrong or needed]
  ## Evidence — [show IDs, error counts, commands]
  ## Root cause — [if known]
  ## Suggested approach — [file paths, functions, commands]
  ## What was already tried — [failed attempts]
  ## Acceptance criteria — [how to verify]
  ```
  Self-check: "Could a fresh session act on this in under 2 minutes?"

Do not ask permission for the sparks that passed the three tests above — file
those and report them. But "do not ask permission" is not "file everything":
the three tests come first, and a session that fixes four sparks and files none
has done the better job. Report what you fixed AND what you deliberately did
not file, so the restraint is visible rather than looking like an omission.

### Phase 5.5: Auto-dispatch every P0/P1 issue you just filed (MANDATORY — owner rule 2026-07-24)

"I carded it" is NOT an endpoint for a P0/P1. Immediately after creating the cards, for EVERY issue filed at P0/P1 that is technical + self-contained (no owner judgment call, no missing credentials):
```bash
node scripts/linear-next.js --id BRO-N            # launch a supervised worker NOW (`--dispatch` alone does not launch)
```
Cloud sessions can't launch local workers: start the card in its own session with `create_session` (payload: `node scripts/session-model.js BRO-N --create-args`) and follow it to a verified landing (.claude/CLOUD.md, Starting a worker session). The board worker's queue is weeks deep, so a queued card is not a dispatch. Only a session with no human in it (routine, worker) files a `START-NOW:` card instead.
Soft fan-out cap: more than ~8 auto-dispatches in one session → pause and confirm with the owner (each workspace is a paid session).
Verify the launch output shows a workspace running, then report `DISPATCHED: workspace <name> — <card title>` as plain prose. Cards needing an owner decision stay undispated — say which decision blocks them. There is no backlog bucket (`/wrap-up`): a P2 this session can do is done now; card only what it cannot do, with the `BACKLOG-OK:` line (.claude/CLOUD.md).

### Phase 6: Act — do not ask

**DO the "Do now" items immediately** — never ask "Want me to do the now items?" (that's the banned defer-question; the finish-line gate blocks it). Then, in your final message, triage EVERY card you created so the user knows exactly what's required of them:
- **Do now** → already done by you (report the result)
- **P0/P1 cards** → DISPATCHED per Phase 5.5 (workspace name + task); a card link alone is a process failure
- **Board (P2)** → one line: why it can wait and what would promote it

Never present new cards as a bare list of links — the user shouldn't have to ask "what are the priorities of these, and who does them?"
