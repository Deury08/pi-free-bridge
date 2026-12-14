// S9 (T6): CPAMC has no menu yet — "un contenedor no tiene menú" — and it must
// not grow its own notion of the WARP exit mode in the meantime.
//
// The value lives in the shared bridge configuration (`warpExitMode`) and the
// shared menu model is the seam a future CPAMC menu will read, exactly as this
// package already imports `core/control.mjs` instead of owning a second copy of
// the relay's state. These assertions pin that seam from where CPAMC sits, so
// when the menu arrives it reads the value the relay reads and writes through
// the one config writer.
//
// `core/menu.mjs` imports `core/relay.mjs`, whose paths are built from the home
// resolved at load, so HOME is isolated before the import. Nothing here touches
// the real `~/.free-bridge`.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "pfb-cpamc-exit-mode-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

const { menuAction, menuChoice, runMenuAction } = await import("../../../core/menu.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

test("a future CPAMC menu reads the exit mode from the shared model", async () => {
	const action = menuAction("set-warp-exit-mode");
	assert.ok(action, "the action a CPAMC menu will render exists in core/menu.mjs");
	assert.equal(action.field, "warpExitMode", "the one key, the one shared file");
	assert.deepEqual(
		action.choices.map((choice) => choice.value),
		["default", "fifo", "parallel"],
	);

	const current = await menuChoice("set-warp-exit-mode", {
		deps: { config: { read: async () => ({ warpExitMode: "fifo" }) } },
	});
	assert.equal(current.value, "fifo", "the current value is read from the configuration, not from CPAMC");
});

test("a future CPAMC menu writes through the one config writer, under the one key", async () => {
	const patches = [];
	const result = await runMenuAction("set-warp-exit-mode", {
		value: "parallel",
		deps: { config: { write: async (patch) => (patches.push(patch), true) } },
	});
	assert.equal(result.ok, true);
	assert.deepEqual(patches, [{ warpExitMode: "parallel" }]);
});

test("CPAMC keeps no copy of the exit modes of its own", () => {
	const dir = new URL("../src/", import.meta.url);
	const sources = readdirSync(dir)
		.filter((name) => name.endsWith(".mjs"))
		.map((name) => readFileSync(new URL(name, dir), "utf8"))
		.join("\n");
	assert.ok(!/warpExitMode/.test(sources), "no second store of the exit mode in this package");
	assert.ok(!/\bfifo\b/.test(sources), "and no second list of its values");
});
