#!/usr/bin/env bash
# gitleaks-code-paths.sh — the one secret scan of the code paths (scripts, src, .github),
# shared by gitleaks.yml (after every main push) and land-gauntlet.sh (before a landing).
#
# Why shared (BRO-8913, 2026-12-14): a fake token in scripts/weekly-review-sheet.test.mjs
# ('ghp_SECRET123', BRO-9222) landed through the gauntlet and turned Secret Scan red on every
# main push from 2026-12-12 to 12-14 (19 of 19 runs on the night of 12-13). The local pre-commit
# hook runs gitleaks, but cloud and headless commits do not have it, and the gauntlet did not scan,
# so the only check ran after the code was already on main. Same command in both places, so a
# landing is refused for exactly what the post-push scan would flag.
#
# Usage: bash scripts/lib/gitleaks-code-paths.sh [--sarif]
#   --sarif  also write gitleaks-tree-<dir>.sarif per directory (gitleaks.yml uploads them)
# Exit: 0 clean, 1 a leak found (or gitleaks failed), 2 gitleaks not installed.
set -uo pipefail

SARIF=0
[ "${1:-}" = "--sarif" ] && SARIF=1

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "::warning::gitleaks is not installed; secret scan of code paths skipped"
  exit 2
fi

rc=0
for d in scripts src .github; do
  [ -d "$d" ] || continue
  echo "::group::working tree — $d"
  args=(detect --no-git --source "$d" --config .gitleaks.toml --no-banner --redact --exit-code 1)
  if [ "$SARIF" = 1 ]; then
    args+=(--report-format sarif --report-path "gitleaks-tree-$(basename "$d").sarif")
  fi
  gitleaks "${args[@]}" || rc=1
  echo "::endgroup::"
done
if [ "$rc" -ne 0 ]; then
  echo "::error::gitleaks found a possible secret in scripts/, src/ or .github/. A fake token in a test: build it at runtime (e.g. ['ghp', 'X'].join('_')) instead of allowlisting the path."
fi
exit $rc
