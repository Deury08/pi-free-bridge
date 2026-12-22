#!/usr/bin/env bash
# Container entry for the opencode adapter: install the adapter tarball as an
# opencode plugin in a fresh HOME, seed the broken 0.8.0 slot, then assert
# activation, slot closure, /health version, the model catalog and a real
# opencode prompt through the relay.
set -euo pipefail
export HOME=$(mktemp -d /tmp/oc-home-XXXXXX)
export PI_FREE_BRIDGE_RELAY_PORT=8897
export RELAY_WARP_MODE=off
VERSION=$(tar -xOf /tmp/oc.tgz package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).version')
echo "==> adapter v${VERSION}"

plugin_dir="$HOME/.config/opencode/plugins/pi-free-bridge"
mkdir -p "$plugin_dir"
cat > "$plugin_dir/package.json" <<'EOF'
{
  "name": "pi-free-bridge-plugin",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "main": "index.js",
  "dependencies": {
    "opencode-free-bridge": "file:/tmp/oc.tgz"
  }
}
EOF
echo 'export { default } from "opencode-free-bridge";' > "$plugin_dir/index.js"
(cd "$plugin_dir" && npm install --no-audit --no-fund >/dev/null 2>&1)

echo "==> seed broken 0.8.0 slot"
mkdir -p "$HOME/.free-bridge/relays"
cp "$plugin_dir/node_modules/opencode-free-bridge/relay.mjs" "$HOME/.free-bridge/relays/relay-0.8.0.mjs"
printf '{"relayScript":"relays/relay-0.8.0.mjs"}\n' > "$HOME/.free-bridge/config.json"

echo "==> opencode models (fresh plugin + broken slot)"
models_out=$(timeout 120 opencode models 2>&1) || { echo "$models_out" | tail -30; echo "FAIL: opencode models exited non-zero"; exit 1; }
models=$(printf '%s\n' "$models_out" | grep -c 'pi-free-bridge/' || true)
echo "models: ${models}"
test "${models}" -ge 1 || { printf '%s\n' "$models_out" | tail -30; echo "FAIL: opencode models did not list pi-free-bridge"; exit 1; }

echo "==> slot closure + /health"
for i in $(seq 1 40); do curl -sf "http://127.0.0.1:8897/health" -o /tmp/oc-health.json && break; sleep 0.5; done
test -s /tmp/oc-health.json || { echo "FAIL: relay /health never answered on 8897"; exit 1; }
node -e '
const fs = require("fs"), path = require("path");
const version = process.argv[1], home = process.env.HOME;
const health = JSON.parse(fs.readFileSync("/tmp/oc-health.json", "utf8"));
if (health.version !== version) { console.error("FAIL: /health version", health.version, "!= package", version); process.exit(1); }
const slot = path.join(home, ".free-bridge", "relays", `relay-${version}`);
for (const f of ["relay.mjs", "package.json", path.join("core", "relay.mjs")]) {
  if (!fs.existsSync(path.join(slot, f))) { console.error("FAIL: slot missing", f); process.exit(1); }
}
const ptr = JSON.parse(fs.readFileSync(path.join(home, ".free-bridge", "config.json"), "utf8"));
const expected = path.join("relays", `relay-${version}`, "relay.mjs");
if (ptr.relayScript !== expected) { console.error("FAIL: pointer", ptr.relayScript, "!=", expected); process.exit(1); }
console.log(`PASS activation v${version} slot=${expected}`);
' "$VERSION"

echo "==> opencode live prompt (v${VERSION})"
answer=$(timeout 150 opencode run --model pi-free-bridge/deepseek-v4.1-flash-free "Responde unicamente con la palabra: hola" 2>&1 | tail -3)
echo "answer: ${answer}"
case "$answer" in *hola*) ;; *) echo "FAIL: expected 'hola'"; exit 1 ;; esac

echo "PASS container opencode e2e v${VERSION}"
