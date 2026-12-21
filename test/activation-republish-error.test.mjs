// Review finding 2 (row 7 review), error handling: the try/catch around the
// empty-catalog retry also wraps `target.registerProvider`, so a failure in
// registration is swallowed and the activation looks successful while the
// provider was never published.
//
// Only the catalog READ is allowed to fail silently. Registration errors must
// propagate.
//
// Run: node --test test/activation-republish-error.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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

function makeRegistry(record, { throwOnProvider = false } = {}) {
	const callable = () => undefined;
	const stub = new Proxy(callable, {
		get(_t, prop) {
			if (prop === "registerProvider") {
				return () => {
					if (throwOnProvider) throw new Error("registerProvider exploded");
					record.providers.push(PROVIDER);
				};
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

const PROVIDER = "oc-sdk-zen";

const home = mkdtempSync(join(tmpdir(), "pfb-republish-error-"));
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
		if (catalogCalls === 1) return Response.json({ ok: true, skipped: 0, models: [] });
		return Response.json({ ok: true, skipped: 0, models: CATALOG });
	}
	if (url.startsWith("https://api.github.com/")) return Response.json({ tag_name: "v0.7.5" });
	throw new Error(`the republish error test stubs fetch: no route for ${url}`);
};

test("a registerProvider failure during the empty-catalog retry is not swallowed", async (t) => {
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

	const second = { providers: [], commands: [] };
	await assert.rejects(
		activate(makeRegistry(second, { throwOnProvider: true })),
		/registerProvider exploded/,
		"a registration failure must surface instead of looking like a quiet empty catalog",
	);
});
