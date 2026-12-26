# Broadway Scorecard — Codex

Read `CLAUDE.md` before any work. All its rules apply. Keep shared guidance there to prevent drift
(BRO-4745, BRO-5072). Read private `~/.claude/CLAUDE.md` and `~/.claude/anti-slop-rules.md` if
available. Keep them private. In cloud read `.claude/CLOUD.md` and `cloud-memory/MEMORY.md`.

## Interactive Codex owns delivery, including in cloud (BRO-9929)
Never open or merge a PR or ask the owner to create, review or merge a PR. Shipping requested
work is pre-authorized under `CLAUDE.md` and `.claude/CLOUD.md` § Landing. Do not ship read-only
tasks. The unattended worker follows its own prompt and controls.

1. Check Linear, current main and existing Land runs first. Resume any pending verification.
   Preserve unrelated edits in the assigned checkout. Use the required worktree and leave changes visible from the
   original checkout (BRO-5646). Isolate only reviewed changes for release.
2. Follow Claude’s planning, §12 checks and finish chain, including `/did-it-work`, `/ship-check`,
   independent review and required `/visual-qa` and owner decisions. Run focused tests early,
   then all required checks on the final change.
3. Never push main or bypass a gate. Once checked, run
   `git push origin HEAD:refs/heads/land/bro-N-<slug>`. Follow Land to its verdict.
   Fix refusals per CLOUD.md. Record the revision, run URL and remaining verification on the card.
4. Use CLOUD.md’s waiter alongside independent work. With direct Vercel access, use
   `node scripts/lib/wait-for-land.js land/<name> 60 --prod --prod-handoff`.
   Exit 6 means Land passed and you still own verification. Confirm the live domain's READY
   deployment contains the rebased commit and intended change. Never resubmit a pending release.
   Verify production or the affected workflow on main before closing. Resolve failures yourself.
   A failed check, missing permission or access blocks release. Report any unresolved issue.

## Codex setup
Run `node scripts/codex/verify-runtime.js` for CLI skills, live search, sandbox networking and
six project hooks adapting `.claude/settings.json` via `scripts/codex/hook-adapter.js`.
Confirm registration in a fresh Codex session. Never bypass trust or extend it beyond this project.
After editing instructions, run `node --test tests/unit/guidance-refs.test.mjs` before committing.
Until verified, report gaps, apply rules manually and avoid unguarded external writes.
The legacy unattended runner uses `node scripts/codex/install.js` in its own home. Its `--check`
verifies those files only. Neither probe verifies a hosted client's active hooks.
Edit skills in `.claude/`, then run `node scripts/codex/sync-skills.js` to update `.agents/skills`.

## Project checks
- For public code reviews with `get-ai-feedback.yml`, use `source_only=true` with an eligible
  tracked file on main. Leave it off for docs or data. Keep requests free of private content.
- For early feedback run `node scripts/lib/land-early-checks.js`. It also runs once if the local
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
