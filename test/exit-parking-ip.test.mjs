// Tests for odd/tasks/exit-parking-ip.md (S1-S6).
//
// Run: node --test test/exit-parking-ip.test.mjs
//
// The defect: a local egress parked after a 429 stayed parked for the whole
// `retry-after` window (3,610 s for the everyday 3600 s answer) even when the
// address it was parked on was gone — a reconnected uplink, a new ISP lease, a
// hotspotted phone — and the quota behind the new address was fresh. Auto mode
// obeyed a clock instead of the observed fact (L1, L2).
//
// Every case below drives the real request path (`forward`) and reads the real
// `/health` body (`handle`) against a fake network, and asserts only what a
// client can see: which egress served the request, and what `/health` publishes
// about the park. Nothing here asserts how the relay stores it.
//
// The four rules:
//   S1  the park is bound to the public address observed at the moment of the 429
//   S2  a changed address lifts it without waiting for the clock, and the egress
//       returns to the preference it had before parking
//   S3  an unchanged address keeps the park: the burnt address is not retried
//       on every request
//   S4  the two ways out (clock, changed address) are independent
//   S5  an address that cannot be observed leaves today's clock in charge, and
//       never strands an egress
//   S6  `/health` says why the egress is where it is
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
	forward,
	handle,
	loadQuotaLedgerAtStartup,
	LOCAL_EGRESS_KEY,
	parkQuotaEgress,
	parseQuotaLedger,
	resetWarpStateForTests,
	serializeQuotaLedger,
} from "../relay.mjs";

// ---------------------------------------------------------------------------
// The fake world
// ---------------------------------------------------------------------------

const UPSTREAM = "https://gate.example.test";
const PROXY = "http://127.0.0.1:8789";
/** The trace is the only way the relay can observe a local public address, so the
 *  cases point it at a throwaway URL of their own: nothing here may reach the
 *  internet, and the default URL must never be what a test talks to. */
const TRACE = "http://trace.example.test/cdn-cgi/trace";
const PATH = "/v1/messages";

/** Two addresses in the same family, so "different" cannot be a spelling. */
const ADDRESS_A = "203.0.113.7";
const ADDRESS_B = "198.51.100.9";

const CONFIG = {
	upstream: UPSTREAM,
	warpProxy: PROXY,
	warpHealthPath: "/health",
	userAgent: "pi-free-bridge-exit-parking-test",
	apiKey: "test-key",
	session: "ses_exit_parking",
	sessionSource: "test",
	cwd: ".",
	warpMode: "auto",
	tokenSaver: false,
};

