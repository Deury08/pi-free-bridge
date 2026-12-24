// Recycle with the WARP proxy down (odd/tasks/warp-recycle-proxy-down.md, S1-S3).
//
// Run: node --test test/warp-recycle-proxy-down.test.mjs
//
// No socket is bound, no process is spawned and no network is reached: fetch is
// stubbed, HOME is a scratch directory, and the command handler is driven
// through the registered `free-bridge-warp-recycle` command. The relay and the
// proxy live on ports the test owns (never 8788/8789/8317).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "pfb-warp-recycle-proxy-down-"));
const RELAY_PORT = "19288";
const WARP_HOST = "127.0.0.1";
const WARP_PORT = "19281";
const REMOTE_WARP_HOST = "192.0.2.1";
const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"FREE_BRIDGE_STATE_DIR",
	"PI_FREE_BRIDGE_WARP_MODE",
	"RELAY_WARP_MODE",
	"PI_FREE_BRIDGE_RELAY_PORT",
	"PI_FREE_BRIDGE_WARP_BIN",
	"PI_FREE_BRIDGE_BUN",
	"PI_FREE_BRIDGE_DRY_RUN",
	"PI_FREE_BRIDGE_SKIP_CATALOG",
	"PI_FREE_BRIDGE_SELF_REPAIR",
];
const previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;

const bridgeConfigPath = join(scratch, ".pi", "agent", "pi-free-bridge.json");
const warpConfigPath = join(scratch, ".pi", "agent", "pi-free-bridge", "warp", "config.json");
const fakeWarpBin = join(scratch, "fake-warp-minimal");

function restoreEnvironment() {
	for (const key of ENV_KEYS) {
		const previous = previousEnv[key];
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	}
	globalThis.fetch = realFetch;
}

process.env.HOME = scratch;
process.env.USERPROFILE = scratch;
delete process.env.FREE_BRIDGE_STATE_DIR;
delete process.env.PI_FREE_BRIDGE_WARP_MODE;
delete process.env.RELAY_WARP_MODE;
process.env.PI_FREE_BRIDGE_RELAY_PORT = RELAY_PORT;
delete process.env.PI_FREE_BRIDGE_WARP_BIN;
delete process.env.PI_FREE_BRIDGE_BUN;
process.env.PI_FREE_BRIDGE_DRY_RUN = "1";
process.env.PI_FREE_BRIDGE_SKIP_CATALOG = "1";
process.env.PI_FREE_BRIDGE_SELF_REPAIR = "0";

