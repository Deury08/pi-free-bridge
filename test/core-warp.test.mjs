// Tests for `core/warp.mjs`, the host-neutral WARP (clean-IP proxy) core that
// multi-host-bridge T1b moved out of `index.ts`, plus the download progress
// plumbing in `core/download.mjs` that both release paths share.
//
// Run: node --test test/core-warp.test.mjs
//
// This code is now importable outside Pi: both modules are plain JavaScript with
// Node builtins only. Three things are asserted — the modules load under plain
// Node, the surface T1b moved is intact, and the moved helpers still behave
// exactly as they did inside index.ts.
//
// Safety (S8): the owner and this agent run on these models. Nothing in this file
// spawns a process, starts or stops WARP, installs or updates a binary, kills
// anything, or goes near ports 8788/8789. `installWarpBinary`, `updateWarpBinary`
// and `stopWarpProxy` are moved, not exercised. Every socket below is a plain
// loopback server on an ephemeral port that the test itself opens and closes, and
// `HOME` points into a throwaway directory so no real config or record is read.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Resolve the scratch directory before HOME moves: tmpdir() honours HOME.
const scratch = mkdtempSync(join(tmpdir(), "pfb-core-warp-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

// Nothing below may inherit a port, binary or mode from the shell that runs it.
for (const name of [
	"PI_FREE_BRIDGE_BUN",
	"PI_FREE_BRIDGE_RELAY_PORT",
	"PI_FREE_BRIDGE_WARP_BIN",
	"PI_FREE_BRIDGE_WARP_MODE",
	"RELAY_WIRE_MODE",
]) {
	delete process.env[name];
}

const warp = await import("../core/warp.mjs");
const download = await import("../core/download.mjs");

/** The install directory `core/relay.mjs` resolves from the temporary HOME. */
const WARP_INSTALL_DIR = join(scratch, ".pi", "agent", "pi-free-bridge", "warp");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

// ---------------------------------------------------------------------------
// The modules are host-neutral
// ---------------------------------------------------------------------------

const isHostNeutral = (path) => {
	const source = readFileSync(new URL(path, import.meta.url), "utf8");
	const specifiers = [...source.matchAll(/^import[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
	for (const specifier of specifiers) {
		assert.match(specifier, /^(node:|\.\/)/, `${path}: ${specifier} is neither a Node builtin nor a core sibling`);
		assert.doesNotMatch(specifier, /index\.ts/, `${path} cannot import the TypeScript adapter`);
		assert.doesNotMatch(specifier, /@earendil-works/, `${path} must not depend on Pi`);
	}
	// A comment naming index.ts or Pi is fine; only a real import would couple the core.
	// The dynamic import inside installWarpBinary is the only allowed escape.
	for (const m of source.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) {
		assert.match(m[1], /^node:/, `${path}: dynamic import of ${m[1]} is not a Node builtin`);
	}
};

test("core/warp.mjs and core/download.mjs import Node builtins and core siblings only", () => {
	isHostNeutral("../core/warp.mjs");
	isHostNeutral("../core/download.mjs");
});

// ---------------------------------------------------------------------------
// Exported surface
// ---------------------------------------------------------------------------

test("the WARP surface T1b moved is exported with the expected shape", () => {
	for (const name of [
		"describeWarpTarget",
		"directLoopbackGet",
		"findWarpAsset",
		"installWarpBinary",
		"parseTraceFact",
		"parseWarpBuildVersion",
		"probeWarpTraffic",
		"proxyHttpRequest",
		"readWarpInstallRecord",
		"releaseReadFailure",
		"requestWarpRecycle",
		"sameBinaryFile",
		"stopWarpFromMenu",
		"stopWarpProxy",
		"updateWarpBinary",
		"warpAddressOf",
		"warpBuildDrift",
		"warpBuildNotice",
		"warpInstallRecordPath",
		"warpReadyFact",
		"warpServed",
		"warpStartAndVerify",
		"warpStopForSwap",
		"warpTrafficReport",
		"warpUpdateCostLines",
		"warpUpdateDecision",
		"writeWarpInstallRecord",
	]) {
		assert.equal(typeof warp[name], "function", `${name} must be exported as a function`);
	}

	assert.equal(warp.WARP_TRAFFIC_URL, "http://www.cloudflare.com/cdn-cgi/trace");
	assert.equal(warp.WARP_START_ATTEMPTS, 80);
	assert.equal(warp.WARP_RESTART_POLL_MS, 250);
	assert.equal(typeof warp.WARP_RELEASE_API, "string");
	// The stop, install and update paths are moved but never exercised here.
	assert.ok(!("lastReleaseReadFailure" in warp), "the release-failure state stays module-private");
});

test("the download progress surface is exported from core/download.mjs", () => {
	for (const name of [
		"contentLengthFrom",
		"createDownloadReporter",
		"downloadPercent",
		"formatDownloadProgress",
		"formatDownloadSize",
		"readDownloadBody",
	]) {
		assert.equal(typeof download[name], "function", `${name} must be exported as a function`);
	}
});

// ---------------------------------------------------------------------------
// Build identity and drift
// ---------------------------------------------------------------------------

test("parseWarpBuildVersion reads the commit a binary prints, and nothing else", () => {
	assert.equal(warp.parseWarpBuildVersion("warp-minimal v0.2.3 (9f2c1ad)\n"), "9f2c1ad");
	assert.equal(warp.parseWarpBuildVersion("(9f2c1ad)"), "9f2c1ad");
	assert.equal(warp.parseWarpBuildVersion("  v0.2.3 (abc)  "), "abc");
	assert.equal(
		warp.parseWarpBuildVersion("v0.2.3 (unknown)"),
		null,
		"the Go default is the absence of identity, not a commit",
	);
	assert.equal(warp.parseWarpBuildVersion("v0.2.3 ()"), null, "empty parentheses name no commit");
	assert.equal(warp.parseWarpBuildVersion("v0.2.3"), null, "no parentheses at all");
	assert.equal(warp.parseWarpBuildVersion("v0.2.3 (a) (b)"), "b", "the last parenthesised group is the commit");
	assert.equal(warp.parseWarpBuildVersion(""), null);
	assert.equal(warp.parseWarpBuildVersion(undefined), null, "a non-string is not an identity");
	assert.equal(warp.parseWarpBuildVersion(42), null);
});

test("warpBuildNotice speaks only when it can name a real drift", () => {
	assert.match(
		warp.warpBuildNotice({ running: null, installed: "abc" }),
		/does not publish its identity/,
		"an unreadable running build is reported, never silently accepted",
	);
	assert.equal(warp.warpBuildNotice({ running: "abc", installed: null }), null);
	assert.equal(warp.warpBuildNotice({ running: "abc", installed: "abc" }), null);
	assert.equal(warp.warpBuildNotice({ running: "abc", installed: "def" }), "the proxy runs abc, the installed build is def — /free-bridge-warp-update");
});

test("warpBuildDrift treats a failing dependency as no answer, never as an exception", async () => {
	assert.deepEqual(
		await warp.warpBuildDrift({
			fetchProxyBuild: async () => "abc",
			readInstalledBuild: () => "def",
		}),
		"the proxy runs abc, the installed build is def — /free-bridge-warp-update",
	);
	assert.equal(
		await warp.warpBuildDrift({
			fetchProxyBuild: async () => "abc",
			readInstalledBuild: () => "abc",
		}),
		null,
	);
	assert.match(
		await warp.warpBuildDrift({
			fetchProxyBuild: async () => {
				throw new Error("no /health");
			},
			readInstalledBuild: () => "abc",
		}),
		/does not publish its identity/,
	);
	assert.equal(
		await warp.warpBuildDrift({
			fetchProxyBuild: async () => "abc",
			readInstalledBuild: () => {
				throw new Error("no record");
			},
		}),
		null,
		"an installed side that cannot be read is silence, not a drift",
	);
});

test("warpUpdateCostLines states the exact cost shown before consent", () => {
	assert.deepEqual(warp.warpUpdateCostLines(), [
		"Updating the proxy costs more than the download:",
		"",
		"  · two enrollments — the new process registers with the exit service twice before it serves.",
		"  · 3-5 s with no service at all, between the stop and the moment the new process answers.",
		"  · new egress addresses — the tunnel comes up from a different pair than the one before.",
		"  · every parked entry stops matching a live exit. Nothing is deleted: the entries stay",
		"    exactly where they are, they just stop lining up with an exit that can serve them.",
		"",
		"  The proxy is shared: if another Pi talks through it, it loses service during the swap too.",
	]);
});

test("warpUpdateDecision compares tags, and unknown is its own answer", () => {
	assert.equal(warp.warpUpdateDecision({ latestTag: "v0.5.0", installedTag: "0.5.0" }), "up-to-date");
	assert.equal(warp.warpUpdateDecision({ latestTag: " v0.5.0 ", installedTag: "V0.5.0 " }), "up-to-date");
	assert.equal(warp.warpUpdateDecision({ latestTag: "0.5.1", installedTag: "0.5.0" }), "update");
	assert.equal(warp.warpUpdateDecision({ latestTag: "v0.5.0", installedTag: null }), "update");
	assert.equal(
		warp.warpUpdateDecision({ latestTag: null, installedTag: "0.5.0" }),
		"unknown",
		"no published tag is no claim, never an update",
	);
	assert.equal(warp.warpUpdateDecision({ latestTag: "", installedTag: null }), "unknown");
	assert.equal(warp.warpUpdateDecision({ latestTag: "latest", installedTag: "latest" }), "up-to-date");
});

// ---------------------------------------------------------------------------
// Binary identity
// ---------------------------------------------------------------------------

test("sameBinaryFile refuses a vacuous match and compares real bytes", async () => {
	const dir = join(scratch, "same-binary");
	mkdirSync(dir, { recursive: true });
	const a = join(dir, "a.bin");
	const b = join(dir, "b.bin");
	const c = join(dir, "c.bin");
	writeFileSync(a, "warp bytes");
	writeFileSync(b, "warp bytes");
	writeFileSync(c, "other bytes");

	assert.equal(await warp.sameBinaryFile(a, b), true);
	assert.equal(await warp.sameBinaryFile(a, c), false);
	assert.equal(await warp.sameBinaryFile(a, a), false, "same path is the file compared with itself");
	assert.equal(await warp.sameBinaryFile(a, join(dir, "missing.bin")), false, "a missing file is a first install");
	assert.equal(await warp.sameBinaryFile(join(dir, "missing.bin"), a), false);
});

// ---------------------------------------------------------------------------
// Install record
// ---------------------------------------------------------------------------

test("the install record lives beside the binary and round-trips", () => {
	assert.equal(warp.warpInstallRecordPath(), join(WARP_INSTALL_DIR, "warp-install.json"));

	const path = join(scratch, "record", "warp-install.json");
	assert.equal(warp.readWarpInstallRecord(path), undefined, "an absent record is not an error");

	warp.writeWarpInstallRecord({ tag: "v0.5.0", commit: "abc123" }, path);
	const record = warp.readWarpInstallRecord(path);
	assert.equal(record.tag, "v0.5.0");
	assert.equal(record.commit, "abc123");
	assert.equal(typeof record.installed_at, "number");
	assert.ok(record.installed_at > 0);
	assert.deepEqual(
		Object.keys(JSON.parse(readFileSync(path, "utf8"))).sort(),
		["commit", "installed_at", "tag"],
	);

	// A malformed or shapeless record reads as "no record", never as a throw.
	writeFileSync(path, "{ not json");
	assert.equal(warp.readWarpInstallRecord(path), undefined);
	for (const raw of ["[]", '"tag"', "null", "{}", '{"tag":"  "}', '{"tag":42}']) {
		writeFileSync(path, raw);
		assert.equal(warp.readWarpInstallRecord(path), undefined, `${raw} is not a record`);
	}

	// The shape rule is the tag; the other two fields degrade to empty values.
	writeFileSync(path, '{"tag":"v1"}');
	assert.deepEqual(warp.readWarpInstallRecord(path), { tag: "v1", commit: "", installed_at: 0 });
});

// ---------------------------------------------------------------------------
// Traffic report
// ---------------------------------------------------------------------------

test("parseTraceFact reads the tunnel bit out of Cloudflare's trace", () => {
	assert.deepEqual(warp.parseTraceFact("ip=1.2.3.4\nwarp=on\n"), { traffic: true, tunnel: true });
	assert.deepEqual(warp.parseTraceFact("ip=1.2.3.4\nwarp=off\n"), { traffic: true, tunnel: false });
	assert.deepEqual(warp.parseTraceFact(""), { traffic: false, tunnel: false });
	assert.deepEqual(warp.parseTraceFact(undefined), { traffic: false, tunnel: false });
	assert.deepEqual(warp.parseTraceFact("  warp=on  "), { traffic: true, tunnel: true });
});

test("warpTrafficReport reports, and never turns a report into a verdict", () => {
	assert.deepEqual(warp.warpTrafficReport({ health: {}, traffic: "unknown" }), []);
	assert.deepEqual(warp.warpTrafficReport({ health: {}, traffic: "traffics" }), []);
	assert.deepEqual(warp.warpTrafficReport({ health: {}, traffic: "not-tunnelling" }), [
		"  El proxy nuevo responde y lleva tráfico, pero ese tráfico no va por el túnel:",
		"  Cloudflare informa warp=off. El binario quedó instalado; conviene revisarlo.",
	]);
	assert.deepEqual(warp.warpTrafficReport({ health: { exits: ["a", "b"] }, traffic: "no-traffic" }), [
		"  El proxy nuevo declara 2 salidas y una petición a través suyo",
		"  no volvió: el binario instalado es la parte que no está llevando tráfico.",
		"  La instalación queda, y este informe no decide nada.",
	]);
	assert.deepEqual(warp.warpTrafficReport({ health: { exits: ["a"] }, traffic: "no-traffic" }), [
		"  El proxy nuevo declara 1 salida y una petición a través suyo",
		"  no volvió: el binario instalado es la parte que no está llevando tráfico.",
		"  La instalación queda, y este informe no decide nada.",
	]);
	assert.deepEqual(warp.warpTrafficReport({ health: { exits: [] }, traffic: "no-traffic" }), [
		"  El proxy nuevo no declara ninguna salida, así que no hay túnel por donde cruzar:",
		"  el pool está vacío y el binario no tiene la culpa.",
		"  La instalación queda, y este informe no decide nada.",
	]);
	assert.deepEqual(warp.warpTrafficReport({ health: undefined, traffic: "no-traffic" }), [
		"  El proxy nuevo no declara ninguna salida, así que no hay túnel por donde cruzar:",
		"  el pool está vacío y el binario no tiene la culpa.",
		"  La instalación queda, y este informe no decide nada.",
	]);
});

test("T1: parseTraceEgress and warpRouteMismatch prove a shared egress; unknown is not a mismatch", () => {
	assert.deepEqual(warp.parseTraceEgress("ip=203.0.113.7\nwarp=on\n"), {
		traffic: true,
		tunnel: true,
		ip: "203.0.113.7",
	});
	assert.deepEqual(warp.parseTraceEgress(""), { traffic: false, tunnel: false, ip: undefined });
	assert.equal(
		warp.warpRouteMismatch({ tunnel: "ip=203.0.113.7\nwarp=on\n", direct: "ip=203.0.113.7\nwarp=off\n" }),
		true,
		"the same egress IP on both sides is a nested route",
	);
	assert.equal(
		warp.warpRouteMismatch({ tunnel: "ip=203.0.112.7\nwarp=on\n", direct: "ip=203.0.113.7\nwarp=off\n" }),
		false,
	);
	assert.equal(
		warp.warpRouteMismatch({ tunnel: "ip=203.0.113.7\nwarp=on\n", direct: "not a trace" }),
		false,
		"an unparseable direct trace proves nothing",
	);
	assert.equal(
		warp.warpRouteMismatch({ tunnel: "warp=on\n", direct: "ip=203.0.113.7\nwarp=off\n" }),
		false,
		"a missing tunnel IP proves nothing",
	);
	assert.equal(warp.warpRouteMismatch({ tunnel: undefined, direct: undefined }), false);
});

test("T1: probeWarpRouteMismatch probes both sides and tolerates a failed direct trace", async () => {
	const answer = (ip) => ({ status: 200, body: `ip=${ip}\nwarp=on\n` });
	assert.equal(
		await warp.probeWarpRouteMismatch({
			throughTunnel: async () => answer("1.2.3.4"),
			direct: async () => answer("1.2.3.4"),
		}),
		true,
	);
	assert.equal(
		await warp.probeWarpRouteMismatch({
			throughTunnel: async () => answer("1.2.3.4"),
			direct: async () => answer("5.6.7.8"),
		}),
		false,
	);
	assert.equal(
		await warp.probeWarpRouteMismatch({
			throughTunnel: async () => answer("1.2.3.4"),
			direct: async () => {
				throw new Error("offline");
			},
		}),
		false,
		"an unreachable direct trace is unknown, never a mismatch",
	);
	assert.equal(
		await warp.probeWarpRouteMismatch({
			throughTunnel: async () => {
				throw new Error("proxy down");
			},
			direct: async () => answer("1.2.3.4"),
		}),
		false,
	);
	assert.equal(
		await warp.probeWarpRouteMismatch({
			throughTunnel: async () => ({ status: 503, body: "" }),
			direct: async () => answer("1.2.3.4"),
		}),
		false,
	);
});

test("T1: warpTrafficReport reports a same-egress route mismatch as a diagnostic only", () => {
	const lines = warp.warpTrafficReport({ health: {}, traffic: "traffics", routeMismatch: true });
	assert.ok(lines.length > 0);
	assert.match(lines.join("\n"), /ruta directa/i);
	assert.deepEqual(warp.warpTrafficReport({ health: {}, traffic: "traffics", routeMismatch: false }), []);
	assert.deepEqual(warp.warpTrafficReport({ health: {}, traffic: "traffics" }), [], "the parameter stays optional");
});

test("warpReadyFact accepts only a proxy that proves itself", () => {
	const ready = {
		build: { commit: "abc123" },
		capabilities: { exits: true },
		exits: ["warp-1 (in_use, served=2, streams=2)"],
	};
	assert.equal(warp.warpReadyFact(ready), true);
	assert.equal(warp.warpReadyFact({ ...ready, exits: [{ ip: "203.0.113.7" }] }), true);
	assert.equal(warp.warpReadyFact({ ...ready, exits: [{ address: "203.0.113.7" }] }), true);
	assert.equal(warp.warpReadyFact({ ...ready, exits: [{}] }), false, "an id alone is not an address");
	assert.equal(warp.warpReadyFact({ ...ready, exits: [] }), false, "an empty pool proves nothing");
	assert.equal(warp.warpReadyFact({ ...ready, exits: undefined }), false);
	assert.equal(warp.warpReadyFact({ ...ready, build: undefined }), false);
	assert.equal(warp.warpReadyFact({ ...ready, build: { commit: "unknown" } }), false);
	assert.equal(warp.warpReadyFact({ ...ready, build: { commit: "  " } }), false);
	assert.equal(warp.warpReadyFact({ ...ready, capabilities: {} }), false);
	assert.equal(warp.warpReadyFact({ ...ready, capabilities: { exits: "yes" } }), false);
	assert.equal(warp.warpReadyFact(undefined), false);
	assert.equal(warp.warpReadyFact("ready"), false);
});

// ---------------------------------------------------------------------------
// Polling helpers (injected deps: no proxy, no spawn, no real wait)
// ---------------------------------------------------------------------------

test("warpServed prefers /health and falls back to the port the OS owns", async () => {
	assert.deepEqual(
		await warp.warpServed({ health: async () => ({ health: "ok" }), held: async () => false }),
		{ health: "ok" },
	);
	assert.deepEqual(
		await warp.warpServed({ health: async () => undefined, held: async () => true }),
		{ bound: true, health: "did not answer" },
	);
	assert.equal(await warp.warpServed({ health: async () => undefined, held: async () => false }), undefined);
	assert.equal(
		await warp.warpServed({
			health: async () => {
				throw new Error("no answer");
			},
			held: async () => {
				throw new Error("no ports");
			},
		}),
		undefined,
		"neither evidence is 'nothing to report', never a throw",
	);
	assert.equal(
		await warp.warpServed({
			health: async () => false,
			held: async () => false,
		}),
		undefined,
		"a falsy body is a miss",
	);
});

test("warpStartAndVerify polls a fixed number of attempts and never throws", async () => {
	const sleeps = [];
	assert.equal(
		await warp.warpStartAndVerify({
			start: async () => undefined,
			probe: async () => ({ build: { commit: "abc" }, capabilities: { exits: true }, exits: ["x"] }),
			sleep: async (ms) => sleeps.push(ms),
		}),
		true,
	);
	assert.deepEqual(sleeps, [], "a ready proxy on the first probe is not waited for");

	const attempts = [];
	assert.equal(
		await warp.warpStartAndVerify({
			start: async () => {
				throw new Error("cannot spawn");
			},
			probe: async () => {
				attempts.push(1);
				return true;
			},
			sleep: async () => undefined,
		}),
		false,
		"a start that threw launched nothing",
	);
	assert.deepEqual(attempts, []);

	const probes = [];
	const waited = [];
	assert.equal(
		await warp.warpStartAndVerify({
			start: async () => undefined,
			attempts: 3,
			probe: async () => {
				probes.push(1);
				throw new Error("not yet");
			},
			sleep: async (ms) => waited.push(ms),
		}),
		false,
	);
	assert.equal(probes.length, 3, "the deadline is the attempt count, never an open loop");
	assert.deepEqual(waited, [warp.WARP_RESTART_POLL_MS, warp.WARP_RESTART_POLL_MS]);
});

test("probeWarpTraffic reads a result, not a declaration", async () => {
	assert.equal(
		await warp.probeWarpTraffic({ request: async () => ({ status: 200, body: "warp=on\n" }) }),
		"traffics",
	);
	assert.equal(
		await warp.probeWarpTraffic({ request: async () => ({ status: 200, body: "warp=off\n" }) }),
		"not-tunnelling",
	);
	assert.equal(
		await warp.probeWarpTraffic({
			request: async () => {
				throw new Error("unreachable");
			},
		}),
		"no-traffic",
	);
	assert.equal(await warp.probeWarpTraffic({ request: async () => ({ status: 503, body: "" }) }), "no-traffic");

	// S41: a cold pool is retried inside a bounded budget, and stops on success.
	let calls = 0;
	assert.equal(
		await warp.probeWarpTraffic({
			intervalMs: 1,
			budgetMs: 10_000,
			request: async () => {
				calls += 1;
				return calls < 3 ? { status: 503, body: "" } : { status: 200, body: "warp=on\n" };
			},
		}),
		"traffics",
	);
	assert.equal(calls, 3);

	// The budget is a deadline, not a promise to wait it out.
	let spent = 0;
	assert.equal(
		await warp.probeWarpTraffic({
			intervalMs: 1,
			budgetMs: 0,
			request: async () => {
				spent += 1;
				return { status: 503, body: "" };
			},
		}),
		"no-traffic",
	);
	assert.equal(spent, 1, "a zero budget is one attempt");
});

// ---------------------------------------------------------------------------
// Endpoint description
// ---------------------------------------------------------------------------

test("describeWarpTarget names the endpoint and where it came from", () => {
	assert.equal(
		warp.describeWarpTarget({ url: "http://127.0.0.1:8789", source: "default", isLoopback: true }),
		"http://127.0.0.1:8789 (defaults) — loopback",
	);
	assert.equal(
		warp.describeWarpTarget({ url: "http://10.0.0.5:8789", source: "config", isLoopback: false }),
		`http://10.0.0.5:8789 (from ${join(WARP_INSTALL_DIR, "config.json")}) — remote`,
	);
	assert.deepEqual(warp.warpAddressOf("http://127.0.0.1:8789/health"), { host: "127.0.0.1", port: 8789 });
	assert.deepEqual(warp.warpAddressOf("http://127.0.0.1/health"), { host: "127.0.0.1", port: 80 });
	assert.deepEqual(warp.warpAddressOf("https://[::1]/health"), { host: "[::1]", port: 443 });
	assert.equal(warp.warpAddressOf("not a url"), undefined);
});

// ---------------------------------------------------------------------------
// Download progress (core/download.mjs)
// ---------------------------------------------------------------------------

test("formatDownloadSize, downloadPercent and formatDownloadProgress state only what is known", () => {
	assert.equal(download.formatDownloadSize(0), "0.0 MB");
	assert.equal(download.formatDownloadSize(1048576), "1.0 MB");
	assert.equal(download.formatDownloadSize(1_990_000), "1.9 MB");
	assert.equal(download.formatDownloadSize(-5), "0.0 MB", "a negative count cannot print a negative size");

	assert.equal(download.downloadPercent(1048576, 4194304), 25);
	assert.equal(download.downloadPercent(0, 100), 0);
	assert.equal(download.downloadPercent(200, 100), 100, "a server that overruns its own header is clamped");
	assert.equal(download.downloadPercent(50, undefined), undefined);
	assert.equal(download.downloadPercent(50, 0), undefined);
	assert.equal(download.downloadPercent(50, Number.NaN), undefined);
	assert.equal(download.downloadPercent(Number.NaN, 100), 0);

	assert.equal(
		download.formatDownloadProgress({ label: "Downloading warp-minimal v0.5.0…", received: 1048576, total: 4194304 }),
		"Downloading warp-minimal v0.5.0… 25% (1.0 MB / 4.0 MB)",
	);
	assert.equal(
		download.formatDownloadProgress({ label: "Downloading relay.js v0.6.0…", received: 1048576 }),
		"Downloading relay.js v0.6.0… 1.0 MB (size unknown)",
	);
});

test("contentLengthFrom accepts only a usable header", () => {
	const headers = (value) => ({ get: (name) => (name === "content-length" ? value : null) });
	assert.equal(download.contentLengthFrom(headers("4194304")), 4194304);
	assert.equal(download.contentLengthFrom(headers(" 4194304 ")), 4194304);
	assert.equal(download.contentLengthFrom(headers("1234.9")), 1234);
	assert.equal(download.contentLengthFrom(headers("0")), undefined);
	assert.equal(download.contentLengthFrom(headers("-1")), undefined);
	assert.equal(download.contentLengthFrom(headers("chunked")), undefined);
	assert.equal(download.contentLengthFrom(headers(null)), undefined);
	assert.equal(download.contentLengthFrom(undefined), undefined);
});

test("createDownloadReporter throttles, but never swallows a whole percentage point", () => {
	const lines = [];
	let clock = 0;
	const report = download.createDownloadReporter({
		label: "Downloading",
		total: 100,
		report: (line) => lines.push(line),
		now: () => clock,
		intervalMs: 100,
	});

	report(1); // 1%: first line
	clock = 10;
	report(1); // same percent, inside the interval: dropped
	assert.equal(lines.length, 1);
	clock = 150;
	report(1); // same percent, interval elapsed: shown
	assert.equal(lines.length, 2);
	clock = 160;
	report(2); // the percentage moved: shown even inside the interval
	assert.equal(lines.length, 3);
	assert.match(lines[2], /2% /);
	clock = 170;
	report(51, true); // forced (the final line)
	assert.equal(lines.length, 4);
	assert.match(lines[3], /51% /);
	assert.equal(lines[3], "Downloading 51% (0.0 MB / 0.0 MB)");
});

test("readDownloadBody resolves only with a complete body", async () => {
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([1, 2]));
			controller.enqueue(new Uint8Array([3]));
			controller.close();
		},
	});
	const seen = [];
	const bytes = await download.readDownloadBody({
		body,
		label: "Downloading thing…",
		total: 3,
		report: (line) => seen.push(line),
	});
	assert.deepEqual([...bytes], [1, 2, 3]);
	assert.equal(seen.length, 3, "a line per chunk that moves the percentage, plus the forced final line");
	assert.match(seen[seen.length - 1], /100% \(0.0 MB \/ 0.0 MB\)$/);

	await assert.rejects(
		() =>
			download.readDownloadBody({
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(new Uint8Array([1]));
						controller.error(new Error("connection reset"));
					},
				}),
				label: "Downloading broken…",
			}),
		/connection reset/,
		"a body that drops mid-stream rejects instead of returning a short read",
	);
	await assert.rejects(() => download.readDownloadBody({ body: null, label: "nothing" }), /returned no body/);
});

