// Watchdog de salidas (odd/tasks/watchdog.md, S1–S5).
//
// The default-on timer sends one minimal gate-shaped request through every usable
// exit; a 429 parks that exit for the configured model and, when the proxy
// declares the hot-exit contract, retires it and asks for a fresh one.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TEST_WARP_PROXY } from "./warp-fixture.mjs";

// isolate HOME before loading relay.mjs: it resolves its paths from it.
const scratch = mkdtempSync(join(tmpdir(), "pfb-watchdog-"));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
process.env.HOME = scratch;
process.env.USERPROFILE = scratch;
const quotaPath = join(scratch, "quota.json");
process.env.RELAY_QUOTA_PATH = quotaPath;
const ECHO_URL = "http://echo.test/ip";
process.env.RELAY_LOCAL_IP_ECHO_URL = ECHO_URL;
for (const name of ["PI_FREE_BRIDGE_WARP_MODE", "RELAY_WARP_MODE", "FREE_BRIDGE_STATE_DIR"]) {
	delete process.env[name];
}

const relay = await import("../relay.mjs");
const {
	normalizeWatchdog,
	readFileWatchdog,
	resetWarpStateForTests,
	watchdogProbeBody,
	watchdogStateForTests,
	watchdogTick,
} = relay;

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	if (previousUserProfile === undefined) delete process.env.USERPROFILE;
	else process.env.USERPROFILE = previousUserProfile;
});

const EGRESS_A = "2a09:bac5:3057:aa::11:1eb";
const EGRESS_B = "2a09:bac1:2040:10::4";

function baseConfig(overrides = {}) {
	return {
		upstream: "https://upstream.test/v1",
		session: "ses_watchdog",
		sessionSource: "harvested",
		cwd: scratch,
		userAgent: "test-ua",
		apiKey: "public",
		wireMode: "v2",
		warpMode: "on",
		warpExitMode: "default",
		warpProxy: TEST_WARP_PROXY,
		warpHealthPath: "/health",
		quotaLedgerPath: quotaPath,
		watchdog: { enabled: true, intervalSeconds: 60, model: "deepseek-v4.1-flash-free" },
		...overrides,
	};
}

function poolBody(now = Date.now()) {
	const nowSec = Math.floor(now / 1000);
	return [
		{ id: "warp-a", state: "healthy", ip: EGRESS_A, observed_at: nowSec - 2 },
		{ id: "warp-b", state: "in_use", ip: EGRESS_B, observed_at: nowSec - 5 },
	];
}

function healthBody({ exitControl = false } = {}) {
	const base = {
		exits: ["warp-a (healthy, served=1)", "warp-b (in_use, served=2)"],
		healthy: 2,
	};
	if (exitControl) base.capabilities = { exit_control: { add: true, remove: true } };
	return base;
}

/** Stub the whole world the tick talks to: `/exits`, `/health`, upstream chat,
 *  the hot-exit verbs and the catalog. `chatStatus` maps exit id → status. */
