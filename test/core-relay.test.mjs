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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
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
	"RELAY_QUOTA_PATH",
	"RELAY_WIRE_MODE",
]) {
	delete process.env[name];
}

const core = await import("../core/relay.mjs");
const state = await import("../core/state.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

/** The pointer is the only input to the paths below. Every case writes its own, so
 *  no case depends on what another one left behind. */
const writePointer = (stateDir, fields = {}) => {
	const path = join(scratch, ".free-bridge", "config.json");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ version: 1, stateDir, ...fields }, null, 2)}\n`, "utf8");
	return path;
};

// ---------------------------------------------------------------------------
// The module is host-neutral
// ---------------------------------------------------------------------------

test("core/relay.mjs imports Node builtins and core siblings only, and never reaches into the Pi adapter", () => {
	const source = readFileSync(new URL("../core/relay.mjs", import.meta.url), "utf8");
	const specifiers = [...source.matchAll(/^import[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
	assert.ok(specifiers.length > 0, "the module must declare its imports");
	for (const specifier of specifiers) {
		assert.match(specifier, /^(node:|\.\/)/, `${specifier} is neither a Node builtin nor a core sibling`);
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
		"captureStderrTail",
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
		"warpLaunchArgs",
		"warpPidsOnPort",
	];
	for (const name of functions) {
		assert.equal(typeof core[name], "function", `${name} must be exported as a function`);
	}

	assert.equal(typeof core.BRIDGE_CONFIG_PATH, "function");
	assert.equal(typeof core.relayScriptPath, "function");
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
	// S7/T2b2: the config path follows the pointer now, so it is a function. With a
	// pointer naming the legacy layout — the layout this machine uses today — it
	// resolves to exactly the literal this slice used to hardcode.
	writePointer(join(scratch, ".pi", "agent", "pi-free-bridge"));
	assert.equal(core.BRIDGE_CONFIG_PATH(), join(scratch, ".pi", "agent", "pi-free-bridge.json"));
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
// The config and the relay script follow the pointer (T2b2, S7, S9, S15.5)
// ---------------------------------------------------------------------------
// Today the pointer names the legacy layout, so every case below resolves to what
// the code used before this change. The canonical cases are what T2b3 will switch
// on with one pointer write, and they must already be exact.

test("T2b2: the live config path is a function of the pointer, with the legacy JSON as the fallback", () => {
	const pointer = join(scratch, ".free-bridge", "config.json");
	const legacyConfig = join(scratch, ".pi", "agent", "pi-free-bridge.json");

	writePointer(join(scratch, ".pi", "agent", "pi-free-bridge"));
	assert.equal(core.BRIDGE_CONFIG_PATH(), legacyConfig, "legacy pointer → the old JSON (S7 compatibility read)");

	const stateDir = join(scratch, "pointer-canonical", ".free-bridge");
	writePointer(stateDir);
	assert.equal(core.BRIDGE_CONFIG_PATH(), join(stateDir, "config.json"), "canonical pointer → <stateDir>/config.json");

	rmSync(pointer, { force: true });
	assert.equal(core.BRIDGE_CONFIG_PATH(), legacyConfig, "no pointer → the legacy JSON, never a location nobody prepared");

	writeFileSync(pointer, "{ not json", "utf8");
	assert.equal(core.BRIDGE_CONFIG_PATH(), legacyConfig, "a broken pointer → the legacy JSON, and no exception");
	rmSync(pointer, { force: true });
});

test("T2b2: the relay script is <stateDir>/relay.mjs when that copy exists, the packaged one otherwise", () => {
	const packaged = fileURLToPath(new URL("../relay.mjs", import.meta.url));
	assert.ok(existsSync(packaged), "the packaged script is the fallback and the package really ships it");

	const stateDir = join(scratch, "script-copy", "state");
	mkdirSync(stateDir, { recursive: true });
	assert.equal(core.relayScriptPath({ stateDir }), packaged, "no copy in the state directory → the packaged script");

	const shared = join(stateDir, "relay.mjs");
	writeFileSync(shared, "// the copy S9 materializes\n", "utf8");
	assert.equal(core.relayScriptPath({ stateDir }), shared, "the materialized copy wins");

	// Through the pointer, the script comes from the same directory as the config:
	// the two can never disagree about which layout is live.
	writePointer(stateDir);
	assert.equal(core.relayScriptPath(), shared);
	writePointer(join(scratch, ".pi", "agent", "pi-free-bridge"));
	assert.equal(
		core.relayScriptPath(),
		packaged,
		"today's legacy layout has no copy, so the packaged script runs — exactly as before",
	);

	// The spawn is wired to the resolver, not to a constant: this is the line the
	// switch in T2b3 rides on.
	const source = readFileSync(new URL("../core/relay.mjs", import.meta.url), "utf8");
	assert.match(source, /spawn\(command\.path, \[relayScriptPath\(\)\]/, "bun runs the resolved script");
});

test("T2b2: the spawned relay is given the derived config path, so it reads the file the extension writes", () => {
	const options = { port: 8788, upstream: "https://example.test", cwd: "." };

	const stateDir = join(scratch, "env-canonical", ".free-bridge");
	writePointer(stateDir);
	const canonical = core.relayEnv(options);
	assert.equal(canonical.RELAY_CONFIG_PATH, join(stateDir, "config.json"));
	assert.equal(
		canonical.RELAY_CONFIG_PATH,
		core.BRIDGE_CONFIG_PATH(),
		"one answer: the env the spawn receives is the path the extension resolves",
	);

	writePointer(join(scratch, ".pi", "agent", "pi-free-bridge"));
	const legacy = core.relayEnv(options);
	assert.equal(legacy.RELAY_CONFIG_PATH, join(scratch, ".pi", "agent", "pi-free-bridge.json"));
	assert.equal(legacy.RELAY_CONFIG_PATH, core.BRIDGE_CONFIG_PATH());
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

// ---------------------------------------------------------------------------
// T2b3: L23 config protection + canonical quota ledger env + install dirs
// ---------------------------------------------------------------------------

test("T2b3 (L23): writeBridgeConfig preserves version and stateDir when writing the canonical pointer", () => {
	const pointerPath = join(scratch, ".free-bridge", "config.json");
	const canonicalDir = join(scratch, ".free-bridge");
	mkdirSync(canonicalDir, { recursive: true });
	writeFileSync(
		pointerPath,
		JSON.stringify({
			version: 1,
			stateDir: canonicalDir,
			warpEnabled: "auto",
			wireMode: "v1",
		}),
	);

	// Caller passes a patch — even one that tries to drop or overwrite pointer fields.
	const ok = core.writeBridgeConfig({
		wireMode: "v2",
		version: 999,
		stateDir: "/tmp/should-be-ignored",
	});
	assert.equal(ok, true);

	const saved = JSON.parse(readFileSync(pointerPath, "utf8"));
	assert.equal(saved.wireMode, "v2");
	assert.equal(saved.warpEnabled, "auto");
	assert.equal(saved.version, 1, "L23: version survives config writes");
	assert.equal(saved.stateDir, state.canonicalStateDir(canonicalDir), "L23: stateDir survives config writes");

	// And install dirs + relayEnv follow the canonical pointer.
	assert.equal(core.resolveRelayInstallDir(), join(state.canonicalStateDir(canonicalDir), "bin"));
	assert.equal(core.resolveWarpInstallDir(), join(state.canonicalStateDir(canonicalDir), "warp"));

	const savedEnvQuota = process.env.RELAY_QUOTA_PATH;
	delete process.env.RELAY_QUOTA_PATH;
	try {
		const env = core.relayEnv({ port: 8788, upstream: "https://example.test", cwd: "." });
		assert.equal(env.RELAY_CONFIG_PATH, pointerPath);
		assert.equal(env.RELAY_QUOTA_PATH, join(state.canonicalStateDir(canonicalDir), "quota-ledger.json"));
	} finally {
		if (savedEnvQuota !== undefined) process.env.RELAY_QUOTA_PATH = savedEnvQuota;
	}
});

test("T2b3 (S15.5): adopting a running legacy relay keeps BRIDGE_CONFIG_PATH on the legacy JSON", async () => {
	const canonicalDir = join(scratch, ".free-bridge");
	const pointerPath = join(canonicalDir, "config.json");
	const legacyJsonPath = join(scratch, ".pi", "agent", "pi-free-bridge.json");
	const legacyLedgerPath = join(scratch, ".pi", "agent", "pi-free-bridge-quota.json");
	mkdirSync(canonicalDir, { recursive: true });
	mkdirSync(dirname(legacyJsonPath), { recursive: true });
	writeFileSync(pointerPath, JSON.stringify({ version: 1, stateDir: canonicalDir, warpEnabled: "off", wireMode: "v1" }));
	writeFileSync(legacyJsonPath, JSON.stringify({ warpEnabled: "off", wireMode: "v1" }));

	const server = createServer((req, res) => {
		if (req.url === "/health") {
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					service: "pi-free-bridge-relay",
					ok: true,
					warpMode: "off",
					pid: process.pid,
					quotaLedger: { path: legacyLedgerPath, parked: 0 },
				}),
			);
			return;
		}
		res.statusCode = 404;
		res.end();
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();

	try {
		const res = await core.ensureRelay({ port, upstream: "https://example.test", cwd: ".", warpMode: "off" });
		assert.equal(res.mode, "reused");
		assert.equal(core.BRIDGE_CONFIG_PATH(), legacyJsonPath, "S15.5: write target follows adopted legacy relay");

		assert.equal(core.writeBridgeConfig({ wireMode: "v2" }), true);
		assert.equal(JSON.parse(readFileSync(legacyJsonPath, "utf8")).wireMode, "v2");
		assert.equal(JSON.parse(readFileSync(pointerPath, "utf8")).wireMode, "v1", "canonical pointer untouched while legacy relay runs");
	} finally {
		server.close();
	}
});

/** A fake `bun` that fails like a relay losing the bind race: it marks that it
 *  ran (the flag) and exits 1 with the port-in-use stderr. */
function fakeLosingBun(tag) {
	const flag = join(scratch, `bun-ran-${tag}`);
	const script = join(scratch, `bun-${tag}.sh`);
	writeFileSync(
		script,
		`#!/bin/sh\n: > "$FAKE_BUN_FLAG"\necho "pi-free-bridge relay: port 1 is already in use" >&2\nexit 1\n`,
	);
	chmodSync(script, 0o755);
	return { flag, script };
}