// ---------------------------------------------------------------------------
// Loopback HTTP helpers (ephemeral port owned by this test, never 8788/8789)
// ---------------------------------------------------------------------------

/** A loopback server on an ephemeral port. Nothing here is the relay: the port is
 *  chosen by the OS, the server answers from this process and closes with it. */
const serveLoopback = async (handler) => {
	const server = createServer(handler);
	await new Promise((done, fail) => {
		server.once("error", fail);
		server.listen(0, "127.0.0.1", done);
	});
	const { port } = server.address();
	return { port, close: () => new Promise((done) => server.close(done)) };
};

test("directLoopbackGet dials the address it was given", async () => {
	const server = await serveLoopback((req, res) => {
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ path: req.url }));
	});
	try {
		const answer = await warp.directLoopbackGet(`http://127.0.0.1:${server.port}/health`, 2000);
		assert.equal(answer.status, 200);
		assert.deepEqual(JSON.parse(answer.body), { path: "/health" });
		await assert.rejects(() => warp.directLoopbackGet("not a url"), /Invalid URL/);
	} finally {
		await server.close();
	}
});

test("proxyHttpRequest sends one absolute-form GET through the proxy", async () => {
	let seen;
	const server = await serveLoopback((req, res) => {
		seen = { url: req.url, host: req.headers.host };
		res.end("warp=on\n");
	});
	try {
		const answer = await warp.proxyHttpRequest(`http://127.0.0.1:${server.port}`, "http://www.cloudflare.com/cdn-cgi/trace", 2000);
		assert.equal(answer.status, 200);
		assert.equal(answer.body, "warp=on\n");
		assert.equal(seen.url, "http://www.cloudflare.com/cdn-cgi/trace", "the request line carries the absolute URL");
		assert.equal(seen.host, "www.cloudflare.com");
		await assert.rejects(() => warp.proxyHttpRequest("not a url"), /Invalid URL/);
	} finally {
		await server.close();
	}
});

