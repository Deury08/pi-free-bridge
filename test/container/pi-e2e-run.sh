#!/usr/bin/env bash
# Container entry: runs the activation checks, then a real Pi prompt through the
# relay. A failure in any step fails the job.
set -euo pipefail
export HOME=/root
VERSION=$(node -p 'require("/opt/pfb/package.json").version')

echo "==> activation: fresh HOME"
PFB_PKG=/opt/pfb node /opt/e2e/pi-e2e.mjs

echo "==> activation: broken 0.8.0 slot"
PFB_PKG=/opt/pfb PFB_SEED_BROKEN=1 node /opt/e2e/pi-e2e.mjs

echo "==> Pi live prompt (v${VERSION})"
pi install /opt/pfb >/dev/null
answer=$(timeout 150 pi -p "Responde unicamente con la palabra: hola" \
	--provider oc-sdk-zen --model deepseek-v4.1-flash-free --mode text 2>&1 | tail -1)
echo "answer: ${answer}"
test "${answer}" = "hola" || { echo "FAIL: expected 'hola', got '${answer}'"; exit 1; }

echo "PASS container e2e v${VERSION}"
