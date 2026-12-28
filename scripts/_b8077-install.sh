#!/usr/bin/env bash
# One-off for BRO-8077, never landed. TARGET/REF overrides are for a dry run.
set -euo pipefail
export TARGET=${TARGET:-$HOME/.claude} REF=${REF:-origin/main}
H="pre-push-review-gate session-start verify-edits worktree-enforce infra-plan-review-gate infra-post-write-audit"
git cat-file -e "$REF:scripts/sync-stale-hooks.js" || { echo "not on $REF yet"; exit 1; }
files=(hooks/GATES.md); for h in $H; do files+=("hooks/$h.sh"); done
# afdb5076 is the ~/.claude commit the merge was made from.
git -C "$TARGET" diff --quiet afdb5076 -- "${files[@]}" || { echo "a Mac master changed since the merge; re-merge first"; exit 1; }
node - $H <<'J'
const fs = require('fs'), { execFileSync } = require('child_process'), { stripSelfSkip } = require(process.cwd() + '/scripts/lib/cloud-parity.js');
const { TARGET, REF } = process.env;
const next = process.argv.slice(2).map((h) => [`${TARGET}/hooks/${h}.sh`, stripSelfSkip(execFileSync('git', ['show', `${REF}:.claude/hooks/${h}.sh`], { encoding: 'utf8', maxBuffer: 1 << 26 }))]);
const g = `${TARGET}/hooks/GATES.md`, old = fs.readFileSync(g, 'utf8'), a = 'each names its command. Bypass: `NO-VERIFY: <reason>`.';
if (old.split(a).length !== 2) throw new Error('GATES.md line not found once');
next.push([g, old.replace(a, a + ' Same text as the cloud copy (BRO-8077), where the closing gates also run; their cloud-only bypasses include `NO-OWNER-STEPS: <reason>`.')]);
for (const [p, text] of next) { const t = `${p}.b8077`; fs.writeFileSync(t, text, { mode: fs.statSync(p).mode }); fs.renameSync(t, p); console.log('installed', p); }
J
for h in $H; do /bin/bash -n "$TARGET/hooks/$h.sh"; done
git -C "$TARGET" commit -q -m "hooks: BRO-8077 one text with the Broadwayscore copies" -- "${files[@]}"
git -C "$TARGET" show --stat --oneline HEAD
