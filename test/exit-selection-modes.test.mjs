// Tests for odd/tasks/exit-selection-modes.md (S1-S5, T1-T4).
//
// Run: node --test test/exit-selection-modes.test.mjs
//
// The defect: the relay names ONE exit per attempt (`proxyUrlWithExit`), but the
// choice was accidental. Every exit is traced at the same moment, so
// `observed_at` ties, the sort is stable, and the FIRST eligible exit always
// wins — with two healthy exits all traffic leaves through one address.
//
// The four rules:
//   S1  several modes, chosen by config, and the mode changes WHICH exit is
//       named — never the parking, the failover, or local/warp routing
//   S2  `fifo`: the pool's first exit is exhausted before the next, in pool order
//   S3  `parallel`: consecutive requests never share an exit, and the sequence is
//       predictable
//   S4  a parked exit leaves the rotation one by one until only one is left, and
//       that last one still serves — the set is never empty
//   S5  WARP is agnostic: the proxy receives only WHICH exit is asked for, as the
//       proxy credential. Nothing else about the request moves.
//
// Every case drives the real request path (`forward`) against a fake network and
// reads the one public channel the choice travels on: the `proxy` the upstream
// request was built with. The mode's own switch is read through the module
// namespace, so this file still loads — and can fail case by case — before that
// switch exists.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { TEST_WARP_PROXY, warpConfig } from "./warp-fixture.mjs";

import * as relayApi from "../relay.mjs";
import {
	forward,
	handle,
	loadQuotaLedgerAtStartup,
	parkQuotaEgress,
	parseQuotaLedger,
	resetWarpStateForTests,
	serializeQuotaLedger,
} from "../relay.mjs";

// ---------------------------------------------------------------------------
// The fake world
// ---------------------------------------------------------------------------

const UPSTREAM = "https://gate.example.test";
// The fixture hands out an address this machine does not serve. Naming the
// live proxy would pass only because `fakeNetwork` intercepts every request, and
// the first bypass would reach production instead of failing.
const PROXY = TEST_WARP_PROXY;
const PATH = "/v1/messages";

const EGRESS_A = "2a09:bac5:3057:aa::11:1eb";
const EGRESS_B = "2a09:bac1:2040:10::4";
const EGRESS_C = "2a09:bac3:40aa:7::9";

/** Three exits on purpose, with TWO orders that disagree: the pool publishes
 *  `warp-a, warp-b, warp-c`, while freshness ranks them `warp-b, warp-c,
 *  warp-a`. Any assertion that passes under both orders would prove nothing. */
const EXITS = [
	{ id: "warp-a", ip: EGRESS_A, ageSeconds: 30 },
	{ id: "warp-b", ip: EGRESS_B, ageSeconds: 10 },
	{ id: "warp-c", ip: EGRESS_C, ageSeconds: 20 },
];

const CONFIG = warpConfig({
	upstream: UPSTREAM,
	warpHealthPath: "/health",
	userAgent: "pi-free-bridge-exit-modes-test",
	apiKey: "test-key",
	session: "ses_exit_selection_modes",
	sessionSource: "test",
	cwd: ".",
	// WARP only: the mode is about which WARP exit is named, and this keeps the
	// local egress out of every assertion.
	warpMode: "on",
	tokenSaver: false,
});

/** The config the relay would build, with (or without) the mode's switch. */
const configWith = (mode) => (mode === undefined ? { ...CONFIG } : { ...CONFIG, warpExitMode: mode });

/** The one channel the choice travels on (S5): the proxy credential is the exit
 *  id with an empty password. Asserted as a whole string, so "which exit" and
 *  "nothing else moved" are one fact. */
const PROXY_HOST = new URL(PROXY).host;
const credentialFor = (exitId) => `http://${exitId}:@${PROXY_HOST}`;
const namedId = (call) => {
	const match = new RegExp(`^http://([A-Za-z0-9_-]+):@${PROXY_HOST.replace(/\./g, "\\.")}$`).exec(
		String(call.proxy ?? ""),
	);
	return match ? match[1] : undefined;
};

