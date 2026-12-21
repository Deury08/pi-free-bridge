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
import { join } from "node:path";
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
