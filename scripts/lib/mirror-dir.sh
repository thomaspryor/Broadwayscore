# shellcheck shell=bash
# mirror_dir <src dir> <dest dir> <min files> [label] [count pattern, default *]
#
# Make <dest> an exact mirror of <src>: files absent from <src> are removed from
# <dest> (BRO-9363). Used by setup-local-data.sh for data/review-texts and
# data/aggregator-archive; a plain `cp -a src/. dest/` overlay kept every file
# deleted upstream, and those stale rows failed audits
# (audit-cross-outlet-attributions.js: 3 the-lion-king-1997/jasonraize--*.json
# rows the private repo no longer had).
#
# Guarded: <dest> is untouched unless <src> exists and holds at least <min files>
# files matching [count pattern] (e.g. '*.json'), so a failed or empty clone can
# never empty the target.
#  - plain directory (or missing): copy to a sibling, then swap it in.
#  - symlink: copy in place, then delete files absent from <src> (the link and
#    its target directory stay where they are).
# Returns 1 (with a FATAL line on stderr) on any failure.
mirror_dir() {
  local src="$1" dest="$2" min="$3" label="${4:-$(basename "$2")}" pattern="${5:-*}" n rel
  if [ ! -d "$src" ]; then
    echo "FATAL: $label clone dir $src is missing — $dest left untouched." >&2
    return 1
  fi
  n=$(find "$src" -type f -name "$pattern" | wc -l | tr -d ' ')
  if [ "$n" -lt "$min" ]; then
    echo "FATAL: $label clone has only $n files matching $pattern (need $min) — $dest left untouched." >&2
    return 1
  fi
  if [ -L "$dest" ]; then
    if ! cp -a "$src/." "$dest/"; then
      echo "FATAL: cp of $label failed — refusing to report a count from stale contents." >&2
      return 1
    fi
    # Prune files the source no longer has, then the directories they leave empty.
    while IFS= read -r -d '' rel; do
      rel="${rel#./}"
      [ -e "$src/$rel" ] || [ -L "$src/$rel" ] || rm -f "$dest/$rel"
    done < <(cd "$dest/" && find . \( -type f -o -type l \) -print0)
    find "$dest/" -mindepth 1 -type d -empty -delete 2>/dev/null
    return 0
  fi
  local new old
  new="$(dirname "$dest")/.$(basename "$dest").new.$$"
  old="$(dirname "$dest")/.$(basename "$dest").old.$$"
  rm -rf "$new"
  if ! cp -a "$src" "$new"; then
    rm -rf "$new"
    echo "FATAL: cp of $label failed — old copy left in place." >&2
    return 1
  fi
  if [ -e "$dest" ] && ! mv "$dest" "$old"; then
    rm -rf "$new"
    echo "FATAL: could not move the old $label aside — old copy left in place." >&2
    return 1
  fi
  if ! mv "$new" "$dest"; then
    [ -e "$old" ] && mv "$old" "$dest"
    echo "FATAL: could not swap in the fresh $label — old copy restored." >&2
    return 1
  fi
  rm -rf "$old"
  return 0
}