test("a spawn that loses the port to a healthy twin of ours is adopted, not reported as failed", async () => {
	const { flag, script } = fakeLosingBun("twin");
	const prevBun = process.env.PI_FREE_BRIDGE_BUN;
	const prevFlag = process.env.FAKE_BUN_FLAG;
	process.env.PI_FREE_BRIDGE_BUN = script;
	process.env.FAKE_BUN_FLAG = flag;

	// The twin is only busy (silent /health) while the flag is absent, so the probes
	// before the spawn time out exactly like a relay busy at the moment of a start;
	// once the spawn has run, the same twin answers healthy.
	const twin = createServer((req, res) => {
		if (!existsSync(flag)) return;
		if (req.url === "/health") {
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ service: "pi-free-bridge-relay", ok: true, warpMode: "off", pid: process.pid }));
			return;
		}
		res.statusCode = 404;
		res.end();
	});
	await new Promise((resolve) => twin.listen(0, "127.0.0.1", resolve));
	const { port } = twin.address();
	try {
		const res = await core.ensureRelay({ port, upstream: "https://example.test", cwd: ".", warpMode: "off" });
		assert.equal(res.mode, "reused");
		assert.ok(existsSync(flag), "the spawn was attempted before the twin got adopted");
	} finally {
		twin.closeAllConnections?.();
		await new Promise((resolve) => twin.close(resolve));
		if (prevBun === undefined) delete process.env.PI_FREE_BRIDGE_BUN;
		else process.env.PI_FREE_BRIDGE_BUN = prevBun;
		if (prevFlag === undefined) delete process.env.FAKE_BUN_FLAG;
		else process.env.FAKE_BUN_FLAG = prevFlag;
	}
});

