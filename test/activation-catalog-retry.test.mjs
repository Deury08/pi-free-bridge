// The symptom the owner reports as "sometimes the models do not load and I have
// to refresh the session".
//
// Activation is one-per-process: a `globalThis` guard skips the expensive setup
// (relay spawn, state resolution, `enabledModels` repair, catalog read) on every
// later activation and re-publishes the registrations from what the first one
// kept. That protection has a hole: when the first catalog read comes back
// empty — a relay that is still starting, a network blip — the state remembers
// "no models" and nothing ever reads again. `republishRegistration` then skips
// the provider on every activation, so the picker stays blank until Pi is
// restarted from scratch. Refreshing the session works because it starts over.
//
// The fix follows the shape opencode uses for this exact class of bug: a setup
// that failed must not leave behind the mark that prevents a retry
// (`packages/core/src/location-services.ts:41-51` evicts a failed build so the
// next borrow redoes it).
//
// Run: node --test test/activation-catalog-retry.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const PROVIDER = "oc-sdk-zen";

const CATALOG = [
	{
		id: "recovered-model-free",
		name: "Recovered Model",
		family: "recovered-model-free",
		reasoning: false,
		limit: { context: 200000, output: 32000 },
		input: ["text"],
	},
];

function makeRegistry(record) {
	const callable = () => undefined;
	const stub = new Proxy(callable, {
		get(_t, prop) {
			if (prop === "registerProvider") {
				return (name, config) => record.push({ name, config });
			}
			if (prop === "registerCommand") return () => undefined;
			if (prop === "then") return undefined;
			return stub;
		},
		apply() {
			return undefined;
		},
	});
	return stub;
}

const home = mkdtempSync(join(tmpdir(), "pfb-retry-"));
const originalHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_FREE_BRIDGE_DRY_RUN = "1";
process.env.PI_FREE_BRIDGE_SELF_REPAIR = "0";

const realFetch = globalThis.fetch;
let catalogCalls = 0;
globalThis.fetch = async (input) => {
	const url = String(typeof input === "string" ? input : (input?.url ?? input));
	if (url.endsWith("/models")) {
		catalogCalls += 1;
		// The first read is the one that arrives while the relay is still warming
		// up: it answers with nothing, which is what poisons the cached state.
		if (catalogCalls === 1) return Response.json({ ok: true, skipped: 0, models: [] });
		return Response.json({ ok: true, skipped: 0, models: CATALOG });
	}
	if (url.startsWith("https://api.github.com/")) return Response.json({ tag_name: "v0.7.5" });
	throw new Error(`the retry test stubs fetch: no route for ${url}`);
};

const indexPath = new URL("../index.ts", import.meta.url).href;

test("a first catalog read that comes back empty is retried on the next activation", async (t) => {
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

	// The guard and the activation state are global; reset so this file controls
	// the first activation no matter what ran before it in the same process.
	delete globalThis[Symbol.for("pi-free-bridge:registered")];
	delete globalThis[Symbol.for("pi-free-bridge:activation")];

	const { default: activate } = await import(indexPath);

	const first = [];
	await activate(makeRegistry(first));
	assert.equal(catalogCalls, 1, "the first activation reads the catalog once");

	const second = [];
	await activate(makeRegistry(second));

	assert.equal(
		second.length,
		1,
		"the second activation must publish a provider once the catalog has models, instead of trusting the empty list it cached",
	);
	assert.equal(
		second[0].config.models.length,
		CATALOG.length,
		"the published payload carries the models the retry finally saw",
	);
	assert.equal(
		second[0].config.models[0]?.id,
		CATALOG[0].id,
		"and it is the same model the catalog named",
	);
});