function mockWorld({ chatStatus = {}, exitControl = false, localIp = "203.0.113.20", retryAfter = "3600" } = {}) {
	const original = globalThis.fetch;
	const calls = [];
	let proxyUrlSeen = [];
	const json = (body, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	globalThis.fetch = async (input, init = {}) => {
		const url = String(typeof input === "string" ? input : (input?.url ?? input));
		calls.push(`${init.method ?? "GET"} ${url}`);
		if (url === `${TEST_WARP_PROXY}/exits` && (init.method ?? "GET") === "GET") {
			return json(poolBody());
		}
		if (url === `${TEST_WARP_PROXY}/health`) {
			return json(healthBody({ exitControl }));
		}
		if (url === ECHO_URL) {
			return json({ ip: localIp });
		}
		if (url.startsWith(`${TEST_WARP_PROXY}/exit/`)) {
			return json({ ok: true, removed: "warp-a" }, 202);
		}
		if (url === `${TEST_WARP_PROXY}/exits` && init.method === "POST") {
			return json({ ok: true, desired: 2 }, 202);
		}
		if (url === "https://upstream.test/v1/chat/completions") {
			const proxy = String(init.proxy ?? "");
			proxyUrlSeen.push(proxy);
			const matched = /^http:\/\/warp-([ab]):@/.exec(proxy);
			const exitId = matched ? `warp-${matched[1]}` : "unknown";
			const status = chatStatus[exitId] ?? 200;
			if (status === 429) {
				return new Response("{}", {
					status: 429,
					headers: { "content-type": "application/json", "retry-after": retryAfter },
				});
			}
			if (status === 200) {
				return new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
			}
			return new Response("{}", { status });
		}
		if (url === "https://upstream.test/v1/models") {
			return json({ data: [] });
		}
		throw new Error(`unexpected fetch in watchdog test: ${init.method ?? "GET"} ${url}`);
	};
	return {
		calls,
		proxyUrls: proxyUrlSeen,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

test("normalizeWatchdog reads the three shapes and clamps the interval", () => {
	assert.deepEqual(normalizeWatchdog(undefined), { enabled: true, intervalSeconds: 60, model: "" });
	assert.deepEqual(normalizeWatchdog(false), { enabled: false, intervalSeconds: 60, model: "" });
	assert.deepEqual(normalizeWatchdog(true), { enabled: true, intervalSeconds: 60, model: "" });
	assert.deepEqual(normalizeWatchdog({ enabled: true, intervalSeconds: 1, model: " m1 " }), {
		enabled: true,
		intervalSeconds: 1,
		model: "m1",
	});
	// Below one second, or not a number: the default interval, never a busy loop.
	assert.equal(normalizeWatchdog({ enabled: true, intervalSeconds: 0 }).intervalSeconds, 60);
	assert.equal(normalizeWatchdog({ enabled: true, intervalSeconds: "x" }).intervalSeconds, 60);
	assert.equal(normalizeWatchdog({ enabled: true, intervalSeconds: 999999999 }).intervalSeconds, 86400);
	assert.deepEqual(normalizeWatchdog("garbage"), { enabled: true, intervalSeconds: 60, model: "" });
});

test("readFileWatchdog reads the key, and a missing or broken file is undefined", () => {
	const file = join(scratch, "cfg-watchdog.json");
	writeFileSync(file, JSON.stringify({ watchdog: { enabled: true, intervalSeconds: 15, model: "m" } }));
	assert.deepEqual(readFileWatchdog(file), { enabled: true, intervalSeconds: 15, model: "m" });
	writeFileSync(file, JSON.stringify({ warpEnabled: "on" }));
	assert.deepEqual(readFileWatchdog(file), { enabled: true, intervalSeconds: 60, model: "" });
	writeFileSync(file, "{not json");
	assert.equal(readFileWatchdog(file), undefined);
	assert.equal(readFileWatchdog(join(scratch, "nope.json")), undefined);
});

test("watchdogProbeBody carries everything the gate reads and asks for one token", () => {
	const parsed = JSON.parse(watchdogProbeBody("m1", scratch));
	assert.equal(parsed.model, "m1");
	assert.equal(parsed.stream, true, "the gate requires stream:true");
	assert.equal(parsed.max_tokens, 1, "a probe spends the least a request can spend");
	assert.equal(parsed.tool_choice, "none");
	assert.deepEqual(
		parsed.tools.map((tool) => tool.function.name),
		["read"],
		"the gate inspects the read tool name",
	);
	const system = parsed.messages.find((m) => m.role === "system");
	assert.match(system.content, /<env>[\s\S]*Working directory:[\s\S]*<\/env>/);
});

test("disabled watchdog never probes; an absent config runs by default", async () => {
	resetWarpStateForTests();
	const world = mockWorld();
	try {
		const off = await watchdogTick(baseConfig({ watchdog: { enabled: false, intervalSeconds: 60, model: "m" } }), Date.now());
		assert.equal(off.ran, false);
		assert.equal(off.reason, "disabled");
		const falseShape = await watchdogTick(baseConfig({ watchdog: false }), Date.now());
		assert.equal(falseShape.reason, "disabled");
		assert.deepEqual(world.calls, [], "no request leaves the process while the watchdog is off");
		resetWarpStateForTests();
		const on = await watchdogTick(baseConfig({ watchdog: undefined }), Date.now());
		assert.notEqual(on.reason, "disabled", "an absent watchdog config is ON by default");
		assert.ok(world.calls.length > 0, "the default-on watchdog reaches the catalog/exits");
	} finally {
		world.restore();
	}
});

test("a tick probes every usable exit; the 429 is parked for the model and the healthy one is not", async () => {
	resetWarpStateForTests();
	try {
		rmSync(quotaPath, { force: true });
	} catch {}
	const world = mockWorld({ chatStatus: { "warp-a": 429, "warp-b": 200 }, exitControl: false });
	try {
		const result = await watchdogTick(baseConfig(), Date.now());
		assert.equal(result.ran, true);
		assert.equal(result.results.length, 2, "every usable exit is probed on each tick");
		const byExit = Object.fromEntries(result.results.map((r) => [r.exitId, r]));
		assert.equal(byExit["warp-a"].status, 429);
		assert.equal(byExit["warp-a"].parked, true);
		assert.equal(byExit["warp-b"].status, 200);
		assert.equal(byExit["warp-b"].parked, false);

		// Both probes carried their exit credential, so the attribution is known.
		assert.equal(world.proxyUrls.length, 2);
		assert.ok(world.proxyUrls.some((url) => url.includes("warp-a:@")));

		// The park landed in the ledger for that exit and that model.
		const ledger = relay.parseQuotaLedger(readFileSync(quotaPath, "utf8"));
		const entry = Object.values(ledger.egresses).find((e) => e && e.exit_id === "warp-a");
		assert.ok(entry, "the 429 exit has a ledger entry");
		const perModel = entry.parked_by_model ?? {};
		assert.ok(
			perModel["deepseek-v4.1-flash-free"] > Date.now(),
			"the park names the configured model, not just the exit",
		);
		assert.equal(entry.parked_until, 0, "the park is scoped to the model, not global");

		// Without the hot-exit contract the relay parks and asks for nothing.
		assert.ok(!world.calls.some((call) => call.startsWith("DELETE ")), "no retire without exit_control");
		assert.ok(
			!world.calls.some((call) => call.startsWith("POST ") && call.includes("/exits")),
			"no add without exit_control",
		);

		const state = watchdogStateForTests();
		assert.equal(state.probes, 2);
		assert.equal(state.parks, 1);
		assert.equal(state.exits["warp-a"].status, 429);
		assert.equal(state.exits["warp-a"].parked, true);
		assert.equal(state.exits["warp-b"].parked, false);
	} finally {
		world.restore();
	}
});

test("with the hot-exit contract, the parked exit is retired and replaced", async () => {
	resetWarpStateForTests();
	try {
		rmSync(quotaPath, { force: true });
	} catch {}
	const world = mockWorld({ chatStatus: { "warp-a": 429, "warp-b": 200 }, exitControl: true });
	try {
		const result = await watchdogTick(baseConfig(), Date.now());
		assert.equal(result.ran, true);
		assert.equal(result.hotExit.length, 1);
		assert.equal(result.hotExit[0].exitId, "warp-a");
		assert.equal(result.hotExit[0].retired, true);
		assert.equal(result.hotExit[0].added, true);
		assert.equal(result.hotExit[0].reason, "long_park");
		assert.ok(
			world.calls.some((call) => call.startsWith("DELETE ") && call.includes("/exit/warp-a?drain=true")),
			"the parked exit is retired with drain",
		);
		assert.ok(
			world.calls.some((call) => call.startsWith("POST ") && call.includes("/exits")),
			"a fresh exit is requested",
		);
	} finally {
		world.restore();
	}
});

test("the interval gates the next tick in seconds, and the panel publishes the watchdog state", async () => {
	resetWarpStateForTests();
	try {
		rmSync(quotaPath, { force: true });
	} catch {}
	const world = mockWorld({ chatStatus: { "warp-a": 200, "warp-b": 200 } });
	try {
		const now = Date.now();
		const first = await watchdogTick(
			baseConfig({ watchdog: { enabled: true, intervalSeconds: 5, model: "deepseek-v4.1-flash-free" } }),
			now,
		);
		assert.equal(first.ran, true);
		const tooSoon = await watchdogTick(
			baseConfig({ watchdog: { enabled: true, intervalSeconds: 5, model: "deepseek-v4.1-flash-free" } }),
			now + 2_000,
		);
		assert.equal(tooSoon.ran, false);
		assert.equal(tooSoon.reason, "not_due");
		const due = await watchdogTick(
			baseConfig({ watchdog: { enabled: true, intervalSeconds: 5, model: "deepseek-v4.1-flash-free" } }),
			now + 5_000,
		);
		assert.equal(due.ran, true);

		const deps = relay.panelDeps(
			baseConfig({
				warpMode: "off",
				watchdog: { enabled: true, intervalSeconds: 5, model: "deepseek-v4.1-flash-free" },
			}),
		);
		const state = await deps.loadState();
		assert.equal(state.watchdog.enabled, true);
		assert.equal(state.watchdog.intervalSeconds, 5);
		assert.equal(state.watchdog.model, "deepseek-v4.1-flash-free");
		assert.equal(state.watchdog.probes, 4, "two ticks of two exits");
		assert.equal(state.watchdog.exits["warp-a"].status, 200);
	} finally {
		world.restore();
	}
});

test("watchdogTick verifies the local IP, publishes it and lifts a local park whose address moved", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	writeFileSync(
		quotaPath,
		JSON.stringify({
			version: 1,
			egresses: {
				local: { parked_until: now + 3_600_000, observed_at: now, reason: "gate_429", hits: 1, local_ip: "198.51.100.7" },
			},
		}),
	);
	relay.loadQuotaLedgerAtStartup();
	const world = mockWorld({ localIp: "203.0.113.20" });
	try {
		const tick = await watchdogTick(
			baseConfig({ warpMode: "auto", watchdog: { enabled: true, intervalSeconds: 60, model: "m1" } }),
			now,
		);
		assert.equal(tick.ran, true);
		assert.equal(tick.localIp, "203.0.113.20");
		assert.equal(tick.localUnparked, true);
		const deps = relay.panelDeps(baseConfig({ warpMode: "auto" }));
		const state = await deps.loadState();
		assert.equal(state.egress.local.ip, "203.0.113.20");
		assert.equal(state.egress.local.parkedForMs, 0, "the moved address lifted the park");
		assert.equal(relay.localIpStateForTests().ip, "203.0.113.20");
		const saved = JSON.parse(readFileSync(quotaPath, "utf8"));
		assert.equal(saved.egresses.local, undefined);
	} finally {
		world.restore();
	}
});

test("verifyLocalIp keeps the local park when the address did not move (or the echo is silent)", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	writeFileSync(
		quotaPath,
		JSON.stringify({
			version: 1,
			egresses: {
				local: { parked_until: now + 3_600_000, observed_at: now, reason: "gate_429", hits: 1, local_ip: "203.0.113.20" },
			},
		}),
	);
	relay.loadQuotaLedgerAtStartup();
	const same = await relay.verifyLocalIp({ now, echo: async () => "203.0.113.20" });
	assert.equal(same.unparked, false);
	const silent = await relay.verifyLocalIp({ now, echo: async () => undefined });
	assert.equal(silent.checked, false);
	assert.equal("ip" in silent, false, "an unchecked sample never present a stale address");
	const broken = await relay.verifyLocalIp({ now, echo: async () => { throw new Error("echo down"); } });
	assert.deepEqual(broken, { checked: false, unparked: false });
	const deps = relay.panelDeps(baseConfig({ warpMode: "auto" }));
	const state = await deps.loadState();
	assert.ok(state.egress.local.parkedForMs > 0, "no evidence never lifts the park");
	assert.equal(state.egress.local.ip, "203.0.113.20");
});

test("watchdogTick samples the local IP even when no model resolves", async () => {
	resetWarpStateForTests();
	rmSync(quotaPath, { force: true });
	const now = Date.now();
	const world = mockWorld({ localIp: "203.0.113.21" });
	try {
		const tick = await watchdogTick(
			baseConfig({ warpMode: "auto", watchdog: { enabled: true, intervalSeconds: 60, model: "" } }),
			now,
		);
		assert.equal(tick.ran, false);
		assert.equal(tick.reason, "no_model");
		assert.equal(tick.localIp, "203.0.113.21");
		assert.equal(tick.localUnparked, false);
		assert.equal(relay.localIpStateForTests().ip, "203.0.113.21");
		const deps = relay.panelDeps(baseConfig({ warpMode: "off" }));
		const state = await deps.loadState();
		assert.equal(state.egress.now.kind, "local");
		assert.equal(state.egress.now.ip, "203.0.113.21");
		assert.equal(state.egress.now.ipCheckedAt, now);
	} finally {
		world.restore();
	}
});

test("verifyLocalIp confirms a moved address before lifting a live park", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	writeFileSync(
		quotaPath,
		JSON.stringify({
			version: 1,
			egresses: {
				local: { parked_until: now + 3_600_000, observed_at: now, reason: "gate_429", hits: 1, local_ip: "198.51.100.7" },
			},
		}),
	);
	relay.loadQuotaLedgerAtStartup();
	const samples = ["203.0.113.20", "198.51.100.7"];
	const flapping = await relay.verifyLocalIp({ now, echo: async () => samples.shift() });
	assert.deepEqual(flapping, { checked: false, unparked: false });
	const deps = relay.panelDeps(baseConfig({ warpMode: "auto" }));
	const parked = await deps.loadState();
	assert.ok(parked.egress.local.parkedForMs > 0, "one flapping sample never lifts the park");
	const confirmed = await relay.verifyLocalIp({ now: now + 1, echo: async () => "203.0.113.20" });
	assert.equal(confirmed.checked, true);
	assert.equal(confirmed.unparked, true);
	assert.equal(relay.localIpStateForTests().ip, "203.0.113.20");
});

