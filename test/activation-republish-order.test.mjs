// Review finding 2 (row 7 review), ordering: the empty-catalog retry calls
// `await fetchRelayCatalog()` BEFORE the command-registration loop, so an
// activation with an empty cached catalog now depends on a live network call
// before its commands exist. Baseline `republishRegistration` registered
// commands synchronously.
//
// Run: node --test test/activation-republish-order.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function makeRegistry(record) {
	const callable = () => undefined;
	const stub = new Proxy(callable, {
		get(_t, prop) {
			if (prop === "registerProvider") {
				return (name, config) => record.providers.push({ name, config });
			}
			if (prop === "registerCommand") return (name) => record.commands.push(name);
			if (prop === "then") return undefined;
			return stub;
		},
		apply() {
			return undefined;
		},
	});
	return stub;
}

const home = mkdtempSync(join(tmpdir(), "pfb-republish-order-"));
const originalHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_FREE_BRIDGE_DRY_RUN = "1";
process.env.PI_FREE_BRIDGE_SELF_REPAIR = "0";

const realFetch = globalThis.fetch;
let catalogCalls = 0;
globalThis.fetch = (input) => {
	const url = String(typeof input === "string" ? input : (input?.url ?? input));
	if (url.endsWith("/models")) {
		catalogCalls += 1;
		if (catalogCalls === 1) return Promise.resolve(Response.json({ ok: true, skipped: 0, models: [] }));
		// The retry read hangs: a relay that never answers. With the bug, the
		// commands of the second activation never appear.
		return new Promise(() => {});
	}
	if (url.startsWith("https://api.github.com/")) return Promise.resolve(Response.json({ tag_name: "v0.7.5" }));
	return Promise.reject(new Error(`the republish order test stubs fetch: no route for ${url}`));
};

test("an empty cached catalog does not hold command registration behind the retry read", async (t) => {
	t.after(() => {
		globalThis.fetch = realFetch;
		delete globalThis[Symbol.for("pi-free-bridge:registered")];
		delete globalThis[Symbol.for("pi-free-bridge:activation")];
		if (originalHome.HOME === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome.HOME;
		if (originalHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = originalHome.USERPROFILE;
		rmSync(home, { recursive: true, force: true });
	});

	delete globalThis[Symbol.for("pi-free-bridge:registered")];
	delete globalThis[Symbol.for("pi-free-bridge:activation")];

	const { default: activate } = await import(new URL("../index.ts", import.meta.url).href);

	const first = { providers: [], commands: [] };
	await activate(makeRegistry(first));
	assert.equal(catalogCalls, 1, "the first activation reads the catalog once");

	const second = { providers: [], commands: [] };
	// Do not await: with the bug this promise never settles, because the retry
	// read hangs and the commands sit behind it.
	void activate(makeRegistry(second));
	await new Promise((r) => setTimeout(r, 100));

	assert.deepEqual(
		second.commands,
		first.commands,
		"the second activation registers its commands without waiting for a network retry",
	);
});