test("adoption retries when the twin starts answering only on a later probe", async () => {
	const { flag, script } = fakeLosingBun("late");
	const prevBun = process.env.PI_FREE_BRIDGE_BUN;
	const prevFlag = process.env.FAKE_BUN_FLAG;
	process.env.PI_FREE_BRIDGE_BUN = script;
	process.env.FAKE_BUN_FLAG = flag;
	let afterFlag = 0;
	const twin = createServer((req, res) => {
		if (!existsSync(flag)) return;
		if (req.url === "/health") {
			afterFlag += 1;
			// The first adoption probe still gets silence; the next one answers.
			if (afterFlag === 1) return;
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ service: "pi-free-bridge-relay", ok: true, warpMode: "off", pid: process.pid }));
			return;
		}
		res.statusCode = 404;
		res.end();
	});
	await new Promise((resolve) => twin.listen(0, "127.0.0.1", resolve));
	const { port } = twin.address();
	try {
		const res = await core.ensureRelay({ port, upstream: "https://example.test", cwd: ".", warpMode: "off" });
		assert.equal(res.mode, "reused");
		assert.ok(afterFlag >= 2, "the twin needed more than one adoption probe");
	} finally {
		twin.closeAllConnections?.();
		await new Promise((resolve) => twin.close(resolve));
		if (prevBun === undefined) delete process.env.PI_FREE_BRIDGE_BUN;
		else process.env.PI_FREE_BRIDGE_BUN = prevBun;
		if (prevFlag === undefined) delete process.env.FAKE_BUN_FLAG;
		else process.env.FAKE_BUN_FLAG = prevFlag;
	}
});

