// Issue #41 — the models that accept images in opencode reject them in Pi.
//
// The relay passes the upstream modality list through untouched: a model whose
// upstream entry says `input: ["text", "image/jpeg", "image/png"]` arrives here
// with `meta.modalities.input` holding those exact MIME types. Pi, however,
// speaks a two-token vocabulary — "text" and "image" — and `buildPiModels` used
// to filter the declared list with `x === "image"`. No MIME type is the string
// "image", so every vision model collapsed to `["text"]` and Pi refused the
// attachment before the request ever left.
//
// Measured against https://opencode.ai/inference/v1/models on 2026-12-13:
// 91 of 120 models declare an `image/*` input, and `deepseek-v4.1-flash-free`
// declares ["text", "image/jpeg", "image/png", "image/gif", "image/webp"].
//
// Run: node --test test/model-modalities.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const PROVIDER = "oc-sdk-zen";

/** A catalog as the relay really emits it: `input` carries the upstream MIME
 *  types verbatim, and `core/relay.mjs` nests it into `meta.modalities.input`. */
const VISION_MODEL = {
	id: "vision-model-free",
	name: "Vision Model",
	family: "vision-model-free",
	reasoning: false,
	limit: { context: 200000, output: 32000 },
	input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp"],
};

/** A model that genuinely takes text only must not be upgraded: over-claiming
 *  vision would send an image to a backend that cannot read it. */
const TEXT_MODEL = {
	id: "text-model-free",
	name: "Text Model",
	family: "text-model-free",
	reasoning: false,
	limit: { context: 200000, output: 32000 },
	input: ["text"],
};

/** One Pi resource registry. `registerProvider` keeps its second argument —
 *  the whole point of #41 is the payload, not the provider name. */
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
				return (name) => {
					record.commands.push(name);
				};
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

const home = mkdtempSync(join(tmpdir(), "pfb-modalities-"));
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
		return Response.json({ ok: true, skipped: 0, models: [VISION_MODEL, TEXT_MODEL] });
	}
	if (url.startsWith("https://api.github.com/")) return Response.json({ tag_name: "v0.7.5" });
	throw new Error(`the modalities test stubs fetch: no route for ${url}`);
};

const indexPath = new URL("../index.ts", import.meta.url).href;

/** The `input` array of one registered model, sorted so the assertion is about
 *  the set and not about the order the upstream happened to list. */
function inputOf(config, id) {
	const models = config?.models ?? [];
	const model = models.find((m) => m.id === id);
	assert.ok(model, `the registration must carry ${id}`);
	return [...(model.input ?? [])].sort();
}

test("a catalog that declares image MIME types reaches Pi as an image-capable model", async (t) => {
	t.after(() => {
		globalThis.fetch = realFetch;
		// Leave the process as it was found: the activation state is global and the
		// next file in the run must not inherit this catalog.
		delete globalThis[Symbol.for("pi-free-bridge:registered")];
		delete globalThis[Symbol.for("pi-free-bridge:activation")];
		if (originalHome.HOME === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome.HOME;
		if (originalHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = originalHome.USERPROFILE;
		rmSync(home, { recursive: true, force: true });
	});

	// The guard and the activation state live on `globalThis`, so a file that ran
	// earlier in the same process (the reload test) would otherwise make this
	// activation republish ITS catalog instead of reading the one stubbed here.
	// Reset before importing: the whole run shares one `globalThis`.
	delete globalThis[Symbol.for("pi-free-bridge:registered")];
	delete globalThis[Symbol.for("pi-free-bridge:activation")];

	const record = { providers: [], configs: [], commands: [] };
	const { default: activate } = await import(indexPath);
	await activate(makeRegistry(record));

	assert.equal(record.providers.length, 1, "the provider is registered once");
	const config = record.configs[0];

	assert.deepEqual(
		inputOf(config, VISION_MODEL.id),
		["image", "text"],
		"a model whose upstream entry declares image/jpeg and image/png must reach Pi with the image token, or Pi refuses the attachment before the request leaves",
	);

	assert.deepEqual(
		inputOf(config, TEXT_MODEL.id),
		["text"],
		"a text-only model must not be upgraded to vision",
	);

	// The upstream lists four image MIME types; Pi's vocabulary has one token for
	// them. Publishing "image" four times would be a lie that survives to the UI.
	const vision = config.models.find((m) => m.id === VISION_MODEL.id);
	assert.equal(
		vision.input.filter((x) => x === "image").length,
		1,
		"the four upstream image MIME types collapse into exactly one image token",
	);
});
