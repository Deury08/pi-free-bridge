// Pi adapter menu tuning + web panel link (odd/tasks/menu-warp-tuning.md T1, S1-S3).
//
// Run: node --test test/menu-warp-tuning.test.mjs
//
// No socket is bound and no browser is launched: fetch is stubbed, the config
// files live under a scratch HOME, and the panel opener is injected in the
// notification test. The menu itself is driven through the registered
// `free-bridge` handler, so the rows the owner sees are asserted where the user
// actually picks them.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "pfb-menu-warp-tuning-"));
const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"FREE_BRIDGE_STATE_DIR",
	"PI_FREE_BRIDGE_WARP_MODE",
	"RELAY_WARP_MODE",
	"PI_FREE_BRIDGE_RELAY_PORT",
	"PI_FREE_BRIDGE_BUN",
	"PI_FREE_BRIDGE_DRY_RUN",
	"PI_FREE_BRIDGE_SKIP_CATALOG",
];
const previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;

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
delete process.env.PI_FREE_BRIDGE_RELAY_PORT;
// A runnable relay is what makes the WARP sector visible on any CI host, even
// one with no Bun on PATH. Nothing is spawned under DRY_RUN=1.
process.env.PI_FREE_BRIDGE_BUN = process.execPath;
process.env.PI_FREE_BRIDGE_DRY_RUN = "1";
process.env.PI_FREE_BRIDGE_SKIP_CATALOG = "1";

