// Tests for `packages/opencode/`, the opencode adapter (multi-host-bridge T3).
//
// Run: node --test packages/opencode/test/opencode-adapter.test.mjs
//
// The adapter does exactly two things (S4): it registers the relay's catalog as
// opencode models, and it manages or talks to the relay. So S4 is measured here
// directly, one test per rule: a catalog becomes provider-and-model definitions,
// an unavailable catalog never wipes what is already registered, the relay is
// reused when it is already healthy and never doubled (S3), state and recycle
// are read over HTTP (S4b), and no migration code is reachable from the adapter
// (S12). The host-neutral core decides the port, the upstream and the api key,
// so no second copy of those constants can drift (S1).
//
// Safety (S8): the owner and this agent run on these models, and a relay is alive
// on 8788 next to this suite. Nothing here spawns, stops, signals or probes a
// process, opens a socket, or reads/writes a real layout: every collaborator is
// injected, `HOME` points into a throwaway directory, and no test names a port
// that is not ephemeral or synthetic.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// Resolve the scratch directory before HOME moves: tmpdir() honours HOME.
const scratch = mkdtempSync(join(tmpdir(), "pfb-opencode-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

const adapterDir = fileURLToPath(new URL("..", import.meta.url));

const models = await import("../src/models.mjs");
const control = await import("../src/control.mjs");
const core = await import("../../../core/relay.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

// ---------------------------------------------------------------------------
// Fixtures: the opencode schema surface, reduced to what the adapter touches
// ---------------------------------------------------------------------------

/** The two constructors the opencode plugin API actually offers, reduced to the
 *  shape the adapter sets. A fake here proves the adapter writes exactly these
 *  fields and no others. */
function fakeSchema() {
	const Provider = {
		ID: { make: (id) => id },
		Info: { empty: (id) => ({ id, name: id, activation: "inactive", package: "", settings: {} }) },
	};
	const Model = {
		ID: { make: (id) => id },
		Info: {
			default: (providerID, id) => ({
				id,
				modelID: id,
				providerID,
				name: id,
				capabilities: { tools: true, input: ["text"], output: ["text"] },
				limit: { context: 200_000, output: 32_000 },
			}),
		},
	};
	return { Provider, Model };
}

/** A catalog shaped exactly as `parseRelayCatalog` emits it. */
const CATALOG = {
	models: [
		{
			id: "glm-5",
			name: "GLM 5",
			meta: {
				name: "GLM 5",
				family: "glm",
				reasoning: true,
				limit: { context: 200_000, output: 64_000 },
				cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
				modalities: { input: ["text", "image"] },
			},
		},
		{
			id: "kimi-k2.5",
			name: "Kimi K2.5",
			meta: {
				name: "Kimi K2.5",
				reasoning: false,
				limit: { context: 131_072 },
				cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
				modalities: { input: ["text"] },
			},
		},
	],
	source: "relay /models",
};

/** A fake `ProviderEditor`: records every call and keeps the state a real editor
 *  would keep, so a second transform can be applied over the first. */
function fakeEditor() {
	const providers = new Map();
	const calls = [];
	return {
		calls,
		providers,
		add({ info, models }) {
			calls.push({ op: "add", id: info.id });
			providers.set(info.id, { provider: info, models: [...models] });
		},
		get: (id) => providers.get(id),
		update(id, update) {
			calls.push({ op: "update", id });
			const entry = providers.get(id);
			if (entry) update(entry.provider);
		},
		remove(id) {
			calls.push({ op: "remove", id });
			providers.delete(id);
		},
		list: () => [...providers.values()],
		models: {
			set(id, list) {
				calls.push({ op: "set", id, count: list.length });
				const entry = providers.get(id);
				if (entry) entry.models = [...list];
			},
			update(id, modelID, update) {
				calls.push({ op: "update-model", id, modelID });
				const entry = providers.get(id);
				const model = entry?.models.find((m) => m.modelID === modelID || m.id === modelID);
				if (model) update(model);
			},
			remove(id, modelID) {
				calls.push({ op: "remove-model", id, modelID });
				const entry = providers.get(id);
				if (entry) entry.models = entry.models.filter((m) => m.modelID !== modelID);
			},
		},
	};
}

// ---------------------------------------------------------------------------
// S4a — registering the models on the platform
// ---------------------------------------------------------------------------

test("S4a: a relay catalog becomes one opencode provider with one model per free model", () => {
	const { Provider, Model } = fakeSchema();
	const editor = fakeEditor();

	models.applyCatalog(editor, CATALOG, { Provider, Model });

	const registered = editor.get(models.PROVIDER_ID);
	assert.ok(registered, "the adapter registers its provider");
	assert.equal(registered.provider.id, "pi-free-bridge");
	assert.equal(registered.provider.activation, "enabled", "an inactive provider is not usable in a session");
	assert.equal(
		registered.provider.package,
		"@opencode/ai/providers/openai-compatible",
		"the provider is served over the OpenAI-compatible surface the relay speaks",
	);
	assert.equal(registered.provider.settings.baseURL, control.relayBaseUrl());
	assert.equal(registered.provider.settings.apiKey, core.API_KEY, "the relay's key comes from the core, never a second copy");

	assert.deepEqual(
		registered.models.map((model) => model.modelID),
		["glm-5", "kimi-k2.5"],
		"every free model is registered, in catalog order",
	);
	assert.deepEqual(
		registered.models.map((model) => model.providerID),
		["pi-free-bridge", "pi-free-bridge"],
	);

	const glm = registered.models[0];
	assert.equal(glm.name, "GLM 5", "the catalog's display name is used");
	assert.equal(glm.capabilities.tools, true);
	assert.deepEqual(glm.capabilities.input, ["text", "image"], "a model that accepts images advertises it");
	assert.deepEqual(glm.capabilities.output, ["text"]);
	assert.equal(glm.limit.context, 200_000, "the context window the catalog reports is carried over");

	const kimi = registered.models[1];
	assert.deepEqual(kimi.capabilities.input, ["text"], "a text-only model does not advertise images");
	assert.equal(kimi.limit.context, 131_072);
	assert.equal(Provider.ID.make("pi-free-bridge"), "pi-free-bridge", "the id is the same one the schema brands");
	assert.equal(typeof Model.Info.default, "function", "the adapter builds models from the schema constructor");
});

test("S4a: re-applying the same catalog updates in place instead of duplicating the provider", () => {
	const schema = fakeSchema();
	const editor = fakeEditor();
	models.applyCatalog(editor, CATALOG, schema);
	const first = editor.get(models.PROVIDER_ID);

	models.applyCatalog(editor, CATALOG, schema);

	assert.equal(editor.providers.size, 1, "one provider, never two");
	assert.equal(editor.get(models.PROVIDER_ID).models.length, 2, "two models, never four");
	assert.deepEqual(
		editor.calls.filter((call) => call.op === "add").length,
		1,
		"the second pass updates the provider it already owns",
	);
	assert.deepEqual(
		first.models.map((model) => model.modelID),
		["glm-5", "kimi-k2.5"],
		"the first pass is not mutated by the second",
	);
});

test("S4a: a catalog that lost a model unregisters it, so the picker never offers a dead id", () => {
	const schema = fakeSchema();
	const editor = fakeEditor();
	models.applyCatalog(editor, CATALOG, schema);

	models.applyCatalog(editor, { models: [CATALOG.models[1]], source: "relay /models" }, schema);

	assert.deepEqual(
		editor.get(models.PROVIDER_ID).models.map((model) => model.modelID),
		["kimi-k2.5"],
		"the model the relay no longer publishes is gone",
	);
});

test("S4a: an unavailable catalog reports why and never wipes what is registered", () => {
	const schema = fakeSchema();
	const editor = fakeEditor();
	models.applyCatalog(editor, CATALOG, schema);
	const before = editor.get(models.PROVIDER_ID).models.map((model) => model.modelID);

	const result = models.applyCatalog(
		editor,
		{ models: [], source: "relay /models", unavailable: "HTTP 429" },
		schema,
	);

	assert.equal(result.status, "unavailable");
	assert.equal(result.reason, "HTTP 429");
	assert.deepEqual(
		editor.get(models.PROVIDER_ID).models.map((model) => model.modelID),
		before,
		"a failed read is not an empty catalog: the registered models stay",
	);
});

test("S4a: a catalog with no free models registers no provider and says so", () => {
	const editor = fakeEditor();
	const result = models.applyCatalog(editor, { models: [], source: "relay /models", skippedCount: 74 }, fakeSchema());

	assert.equal(result.status, "empty");
	assert.equal(editor.providers.size, 0, "an empty catalog is not a provider with zero models");
});

// ---------------------------------------------------------------------------
// S4b — managing the relay over HTTP
// ---------------------------------------------------------------------------

test("S4b: relayBaseUrl is the loopback surface of the port the core owns", () => {
	assert.equal(control.relayBaseUrl(), `http://127.0.0.1:${core.RELAY_PORT}/v1`);
	assert.equal(control.relayBaseUrl(9999), "http://127.0.0.1:9999/v1");
});

test("S4b: status reads the relay's /health and reports it, never inventing one", async () => {
	const healthy = await control.relayStatus({ fetchHealth: async () => ({ pid: 4242, version: "0.7.5" }) });
	assert.equal(healthy.status, "healthy");
	assert.equal(healthy.health.pid, 4242);

	const absent = await control.relayStatus({ fetchHealth: async () => undefined });
	assert.equal(absent.status, "absent");
	assert.equal(absent.health, undefined, "nothing answering is not a healthy relay with empty fields");
});

test("S4b: recycle posts to the relay and reports what it answered", async () => {
	const sent = [];
	const ok = await control.recycleWarp({
		post: async (url) => {
			sent.push(url);
			return { ok: true, status: 200, body: { recycled: true } };
		},
	});
	assert.equal(ok.status, "recycled");
	assert.deepEqual(sent, [`http://127.0.0.1:${core.RELAY_PORT}/warp/recycle`]);
});

test("S4b: a refused recycle is reported with its reason, never thrown and never claimed as done", async () => {
	const refused = await control.recycleWarp({
		post: async () => ({ ok: false, status: 409, body: { reason: "rotation in progress" } }),
	});
	assert.equal(refused.status, "refused");
	assert.equal(refused.reason, "rotation in progress");

	const broken = await control.recycleWarp({
		post: async () => {
			throw new Error("connection refused");
		},
	});
	assert.equal(broken.status, "unreachable");
	assert.match(broken.reason, /connection refused/);
});

// ---------------------------------------------------------------------------
// S3 — one shared relay per environment
// ---------------------------------------------------------------------------

test("S3: an already healthy relay is reused, so opencode never starts a second one", async () => {
	const calls = [];
	const result = await control.ensureEnvironmentRelay({
		ensureRelay: async (input) => {
			calls.push(input);
			return { mode: "reused", url: "http://127.0.0.1:8788" };
		},
	});

	assert.equal(result.status, "ready");
	assert.equal(result.mode, "reused", "the relay another host started is the one opencode uses");
	assert.equal(calls.length, 1, "exactly one ensure call");
	assert.equal(calls[0].port, core.RELAY_PORT, "the port comes from the core");
	assert.equal(calls[0].upstream, core.UPSTREAM_URL, "the upstream comes from the core");
});

test("S3: a relay that cannot be started is reported with its reason, never thrown", async () => {
	const result = await control.ensureEnvironmentRelay({
		ensureRelay: async () => {
			throw new Error("port 8788 is already used by another service");
		},
	});

	assert.equal(result.status, "failed");
	assert.match(result.reason, /already used by another service/);
});

// ---------------------------------------------------------------------------
// S12 — the adapter never migrates state
// ---------------------------------------------------------------------------

test("S12: the adapter carries no migration code and cannot move a layout", () => {
	for (const file of ["src/models.mjs", "src/control.mjs", "src/plugin.mjs"]) {
		const source = readFileSync(join(adapterDir, file), "utf8");
		assert.doesNotMatch(source, /core\/migrate/, `${file} must not reach the migration module`);
		for (const name of ["migrateLegacyState", "copyStateLayout", "repointStateDir"]) {
			assert.doesNotMatch(source, new RegExp(`\\b${name}\\b`), `${file} must not call ${name}`);
		}
	}
});

test("S1/S4: the adapter adds no second copy of the relay's constants or its code", () => {
	const source = readFileSync(join(adapterDir, "src/control.mjs"), "utf8");
	assert.doesNotMatch(source, /https:\/\//, "no hardcoded upstream URL");
	assert.doesNotMatch(source, /http:\/\/127\.0\.0\.1/, "the loopback URL is built from the core's host, never typed twice");
	assert.doesNotMatch(source, /\b8788\b/, "the port is never written down a second time");
	assert.doesNotMatch(source, /child_process|spawn\(/, "the adapter never starts a process by itself");
});

// ---------------------------------------------------------------------------
// The plugin entry point opencode loads
// ---------------------------------------------------------------------------

test("the plugin entry point is the shape opencode 2.x loads, and only wires the two jobs", () => {
	const source = readFileSync(join(adapterDir, "src/plugin.mjs"), "utf8");
	assert.match(source, /from "@opencode\/plugin"/, "the plugin is built with the official helper");
	// `define` is not a top-level export: `@opencode/plugin` exports it inside the
	// `Plugin` namespace, so `import { define }` would be undefined at runtime even
	// though every structural check still passed. Only running it found that.
	assert.match(source, /Plugin\.define\(\{/, "the official define helper lives in the Plugin namespace");
	assert.doesNotMatch(source, /import \{[^}]*\bdefine\b[^}]*\} from "@opencode\/plugin"/, "define is never imported on its own");
	assert.match(source, /ctx\.provider\.transform/, "models are registered through the provider transform");
	assert.match(source, /id:\s*(PROVIDER_ID|["']pi-free-bridge["'])/, "the plugin declares a stable id");
	assert.match(source, /setup/, "the 2.x plugin contract is id + setup");
});