test("requestWarpRecycle reads the relay's answer, and its absence is not a throw", async () => {
	const server = await serveLoopback((req, res) => {
		assert.equal(req.method, "POST", "a recycle is a POST");
		assert.equal(req.url, "/warp/recycle");
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ ok: true, rotated: true, steps: [{ action: "swap", outcome: "done" }] }));
	});
	try {
		const outcome = await warp.requestWarpRecycle(server.port, 2000);
		assert.equal(outcome.kind, "reply");
		assert.equal(outcome.status, 200);
		assert.deepEqual(outcome.body.steps, [{ action: "swap", outcome: "done" }]);
	} finally {
		await server.close();
	}

	const closed = await serveLoopback((_req, res) => res.end("{}"));
	const deadPort = closed.port;
	await closed.close();
	const absent = await warp.requestWarpRecycle(deadPort, 2000);
	assert.equal(absent.kind, "absent");

	// A relay that accepts the request but never answers is a timeout, not a hang.
	const silent = createServer(() => {
		// Intentionally never responds.
	});
	await new Promise((done, fail) => {
		silent.once("error", fail);
		silent.listen(0, "127.0.0.1", done);
	});
	try {
		const timeout = await warp.requestWarpRecycle(silent.address().port, 50);
		assert.equal(timeout.kind, "timeout");
	} finally {
		await new Promise((done) => silent.close(done));
	}
});