let proxyHealthBody = {};
const fetchCalls = [];
globalThis.fetch = async (input) => {
	const url = String(typeof input === "string" ? input : (input?.url ?? input));
	fetchCalls.push(url);
	if (url.startsWith("https://api.github.com/")) {
		return new Response(JSON.stringify({ tag_name: "v0.8.6" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}
	if (/^http:\/\/127\.0\.0\.1:8789\/health$/.test(url)) {
		return new Response(JSON.stringify(proxyHealthBody), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}
	throw new Error(`menu-warp-tuning test attempted an unstubbed fetch: ${url}`);
};

let relayModule;
let coreRelayModule;
let menuCoreModule;
let releaseMod;
try {
	relayModule = await import("../relay.mjs");
	coreRelayModule = await import("../core/relay.mjs");
	menuCoreModule = await import("../core/menu.mjs");
	releaseMod = await import("../index.ts");
} catch (error) {
	restoreEnvironment();
	rmSync(scratch, { recursive: true, force: true });
	throw error;
}

const bridgeConfigPath = coreRelayModule.BRIDGE_CONFIG_PATH();
const proxyConfigPath = coreRelayModule.warpConfigPath();

function resetConfigFiles() {
	rmSync(bridgeConfigPath, { force: true });
	rmSync(proxyConfigPath, { force: true });
	mkdirSync(dirname(bridgeConfigPath), { recursive: true });
	mkdirSync(dirname(proxyConfigPath), { recursive: true });
}

function writeConfig(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readConfig(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

async function activateMenuHandler() {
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
	return commands["free-bridge"].handler;
}

function menuCtx({ selects = [], inputs = [], notifications = [] } = {}) {
	let selectCall = 0;
	let inputCall = 0;
	return {
		ctx: {
			hasUI: true,
			ui: {
				notify(message, level) {
					notifications.push({ message, level });
				},
				confirm: async () => false,
				select: async (_title, options) => {
					const answer = selects[selectCall++];
					return typeof answer === "function" ? answer(options) : answer;
				},
				input: async (title, placeholder) => {
					const answer = inputs[inputCall++];
					return typeof answer === "function" ? answer({ title, placeholder }) : answer;
				},
			},
		},
		notifications,
	};
}

test.after(() => {
	delete globalThis[Symbol.for("pi-free-bridge:registered")];
	delete globalThis[Symbol.for("pi-free-bridge:activation")];
	restoreEnvironment();
	rmSync(scratch, { recursive: true, force: true });
});

test("relay.mjs re-exports the moved WARP tuning helpers from core/relay.mjs", () => {
	for (const name of ["MAX_WARP_TUNING_VALUE", "normalizeWarpMaxExits", "readWarpPoolSize", "writeWarpPoolSize"]) {
		assert.ok(name in relayModule, `relay.mjs still exports ${name}`);
		assert.ok(name in coreRelayModule, `core/relay.mjs exports ${name}`);
		assert.equal(relayModule[name], coreRelayModule[name], `${name} is the core definition, not a second copy`);
	}
	// The helpers that stayed local still exist on the same named surface.
	assert.equal(typeof relayModule.capWarpExits, "function");
	assert.equal(typeof relayModule.readFileWarpMaxExits, "function");
});

test("the WARP sector carries both tuning rows, and the panel row is below the menu", () => {
	const { MENU_SECTIONS, MENU_WARP_MAX_EXITS, MENU_WARP_POOL_SIZE } = releaseMod;
	const warp = MENU_SECTIONS.find((section) => section.label === "WARP");
	assert.ok(warp, "the WARP sector exists");
	assert.ok(warp.actions.includes(MENU_WARP_MAX_EXITS), "the exit cap row is in WARP");
	assert.ok(warp.actions.includes(MENU_WARP_POOL_SIZE), "the proxy pool row is in WARP");

	const port = coreRelayModule.RELAY_PORT;
	const entry = releaseMod.panelMenuEntry(port);
	assert.equal(entry.url, menuCoreModule.panelUrl(port));
	assert.ok(entry.label.includes(menuCoreModule.panelUrl(port)), "the label carries the panel URL");
});

test("the menu offers the panel link even with the relay down, as the last row", async () => {
	resetConfigFiles();
	proxyHealthBody = {};
	const handler = await activateMenuHandler();
	fetchCalls.length = 0;
	const notifications = [];
	const captures = [];
	const { ctx } = menuCtx({
		notifications,
		selects: [
			(options) => {
				captures.push(options);
				return undefined;
			},
		],
	});

	await handler("", ctx);

	const port = coreRelayModule.RELAY_PORT;
	const expected = `${releaseMod.panelMenuEntry(port).label}`;
	assert.equal(captures.length, 1, "opening the menu asks the sector question once");
	const options = captures[0];
	assert.equal(options[options.length - 1], expected, "the panel link is the bottom row of the menu");
	assert.ok(options[options.length - 1].includes(menuCoreModule.panelUrl(port)), "and it carries the panel URL");
	assert.equal(
		fetchCalls.some((url) => url.includes("/health")),
		false,
		"the panel row is shown without asking whether the relay is healthy",
	);
});

test("the tuning rows show the real current values, and absence is not zero", async () => {
	const handler = await activateMenuHandler();

	// Values from the two configuration files.
	resetConfigFiles();
	writeConfig(bridgeConfigPath, { warpMaxExits: 3 });
	writeConfig(proxyConfigPath, { listen: "127.0.0.1:9999", pool_size: 4 });
	proxyHealthBody = {};
	let captures = [];
	const first = menuCtx({
		selects: [
			"WARP",
			(options) => {
				captures = options;
				return undefined;
			},
		],
	});
	await handler("", first.ctx);
	assert.ok(captures.includes("Tope de salidas WARP — ahora: 3"), `exit cap row: ${captures.join(" | ")}`);
	assert.ok(
		captures.includes("Tamaño del pool del proxy WARP — ahora: 4"),
		`pool row reads the proxy config: ${captures.join(" | ")}`,
	);
	assert.equal(captures[captures.length - 1], releaseMod.panelMenuEntry(coreRelayModule.RELAY_PORT).label);

	// Nothing stored and the proxy does not answer: explicit absence, never 0.
	resetConfigFiles();
	proxyHealthBody = {};
	captures = [];
	const second = menuCtx({
		selects: [
			"WARP",
			(options) => {
				captures = options;
				return undefined;
			},
		],
	});
	await handler("", second.ctx);
	assert.ok(captures.includes("Tope de salidas WARP — ahora: sin límite"), `absent cap: ${captures.join(" | ")}`);
	assert.ok(captures.includes("Tamaño del pool del proxy WARP — ahora: sin datos"), `absent pool: ${captures.join(" | ")}`);

	// No proxy config file, but the proxy's health publishes the pool size.
	resetConfigFiles();
	proxyHealthBody = { pool_size: 5 };
	captures = [];
	const third = menuCtx({
		selects: [
			"WARP",
			(options) => {
				captures = options;
				return undefined;
			},
		],
	});
	await handler("", third.ctx);
	assert.ok(
		captures.includes("Tamaño del pool del proxy WARP — ahora: 5"),
		`pool row falls back to the proxy health: ${captures.join(" | ")}`,
	);
});

test("choosing a tuning row prompts, writes the shared config, and warns on refusal", async () => {
	const handler = await activateMenuHandler();

	resetConfigFiles();
	writeConfig(bridgeConfigPath, { keep: true });
	writeConfig(proxyConfigPath, { listen: "127.0.0.1:9999", health_path: "/health" });
	proxyHealthBody = {};

	// Exit cap: prompt comes through ui.input and writes the bridge config.
	const capNotifications = [];
	const capPrompts = [];
	const cap = menuCtx({
		notifications: capNotifications,
		selects: ["WARP", (options) => options.find((label) => label.startsWith("Tope de salidas WARP"))],
		inputs: [
			(prompt) => {
				capPrompts.push(prompt);
				return "7";
			},
		],
	});
	await handler("", cap.ctx);
	assert.equal(capPrompts.length, 1, "the number is asked through Pi's input dialog");
	assert.match(capPrompts[0].title, /1.*64/, "the prompt states the allowed range");
	assert.equal(readConfig(bridgeConfigPath).warpMaxExits, 7);
	assert.equal(readConfig(bridgeConfigPath).keep, true, "other bridge settings are preserved");
	assert.equal(capNotifications.at(-1).level, "info");
	assert.match(capNotifications.at(-1).message, /7/);

	// Proxy pool: writes only pool_size into the proxy's own config.
	const poolNotifications = [];
	const pool = menuCtx({
		notifications: poolNotifications,
		selects: ["WARP", (options) => options.find((label) => label.startsWith("Tamaño del pool del proxy WARP"))],
		inputs: ["9"],
	});
	await handler("", pool.ctx);
	const proxy = readConfig(proxyConfigPath);
	assert.equal(proxy.pool_size, 9);
	assert.equal(proxy.listen, "127.0.0.1:9999", "proxy neighbour keys survive");
	assert.equal(proxy.health_path, "/health");
	assert.equal(poolNotifications.at(-1).level, "info");
	assert.match(poolNotifications.at(-1).message, /9/);

	// Refused input warns and leaves the file untouched.
	const before = readFileSync(bridgeConfigPath, "utf8");
	const refusedNotifications = [];
	const refused = menuCtx({
		notifications: refusedNotifications,
		selects: ["WARP", (options) => options.find((label) => label.startsWith("Tope de salidas WARP"))],
		inputs: ["0"],
	});
	await handler("", refused.ctx);
	assert.equal(readFileSync(bridgeConfigPath, "utf8"), before, "a refused count changes nothing");
	assert.equal(refusedNotifications.at(-1).level, "warning");
});

test("the panel choice reports the opener's own title and lines", async () => {
	const notifications = [];
	const ctx = {
		hasUI: true,
		ui: {
			notify(message, level) {
				notifications.push({ message, level });
			},
			confirm: async () => false,
		},
	};

	let opened = null;
	await releaseMod.openPanelChoice(ctx, "http://127.0.0.1:8788/panel", async (url) => {
		opened = url;
		return { ok: false, title: "No se pudo abrir el panel", lines: ["sin navegador"] };
	});
	assert.equal(opened, "http://127.0.0.1:8788/panel");
	assert.deepEqual(notifications.at(-1), {
		message: "No se pudo abrir el panel\nsin navegador",
		level: "warning",
	});

	await releaseMod.openPanelChoice(ctx, "http://127.0.0.1:8788/panel", async () => ({
		ok: true,
		title: "Panel abierto",
		lines: ["http://127.0.0.1:8788/panel"],
	}));
	assert.deepEqual(notifications.at(-1), {
		message: "Panel abierto\nhttp://127.0.0.1:8788/panel",
		level: "info",
	});
});