test("loadQuotaLedgerAtStartup seeds the observed local IP from the ledger", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	writeFileSync(
		quotaPath,
		JSON.stringify({
			version: 1,
			egresses: {
				local: { parked_until: now + 3_600_000, observed_at: now - 1_000, reason: "gate_429", hits: 1, local_ip: "203.0.113.40" },
			},
		}),
	);
	relay.loadQuotaLedgerAtStartup();
	const deps = relay.panelDeps(baseConfig({ warpMode: "off" }));
	const state = await deps.loadState();
	assert.equal(state.egress.local.ip, "203.0.113.40");
	assert.equal(state.egress.now.kind, "local");
	assert.equal(state.egress.now.ip, "203.0.113.40");
	assert.equal(state.egress.now.ipCheckedAt, now - 1_000);
});

test("the watchdog throttles the public-IP echo to the local-park recheck cadence", async () => {
	resetWarpStateForTests();
	rmSync(quotaPath, { force: true });
	const world = mockWorld({ localIp: "203.0.113.30" });
	try {
		const now = Date.now();
		const cfg = baseConfig({ warpMode: "auto", watchdog: { enabled: true, intervalSeconds: 5, model: "m1" } });
		await watchdogTick(cfg, now);
		await watchdogTick(cfg, now + 5_000);
		assert.equal(world.calls.filter((call) => call === "GET " + ECHO_URL).length, 1, "a second tick within the window skips the echo");
		await watchdogTick(cfg, now + relay.LOCAL_PARK_RECHECK_MS);
		assert.equal(world.calls.filter((call) => call === "GET " + ECHO_URL).length, 2, "the echo runs again once the window elapses");
	} finally {
		world.restore();
	}
});

