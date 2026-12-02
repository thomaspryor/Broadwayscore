# Review rules for Broadway Scorecard

Read by Claude Code `/code-review` and by the `/ship-check` and `/second-opinion` reviewers.
CLAUDE.md is the rulebook; this file only says what a reviewer should flag, ignore, and rank
as Important. Each rule names its source. Do not restate numbers from those sources.

## What Important means here
- A wrong score, count or ranking that reaches site visitors or schema.org ld+json.
- Copyrighted review text, reader contact details or API keys reaching this public repo.
- A change to the fetch or SERP chain that moves paid-vendor spend.

## Always check
Flag only what the diff ADDS. At most 5 findings from this list per review, most severe first.
1. A score badge or show card built outside `src/components/show-cards/` instead of reusing
   one of its components (CLAUDE.md section 4).
2. A critic score computed outside the one formula, for example a fresh average of
   `reviews.json` scores. On the site it must come from the engine's `compositeScore`
   (`src/lib/engine.ts`); in scripts and external claims from `getCriticScore()` in
   `scripts/lib/canonical-critic-scores.ts`. Both use `scripts/lib/compute-critic-score.js`
   (CLAUDE.md section 3).
3. A test that copies the logic it tests instead of `require()`-ing the real function from
   `scripts/lib/` (CLAUDE.md section 15).
4. New code that reads a date, outlet or show title out of a URL string (CLAUDE.md section 3).

## Do not report
These are already blocked by CI, so reporting them is noise:
- Tailwind slate/zinc classes, `border-gray-*`, and `bg-gray-700` or darker (`scripts/lint-design-tokens.js`).
- New direct Resend API calls (`scripts/lint-resend-calls.js`).
- TypeScript or ESLint errors.
- Edits to generated `.agents/skills/` mirrors (edit `.claude/commands/` instead).

## Sources
- CLAUDE.md
- src/components/show-cards/index.ts
- src/lib/engine.ts
- scripts/lib/canonical-critic-scores.ts
- scripts/lib/compute-critic-score.js
- scripts/lint-design-tokens.js
- scripts/lint-resend-calls.js
