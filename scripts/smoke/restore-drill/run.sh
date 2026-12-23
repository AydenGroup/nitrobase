#!/bin/sh
# Run the restore drill smoke (see vitest.config.ts) inside a throwaway
# Linux runner container: the panel's host commands (GNU stat, ip, docker)
# run there as on a server, against this machine's Docker through its
# socket, with Node running vitest (as in the panel image: Bun is not
# Node). The repository is mounted read-only; dependencies go into a
# <prefix>-node-modules volume; the smoke folder /private/tmp/<prefix> is
# mounted at the same path, so bind mounts the panel writes resolve to the
# same files for the Docker daemon.
#
#   scripts/smoke/restore-drill/run.sh            # run, then remove everything
#   KEEP=1 scripts/smoke/restore-drill/run.sh     # keep it all for inspection
#   scripts/smoke/restore-drill/run.sh backup-copies   # one smoke file only
#
# Creates and removes only <prefix>-* resources (SMOKE_PREFIX, default
# drill-smoke) and the apps the smoke deploys. Pulled images are kept.
set -eu

prefix="${SMOKE_PREFIX:-drill-smoke}"
keep="${KEEP:-}"
repo="$(cd "$(dirname "$0")/../../.." && pwd)"
root="/private/tmp/$prefix"

cleanup() {
	if [ -z "$keep" ]; then
		docker rm -f "$prefix-runner" >/dev/null 2>&1 || true
		docker network rm "$prefix-net" >/dev/null 2>&1 || true
		docker volume rm "$prefix-node-modules" >/dev/null 2>&1 || true
		docker image rm "$prefix-runner:1" >/dev/null 2>&1 || true
		rm -rf "$root"
	fi
}
trap cleanup EXIT

mkdir -p "$root"
printf '%s\n' \
	'FROM oven/bun:1.3.2-alpine' \
	'RUN apk add --no-cache docker-cli docker-cli-compose coreutils findutils iproute2 util-linux bash nodejs' |
	docker build -q -t "$prefix-runner:1" - >/dev/null
docker network inspect "$prefix-net" >/dev/null 2>&1 ||
	docker network create --driver bridge "$prefix-net" >/dev/null
docker volume create "$prefix-node-modules" >/dev/null
docker rm -f "$prefix-runner" >/dev/null 2>&1 || true

docker run --rm --name "$prefix-runner" \
	--network "$prefix-net" \
	-v /var/run/docker.sock:/var/run/docker.sock \
	-v "$repo:$repo:ro" \
	-v "$prefix-node-modules:$repo/node_modules" \
	-v "$root:$root" \
	-w "$repo" \
	-e SMOKE_PREFIX="$prefix" \
	-e KEEP="$keep" \
	-e ENGINES="${ENGINES:-}" \
	"$prefix-runner:1" \
	sh -c 'bun install --frozen-lockfile >/dev/null && node node_modules/vitest/vitest.mjs run --config scripts/smoke/restore-drill/vitest.config.ts "$@"' sh "$@"