test("normalizeWarpPool defaults, clamps and refuses out-of-range values", () => {
	assert.deepEqual(relay.normalizeWarpPool(undefined), {
		minParkSecondsToReplace: 600,
		minUsableExits: 1,
		maxReplacesPerTick: 2,
	});
	assert.deepEqual(relay.normalizeWarpPool({ minParkSecondsToReplace: 0, minUsableExits: 0, maxReplacesPerTick: 0 }), {
		minParkSecondsToReplace: 0,
		minUsableExits: 0,
		maxReplacesPerTick: 0,
	});
	const bad = relay.normalizeWarpPool({ minParkSecondsToReplace: -1, minUsableExits: 999, maxReplacesPerTick: "x" });
	assert.deepEqual(bad, { minParkSecondsToReplace: 600, minUsableExits: 1, maxReplacesPerTick: 2 });
});

test("replacePolicyForParkedExit waits out short parks and only enforces the pool floor", () => {
	assert.deepEqual(relay.replacePolicyForParkedExit({ remainingMs: 60_000, usableAfterPark: 3 }), {
		replace: false,
		reason: "short_park",
	});
	assert.deepEqual(relay.replacePolicyForParkedExit({ remainingMs: 600_000, usableAfterPark: 3 }), {
		replace: false,
		reason: "short_park",
	});
	assert.deepEqual(relay.replacePolicyForParkedExit({ remainingMs: 600_001, usableAfterPark: 3 }), {
		replace: true,
		reason: "long_park",
	});
	assert.deepEqual(relay.replacePolicyForParkedExit({ remainingMs: 3_600_000, usableAfterPark: 0 }), {
		replace: true,
		reason: "long_park",
	});
	assert.deepEqual(relay.replacePolicyForParkedExit({ remainingMs: undefined, usableAfterPark: 0 }), {
		replace: true,
		reason: "long_park",
	});
	assert.deepEqual(
		relay.replacePolicyForParkedExit({ remainingMs: 3_600_000, usableAfterPark: 0, pool: { minUsableExits: 2 } }),
		{ replace: false, reason: "pool_floor" },
	);
});

