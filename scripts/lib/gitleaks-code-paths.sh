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
# Usage: bash scripts/lib/gitleaks-code-paths.sh [--sarif | --json-dir DIR]
#   --sarif         write gitleaks-tree-<dir>.sarif per directory (gitleaks.yml uploads them)
#   --json-dir DIR  write DIR/<dir>.json per directory (land-gauntlet.sh keys each finding from them)
# Exit: 0 clean, 1 a leak found (or gitleaks failed), 2 gitleaks not installed.
set -uo pipefail

SARIF=0; JSON_DIR=""
case "${1:-}" in
  --sarif) SARIF=1 ;;
  --json-dir) JSON_DIR="${2:?--json-dir needs a directory}" ;;
esac

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "::warning::gitleaks is not installed; secret scan of code paths skipped"
  exit 2
fi

rc=0
for d in scripts src .github; do
  [ -d "$d" ] || continue
  # Log groups only in the standalone workflow: Actions groups do not nest, and the gauntlet
  # already wraps lint-workflows in one.
  [ "$SARIF" = 1 ] && echo "::group::working tree — $d"
  # --source=DIR (not "--source DIR"): build-script-dependencies.js reads `source "$x"` as a dynamic shell source.
  args=(detect --no-git --source="$d" --config .gitleaks.toml --no-banner --redact --exit-code 1)
  if [ "$SARIF" = 1 ]; then
    args+=(--report-format sarif --report-path "gitleaks-tree-$(basename "$d").sarif")
  elif [ -n "$JSON_DIR" ]; then
    args+=(--report-format json --report-path "$JSON_DIR/$(basename "$d").json")
  fi
  # set-u-safe: args always holds detect plus its flags, never empty
  gitleaks "${args[@]}" || rc=1
  [ "$SARIF" = 1 ] && echo "::endgroup::"
done
if [ "$rc" -ne 0 ]; then
  echo "::error::gitleaks found a possible secret in scripts/, src/ or .github/. A fake token in a test: build it at runtime (e.g. ['ghp', 'X'].join('_')) instead of allowlisting the path."
fi
exit $rc
