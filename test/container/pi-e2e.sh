#!/usr/bin/env bash
# Runs the clean-machine container end-to-end against the current checkout:
# npm pack -> docker build -> docker run. Exit 0 only if activation, slot
# closure and a live Pi prompt all pass.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd "$root" && npm pack --pack-destination "$work" >/dev/null)
cp "$here/Dockerfile.pi" "$here/pi-e2e.mjs" "$here/pi-e2e-run.sh" "$work/"
docker build -q -f "$work/Dockerfile.pi" -t pi-free-bridge-e2e "$work" >/dev/null
docker run --rm pi-free-bridge-e2e