const fakeChild = () => {
	const child = new EventEmitter();
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.stdout.setEncoding = () => {};
	child.stderr.setEncoding = () => {};
	child.pid = 12345;
	child.killed = [];
	child.kill = (signal) => {
		child.killed.push(signal);
		return true;
	};
	return child;
};

test("T6: runWarpChildProcess resolves a clean child and rejects a failing one", async () => {
	const child = fakeChild();
	const spawned = [];
	const pending = warp.runWarpChildProcess({
		spawn: (command, args) => {
			spawned.push([command, args]);
			return child;
		},
		command: "tar",
		args: ["-xf", "archive.zip"],
		ignoreStdio: true,
	});
	child.stdout.emit("data", "ok\n");
	child.emit("close", 0, null);
	const result = await pending;
	assert.equal(result.code, 0);
	assert.equal(result.stdout, "ok\n");
	assert.deepEqual(spawned, [["tar", ["-xf", "archive.zip"]]]);

	const failing = fakeChild();
	const failed = warp.runWarpChildProcess({
		spawn: () => failing,
		command: "tar",
		args: [],
	});
	failing.stderr.emit("data", "bad archive\n");
	failing.emit("close", 2, null);
	await assert.rejects(() => failed, /tar/);
});

test("T6: runWarpChildProcess kills SIGTERM then bounded SIGKILL on timeout and abort", async () => {
	const child = fakeChild();
	const started = Date.now();
	await assert.rejects(
		() =>
			warp.runWarpChildProcess({
				spawn: () => child,
				command: "tar",
				args: [],
				timeoutMs: 10,
				terminateGraceMs: 10,
				terminateKillWaitMs: 10,
			}),
		/timed out/,
	);
	assert.deepEqual(child.killed, ["SIGTERM", "SIGKILL"], "an unresponsive child is escalated, never left hanging");
	assert.ok(Date.now() - started < 1000);

	const controller = new AbortController();
	const aborting = fakeChild();
	aborting.kill = (signal) => {
		aborting.killed.push(signal);
		if (signal === "SIGTERM") aborting.emit("close", null, "SIGTERM");
		return true;
	};
	const pending = warp.runWarpChildProcess({
		spawn: () => aborting,
		command: "tar",
		args: [],
		timeoutMs: 1000,
		terminateGraceMs: 50,
		terminateKillWaitMs: 50,
		signal: controller.signal,
	});
	controller.abort();
	await assert.rejects(() => pending, /abort/i);
	assert.deepEqual(aborting.killed, ["SIGTERM"], "a child that dies on SIGTERM is not sent SIGKILL");
});