test("a spawn that fails with no healthy relay answering still surfaces its error", async () => {
	const { script } = fakeLosingBun("alone");
	const prevBun = process.env.PI_FREE_BRIDGE_BUN;
	process.env.PI_FREE_BRIDGE_BUN = script;
	// An unbound loopback port: probes fail at once, nothing healthy ever answers.
	const probe = createServer();
	await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const { port } = probe.address();
	await new Promise((resolve) => probe.close(resolve));
	try {
		await assert.rejects(
			() => core.ensureRelay({ port, upstream: "https://example.test", cwd: ".", warpMode: "off" }),
			/relay exited before listening/,
		);
	} finally {
		if (prevBun === undefined) delete process.env.PI_FREE_BRIDGE_BUN;
		else process.env.PI_FREE_BRIDGE_BUN = prevBun;
	}
});

// ---------------------------------------------------------------------------
// An explicit resolver, and a dead proxy that names its reason (T11, S1-S2)
//
// Spec: odd/tasks/warp-dns-key.md. Nothing below spawns a process, opens a socket
// or touches a live port: the launch arguments are a pure function, and the start
// failure is driven through `ensureWarpWithDeps` with every fact injected — the
// child's stderr is a PassThrough, so no warp-minimal is ever started.
// ---------------------------------------------------------------------------

/** A synthetic loopback target: the probe and the port check are injected and never
 *  connect, so this port is a number, not an endpoint. The owner's 8789 is never
 *  named here. */
const syntheticWarpTarget = { healthUrl: "http://127.0.0.1:9/health", isLoopback: true, port: 9, source: "test" };

const syntheticWarpConfigPath = "/scratch/.pi/agent/pi-free-bridge/warp/config.json";

/** The deps `ensureWarpWithDeps` needs for a start attempt that gets as far as the
 *  spawn, with every side effect replaced by a recorder. */
const warpStartDeps = (over = {}) => ({
	target: syntheticWarpTarget,
	probe: async () => false,
	bin: () => "/nowhere/warp-minimal",
	configPath: () => syntheticWarpConfigPath,
	configExists: () => true,
	spawn: () => undefined,
	record: () => undefined,
	portTaken: async () => false,
	...over,
});

/** Run `fn` with console.error captured, so a warn line is an asserted fact. */
const captureWarnings = async (fn) => {
	const messages = [];
	const original = console.error;
	console.error = (...args) => messages.push(args.map((arg) => String(arg)).join(" "));
	try {
		await fn();
	} finally {
		console.error = original;
	}
	return messages;
};

test("T11 (S1): warpLaunchArgs is today's exact argument list unless a dns value is set", () => {
	// Byte-identical, not merely shaped alike: this string is what the spawn gets,
	// so a flag added "just in case" cannot hide behind a deepEqual of the shape.
	const unchanged = `["-config","${syntheticWarpConfigPath}"]`;
	assert.equal(JSON.stringify(core.warpLaunchArgs({ configPath: syntheticWarpConfigPath, configExists: true })), unchanged);
	assert.equal(
		JSON.stringify(core.warpLaunchArgs({ configPath: syntheticWarpConfigPath, configExists: true, dns: undefined })),
		unchanged,
	);
	for (const dns of ["", "   ", "\t\n ", null, 42, {}, []]) {
		assert.equal(
			JSON.stringify(core.warpLaunchArgs({ configPath: syntheticWarpConfigPath, configExists: true, dns })),
			unchanged,
			`a warpDns of ${JSON.stringify(dns)} must add no flag at all`,
		);
	}
	assert.equal(JSON.stringify(core.warpLaunchArgs({ configPath: syntheticWarpConfigPath, configExists: false })), "[]");
	assert.equal(
		JSON.stringify(core.warpLaunchArgs({ configPath: syntheticWarpConfigPath, configExists: false, dns: "  " })),
		"[]",
		"a whitespace value never becomes an empty -dns",
	);
	assert.equal(JSON.stringify(core.warpLaunchArgs()), "[]", "no options at all is still no flag");
	assert.equal(JSON.stringify(core.warpLaunchArgs({})), "[]");
});

