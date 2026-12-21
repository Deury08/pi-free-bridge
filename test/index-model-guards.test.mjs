// Review finding 1 (row 7 review): buildPiModels trusts every element of
// `meta.modalities.input` to be a string and calls `x.startsWith("image/")`.
// A non-string element (null, number, object) throws TypeError inside
// buildPiModels and aborts provider registration for the whole bridge, so one
// malformed modality entry leaves the picker empty.
//
// The relay passes `entry.input` through verbatim (`core/relay.mjs:903`):
// `modalities: { input: entry.input ?? ["text"] }`. Nothing upstream guarantees
// the strings are clean, so the guard belongs here.
//
// Run: node --test test/index-model-guards.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const MODEL = {
	id: "dirty-input-free",
	name: "Dirty Input",
	family: "dirty-input-free",
	reasoning: false,
	limit: { context: 200000, output: 32000 },
	// One dirty entry of each kind; the valid ones must still survive.
	input: ["text", null, 42, { x: 1 }, "image/png"],
};

function makeRegistry(record) {
	const callable = () => undefined;
	const stub = new Proxy(callable, {
		get(_t, prop) {
			if (prop === "registerProvider") {
				return (name, config) => {
					record.providers.push(name);
					record.configs.push(config);
				};
			}
			if (prop === "registerCommand") {
				return (name) => record.commands.push(name);
			}
			if (prop === "then") return undefined;
			return stub;
		},
		apply() {
			return undefined;
		},
	});
	return stub;
}

const home = mkdtempSync(join(tmpdir(), "pfb-model-guard-"));
const originalHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_FREE_BRIDGE_DRY_RUN = "1";
process.env.PI_FREE_BRIDGE_SELF_REPAIR = "0";
delete process.env.PI_FREE_BRIDGE_SKIP_CATALOG;

const realFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
	const url = String(typeof input === "string" ? input : (input?.url ?? input));
	if (url.endsWith("/models")) {
		return Response.json({ ok: true, skipped: 0, models: [MODEL] });
	}
	if (url.startsWith("https://api.github.com/")) return Response.json({ tag_name: "v0.7.5" });
	throw new Error(`the model guard test stubs fetch: no route for ${url}`);
};

test("a non-string element in the declared modalities does not abort provider registration", async (t) => {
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

	const record = { providers: [], configs: [], commands: [] };
	const { default: activate } = await import(new URL("../index.ts", import.meta.url).href);
	await activate(makeRegistry(record));

	assert.equal(record.providers.length, 1, "a dirty modality entry must not abort provider registration");
	const model = record.configs[0]?.models?.find((m) => m.id === MODEL.id);
	assert.ok(model, "the model is still published");
	assert.deepEqual(
		[...(model.input ?? [])].sort(),
		["image", "text"],
		"the valid string entries survive; the non-string ones are dropped instead of throwing",
	);
});