const fetchCalls = [];
let fetchHandler = async (url) => {
	if (url.startsWith("https://api.github.com/")) {
		return new Response(JSON.stringify({ tag_name: "v0.8.6" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}
	throw new Error(`warp-recycle-proxy-down test attempted an unstubbed fetch: ${url}`);
};

globalThis.fetch = async (input, init) => {
	const url = String(typeof input === "string" ? input : (input?.url ?? input));
	fetchCalls.push({ url, method: String(init?.method ?? "GET").toUpperCase() });
	return fetchHandler(url, init);
};

let releaseMod;
try {
	releaseMod = await import("../index.ts");
} catch (error) {
	restoreEnvironment();
	rmSync(scratch, { recursive: true, force: true });
	throw error;
}

test.after(() => {
	restoreEnvironment();
	delete globalThis[Symbol.for("pi-free-bridge:registered")];
	delete globalThis[Symbol.for("pi-free-bridge:activation")];
	rmSync(scratch, { recursive: true, force: true });
});

function writeWarpConfig(listen) {
	mkdirSync(dirname(warpConfigPath), { recursive: true });
	writeFileSync(warpConfigPath, `${JSON.stringify({ listen }, null, 2)}\n`);
}

function writeBridgeConfig(value) {
	mkdirSync(dirname(bridgeConfigPath), { recursive: true });
	writeFileSync(bridgeConfigPath, `${JSON.stringify(value, null, 2)}\n`);
}

function removeBridgeConfig() {
	rmSync(bridgeConfigPath, { force: true });
}

function relayHealthResponse() {
	return new Response(
		JSON.stringify({
			service: "pi-free-bridge-relay",
			ok: true,
			warpMode: "auto",
			warp429Streak: 0,
			warpRecycles: 0,
			lastEgress: "warp",
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

const relayHealthUrl = `http://127.0.0.1:${RELAY_PORT}/health`;
const relayRecycleUrl = `http://127.0.0.1:${RELAY_PORT}/warp/recycle`;

async function activateRecycleHandler() {
	delete globalThis[Symbol.for("pi-free-bridge:registered")];
	delete globalThis[Symbol.for("pi-free-bridge:activation")];
	const commands = {};
	await releaseMod.default({
		registerCommand(name, options) {
			commands[name] = options;
		},
		registerProvider() {},
		registerTool() {},
		on() {},
		config: {},
		ui: { notify() {} },
	});
	return commands["free-bridge-warp-recycle"].handler;
}

function makeCtx(notifications) {
	return {
		hasUI: true,
		ui: {
			notify(message, level) {
				notifications.push({ message, level });
			},
			confirm: async () => false,
		},
	};
}

test("runWarpRecycle without a WARP binary does not POST and explains what to do", async () => {
	delete process.env.PI_FREE_BRIDGE_WARP_BIN;
	removeBridgeConfig();
	rmSync(dirname(warpConfigPath), { recursive: true, force: true });
	fetchCalls.length = 0;
	fetchHandler = async (url) => {
		if (url.startsWith("https://api.github.com/")) {
			return new Response(JSON.stringify({ tag_name: "v0.8.6" }), { status: 200 });
		}
		if (url === relayHealthUrl) return relayHealthResponse();
		throw new Error(`unexpected fetch in no-binary case: ${url}`);
	};

	const handler = await activateRecycleHandler();
	const notifications = [];
	await handler("", makeCtx(notifications));

	assert.equal(
		fetchCalls.some((call) => call.method === "POST" && call.url === relayRecycleUrl),
		false,
		"no binary means no recycle POST to the relay",
	);
	const last = notifications.at(-1);
	assert.ok(last, "the command must notify the user");
	assert.ok(["error", "warning"].includes(last.level), "the missing binary is an error/warning");
	assert.equal(last.message, releaseMod.warpProxyDownRecycleMessage("no_binary"));
	assert.match(last.message, /proxy WARP no responde/);
	assert.match(last.message, /no hay binario/);
	assert.ok(
		last.message.endsWith(
			"Anda a WARP -> Instalar / actualizar WARP (o WARP: on / off) y volve a intentar; nada se rotó.",
		),
		"the copy ends with the exact next step",
	);
});

test("runWarpRecycle does not POST when ensureWarp cannot start the proxy", async () => {
	writeFileSync(fakeWarpBin, "not a real binary\n");
	process.env.PI_FREE_BRIDGE_WARP_BIN = fakeWarpBin;
	removeBridgeConfig();
	// A remote target cannot be started from here, so ensureWarp() returns false
	// without spawning or binding anything.
	writeWarpConfig(`${REMOTE_WARP_HOST}:${WARP_PORT}`);
	fetchCalls.length = 0;
	fetchHandler = async (url) => {
		if (url.startsWith("https://api.github.com/")) {
			return new Response(JSON.stringify({ tag_name: "v0.8.6" }), { status: 200 });
		}
		if (url === relayHealthUrl) return relayHealthResponse();
		if (url.startsWith(`http://${REMOTE_WARP_HOST}:${WARP_PORT}/`)) {
			throw new TypeError("proxy unreachable");
		}
		throw new Error(`unexpected fetch in ensureWarp-failure case: ${url}`);
	};

	const handler = await activateRecycleHandler();
	const notifications = [];
	await handler("", makeCtx(notifications));

	assert.equal(
		fetchCalls.some((call) => call.method === "POST" && call.url === relayRecycleUrl),
		false,
		"a proxy that could not be started is not asked to recycle",
	);
	assert.ok(
		fetchCalls.some((call) => call.url.startsWith(`http://${REMOTE_WARP_HOST}:${WARP_PORT}/`)),
		"ensureWarp was attempted before refusing",
	);
	const last = notifications.at(-1);
	assert.ok(last, "the command must notify the user");
	assert.ok(["error", "warning"].includes(last.level));
	assert.equal(last.message, releaseMod.warpProxyDownRecycleMessage("not_started"));
	assert.match(last.message, /proxy WARP no responde/);
	assert.match(last.message, /no se pudo arrancar/);
	assert.ok(
		last.message.endsWith(
			"Anda a WARP -> Instalar / actualizar WARP (o WARP: on / off) y volve a intentar; nada se rotó.",
		),
	);
});

test("runWarpRecycle prints the proxy_down footer when the relay refuses with that reason", async () => {
	writeFileSync(fakeWarpBin, "not a real binary\n");
	process.env.PI_FREE_BRIDGE_WARP_BIN = fakeWarpBin;
	removeBridgeConfig();
	writeWarpConfig(`${WARP_HOST}:${WARP_PORT}`);
	fetchCalls.length = 0;
	fetchHandler = async (url, init) => {
		if (url.startsWith("https://api.github.com/")) {
			return new Response(JSON.stringify({ tag_name: "v0.8.6" }), { status: 200 });
		}
		if (url === relayHealthUrl) return relayHealthResponse();
		if (url === `http://${WARP_HOST}:${WARP_PORT}/health`) {
			return new Response(JSON.stringify({ active: 1, ok: true, recycling: false, exits: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		if (url === relayRecycleUrl && String(init?.method ?? "").toUpperCase() === "POST") {
			return new Response(
				JSON.stringify({
					ok: false,
					rotated: false,
					usable: null,
					reason: "proxy_down",
					steps: [{ action: "recycle", outcome: "degraded", usable: null }],
					warpRecycles: 0,
					warp429Streak: 0,
				}),
				{ status: 409, headers: { "content-type": "application/json" } },
			);
		}
		throw new Error(`unexpected fetch in relay-refusal case: ${url}`);
	};

	const handler = await activateRecycleHandler();
	const notifications = [];
	await handler("", makeCtx(notifications));

	const posts = fetchCalls.filter((call) => call.method === "POST" && call.url === relayRecycleUrl);
	assert.equal(posts.length, 1, "ensureWarp succeeded and the relay was asked once");
	const last = notifications.at(-1);
	assert.ok(last, "the command must notify the user");
	assert.equal(last.level, "error");
	assert.match(last.message, /stopped \(proxy_down\)/, "the relay's own reason is shown in the result line");
	assert.match(
		last.message,
		/proxy_down    el proxy WARP no contesta — arrancalo o reinstalalo con WARP -> Instalar \/ actualizar WARP\./,
		"the proxy_down footer explains the proxy is down and how to fix it",
	);
	assert.match(
		last.message,
		/not_confirmed  the proxy took the POST but never showed a new exit\./,
		"the existing reason lines stay unchanged",
	);
});