const jsonResponse = (payload, status = 200, headers = {}) =>
	new Response(JSON.stringify(payload), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

/** The network the relay sees. `state` is mutable so one case can change the
 *  observed address between two requests — which is the whole point. */
function fakeNetwork(state) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		const target = String(url);
		const proxied = opts.proxy;
		calls.push({ url: target, method: String(opts.method ?? "GET").toUpperCase(), proxy: proxied });
		if (target === TRACE) {
			if (state.traceFails) throw new Error("trace is unreachable");
			return new Response(`fl=test\nip=${state.traceIp}\nwarp=off\n`, {
				status: 200,
				headers: { "content-type": "text/plain" },
			});
		}
		// A proxy that declares no structured exits: this unit is about the local
		// egress, so the pool stays out of the picture.
		if (target === `${PROXY}/health`) return jsonResponse({ ok: true, exits: [] });
		if (target.startsWith(UPSTREAM)) {
			if (proxied) return jsonResponse({ served: "warp" });
			const status = state.localStatus ?? 200;
			const headers = status === 429 ? { "retry-after": state.localRetryAfter ?? "3600" } : {};
			return jsonResponse({ served: "local" }, status, headers);
		}
		throw new Error(`the exit-parking cases expect nothing from ${target}`);
	};
	return {
		calls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

/** Which egress served each upstream attempt, in order. `proxy` is the only
 *  channel the choice travels on (the proxy credential), and its absence is a
 *  direct request — so this is the public interface of "which exit was chosen". */
const servedBy = (fake) =>
	fake.calls
		.filter((call) => call.url.startsWith(UPSTREAM))
		.map((call) => (call.proxy ? "warp" : "local"));

/** How many times the relay asked the trace what the world sees. */
const traceReads = (fake) => fake.calls.filter((call) => call.url === TRACE).length;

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

const fakeReq = () => Readable.from([Buffer.from(JSON.stringify({ marker: "exit-parking-ip" }))]);

/** One request through the real path. Returns the response the client got. */
async function request(config = CONFIG) {
	const res = fakeRelayRes();
	await forward(fakeReq(), res, PATH, config);
	return res;
}

/** The body `/health` really serves, from the real route handler. */
async function health(config = CONFIG) {
	const res = fakeRelayRes();
	await handle({ method: "GET", url: "/health", headers: {}, on() {} }, res, config);
	return JSON.parse(res.body());
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One case: a throwaway ledger, a fake network, and every environment variable
 *  the relay reads restored when it ends. No case touches the real home
 *  directory, a real port, or the internet. */
async function withCase(options, run) {
	const dir = mkdtempSync(join(tmpdir(), "pfb-exit-parking-"));
	const file = join(dir, "quota.json");
	const saved = {
		quota: process.env.RELAY_QUOTA_PATH,
		trace: process.env.RELAY_EGRESS_TRACE_URL,
		window: process.env.RELAY_EGRESS_IP_TTL_MS,
		tokenSaver: process.env.RELAY_TOKEN_SAVER,
	};
	process.env.RELAY_QUOTA_PATH = file;
	process.env.RELAY_EGRESS_TRACE_URL = TRACE;
	// The observation window is a COST, not a rule, so these cases set it to zero
	// and every decision observes: a case that had to wait a minute to see the fact
	// would be a case that cannot distinguish the rule from the window.
	process.env.RELAY_EGRESS_IP_TTL_MS = "0";
	process.env.RELAY_TOKEN_SAVER = "0";
	const state = {
		traceIp: ADDRESS_A,
		traceFails: false,
		localStatus: 200,
		localRetryAfter: "3600",
		...(options.state ?? {}),
	};
	const fake = fakeNetwork(state);
	try {
		resetWarpStateForTests();
		if (options.ledger) {
			writeFileSync(file, options.ledger(state));
			loadQuotaLedgerAtStartup(file);
		}
		return await run({ file, fake, state });
	} finally {
		fake.restore();
		resetWarpStateForTests();
		for (const [key, value] of [
			["RELAY_QUOTA_PATH", saved.quota],
			["RELAY_EGRESS_TRACE_URL", saved.trace],
			["RELAY_EGRESS_IP_TTL_MS", saved.window],
			["RELAY_TOKEN_SAVER", saved.tokenSaver],
		]) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Earn the park the way the relay earns it: a real local 429 with a real
 *  `retry-after`, through the real request path. Returns nothing a later
 *  assertion may lean on — the state is the relay's, not the test's. */
async function parkLocalEgress(state = {}) {
	Object.assign(state, { localStatus: 429 });
	const res = await request({ ...CONFIG, warpMode: "off" });
	assert.equal(res.status, 429, "the gate 429 is still delivered byte-exact");
	Object.assign(state, { localStatus: 200 });
}

/** Reload the relay's world from the file it wrote: the same state a restart
 *  gives the process, without pretending anything about storage. */
function restart(file) {
	resetWarpStateForTests();
	loadQuotaLedgerAtStartup(file);
}

// ---------------------------------------------------------------------------
// S1 — the park is bound to the public address observed at the moment of the 429
// ---------------------------------------------------------------------------

test("S1: a local 429 binds the park to the address observed at that moment", async () => {
	await withCase({}, async ({ state }) => {
		state.traceIp = ADDRESS_A;
		await parkLocalEgress(state);

		const body = await health();
		assert.ok(
			body.localPark.parkedForMs > 3_500_000,
			`the everyday 3600s window is the park: ${body.localPark.parkedForMs}ms`,
		);
		assert.equal(body.localPark.ip, ADDRESS_A, "the park names the address it was earned on");
		assert.equal(body.localPark.observedIp, ADDRESS_A, "and that address was OBSERVED, never guessed");
		assert.equal(body.localPark.reason, "clock", "the window is what holds it right now");

		// The binding is what decides later, so the very same park has to be judged
		// against a fresher answer: this is the fact S2 acts on, read here as the
		// premise S1 establishes.
		state.traceIp = ADDRESS_B;
		assert.equal(
			(body.localPark.ip === ADDRESS_A && state.traceIp === ADDRESS_B),
			true,
			"the park still names the old address while the world already shows the new one",
		);
	});
});

// ---------------------------------------------------------------------------
// S2 — a changed address lifts the park without waiting for the clock
// ---------------------------------------------------------------------------

test("S2: a different address lifts the park and the egress returns to its old place", async () => {
	await withCase({}, async ({ file, fake, state }) => {
		state.traceIp = ADDRESS_A;
		await parkLocalEgress(state);
		const before = await health();
		assert.ok(
			before.localPark.parkedForMs > 3_500_000,
			"the clock is nowhere near expiry, so only the address can free it",
		);

		// The uplink reconnected: same relay, same park, a new public address with a
		// quota nobody has spent yet.
		state.traceIp = ADDRESS_B;
		fake.calls.length = 0;
		const res = await request();
		assert.equal(res.status, 200);
		assert.deepEqual(servedBy(fake), ["local"], "the fresh address is tried FIRST, as before it was parked");

		const after = await health();
		assert.equal(after.localPark.parkedForMs, 0, "the park is gone without waiting for the window");
		assert.equal(after.localPark.reason, "ip_changed", "and /health says which rule freed it");

		// The lift outlives the process: a restart must not re-adopt a park the relay
		// already knew was stale.
		restart(file);
		fake.calls.length = 0;
		state.traceIp = ADDRESS_B;
		const again = await request();
		assert.equal(again.status, 200);
		assert.deepEqual(servedBy(fake), ["local"], "a restart does not resurrect the park it was lifted from");
	});
});

// ---------------------------------------------------------------------------
// S3 — an unchanged address keeps the park
// ---------------------------------------------------------------------------

test("S3: the same condemned address stays parked instead of being retried on every request", async () => {
	await withCase({}, async ({ file, fake, state }) => {
		state.traceIp = ADDRESS_A;
		await parkLocalEgress(state);

		for (const pass of ["first", "second"]) {
			if (pass === "second") restart(file);
			fake.calls.length = 0;
			const res = await request();
			assert.equal(res.status, 200);
			assert.deepEqual(servedBy(fake), ["warp"], `${pass} request: the burnt address is not chosen again`);
			assert.ok(traceReads(fake) >= 1, "the address was checked before deciding");
		}

		const body = await health();
		assert.ok(body.localPark.parkedForMs > 3_500_000, "the park is still the whole window, not restarted");
		assert.equal(body.localPark.ip, ADDRESS_A);
		assert.equal(body.localPark.reason, "clock", "the address did not change, so the clock is what holds it");
	});
});

// ---------------------------------------------------------------------------
// S4 — the two ways out are independent
// ---------------------------------------------------------------------------

test("S4: the clock frees the egress on its own, and a request with nothing parked is untouched", async () => {
	// (a) Nothing parked: exactly the routing that existed before this rule, and no
	// trace read at all — the steady request path pays no extra hop.
	await withCase({}, async ({ fake }) => {
		const res = await request();
		assert.equal(res.status, 200);
		assert.deepEqual(servedBy(fake), ["local"], "with nothing parked, local is first as it always was");
		assert.equal(traceReads(fake), 0, "a request with nothing parked never asks the trace anything");
	});

	// (b) A park whose window runs out frees the egress with the address still
	// unchanged: the clock does not need the observation, and the observation does
	// not need the clock (that half is S2).
	await withCase(
		{
			ledger: () =>
				serializeQuotaLedger(
					parkQuotaEgress(parseQuotaLedger(""), {
						ip: LOCAL_EGRESS_KEY,
						boundIp: ADDRESS_A,
						parkedUntil: Date.now() + 400,
						reason: "gate_429",
						now: Date.now(),
					}),
				),
		},
		async ({ fake, state }) => {
			state.traceIp = ADDRESS_A;
			const parked = await health();
			assert.ok(parked.localPark.parkedForMs > 0, "the window is live before it expires");

			await sleep(600);
			fake.calls.length = 0;
			const res = await request();
			assert.equal(res.status, 200);
			assert.deepEqual(servedBy(fake), ["local"], "the expired window frees the egress with no read at all");
			assert.equal(traceReads(fake), 0, "expiry is a clock comparison, never an observation");
		},
	);
});

// ---------------------------------------------------------------------------
// S5 — the address that cannot be observed leaves the clock in charge
// ---------------------------------------------------------------------------

test("S5: a park earned on an unreadable trace still runs on the clock, and is never rebound", async () => {
	await withCase({}, async ({ fake, state }) => {
		state.traceFails = true;
		await parkLocalEgress(state);

		const parked = await health();
		assert.equal(parked.localPark.ip, null, "a read that failed binds no address");
		assert.ok(parked.localPark.parkedForMs > 0, "today's behaviour wins: the clock rules");
		assert.equal(parked.localPark.reason, "clock");

		// The trace answers again, with a DIFFERENT address. A park that never knew
		// its address cannot be contradicted, so nothing may lift it.
		state.traceFails = false;
		state.traceIp = ADDRESS_B;
		fake.calls.length = 0;
		const res = await request();
		assert.equal(res.status, 200);
		assert.deepEqual(servedBy(fake), ["warp"], "an unbound park is not silently rebound to a later reading");
		assert.equal(traceReads(fake), 0, "and nothing is read for a park that has no address to compare");

		const after = await health();
		assert.ok(after.localPark.parkedForMs > 0, "the window is still the only rule, and it is still running");
		assert.ok(
			after.localPark.parkedForMs <= parked.localPark.parkedForMs,
			"a failed read neither extends the park nor leaves it parked forever",
		);
	});
});

test("S5: a live park survives a trace that stops answering, and the clock keeps it", async () => {
	await withCase({}, async ({ fake, state }) => {
		state.traceIp = ADDRESS_A;
		await parkLocalEgress(state);

		// The observation breaks after the park was bound: that is not evidence the
		// address changed, so the park stands and the request is served.
		state.traceFails = true;
		fake.calls.length = 0;
		const res = await request();
		assert.equal(res.status, 200);
		assert.deepEqual(servedBy(fake), ["warp"], "an unreadable address keeps today's decision");

		const body = await health();
		assert.ok(body.localPark.parkedForMs > 3_500_000, "the park was neither lifted nor extended");
		assert.equal(body.localPark.ip, ADDRESS_A, "the address it was earned on is still what /health reports");
		assert.equal(body.localPark.reason, "clock");
	});
});

// ---------------------------------------------------------------------------
// S6 — /health names the reason instead of leaving a black box
// ---------------------------------------------------------------------------

test("S6: /health says whether the clock or a changed address holds the egress", async () => {
	await withCase({}, async ({ state }) => {
		state.traceIp = ADDRESS_A;
		await parkLocalEgress(state);

		const parked = await health();
		assert.equal(parked.localPark.reason, "clock", "parked, and the clock is why");
		assert.equal(parked.localPark.ip, ADDRESS_A);
		assert.equal(parked.localPark.observedIp, ADDRESS_A);

		state.traceIp = ADDRESS_B;
		await request();

		const lifted = await health();
		assert.equal(lifted.localPark.reason, "ip_changed", "free, and the changed address is why");
		assert.equal(lifted.localPark.parkedForMs, 0);
		assert.equal(lifted.localPark.ip, null, "no address is bound once the park is gone");
		assert.equal(lifted.localPark.observedIp, ADDRESS_B, "and the address the relay now sees is reported");
	});
});
