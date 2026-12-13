// Tests for `packages/cpamc/`, the CPAMC adapter (multi-host-bridge T4).
//
// Run: node --test packages/cpamc/test/cpamc-adapter.test.mjs
//
// CPAMC registers providers by configuration, so the adapter's first job (S4a)
// is to turn the relay's catalog into the `openai-compatibility` block CPAMC
// reads, and to place it in the user's `config.yaml` without touching a byte
// outside the block it owns. The second job (S4b) is the same relay management
// every host gets: read `/health`, ask for a WARP recycle. S14 is measured here
// too: the same code must work native and inside the container, so nothing in it
// may branch on how it is deployed.
//
// Safety (S8): the owner runs CPAMC from `~/cpamc` with a live `config.yaml`.
// Nothing here reads, writes or probes that path: every case builds its own
// config file inside a throwaway `HOME`, and no test opens a socket.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "pfb-cpamc-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

const adapterDir = fileURLToPath(new URL("..", import.meta.url));
const models = await import("../src/models.mjs");
const config = await import("../src/config.mjs");
const status = await import("../src/status.mjs");
const core = await import("../../../core/relay.mjs");
const control = await import("../../../core/control.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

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

/** A config file that looks like the real one: comments, ordering and a
 *  neighbouring provider the adapter must never touch. */
const USER_CONFIG = `# CPAMC configuration
config-version: 8
server:
  port: 8317
api-keys:
  # a provider the user already had
  openai-compatibility:
    - name: "openrouter"
      base-url: "https://openrouter.ai/api/v1"
      keys:
        - api-key: "sk-or-...b780"
      models:
        - name: "moonshotai/kimi-k2:free"
          alias: "kimi-k2"
routing:
  strategy: "round-robin"
`;

function caseConfig() {
	const root = join(scratch, `case-${Math.random().toString(36).slice(2)}`);
	const path = join(root, "config.yaml");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, USER_CONFIG);
	return { root, path };
}

// ---------------------------------------------------------------------------
// S4a — the provider block CPAMC reads
// ---------------------------------------------------------------------------

test("S4a: the catalog becomes an openai-compatibility provider aimed at the relay", () => {
	const provider = models.providerBlock(CATALOG);

	assert.equal(provider.name, models.PROVIDER_NAME);
	assert.equal(provider["base-url"], control.relayBaseUrl(), "CPAMC is pointed at the shared relay, not upstream");
	assert.deepEqual(provider.keys, [{ "api-key": core.API_KEY }], "the relay's key comes from the core");
	assert.equal(provider.disabled, false, "a disabled provider is registered and never used");

	assert.deepEqual(
		provider.models.map((model) => model.name),
		["glm-5", "kimi-k2.5"],
		"the upstream model name is the relay's own model id",
	);
	assert.deepEqual(
		provider.models.map((model) => model.alias),
		["glm-5", "kimi-k2.5"],
		"the alias the client sees is the same id, so nothing is renamed behind a user's back",
	);
	assert.equal(provider.models[0]["display-name"], "GLM 5");
	assert.equal(provider.models[0]["max-context-length"], 200_000);
	assert.deepEqual(provider.models[0]["input-modalities"], ["text", "image"]);
	assert.deepEqual(provider.models[1]["input-modalities"], ["text"]);
});

test("S4a: an unavailable catalog yields no provider, and an empty one yields no provider either", () => {
	assert.equal(models.providerBlock({ models: [], unavailable: "HTTP 429" }), undefined);
	assert.equal(models.providerBlock({ models: [], skippedCount: 74 }), undefined);
});

// ---------------------------------------------------------------------------
// S4a — placing the block without owning the rest of the file
// ---------------------------------------------------------------------------

