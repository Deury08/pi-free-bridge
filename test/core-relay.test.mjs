// Tests for `core/relay.mjs`, the host-neutral core the relay lifecycle moved
// into (multi-host-bridge T1a).
//
// Run: node --test test/core-relay.test.mjs
//
// This is the first time this code is importable outside Pi: the module is plain
// JavaScript with Node builtins only, so plain Node can load it. Three things are
// asserted here — the module loads under plain Node, the surface T1a moved is
// intact, and the pure helpers still behave exactly as they did inside index.ts.
//
// Safety (S8): the owner and this agent run on these models. Nothing in this file
// spawns a process, opens a socket, kills anything or goes near ports 8788/8789.
// `HOME` points into a throwaway directory so no real config file is read, and the
// module's own module-level paths are therefore asserted against that directory.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Resolve the scratch directory before HOME moves: tmpdir() honours HOME.
const scratch = mkdtempSync(join(tmpdir(), "pfb-core-relay-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

// Nothing below may inherit a port, mode or binary from the shell that runs it.
for (const name of [
	"PI_FREE_BRIDGE_BUN",
	"PI_FREE_BRIDGE_RELAY_PORT",
	"PI_FREE_BRIDGE_WARP_BIN",
	"PI_FREE_BRIDGE_WARP_MODE",
	"RELAY_WIRE_MODE",
]) {
	delete process.env[name];
}

const core = await import("../core/relay.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

// ---------------------------------------------------------------------------
// The module is host-neutral
// ---------------------------------------------------------------------------

test("core/relay.mjs imports Node builtins only and never reaches into the Pi adapter", () => {
	const source = readFileSync(new URL("../core/relay.mjs", import.meta.url), "utf8");
	const specifiers = [...source.matchAll(/^import[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
	assert.ok(specifiers.length > 0, "the module must declare its imports");
	for (const specifier of specifiers) {
		assert.match(specifier, /^node:/, `${specifier} is not a Node builtin`);
	}
	assert.ok(
		!/from\s+["'][^"']*index\.ts["']/.test(source),
		"a .mjs module cannot import the TypeScript adapter",
	);
	assert.ok(
		!/@earendil-works/.test(source),
		"the core must not depend on Pi",
	);
});

// ---------------------------------------------------------------------------
// Exported surface
// ---------------------------------------------------------------------------

test("the exported surface of the slice is intact and every value has the expected shape", () => {
	const functions = [
		"adoptOrReleaseStaleRelay",
		"canonicalBinaryPath",
		"describeRelay",
		"ensureRelay",
		"ensureWarp",
		"ensureWarpWithDeps",
		"exeBehindPid",
		"fetchRelayCatalog",
		"fetchRelayHealth",
		"freeFromUpstreamPayload",
		"identifyAndKillPortOwner",
		"isInstalledWarpBinary",
		"isLoopbackHost",
		"isVersionedRelayBinName",
		"normalizeWarpMode",
		"observePortHeld",
		"parseListen",
		"parsePort",
		"parseRelayCatalog",
		"probeRelay",
		"probeWarp",
		"readBridgeConfig",
		"readWarpProcess",
		"recordWarpProcess",
		"relayEnv",
		"relayHealthUrl",
		"relayKey",
		"relayUrl",
		"resolveBunPath",
		"resolveRelayCommand",
		"resolveWarpMode",
		"resolveWarpPortHolder",
		"resolveWarpTarget",
		"stopRelayByHealthPid",
		"warpConfigPath",
		"warpHostUrl",
		"warpInstallPath",
		"warpPidsOnPort",
	];
	for (const name of functions) {
		assert.equal(typeof core[name], "function", `${name} must be exported as a function`);
	}

	assert.equal(typeof core.BRIDGE_CONFIG_PATH, "string");
	assert.equal(typeof core.RELAY_PORT, "number");
	assert.equal(typeof core.RELAY_URL, "string");
	assert.equal(typeof core.RELAY_HOST, "string");
	assert.equal(typeof core.UPSTREAM_URL, "string");
	assert.equal(typeof core.API_KEY, "string");
	assert.equal(typeof core.RELAY_INSTALL_DIR, "string");
	assert.equal(typeof core.WARP_INSTALL_DIR, "string");
	assert.equal(typeof core.WARP_DEFAULT_PORT, "number");
	assert.ok(core.RELAY_ASSETS && typeof core.RELAY_ASSETS === "object");
	assert.ok(Array.isArray(core.WARP_MODES));
	assert.ok(core.EXCLUDED_MODELS instanceof Set);

	// The lifecycle state is private on purpose: one copy, owned by this module.
	for (const name of ["relayState", "relayPending", "relayWarpProxy"]) {
		assert.ok(!(name in core), `${name} must not be exported: state is private to the lifecycle`);
	}
});

test("the paths and constants the move preserved are unchanged", () => {
	// S7/T2: the bridge config path is still the Pi location in this slice.
	assert.equal(core.BRIDGE_CONFIG_PATH, join(scratch, ".pi", "agent", "pi-free-bridge.json"));
	assert.equal(core.RELAY_INSTALL_DIR, join(scratch, ".pi", "agent", "pi-free-bridge", "bin"));
	assert.equal(core.WARP_INSTALL_DIR, join(scratch, ".pi", "agent", "pi-free-bridge", "warp"));
	assert.equal(core.RELAY_PORT, 8788);
	assert.equal(core.RELAY_URL, "http://127.0.0.1:8788/v1");
	assert.equal(core.RELAY_HOST, "127.0.0.1");
	assert.equal(core.UPSTREAM_URL, "https://opencode.ai/inference/v1");
	assert.equal(core.API_KEY, "public");
	assert.equal(core.WARP_DEFAULT_PORT, 8789);
	// The state that holds the spawn handle starts empty: importing must not start
	// anything, and a second module copy would hide the child from stopRelay.
	assert.equal(core.describeRelay(), "not started");
});

// ---------------------------------------------------------------------------
// Relay plumbing (pure)
// ---------------------------------------------------------------------------

test("relayUrl / relayHealthUrl: both are the loopback surface of one port", () => {
	assert.equal(core.relayUrl(8788), "http://127.0.0.1:8788/v1");
	assert.equal(core.relayHealthUrl(8788), "http://127.0.0.1:8788/health");
	assert.equal(core.relayUrl(9000), "http://127.0.0.1:9000/v1");
	assert.equal(core.relayHealthUrl(9000), "http://127.0.0.1:9000/health");
});

test("relayKey: port and session id only, never the warp mode", () => {
	assert.equal(core.relayKey(8788, "ses_abc"), "8788\u0000ses_abc");
	assert.equal(core.relayKey(8788), "8788\u0000");
	assert.equal(core.relayKey(8788, "ses_abc"), core.relayKey(8788, "ses_abc"));
});

test("parsePort: only a real TCP port survives", () => {
	assert.equal(core.parsePort(8788), 8788);
	assert.equal(core.parsePort("9000"), 9000);
	assert.equal(core.parsePort(1), 1);
	assert.equal(core.parsePort(65535), 65535);
	for (const value of [0, 65536, -1, 3.5, "", "abc", undefined, null, true]) {
		assert.equal(core.parsePort(value), undefined, `${String(value)} must not parse as a port`);
	}
});

// ---------------------------------------------------------------------------
// WARP egress mode and target (pure)
// ---------------------------------------------------------------------------

test("normalizeWarpMode: only the three documented modes survive", () => {
	assert.equal(core.normalizeWarpMode("off"), "off");
	assert.equal(core.normalizeWarpMode("AUTO"), "auto");
	assert.equal(core.normalizeWarpMode("  on  "), "on");
	for (const value of ["", "maybe", "1", undefined, null, 42, {}]) {
		assert.equal(core.normalizeWarpMode(value), undefined, `${String(value)} must not be a mode`);
	}
	assert.deepEqual([...core.WARP_MODES], ["off", "auto", "on"]);
});

test("resolveWarpMode: nothing in the environment or the config means off", () => {
	assert.equal(core.resolveWarpMode(), "off");
	process.env.PI_FREE_BRIDGE_WARP_MODE = "on";
	try {
		assert.equal(core.resolveWarpMode(), "on");
	} finally {
		delete process.env.PI_FREE_BRIDGE_WARP_MODE;
	}
});

test("parseListen: accepts every listen shape warp-minimal emits", () => {
	assert.deepEqual(core.parseListen("127.0.0.1:8789"), { host: "127.0.0.1", port: 8789 });
	assert.deepEqual(core.parseListen(":9000"), { host: "127.0.0.1", port: 9000 });
	assert.deepEqual(core.parseListen("9000"), { host: "127.0.0.1", port: 9000 });
	assert.deepEqual(core.parseListen("[::1]:9000"), { host: "::1", port: 9000 });
	assert.deepEqual(core.parseListen("192.168.1.50:8789"), { host: "192.168.1.50", port: 8789 });
	for (const value of ["", "nope", ":0", ":70000", 8789, undefined, null]) {
		assert.equal(core.parseListen(value), undefined, `${String(value)} must not parse`);
	}
});

test("warpHostUrl: brackets a bare IPv6 literal and leaves IPv4 alone", () => {
	assert.equal(core.warpHostUrl("::1"), "[::1]");
	assert.equal(core.warpHostUrl("[::1]"), "[::1]");
	assert.equal(core.warpHostUrl("127.0.0.1"), "127.0.0.1");
	assert.equal(core.warpHostUrl("warp.example.test"), "warp.example.test");
});

test("isLoopbackHost: only loopback literals count as local", () => {
	for (const host of ["127.0.0.1", "127.1.2.3", "localhost", "::1", "[::1]", "LOCALHOST"]) {
		assert.equal(core.isLoopbackHost(host), true, `${host} must be loopback`);
	}
	for (const host of ["10.0.0.1", "warp.example.test", "::2", "0.0.0.0"]) {
		assert.equal(core.isLoopbackHost(host), false, `${host} must not be loopback`);
	}
});

test("resolveWarpTarget: an absent config file means the warp-minimal defaults, and never a local spawn", () => {
	const target = core.resolveWarpTarget(join(scratch, "no-such-dir", "config.json"));
	assert.deepEqual(target, {
		host: "127.0.0.1",
		port: 8789,
		healthPath: "/health",
		url: "http://127.0.0.1:8789",
		healthUrl: "http://127.0.0.1:8789/health",
		isLoopback: true,
		source: "default",
	});
});

test("resolveWarpTarget: the shared config file is read, never written", () => {
	const configPath = join(scratch, "warp-config", "config.json");
	mkdirSync(join(scratch, "warp-config"), { recursive: true });
	writeFileSync(
		configPath,
		JSON.stringify({ listen: "127.0.0.1:9911", health_path: "/healthz" }),
		"utf8",
	);
	const before = readFileSync(configPath, "utf8");
	const target = core.resolveWarpTarget(configPath);
	assert.equal(target.port, 9911);
	assert.equal(target.healthPath, "/healthz");
	assert.equal(target.healthUrl, "http://127.0.0.1:9911/healthz");
	assert.equal(target.source, "config");
	assert.equal(readFileSync(configPath, "utf8"), before, "the config file must not be rewritten");
});

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

test("parseRelayCatalog: a failed catalog is not an empty catalog", () => {
	const genuinelyEmpty = core.parseRelayCatalog(200, { ok: true, models: [], skipped: 74 });
	assert.deepEqual(genuinelyEmpty.models, []);
	assert.equal(genuinelyEmpty.unavailable, undefined, "an empty catalog is a fact, not a failure");
	assert.equal(genuinelyEmpty.skippedCount, 74);

	const failed = core.parseRelayCatalog(502, { ok: false, reason: "https://x/models -> HTTP 429" });
	assert.deepEqual(failed.models, []);
	assert.equal(failed.unavailable, "https://x/models -> HTTP 429");

	const noBody = core.parseRelayCatalog(500, undefined);
	assert.deepEqual(noBody.models, []);
	assert.equal(noBody.unavailable, "relay /models -> HTTP 500");
});

test("parseRelayCatalog: a free model is published with the free cost shape", () => {
	const { models, source } = core.parseRelayCatalog(200, {
		ok: true,
		models: [
			{ id: "b-free", name: "B Free", family: "b", reasoning: true, limit: { context: 8 }, input: ["text"] },
			{ id: "a-free" },
			// Advertised by the surface but unservable over chat/completions.
			{ id: "jev-1.13-free" },
			{ name: "no id at all" },
		],
		skipped: 2,
	});
	assert.equal(source, "relay /models");
	assert.deepEqual(
		models.map((m) => m.id),
		["b-free", "a-free"],
		"the excluded ids are dropped and the relay order is kept",
	);
	assert.equal(models[0].name, "B Free");
	assert.equal(models[0].meta.reasoning, true);
	assert.deepEqual(models[0].meta.cost, { input: 0, output: 0, cache_read: 0, cache_write: 0 });
	assert.deepEqual(models[0].meta.modalities, { input: ["text"] });
	assert.equal(models[1].name, "a-free", "a missing name falls back to the id");
	assert.deepEqual(models[1].meta.modalities, { input: ["text"] });
});

test("freeFromUpstreamPayload: only models whose price reads as zero survive", () => {
	const payload = {
		data: [
			{ id: "z-free", cost: { input: 0, output: 0 } },
			{ id: "a-free", cost: { text: { input: { price: 0 }, output: { price: 0 } } }, name: "A" },
			{ id: "paid-in", cost: { input: 1, output: 0 } },
			{ id: "paid-out", cost: { input: 0, output: 2 } },
			{ id: "unreadable", cost: {} },
			{ id: "jev-1.13-free", cost: { input: 0, output: 0 } },
			{ id: "", cost: { input: 0, output: 0 } },
			null,
			"not an object",
		],
	};
	const models = core.freeFromUpstreamPayload(payload);
	assert.deepEqual(
		models.map((m) => m.id),
		["a-free", "z-free"],
		"paid, unreadable and excluded models never reach the catalog, and ids are sorted",
	);
	assert.equal(models[0].name, "A");
	assert.deepEqual(models[0].meta.cost, { input: 0, output: 0, cache_read: 0, cache_write: 0 });
	assert.equal(models[1].name, "z-free");
});

test("freeFromUpstreamPayload: the `models` envelope works and an empty payload is empty", () => {
	assert.deepEqual(
		core.freeFromUpstreamPayload({ models: [{ id: "only", cost: { input: 0, output: 0 } }] }).map((m) => m.id),
		["only"],
	);
	for (const payload of [undefined, null, {}, { data: [] }, { models: [] }]) {
		assert.deepEqual(core.freeFromUpstreamPayload(payload), [], `${JSON.stringify(payload)} is empty`);
	}
});

// ---------------------------------------------------------------------------
// Relay command resolution (pure)
// ---------------------------------------------------------------------------

test("isVersionedRelayBinName: only a versioned leftover of a published asset matches", () => {
	assert.equal(core.isVersionedRelayBinName("/bin/relay-linux-x64.v0.4.0"), true);
	assert.equal(core.isVersionedRelayBinName("C:\\bin\\relay-windows-x64.exe.v0.4.0"), true);
	assert.equal(core.isVersionedRelayBinName("/bin/relay-linux-x64"), false);
	assert.equal(core.isVersionedRelayBinName("/bin/relay-linux-x64.prev"), false);
	assert.equal(
		core.isVersionedRelayBinName("/usr/local/bin/relay-2"),
		false,
		"an unrelated binary with a number in its name is not one of ours",
	);
});

test("resolveRelayCommand: bun wins, a versioned leftover is never a candidate", () => {
	const existing = (paths) => (path) => paths.includes(path);
	const dir = join(scratch, "bin");

	assert.deepEqual(
		core.resolveRelayCommand({ dir, read: () => ({}), exists: () => false, bunPath: () => "/usr/bin/bun" }),
		{ kind: "bun", path: "/usr/bin/bun" },
		"bun is preferred while it exists",
	);

	const linux = join(dir, "relay-linux-x64");
	assert.deepEqual(
		core.resolveRelayCommand({
			dir,
			read: () => ({ relayBin: linux }),
			exists: existing([linux]),
			bunPath: () => undefined,
		}),
		{ kind: "binary", path: linux },
	);

	const leftover = `${linux}.v0.4.0`;
	assert.equal(
		core.resolveRelayCommand({
			dir,
			read: () => ({ relayBin: leftover }),
			exists: existing([leftover]),
			bunPath: () => undefined,
		}),
		undefined,
		"starting a versioned leftover would run the build the human just replaced",
	);

	assert.equal(
		core.resolveRelayCommand({ dir, read: () => ({}), exists: () => false, bunPath: () => undefined }),
		undefined,
		"nothing installed and no bun is a miss, never a silent 429",
	);
});