test("T5: warpCommandLineMatches checks the binary and config path, and unknown stays unknown", () => {
	const bin = "/home/u/warp/warp-minimal";
	const config = "/home/u/warp/config.json";
	assert.equal(warp.warpCommandLineMatches([bin, "-config", config], { bin, configPath: config }), true);
	assert.equal(warp.warpCommandLineMatches([bin], { bin, configPath: config }), false, "a missing config flag does not prove our config");
	assert.equal(warp.warpCommandLineMatches(["/usr/bin/other"], { bin, configPath: config }), false);
	assert.equal(warp.warpCommandLineMatches([bin, "-config", "/tmp/other.json"], { bin, configPath: config }), false);
	assert.equal(warp.warpCommandLineMatches(undefined, { bin, configPath: config }), undefined);
});

test("T5: stopWarpProxy refuses a recorded pid whose command line is not our proxy or config", async () => {
	const config = warp.warpConfigPath();
	const bin = "/home/u/warp/warp-minimal";
	const base = {
		probe: async () => ({ ok: true }),
		recorded: () => ({ pid: 4242, bin }),
		exeOf: () => bin,
		attempts: 2,
		sleep: async () => undefined,
	};
	let kills = 0;
	const refusedBinary = await warp.stopWarpProxy({
		...base,
		cmdlineOf: async () => ["/usr/bin/python3", "server.py"],
		kill: () => {
			kills += 1;
		},
	});
	assert.equal(refusedBinary, "refused");
	assert.equal(kills, 0, "a recycled pid with another command line is never killed");

	const refusedConfig = await warp.stopWarpProxy({
		...base,
		cmdlineOf: async () => [bin, "-config", "/tmp/other-config.json"],
		kill: () => {
			kills += 1;
		},
	});
	assert.equal(refusedConfig, "refused");
	assert.equal(kills, 0, "a different config path is not the proxy we installed");
});

