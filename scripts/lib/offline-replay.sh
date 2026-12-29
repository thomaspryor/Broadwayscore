#!/usr/bin/env bash
# The runner owns this directory. Never mount it wholesale: only the engine
# and the purpose-built, read-only subset may enter PostgreSQL.
set -euo pipefail
ulimit -c 0
dir="${RUNNER_TEMP:?}/drill"
base=debian@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
# Persist a unique label before docker starts. An interrupted launch may
# leave a container before the client could write a container ID file.
label=scorecard.compatibility.rehearsal
# Keep only the non-sensitive random tag outside drill, so a failed cleanup
# can be retried even after all decrypted data has been removed.
tagfile="$RUNNER_TEMP/offline-replay.label"
clean() {
  [[ -e "$tagfile" ]] || return 0
  local tag id found
  tag=$(cat "$tagfile") || return 1
  [[ "$tag" =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] || return 1
  local -a query=(docker ps -a --no-trunc --filter "label=$label=$tag" --format '{{.ID}}')
  [[ "${query[0]:-}" == docker ]] || return 1
  id=$(timeout -k 5s 20s ${query[@]+"${query[@]}"}) || return 1
  if [[ -n "$id" ]]; then
    [[ "$id" =~ ^[a-f0-9]{64}$ ]] || return 1
    timeout -k 5s 20s docker rm -f "$id" >/dev/null || return 1
    found=$(timeout -k 5s 20s ${query[@]+"${query[@]}"}) || return 1
    [[ -z "$found" ]] || return 1
  fi
  rm -f "$tagfile"
}
if [[ "$1" == clean ]]; then clean; exit; fi
[[ "$1" == run || "$1" == prepare ]]
[[ "$(id -u)" != 0 && ! -e "$tagfile" ]]
umask 077
tag=$(cat /proc/sys/kernel/random/uuid)
( set -C; echo "$tag" >"$tagfile" )
trap 'clean || exit 1' EXIT
node_bin=$(realpath "$(command -v node)")
engine=("$base" /node --max-old-space-size=1536 --permission --allow-fs-read=/engine --allow-fs-read=/input)
args=(--rm --pull=never --log-driver=none --read-only --network=none --cap-drop=ALL
  --security-opt=no-new-privileges --user "$(id -u):$(id -g)" --workdir /engine
  --cpus=2 --pids-limit=64 --memory=3g --memory-swap=3g --ulimit core=0:0
  --label "$label=$tag" --volume "$node_bin:/node:ro"
  --volume "$dir/engine:/engine:ro")
# Never start with a missing security or engine argument list.
[[ "${args[0]:-}" == --rm && "${engine[0]:-}" == "$base" ]]
if [[ "$1" == prepare ]]; then
  timeout 120 docker image inspect "$base" >/dev/null 2>&1 || timeout 120 docker pull "$base" >/dev/null
  timeout -k 5s 90s docker run ${args[@]+"${args[@]}"} ${engine[@]+"${engine[@]}"} -e '
    const { PGlite } = require("@electric-sql/pglite");
    const { pgcrypto } = require("@electric-sql/pglite/contrib/pgcrypto");
    const { uuid_ossp } = require("@electric-sql/pglite/contrib/uuid_ossp");
    const db = new PGlite({ extensions: { pgcrypto, "uuid-ossp": uuid_ossp } });
    db.exec("create extension pgcrypto; create extension \"uuid-ossp\";")
      .then(() => db.close()).catch(() => { process.exitCode = 1; });
  ' >/dev/null 2>&1
else
  umask 077
  timeout -k 10s 900s docker run ${args[@]+"${args[@]}"} --volume "$dir/replay:/input:ro" \
    ${engine[@]+"${engine[@]}"} offline-restore-db.js >"$dir/result" 2>/dev/null
fi
