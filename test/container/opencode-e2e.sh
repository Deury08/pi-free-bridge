#!/usr/bin/env bash
# Runs the clean-machine container end-to-end for the opencode adapter against
# the current checkout: npm pack (prepack vendors core/ + relay.mjs) ->
# docker build -> docker run. Exit 0 only if activation, slot closure, /health
# version, the catalog and a live opencode prompt all pass.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd "$root/packages/opencode" && npm pack --pack-destination "$work" >/dev/null)
cp "$here/Dockerfile.opencode" "$here/opencode-e2e-run.sh" "$work/"
docker build -q -f "$work/Dockerfile.opencode" -t pi-free-bridge-e2e-opencode "$work" >/dev/null
docker run --rm pi-free-bridge-e2e-opencode