test("T5: stopWarpProxy kills a matching command line and tolerates an unreadable one", async () => {
	const config = warp.warpConfigPath();
	const bin = "/home/u/warp/warp-minimal";
	for (const cmdlineOf of [
		async () => [bin, "-config", config],
		async () => undefined,
		async () => {
			throw new Error("no /proc");
		},
	]) {
		let alive = true;
		const signals = [];
		const result = await warp.stopWarpProxy({
			probe: async () => (alive ? { ok: true } : undefined),
			recorded: () => ({ pid: 4242, bin }),
			exeOf: () => bin,
			cmdlineOf,
			kill: (_pid, signal) => {
				signals.push(signal);
				alive = false;
			},
			sleep: async () => undefined,
			attempts: 2,
		});
		assert.equal(result, "stopped");
		assert.deepEqual(signals, ["SIGTERM"]);
	}
});

test("T5 preserve: a path mismatch still refuses and an unreadable executable still stops", async () => {
	const bin = "/home/u/warp/warp-minimal";
	let kills = 0;
	const refused = await warp.stopWarpProxy({
		probe: async () => ({ ok: true }),
		recorded: () => ({ pid: 4242, bin }),
		exeOf: () => "/usr/bin/something-else",
		kill: () => {
			kills += 1;
		},
		sleep: async () => undefined,
		attempts: 2,
	});
	assert.equal(refused, "refused");
	assert.equal(kills, 0);

	let alive = true;
	const stopped = await warp.stopWarpProxy({
		probe: async () => (alive ? { ok: true } : undefined),
		recorded: () => ({ pid: 4242, bin }),
		exeOf: () => undefined,
		kill: () => {
			alive = false;
		},
		sleep: async () => undefined,
		attempts: 2,
	});
	assert.equal(stopped, "stopped");
});