const jsonResponse = (payload, status = 200, headers = {}) =>
	new Response(JSON.stringify(payload), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

const poolBody = (now = Date.now()) =>
	EXITS.map((exit) => ({
		id: exit.id,
		state: "healthy",
		served: 0,
		streams: 0,
		ip: exit.ip,
		family: "v6",
		observed_at: Math.floor(now / 1000) - exit.ageSeconds,
	}));

/** The network the relay sees. `/health` declares the structured exits route
 *  (S11 of relay-warp), `/exits` publishes the pool, and every other route is an
 *  answer the caller must expect explicitly. */
function fakeNetwork({ upstream }) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		const target = String(url);
		const call = {
			url: target,
			method: String(opts.method ?? "GET").toUpperCase(),
			proxy: opts.proxy,
			body: typeof opts.body === "string" ? opts.body : undefined,
		};
		calls.push(call);
		if (target === `${PROXY}/health`) {
			return jsonResponse({
				ok: true,
				healthy: EXITS.length,
				capabilities: { exits: true },
				exits: EXITS.map((exit) => `${exit.id} (healthy, served=0, streams=0)`),
			});
		}
		if (target === `${PROXY}/exits`) return jsonResponse(poolBody());
		// A 429 on the way leaves the auto-recycle armed; it is not what these
		// cases are about, so it is answered and never asserted on.
		if (target === `${PROXY}/recycle`) return jsonResponse({ ok: false }, 202);
		if (target === `${PROXY}/swap`) return jsonResponse({ ok: false }, 405);
		if (target.startsWith(UPSTREAM)) return upstream(call);
		throw new Error(`the exit-selection cases expect nothing from ${target}`);
	};
	return {
		calls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

const upstreamCalls = (fake) => fake.calls.filter((call) => call.url.startsWith(UPSTREAM));

function fakeRelayRes() {
	const res = new EventEmitter();
	res.headersSent = false;
	res.writableEnded = false;
	res.status = 0;
	const chunks = [];
	res.writeHead = (status, headers) => {
		res.status = status;
		res.headers = { ...(headers ?? {}) };
		res.headersSent = true;
		return res;
	};
	res.write = (chunk) => (chunks.push(Buffer.from(chunk)), true);
	res.end = (chunk) => {
		if (chunk) chunks.push(Buffer.from(chunk));
		res.writableEnded = true;
		res.emit("close");
		return res;
	};
	res.body = () => Buffer.concat(chunks).toString("utf8");
	return res;
}

const fakeReq = () => Readable.from([Buffer.from(JSON.stringify({ marker: "exit-selection-modes" }))]);

/** One request through the real path. */
async function request(config = CONFIG) {
	const res = fakeRelayRes();
	await forward(fakeReq(), res, PATH, config);
	return res;
}

/** One `/health` body from the real route handler. */
async function health(config = CONFIG) {
	const res = fakeRelayRes();
	await handle({ method: "GET", url: "/health", headers: {}, on() {} }, res, config);
	return JSON.parse(res.body());
}

/** The relay's own ledger helpers write the park; nothing here invents a second
 *  notion of "parked". A restart-style reload is how the process adopts it. */
function parkOnDisk(file, ips, now = Date.now()) {
	let ledger = parseQuotaLedger("");
	for (const ip of ips) {
		ledger = parkQuotaEgress(ledger, { ip, parkedUntil: now + 3_600_000, reason: "gate_429", now });
	}
	writeFileSync(file, serializeQuotaLedger(ledger));
	loadQuotaLedgerAtStartup(file);
}

/** One case: a throwaway ledger, a fake network, and every environment variable
 *  the relay reads restored when it ends. No case touches the real home
 *  directory, a real port, or the internet. */
async function withCase(options, run) {
	const dir = mkdtempSync(join(tmpdir(), "pfb-exit-modes-"));
	const file = join(dir, "quota.json");
	const saved = {
		quota: process.env.RELAY_QUOTA_PATH,
		tokenSaver: process.env.RELAY_TOKEN_SAVER,
	};
	process.env.RELAY_QUOTA_PATH = file;
	process.env.RELAY_TOKEN_SAVER = "0";
	const fake = fakeNetwork(options);
	try {
		resetWarpStateForTests();
		if (options.parked) parkOnDisk(file, options.parked);
		return await run({ file, fake, dir });
	} finally {
		fake.restore();
		resetWarpStateForTests();
		for (const [key, value] of [
			["RELAY_QUOTA_PATH", saved.quota],
			["RELAY_TOKEN_SAVER", saved.tokenSaver],
		]) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The exits named by the requests of one case, in order, one entry per request.
 *  `undefined` means the attempt named nothing (the proxy chooses). */
async function namedSequence(fake, mode, count) {
	const named = [];
	for (let i = 0; i < count; i += 1) {
		const res = await request(configWith(mode));
		assert.equal(res.status, 200, "every case here is a served request");
		const calls = upstreamCalls(fake);
		assert.equal(calls.length, 1, "one attempt per request: the single-attempt path is untouched");
		named.push(namedId(calls[0]));
		fake.calls.length = 0;
	}
	return named;
}

// ---------------------------------------------------------------------------
// S1 — the mode is configuration: one key in the bridge config JSON, read the
// way every other switch of that file is read
// ---------------------------------------------------------------------------

test("S1: the mode is one key in the bridge config JSON — `warpExitMode`, hot-read, no second store", () => {
	assert.deepEqual(
		relayApi.WARP_EXIT_MODES,
		["default", "fifo", "parallel"],
		"today's rule, plus the two modes the request names",
	);
	assert.equal(relayApi.DEFAULT_WARP_EXIT_MODE, "default", "an operator who changes nothing gets today's routing");

	assert.equal(relayApi.normalizeWarpExitMode(" FIFO "), "fifo", "case and padding are the operator's, not a new mode");
	assert.equal(relayApi.normalizeWarpExitMode("parallel"), "parallel");
	assert.equal(relayApi.normalizeWarpExitMode("default"), "default");
	assert.equal(relayApi.normalizeWarpExitMode("round-robin"), undefined, "an unknown name is not a mode");
	assert.equal(relayApi.normalizeWarpExitMode("fresh"), undefined, "the values are the contract's, not a synonym");
	assert.equal(relayApi.normalizeWarpExitMode(undefined), undefined);
	assert.equal(relayApi.normalizeWarpExitMode("nonsense"), undefined, "a bad value is not a routing change");

	// One store, one value: the contract rules an env override OUT, because an
	// absolute env pin over a field the panel writes is a second truth.
	assert.equal(
		relayApi.resolveWarpExitModeHot,
		undefined,
		"there is no env override for this switch, by contract",
	);

	const dir = mkdtempSync(join(tmpdir(), "pfb-exit-modes-config-"));
	try {
		const file = join(dir, "config.json");
		writeFileSync(file, JSON.stringify({ warpExitMode: "fifo", warpMode: "on" }));
		assert.equal(relayApi.readFileWarpExitMode(file), "fifo", "the key the four surfaces write");
		writeFileSync(file, JSON.stringify({ warpMode: "on" }));
		assert.equal(relayApi.readFileWarpExitMode(file), undefined, "the warp switch never doubles as this one");
		writeFileSync(file, JSON.stringify({ warpExitMode: "round-robin" }));
		assert.equal(relayApi.readFileWarpExitMode(file), undefined, "an unknown value is no mode at all");
		writeFileSync(file, "{not json");
		assert.equal(relayApi.readFileWarpExitMode(file), undefined, "an unreadable file is no mode, never a crash");
		assert.equal(relayApi.readFileWarpExitMode(join(dir, "missing.json")), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("S1: the mode is hot-reloadable from that file, and /health publishes which one is in force", async () => {
	await withCase({ upstream: () => jsonResponse({ served: "warp" }) }, async ({ dir }) => {
		const file = join(dir, "config.json");
		writeFileSync(file, JSON.stringify({ warpExitMode: "fifo" }));
		const config = { ...configWith("default"), warpConfigPath: file };

		const first = await health(config);
		assert.equal(first.warpExitMode, "fifo", "the file decides, and /health says so — the panel's only read path");

		writeFileSync(file, JSON.stringify({ warpExitMode: "fifo" }));
		assert.equal((await health(config)).warpExitMode, "fifo", "a re-read per request, as the other switches do");

		// An absent key is normal — it is the default rule — so the last known mode
		// stands instead of the relay guessing one.
		writeFileSync(file, JSON.stringify({ warpMode: "on" }));
		assert.equal((await health(config)).warpExitMode, "fifo", "an absent key is not a mode change");

		// And nothing configured at all is today's rule, spelled out.
		assert.equal((await health(configWith(undefined))).warpExitMode, "default");
	});
});

// ---------------------------------------------------------------------------
// S2 — the default is EXACTLY today's behaviour
// ---------------------------------------------------------------------------

test("S2: with nothing configured the routing is today's — the freshest exit, byte for byte", async () => {
	const today = await withCase({ upstream: () => jsonResponse({ served: "warp" }) }, ({ fake }) =>
		namedSequence(fake, undefined, 3),
	);
	assert.deepEqual(
		today,
		["warp-b", "warp-b", "warp-b"],
		"the freshest exit every time: `warp-b` is the freshest, `warp-a` is first in the pool",
	);

	// The whole request envelope, compared, so a mode cannot change the wire (S5).
	const envelopes = async (mode) =>
		withCase({ upstream: () => jsonResponse({ served: "warp" }) }, async ({ fake }) => {
			const seen = [];
			for (let i = 0; i < 3; i += 1) {
				await request(configWith(mode));
				for (const call of upstreamCalls(fake)) {
					seen.push({ url: call.url, method: call.method, proxy: call.proxy, body: call.body });
				}
				fake.calls.length = 0;
			}
			return seen;
		});
	const asToday = await envelopes(undefined);
	assert.deepEqual(
		asToday.map((call) => call.proxy),
		[credentialFor("warp-b"), credentialFor("warp-b"), credentialFor("warp-b")],
		"the credential is the exit id with an empty password",
	);
	assert.deepEqual(
		asToday.map((call) => call.url),
		[`${UPSTREAM}${PATH}`, `${UPSTREAM}${PATH}`, `${UPSTREAM}${PATH}`],
		"the path the client asked for, unchanged (S5)",
	);
	assert.deepEqual(await envelopes("default"), asToday, "spelling the default changes nothing, byte for byte");
});

// ---------------------------------------------------------------------------
// S2 — fifo: the pool's first exit is exhausted before the next
// ---------------------------------------------------------------------------

test("S2: fifo exhausts the pool's first exit before moving to the next", async () => {
	await withCase({ upstream: () => jsonResponse({ served: "warp" }) }, async ({ fake }) => {
		assert.deepEqual(
			await namedSequence(fake, "fifo", 4),
			["warp-a", "warp-a", "warp-a", "warp-a"],
			"the pool's order, not the freshest stamp: `warp-b` is fresher and is not taken while `warp-a` serves",
		);
	});

	// A park is the only thing that moves it on, and it moves on in pool order.
	await withCase({ parked: [EGRESS_A], upstream: () => jsonResponse({ served: "warp" }) }, async ({ fake }) => {
		assert.deepEqual(
			await namedSequence(fake, "fifo", 2),
			["warp-b", "warp-b"],
			"the next exit in THE POOL'S order, and it is exhausted in turn",
		);
	});
});

// ---------------------------------------------------------------------------
// S3 — parallel: alternating, deterministic, predictable
// ---------------------------------------------------------------------------

test("S3: parallel alternates, so two consecutive requests never name the same exit", async () => {
	await withCase({ upstream: () => jsonResponse({ served: "warp" }) }, async ({ fake }) => {
		assert.deepEqual(
			await namedSequence(fake, "parallel", 4),
			["warp-a", "warp-b", "warp-c", "warp-a"],
			"pool order, one turn each, wrapping at the end",
		);
	});
});

test("S3: the rotation is fixed by the pool, not by chance, and starts over from the pool", async () => {
	await withCase({ upstream: () => jsonResponse({ served: "warp" }) }, async ({ fake }) => {
		assert.deepEqual(await namedSequence(fake, "parallel", 3), ["warp-a", "warp-b", "warp-c"]);
		// Same inputs, same sequence: no randomness, no timing.
		assert.deepEqual(await namedSequence(fake, "parallel", 3), ["warp-a", "warp-b", "warp-c"]);
		// A diagnostic read reports the rotation; it must never consume a turn of it,
		// or watching `/health` would move the traffic.
		assert.equal((await health(configWith("parallel"))).warpExitMode, "parallel");
		assert.deepEqual(await namedSequence(fake, "parallel", 1), ["warp-a"], "a /health read is not a turn");
		// The turn is the relay's own state, so a restart begins at the pool's first
		// exit instead of somewhere a clock put it.
		resetWarpStateForTests();
		assert.deepEqual(await namedSequence(fake, "parallel", 1), ["warp-a"]);
	});
});

// ---------------------------------------------------------------------------
// S4 — parking takes exits out of the rotation, one by one, never all of them
// ---------------------------------------------------------------------------

test("S4: a park takes exits out of the rotation one by one, and the last one keeps serving", async () => {
	await withCase({ upstream: () => jsonResponse({ served: "warp" }) }, async ({ file, fake }) => {
		assert.deepEqual(await namedSequence(fake, "fifo", 2), ["warp-a", "warp-a"], "the pool's first exit serves twice before moving on");

		parkOnDisk(file, [EGRESS_B]);
		// The walk continues AFTER the exit just named (warp-b), so the next turn is
		// warp-c. It is keyed by identity, not by index: with an index the park
		// would re-index the modulus and hand the next turn to the exit the previous
		// request had just used.
		assert.deepEqual(
			await namedSequence(fake, "parallel", 2),
			["warp-c", "warp-a"],
			"a parked exit is not a turn: the walk goes on from where it was, without repeating itself",
		);
		);

		parkOnDisk(file, [EGRESS_A, EGRESS_B]);
		assert.deepEqual(
			await namedSequence(fake, "fifo", 3),
			["warp-c", "warp-c", "warp-c"],
			"one exit left: it keeps serving, so the set is never emptied",
		);
	});
});

// ---------------------------------------------------------------------------
// S4 — every exit parked is today's answer: the LAST one in the order
// ---------------------------------------------------------------------------

test("S4: with every exit parked the last one in the order is still named, in every mode", async () => {
	// A pool that refuses per exit, so the delivered bytes say WHICH exit served.
	const bodies = {
		"warp-a": '{"type":"Refusal","exit":"warp-a"}',
		"warp-b": '{"type":"Refusal","exit":"warp-b"}',
		"warp-c": '{"type":"Refusal","exit":"warp-c"}',
	};
	const upstream = (call) => {
		const id = namedId(call);
		return new Response(id ? bodies[id] : '{"type":"Refusal","exit":"unnamed"}', {
			status: 429,
			headers: { "content-type": "application/json", "retry-after": "3600" },
		});
	};

	for (const mode of [undefined, "fifo", "parallel"]) {
		await withCase({ parked: [EGRESS_A, EGRESS_B, EGRESS_C], upstream }, async ({ fake }) => {
			const res = await request(configWith(mode));
			const calls = upstreamCalls(fake);
			assert.equal(calls.length, 2, `${String(mode)}: the attempt in hand, plus exactly one terminal attempt`);
			assert.equal(calls[0].proxy, PROXY, `${String(mode)}: a fully parked pool is attempted unnamed, as today (S27)`);
			assert.equal(
				calls[1].proxy,
				credentialFor("warp-a"),
				`${String(mode)}: the LAST exit of the order — never nothing, never an empty set`,
			);
			assert.equal(res.status, 429, `${String(mode)}: the pool's own answer is delivered`);
			assert.equal(
				res.body(),
				bodies["warp-a"],
				`${String(mode)}: byte-exact from the exit that actually served`,
			);
		});
	}
});

// ---------------------------------------------------------------------------
// S1 — one store, written by the console and read back by the relay
// ---------------------------------------------------------------------------
//
// The console cannot invent a second truth: `POST /panel/exit-mode` delegates to
// `panelDeps(config).setExitMode`, which writes the SAME key the routing reads,
// and `loadState` publishes the value the relay actually routes with. Both facts
// are asserted here, because a panel that writes a key nothing reads, or renders
// a mode the relay never chose, looks identical to a working one.

/** A dead endpoint on both sides: the panel state reader needs no network, and a
 *  connection refused is the fastest way to say so. */
const DEAD = "http://127.0.0.1:1";

function exitModePanel(initial) {
	const dir = mkdtempSync(join(tmpdir(), "pfb-exit-mode-panel-"));
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify(initial));
	const config = { warpConfigPath: path, warpExitMode: initial.warpExitMode, warpProxy: DEAD, upstream: DEAD, port: 9999 };
	return { dir, path, config, deps: relayApi.panelDeps(config) };
}

test("S1: the console writes `warpExitMode` into the one store and the relay routes with it", async () => {
	const { dir, path, config, deps } = exitModePanel({ warpEnabled: "on", warpExitMode: "fifo" });
	try {
		const result = await deps.setExitMode("parallel");
		assert.equal(result.ok, true, "a valid mode is written, not refused");
		assert.deepEqual(
			JSON.parse(readFileSync(path, "utf8")),
			{ warpEnabled: "on", warpExitMode: "parallel" },
			"the same key the routing reads, and the keys around it survive",
		);
		assert.equal(relayApi.readFileWarpExitMode(path), "parallel", "the reader the relay uses sees the new mode");
		assert.equal(config.warpExitMode, "parallel", "the same process routes on it without a restart (hot reload)");
		const state = await deps.loadState();
		assert.equal(state.warp.warpExitMode, "parallel", "the console shows the mode the relay routes with");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("S1: a mode the relay does not know is refused and the store is untouched", async () => {
	const { dir, path, deps } = exitModePanel({ warpExitMode: "fifo" });
	try {
		const before = readFileSync(path, "utf8");
		const result = await deps.setExitMode("roundrobin");
		assert.equal(result.ok, false, "an unknown mode is a refusal, never a silent default");
		assert.equal(readFileSync(path, "utf8"), before, "a refused mode writes nothing");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("S1: without a config file to write the console refuses instead of pretending", async () => {
	const deps = relayApi.panelDeps({ warpExitMode: "default", warpProxy: DEAD, upstream: DEAD, port: 9999 });
	const result = await deps.setExitMode("fifo");
	assert.equal(result.ok, false, "no store means no write, and the console must say so");
});

// ---------------------------------------------------------------------------
// S3 — the rotation survives a park landing between two requests
// ---------------------------------------------------------------------------
//
// The rotation used to be a numeric turn indexed against the clean set. Parking
// shrinks that set, so the same turn landed on a different exit — and when the
// exit parked was one of the LAST named, the modulus re-picked the exit the
// previous request had just used. Two consecutive requests on one address is the
// concentration S3 exists to remove, triggered by an ordinary 429 park.
test("S3: a park between two requests never repeats the exit just named (parallel)", async () => {
	await withCase({ upstream: () => jsonResponse({ served: "warp" }) }, async ({ file, fake }) => {
		// Turn 2 of three names warp-c; park warp-b, and an index rotation would
		// pick clean[3 % 2] = clean[1] = warp-c again.
		assert.deepEqual(await namedSequence(fake, "parallel", 2), ["warp-a", "warp-b"]);
		assert.deepEqual(await namedSequence(fake, "parallel", 1), ["warp-c"], "turn 2 of three");
		parkOnDisk(file, [EGRESS_B]);
		const [next] = await namedSequence(fake, "parallel", 1);
		assert.notEqual(next, "warp-c", "the exit just named is never handed the next turn");
		assert.equal(next, "warp-a", "the walk continues from warp-c, wrapping past the parked warp-b");
	});
});