test("T11 (S1): a real warpDns becomes -dns with its value in the next position", () => {
	assert.deepEqual(core.warpLaunchArgs({ configPath: syntheticWarpConfigPath, configExists: true, dns: "1.1.1.1:53" }), [
		"-config",
		syntheticWarpConfigPath,
		"-dns",
		"1.1.1.1:53",
	]);
	assert.deepEqual(core.warpLaunchArgs({ configPath: syntheticWarpConfigPath, configExists: false, dns: "1.1.1.1:53" }), [
		"-dns",
		"1.1.1.1:53",
	]);
	assert.deepEqual(
		core.warpLaunchArgs({ configPath: syntheticWarpConfigPath, configExists: false, dns: "  [2606:4700::1111]:53  " }),
		["-dns", "[2606:4700::1111]:53"],
		"the value is trimmed, never re-spelled",
	);
});

test("T11 (S1): the spawn receives -dns through ensureWarpWithDeps, and today's pair when it is unset", async () => {
	const spawns = [];
	let healthy = false;
	const started = await core.ensureWarpWithDeps(
		warpStartDeps({
			probe: async () => healthy,
			spawn: (_bin, args) => {
				spawns.push(args);
				healthy = true;
				return { pid: 41918 };
			},
			dns: () => "9.9.9.9:53",
		}),
	);
	assert.equal(started, true, "a proxy that answers is a successful start");
	assert.deepEqual(spawns, [["-config", syntheticWarpConfigPath, "-dns", "9.9.9.9:53"]]);

	// No dns dep at all — the shape every existing caller has: byte-identical.
	healthy = false;
	spawns.length = 0;
	await core.ensureWarpWithDeps(
		warpStartDeps({
			probe: async () => healthy,
			spawn: (_bin, args) => {
				spawns.push(args);
				healthy = true;
				return { pid: 41919 };
			},
		}),
	);
	assert.equal(JSON.stringify(spawns[0]), `["-config","${syntheticWarpConfigPath}"]`);
});

test("T11 (S1-S2): ensureWarp reads warpDns from the config file and pipes only the child's stderr", () => {
	const source = readFileSync(new URL("../core/relay.mjs", import.meta.url), "utf8");
	assert.match(
		source,
		/dns:\s*\(\)\s*=>\s*readBridgeConfig\(\)\.warpDns/,
		"the spawn arguments come from the same config file the menu writes",
	);
	assert.match(
		source,
		/stdio:\s*\["ignore",\s*"ignore",\s*"pipe"\]/,
		"S2: stdout stays ignored; only stderr is piped so the reason can be read",
	);
});

test("T11 (S2): a proxy that dies naming its reason reports that line verbatim on the warn line", async () => {
	// A fresh module instance: `warpWarned` is a once-per-process guard and belongs
	// to whichever instance already warned, so the message is asserted on its own.
	const fresh = await import("../core/relay.mjs?case=warp-stderr-tail");
	const child = { pid: 41918, stderr: new PassThrough() };
	const messages = await captureWarnings(async () => {
		// The child speaks when it starts, which is after spawn - and ensureWarpWithDeps
		// probes once BEFORE spawning to ask whether a warp is already up. So the words
		// belong on every probe after the first, never on a hardcoded attempt count.
		let calls = 0;
		const started = await fresh.ensureWarpWithDeps(
			warpStartDeps({
				probe: async () => {
					if (++calls > 1) {
						// Exactly what warp-minimal says before it exits 1 on a bad resolver.
						child.stderr.write('starting on 127.0.0.1:8789\nconfig: dns: dns server "nope": not an ip:port\n');
					}
					return false;
				},
				spawn: () => child,
			}),
		);
		assert.equal(started, false, "a proxy that never answers is not a success");
	});
	assert.deepEqual(messages, ['pi-free-bridge: could not start warp-minimal — config: dns: dns server "nope": not an ip:port']);
});

