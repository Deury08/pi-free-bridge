// Which home does the bridge believe in?
//
// `os.homedir()` is not the same answer under every runtime: Bun 1.4.4 ignores an
// explicitly set HOME and returns the real one, while node honours it. A test that
// isolates HOME therefore isolates nothing under `bun test`, and the state layout
// it computes can point at the real `~/.free-bridge` — which is the one directory
// a test must never write to.
//
// An explicitly set HOME is a decision, and a program should not overrule it. These
// tests pin that the environment wins even when the platform fallback disagrees,
// which is exactly the Bun case.

import assert from "node:assert/strict";
import test from "node:test";

import { resolveHome } from "../core/state.mjs";

test("S10: an explicit HOME wins over a platform fallback that disagrees", () => {
	// The Bun shape: the runtime insists the home is something else.
	const bunLike = () => "/home/somebody";
	assert.equal(resolveHome({ HOME: "/tmp/scratch-home" }, bunLike), "/tmp/scratch-home");
});

test("S10: an empty or blank HOME is not a home", () => {
	assert.equal(resolveHome({ HOME: "" }, () => "/home/somebody"), "/home/somebody");
	assert.equal(resolveHome({ HOME: "   " }, () => "/home/somebody"), "/home/somebody");
});

test("S10: on Windows the profile variable is the home", () => {
	assert.equal(resolveHome({ USERPROFILE: "C:\\Users\\somebody" }, () => "/home/somebody"), "C:\\Users\\somebody");
	assert.equal(
		resolveHome({ HOME: "/tmp/scratch-home", USERPROFILE: "C:\\Users\\somebody" }, () => "/x"),
		"/tmp/scratch-home",
		"an explicit HOME still wins when both are set",
	);
});

test("S10: with nothing set, the platform answer stands", () => {
	assert.equal(resolveHome({}, () => "/home/somebody"), "/home/somebody");
});

test("the state layout reads the same home the environment names", async () => {
	// The end-to-end consequence: the pointer directory is under that home, not
	// under whatever the runtime insists on. Imported fresh so the module-level
	// constants are computed with this environment.
	const previous = process.env.HOME;
	const scratch = "/tmp/pi-free-bridge-home-check";
	process.env.HOME = scratch;
	try {
		const layout = await import(`../core/state.mjs?home=${encodeURIComponent(scratch)}`);
		assert.equal(layout.POINTER_DIR, `${scratch}/.free-bridge`, "the pointer follows the environment");
		assert.equal(layout.LEGACY_STATE_DIR, `${scratch}/.pi/agent/pi-free-bridge`);
	} finally {
		if (previous === undefined) delete process.env.HOME;
		else process.env.HOME = previous;
	}
});
