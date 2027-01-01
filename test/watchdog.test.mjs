// Watchdog de salidas (odd/tasks/watchdog.md, S1–S5).
//
// The opt-in timer sends one minimal gate-shaped request through every usable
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
	assert.deepEqual(normalizeWatchdog(undefined), { enabled: false, intervalSeconds: 60, model: "" });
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
	assert.deepEqual(normalizeWatchdog("garbage"), { enabled: false, intervalSeconds: 60, model: "" });
});

test("readFileWatchdog reads the key, and a missing or broken file is undefined", () => {
	const file = join(scratch, "cfg-watchdog.json");
	writeFileSync(file, JSON.stringify({ watchdog: { enabled: true, intervalSeconds: 15, model: "m" } }));
	assert.deepEqual(readFileWatchdog(file), { enabled: true, intervalSeconds: 15, model: "m" });
	writeFileSync(file, JSON.stringify({ warpEnabled: "on" }));
	assert.deepEqual(readFileWatchdog(file), { enabled: false, intervalSeconds: 60, model: "" });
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