test("T11 (S2): a failure with nothing on stderr keeps exactly today's message", async () => {
	const fresh = await import("../core/relay.mjs?case=warp-stderr-empty");
	const messages = await captureWarnings(async () => {
		const started = await fresh.ensureWarpWithDeps(
			warpStartDeps({
				spawn: () => {
					throw new Error("spawn warp-minimal ENOENT");
				},
			}),
		);
		assert.equal(started, false);
	});
	// Byte-for-byte the line this path printed before T11: no tail, no separator, no
	// empty placeholder glued on.
	assert.deepEqual(messages, ["pi-free-bridge: could not start warp-minimal — spawn warp-minimal ENOENT"]);
});

test("T11 (S2): a child that said nothing and never answered adds no line at all", async () => {
	const fresh = await import("../core/relay.mjs?case=warp-stderr-silent");
	const silentChild = { pid: 41919, stderr: new PassThrough() };
	const messages = await captureWarnings(async () => {
		const started = await fresh.ensureWarpWithDeps(warpStartDeps({ spawn: () => silentChild }));
		assert.equal(started, false);
	});
	assert.deepEqual(messages, [], "silence stays silence: no stderr is no new warn line");
});

test("T11 (S2): the stderr capture is bounded and belongs to one child", () => {
	const first = new PassThrough();
	const second = new PassThrough();
	const firstTail = core.captureStderrTail(first, 64);
	const secondTail = core.captureStderrTail(second, 64);

	first.write(`${"x".repeat(200)}\nconfig: dns: port must be 1-65535\n`);
	assert.equal(firstTail().length, 64, "the buffer is bounded, not a transcript");
	assert.ok(firstTail().endsWith("config: dns: port must be 1-65535\n"), "the newest bytes survive");
	assert.equal(secondTail(), "", "a second start never inherits the first child's buffer");

	const unbounded = new PassThrough();
	const defaultTail = core.captureStderrTail(unbounded);
	unbounded.write("y".repeat(5000));
	assert.equal(defaultTail().length, 2048, "the default bound is the 2 KB tail");
});

test("T11 (S2): the once-per-process guard still logs a single line across two failing starts", async () => {
	const first = await import("../core/relay.mjs?case=warp-stderr-child-1");
	const child = { pid: 41920, stderr: new PassThrough() };
	const messages = await captureWarnings(async () => {
		// Same shape as the case above: the pre-spawn probe answers "is a warp already
		// up", so only the probes after it can carry the child's own words.
		let calls = 0;
		await first.ensureWarpWithDeps(
			warpStartDeps({
				probe: async () => {
					if (++calls > 1) child.stderr.write("config: dns: unspecified address 0.0.0.0\n");
					return false;
				},
				spawn: () => child,
			}),
		);
	});
	assert.deepEqual(messages, ["pi-free-bridge: could not start warp-minimal — config: dns: unspecified address 0.0.0.0"]);
	// The guard is per process: a second start under the same instance stays quiet,
	// which is the single-log behaviour this change must keep.
	const secondMessages = await captureWarnings(async () => {
		const other = { pid: 41921, stderr: new PassThrough() };
		await first.ensureWarpWithDeps(
			warpStartDeps({
				probe: async (_url, attempts) => {
					if (attempts === 6) other.stderr.write("config: dns: port must be 1-65535\n");
					return false;
				},
				spawn: () => other,
			}),
		);
	});
	assert.deepEqual(secondMessages, [], "warpWarned still logs one line per process");
});

test("T1 S3: the pointer names relays/relay-<version>.mjs and wins over the legacy relay.mjs", () => {
	const stateDir = join(scratch, "versioned-copy", "state");
	mkdirSync(join(stateDir, "relays"), { recursive: true });
	const legacy = join(stateDir, "relay.mjs");
	const versioned = join(stateDir, "relays", "relay-8.0.0.mjs");
	writeFileSync(legacy, "// legacy fixed name\n", "utf8");
	writeFileSync(versioned, "// versioned script\n", "utf8");

	// No pointer field yet: the legacy fixed name is what runs.
	assert.equal(core.relayScriptPath({ stateDir }), legacy);

	// A pointer relayScript names the versioned file and it wins over the legacy name.
	writePointer(stateDir, { relayScript: join("relays", "relay-8.0.0.mjs") });
	assert.equal(core.relayScriptPath(), versioned, "the versioned script the pointer names runs");

	// A pointer naming a missing file falls back, never to a path that does not exist.
	writePointer(stateDir, { relayScript: join("relays", "relay-9.9.9.mjs") });
	assert.equal(core.relayScriptPath(), legacy, "a dangling pointer falls back to the copy that exists");
	writePointer(join(scratch, ".pi", "agent", "pi-free-bridge"));
});
