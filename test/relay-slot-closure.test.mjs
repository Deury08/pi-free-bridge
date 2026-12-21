// 0.8.0 release defect: the versioned slot copy `relays/relay-0.8.0.mjs` was
// picked by `relayScriptPath`, but relay.mjs imports `./core/relay.mjs` and
// Bun resolves that relative to the script file. The slot held a single file
// with no `core/` beside it, so bun exited with code 1 before listening and the
// extension never brought a relay up.
//
// The slot candidate is now usable only when its runtime closure sits beside
// it; otherwise the packaged copy (which carries its own `core/`) is the floor.
//
// Run: node --test test/relay-slot-closure.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { relayScriptPath } from "../core/relay.mjs";

const PACKAGED = "/pkg/relay.mjs";

function scratch() {
	const dir = mkdtempSync(join(tmpdir(), "pfb-slot-closure-"));
	return dir;
}

test("a slot copy whose relative import target is missing is not chosen", (t) => {
	const dir = scratch();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "relays"), { recursive: true });
	const slot = join(dir, "relays", "relay-0.8.0.mjs");
	writeFileSync(slot, 'import { x } from "./core/relay.mjs";\n');

	const chosen = relayScriptPath({ stateDir: dir, shared: slot, packaged: PACKAGED });
	assert.equal(
		chosen,
		PACKAGED,
		"a slot script that imports ./core/relay.mjs without core/ next to it exits before listening; fall back to the packaged copy",
	);
});

test("a slot copy whose runtime closure is present is chosen", (t) => {
	const dir = scratch();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "relays", "core"), { recursive: true });
	const slot = join(dir, "relays", "relay-0.8.0.mjs");
	writeFileSync(slot, 'import { x } from "./core/relay.mjs";\n');
	writeFileSync(join(dir, "relays", "core", "relay.mjs"), "export const x = 1;\n");

	assert.equal(relayScriptPath({ stateDir: dir, shared: slot, packaged: PACKAGED }), slot);
});

test("a legacy slot copy with no relative imports keeps winning", (t) => {
	const dir = scratch();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "relays"), { recursive: true });
	const slot = join(dir, "relays", "relay.mjs");
	writeFileSync(slot, "// a self-contained 0.7.x copy\n");

	assert.equal(
		relayScriptPath({ stateDir: dir, shared: slot, packaged: PACKAGED }),
		slot,
		"a self-contained copy needs nothing beside it and stays selected",
	);
});

// ---- part 1: materializeRelayScript writes the runtime closure ----
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { materializeRelayScript } from "../core/relay-install.mjs";

test("materializeRelayScript places core/ beside the versioned script", async (t) => {
	const root = scratch();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const pkg = join(root, "pkg");
	mkdirSync(join(pkg, "core"), { recursive: true });
	writeFileSync(join(pkg, "relay.mjs"), 'import "./core/relay.mjs";\nexport const RELAY_VERSION = "9.0.0";\n');
	writeFileSync(join(pkg, "core", "relay.mjs"), "export const x = 1;\n");
	writeFileSync(join(pkg, "core", "state.mjs"), "export const y = 2;\n");
	const stateDir = join(root, "state");
	const pointerPath = join(root, "pointer", "config.json");
	mkdirSync(join(root, "pointer"), { recursive: true });
	writeFileSync(pointerPath, JSON.stringify({ version: 1, stateDir }));

	const result = await materializeRelayScript({ source: join(pkg, "relay.mjs"), pointerPath });
	const target = join(stateDir, "relays", "relay-9.0.0");
	assert.equal(result.status, "copied");
	assert.ok(existsSync(join(target, "relay.mjs")));
	assert.ok(existsSync(join(target, "core", "relay.mjs")), "the closure relay.mjs imports must exist beside it");
	assert.ok(existsSync(join(target, "core", "state.mjs")));
	assert.equal(JSON.parse(readFileSync(join(target, "package.json"), "utf8")).version, "9.0.0", "relay.mjs reads its version from the package.json beside it");
	assert.equal(JSON.parse(readFileSync(pointerPath, "utf8")).relayScript, join("relays", "relay-9.0.0", "relay.mjs"));
});

test("the materialized copy actually starts under bun", async (t) => {
	if (spawnSync("bun", ["--version"]).status !== 0) return t.skip("bun not available");
	const root = scratch();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(dirname(new URL(import.meta.url).pathname), "..");
	const pkg = join(root, "pkg");
	mkdirSync(join(pkg, "core"), { recursive: true });
	for (const [from, to] of [["relay.mjs", "relay.mjs"], ["core/relay.mjs", "core/relay.mjs"], ["core/state.mjs", "core/state.mjs"]]) {
		writeFileSync(join(pkg, to), readFileSync(join(repo, from)));
	}
	const pointerDir = join(root, "pointer");
	mkdirSync(pointerDir, { recursive: true });
	const pointerPath = join(pointerDir, "config.json");
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "9.0.1" }));
	writeFileSync(pointerPath, JSON.stringify({ version: 1, stateDir: join(root, "state") }));
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });

	const result = await materializeRelayScript({ source: join(pkg, "relay.mjs"), pointerPath });
	assert.ok(["copied", "replaced"].includes(result.status), JSON.stringify(result));

	const port = 18900 + Math.floor(Math.random() * 500);
	const child = spawnSync("bun", [result.path], {
		timeout: 8000,
		encoding: "utf8",
		env: { ...process.env, HOME: home, USERPROFILE: home, PI_FREE_BRIDGE_RELAY_PORT: String(port), RELAY_WARP_MODE: "off" },
	});
	// the relay keeps running; timeout kills it. What matters is what it printed.
	const out = `${child.stdout ?? ""}${child.stderr ?? ""}`;
	assert.match(out, new RegExp(`pi-free-bridge relay listening on http://127\\.0\\.0\\.1:${port}/v1`), out);
});
