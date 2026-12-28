# Broadway Scorecard — Codex

Read `CLAUDE.md` first. Follow all rules. Keep guidance there (BRO-4745, BRO-5072).
Read `~/.claude/CLAUDE.md` and `~/.claude/anti-slop-rules.md` if present. Keep both private.
In cloud read `.claude/CLOUD.md` and `cloud-memory/MEMORY.md`.

## Interactive Codex owns delivery, including in cloud (BRO-9929)
Never open or merge a PR or ask the owner to create, review or merge a PR. Shipping requested
work is pre-authorized under `CLAUDE.md` and `.claude/CLOUD.md` § Landing. Do not ship read-only
tasks. The unattended worker follows its own prompt and controls.

1. Check Linear, main and Land first. Resume pending checks.
   Preserve others’ edits in the assigned checkout. Use a worktree. Keep changes visible
   in the original checkout (BRO-5646). Ship only reviewed changes.
2. Follow Claude’s planning, §12 checks and finish chain, including `/did-it-work`, `/ship-check`,
   independent review and required `/visual-qa` and owner decisions. Test early, then run all final checks.
3. Never push main or bypass a gate. Once checked, run
   `git push origin HEAD:refs/heads/land/bro-N-<slug>`. Follow Land to its verdict.
   Fix refusals per CLOUD.md. Log revision, run URL and pending checks on the card.
4. Use CLOUD.md’s waiter. With Vercel access run
   `node scripts/lib/wait-for-land.js land/<name> 60 --prod --prod-handoff`.
   Exit 6 means Land passed and you still own verification. Confirm the live domain's READY
   deployment contains the rebased commit and intended change. Never resubmit a pending release.
   Verify production or the affected workflow on main before closing. Resolve failures yourself.
   A failed check, missing permission or access blocks release. Report any unresolved issue.
5. Phone-short updates in plain English. Give the outcome (tested or live), work left and
   owner action, even if none. End with the project verdict. For decisions include where,
   impact, options, recommendation and default. Show each visual choice inline with a
   screenshot and let the owner decide in one reply.

## Codex setup
Check CLI skills, search, network (`node scripts/codex/verify-runtime.js`) and
six project hooks adapting `.claude/settings.json` via `scripts/codex/hook-adapter.js`.
Check registration in a fresh session. Never bypass trust or extend it beyond this project.
For guide edits run `node --test tests/unit/guidance-refs.test.mjs` before committing.
Until verified, report gaps, apply rules manually and avoid unguarded external writes.
Legacy runner uses `node scripts/codex/install.js` in its own home. Its `--check`
verifies only those files. Neither verifies hosted hooks.
Edit skills in `.claude/`, then run `node scripts/codex/sync-skills.js` to update `.agents/skills`.

## Project checks
- For public code reviews with `get-ai-feedback.yml`, use `source_only=true` with an eligible
  tracked file on main. Leave it off for docs or data. Keep requests free of private content.
- For early checks run `node scripts/lib/land-early-checks.js`. It also runs once if the local
  queue is busy. Exit 2 means busy or inconclusive. Always run all required checks.
- For `data/*.json`, data-core, engine, scoring or any data reader/writer, first run
  `npm run data:check`. Stop and report missing core data. Skip this for data-independent work.
- Scraping workflows need both `BRIGHTDATA_TOKEN` and `SCRAPINGBEE_API_KEY` with `fetchPage()`.
- Use `node:test` in .mjs tests. After adding or moving tests run
  `node scripts/audit-test-yml-manifest-paths.js`. Fix missing triggers through normal checks.
- `node scripts/codex/review-paths.js` only previews unattended path rules. It grants no authority.
- Follow `docs/owner-email-guidelines.md`. Questions use a DECISION NEEDED card, never “reply yes”.

## Never
- Call `POST /broadcasts/{id}/send` or test against a Resend audience with real contacts.
- Commit review texts, PII or keys to this public repo.
- Extract metadata from URLs.
- Dispatch `vercel-deploy.yml` by hand outside an emergency.
- Mark a show `recouped: true` without a citation.