test("watchdogTick parks a short-parked exit without retiring it, and caps replacements per tick", async () => {
	resetWarpStateForTests();
	rmSync(quotaPath, { force: true });
	const shortWorld = mockWorld({ chatStatus: { "warp-a": 429, "warp-b": 200 }, exitControl: true, retryAfter: "120" });
	try {
		const short = await watchdogTick(baseConfig(), Date.now());
		assert.equal(short.ran, true);
		assert.equal(short.hotExit.length, 1);
		assert.equal(short.hotExit[0].retired, false);
		assert.equal(short.hotExit[0].reason, "short_park");
		assert.ok(!shortWorld.calls.some((call) => call.startsWith("DELETE ")), "short park is never retired");
		assert.ok(!shortWorld.calls.some((call) => call.startsWith("POST ") && call.includes("/exits")));
	} finally {
		shortWorld.restore();
	}

	resetWarpStateForTests();
	rmSync(quotaPath, { force: true });
	const cappedWorld = mockWorld({ chatStatus: { "warp-a": 429, "warp-b": 429 }, exitControl: true });
	try {
		const capped = await watchdogTick(baseConfig({ warpPool: { maxReplacesPerTick: 1 } }), Date.now());
		assert.equal(capped.ran, true);
		assert.equal(capped.hotExit.length, 2);
		assert.equal(capped.hotExit[0].retired, true);
		assert.equal(capped.hotExit[1].retired, false);
		assert.equal(capped.hotExit[1].reason, "tick_cap");
		assert.equal(
			cappedWorld.calls.filter((call) => call.startsWith("DELETE ")).length,
			1,
			"only one exit is retired under the tick cap",
		);
	} finally {
		cappedWorld.restore();
	}
});

test("panelDeps.setWarpPool persists the policy and publishes it in the panel state", async () => {
	const cfgPath = join(scratch, "cfg-pool.json");
	writeFileSync(cfgPath, JSON.stringify({ warpEnabled: "on" }));
	const deps = relay.panelDeps(baseConfig({ warpConfigPath: cfgPath }));
	const res = await deps.setWarpPool({ minParkSecondsToReplace: 900, maxReplacesPerTick: 1 });
	assert.equal(res.ok, true);
	const saved = JSON.parse(readFileSync(cfgPath, "utf8"));
	assert.deepEqual(saved.warpPool, { minParkSecondsToReplace: 900, minUsableExits: 1, maxReplacesPerTick: 1 });
	const state = await deps.loadState();
	assert.deepEqual(state.settings.warpPool, saved.warpPool);
});