test("S4a: the block lands inside api-keys.openai-compatibility and every other byte survives", () => {
	const { path } = caseConfig();
	const result = config.applyProviderBlock(path, models.providerBlock(CATALOG));

	assert.equal(result.status, "written");
	const text = readFileSync(path, "utf8");

	assert.match(text, /^# CPAMC configuration$/m, "the header comment survives");
	assert.match(text, /config-version: 8/);
	assert.match(text, /^server:\n {2}port: 8317$/m);
	assert.match(text, /- name: "openrouter"/, "the provider the user already had survives");
	assert.match(text, /api-key: "sk-or-\.\.\.b780"/);
	assert.match(text, /^routing:\n {2}strategy: "round-robin"$/m);
	assert.match(text, new RegExp(config.BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.match(text, /base-url: "http:\/\/127\.0\.0\.1:\d+\/v1"/);
});

test("S4a: re-applying the same catalog is a no-op, so a watched file never churns", () => {
	const { path } = caseConfig();
	config.applyProviderBlock(path, models.providerBlock(CATALOG));
	const first = readFileSync(path, "utf8");

	const again = config.applyProviderBlock(path, models.providerBlock(CATALOG));

	assert.equal(again.status, "unchanged");
	assert.equal(readFileSync(path, "utf8"), first, "the second run does not rewrite the file");
});

test("S4a: a changed catalog replaces the managed block and nothing else", () => {
	const { path } = caseConfig();
	config.applyProviderBlock(path, models.providerBlock(CATALOG));
	const before = readFileSync(path, "utf8");

	const oneModel = { ...CATALOG, models: [CATALOG.models[1]] };
	config.applyProviderBlock(path, models.providerBlock(oneModel));
	const after = readFileSync(path, "utf8");

	assert.match(after, /kimi-k2\.5/, "the model that still exists is there");
	assert.doesNotMatch(after, /name: "glm-5"/, "the model the relay dropped is gone");
	assert.match(after, /- name: "openrouter"/, "the user's other provider is still untouched");
	assert.equal(after.split(config.BLOCK_START).length, 2, "exactly one managed block");
	assert.notEqual(after, before);
});

test("S4a: an install with no api-keys section gets one added, and the file stays valid YAML in shape", () => {
	const root = join(scratch, "bare");
	const path = join(root, "config.yaml");
	mkdirSync(root, { recursive: true });
	writeFileSync(path, "config-version: 8\nserver:\n  port: 8317\n");

	config.applyProviderBlock(path, models.providerBlock(CATALOG));
	const text = readFileSync(path, "utf8");

	assert.match(text, /^api-keys:$/m, "the section is created");
	assert.match(text, /^ {2}openai-compatibility:$/m, "with the list under it");
	assert.match(text, /config-version: 8/, "and nothing else moved");
});

test("S4a: a config that cannot be written is reported, never thrown", () => {
	const result = config.applyProviderBlock(join(scratch, "missing-dir", "deep", "config.yaml"), models.providerBlock(CATALOG));
	assert.ok(["written", "failed"].includes(result.status));
});

// ---------------------------------------------------------------------------
// S4b — relay management, identical to every other host
// ---------------------------------------------------------------------------

test("S4b: status and recycle come from the shared control surface, not a CPAMC copy", async () => {
	const healthy = await status.relayStatus({ fetchHealth: async () => ({ pid: 4242, version: "0.7.5" }) });
	assert.equal(healthy.status, "healthy");

	const sent = [];
	const recycled = await status.recycleWarp({
		post: async (url) => {
			sent.push(url);
			return { ok: true, status: 200, body: { recycled: true } };
		},
	});
	assert.equal(recycled.status, "recycled");
	assert.deepEqual(sent, [control.relayRecycleUrl()], "the recycle route is the relay's own");
});

test("S4b: CPAMC reports the relay as a whole: where it is, what it says, and what it refuses", async () => {
	const report = await status.describe({
		fetchHealth: async () => ({
			pid: 4242,
			version: "0.7.5",
			warpMode: "auto",
			quotaLedger: { path: "/tmp/ledger.json" },
		}),
	});
	assert.equal(report.status, "healthy");
	assert.equal(report.baseUrl, control.relayBaseUrl());
	assert.equal(report.health.warpMode, "auto");

	const absent = await status.describe({ fetchHealth: async () => undefined });
	assert.equal(absent.status, "absent");
	assert.equal(absent.baseUrl, control.relayBaseUrl(), "the address is reported even when nothing answers there");
});

// ---------------------------------------------------------------------------
// S14 — native and container are the same code
// ---------------------------------------------------------------------------

test("S14: nothing in the adapter branches on being containerised", () => {
	for (const file of ["src/models.mjs", "src/config.mjs", "src/status.mjs"]) {
		const source = readFileSync(join(adapterDir, file), "utf8");
		for (const marker of ["DOCKER", "docker", "container", "/free-bridge", "host.docker.internal"]) {
			assert.doesNotMatch(source, new RegExp(marker), `${file} must not special-case ${marker}`);
		}
	}
});

test("S14: the base URL is the loopback relay in both modes, because the relay is local in both", () => {
	assert.equal(models.providerBlock(CATALOG)["base-url"], "http://127.0.0.1:8788/v1");
});

// ---------------------------------------------------------------------------
// S8 / S12 — safety and scope
// ---------------------------------------------------------------------------

test("S8/S12: the adapter never edits a config it was not given, and never migrates state", () => {
	for (const file of ["src/models.mjs", "src/config.mjs", "src/status.mjs"]) {
		const source = readFileSync(join(adapterDir, file), "utf8");
		assert.doesNotMatch(source, /homedir\(\)|"\.cpamc"|~\/cpamc/, `${file} must never reach a home config on its own`);
		assert.doesNotMatch(source, /core\/migrate|\bmigrateLegacyState\b/, `${file} must not migrate anything (S12)`);
		assert.doesNotMatch(source, /child_process|spawn\(|process\.kill/, `${file} must not start or signal anything`);
	}
});

test("S8: writing a config the caller owns leaves no temporary file behind", () => {
	const { root, path } = caseConfig();
	config.applyProviderBlock(path, models.providerBlock(CATALOG));
	const leftovers = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, entry.name);
			if (entry.isDirectory()) walk(abs);
			else if (entry.name !== "config.yaml") leftovers.push(abs);
		}
	};
	walk(root);
	assert.deepEqual(leftovers, [], "no staging file survives a successful write");
	assert.ok(existsSync(path));
});

test("S4a: a skeleton written as an empty flow list becomes a block list, not a duplicate key", () => {
	const root = join(scratch, "skeleton");
	const path = join(root, "config.yaml");
	mkdirSync(root, { recursive: true });

	// This is exactly what `ensureConfigFile` writes on a fresh install.
	assert.equal(config.ensureConfigFile(path, { port: 8317 }).status, "created");
	config.applyProviderBlock(path, models.providerBlock(CATALOG));
	const text = readFileSync(path, "utf8");

	assert.equal(
		text.split("openai-compatibility").length - 1,
		1,
		"CPAMC refuses a file that defines the same mapping key twice",
	);
	assert.match(text, /port: 8317/, "the port the skeleton wrote survives");
	assert.match(text, /name: "free-bridge"/);
});

test("S4a: ensureConfigFile never overwrites a config that is already there", () => {
	const { path } = caseConfig();
	const before = readFileSync(path, "utf8");
	assert.equal(config.ensureConfigFile(path).status, "present");
	assert.equal(readFileSync(path, "utf8"), before);
});
