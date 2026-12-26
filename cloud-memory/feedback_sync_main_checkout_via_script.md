---
name: feedback_sync_main_checkout_via_script
description: "To get landed code into the shared ~/Broadwayscore main checkout (for detached jobs run from it), use scripts/lib/sync-audit-checkout.sh, never git show > file"
metadata:
  node_type: memory
  type: feedback
  originSessionId: 3cf1e544-96c1-4270-a905-31b8c417bb02
  modified: 2026-12-11T06:38:49.016Z
---

When `git pull --ff-only` in ~/Broadwayscore fails on dirty data/audit/*.jsonl ledgers, run
`SYNC_TAG=<tag> bash scripts/lib/sync-audit-checkout.sh ~/Broadwayscore`: it union-merges the ledgers and fast-forwards.

**Why:** 2026-12-11 I hand-copied 4 landed files (`git show origin/main:f > f`) into the main checkout so a detached sweep would load them. That made non-ledger dirty files, and the 06:30Z gap-recovery nightly refused to run ("dirty AND moved by origin/main"). The script would have handled the ledgers alone.

**How to apply:** before relaunching any detached job from the main checkout, sync with that script, then check `git rev-list --count HEAD..origin/main` is 0. Related: [[feedback_worktree_code_changes.md]]
