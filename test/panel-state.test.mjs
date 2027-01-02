// Panel state (odd/tasks/panel-vivo.md T1, S3-S4).
//
// `panelDeps(config).loadState()` is the single read path behind `/panel/state`.
// These tests pin the facts the console renders from it: the pool with a real
// `usable` verdict and usable count, the parked egresses read from the quota
// ledger without mutating it, and the egress the next attempt would use with
// its own parked window.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TEST_WARP_PROXY } from "./warp-fixture.mjs";

// isolate HOME before loading relay.mjs: it resolves its paths from it.
const scratch = mkdtempSync(join(tmpdir(), "pfb-panel-state-"));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
const savedQuotaPath = process.env.RELAY_QUOTA_PATH;
process.env.HOME = scratch;
process.env.USERPROFILE = scratch;
for (const name of [
	"PI_FREE_BRIDGE_WARP_MODE",
	"RELAY_WARP_MODE",
	"FREE_BRIDGE_STATE_DIR",
	"RELAY_QUOTA_PATH",
]) {
	delete process.env[name];
}

const relay = await import("../relay.mjs");
const { panelDeps, parkQuotaEgress, parseQuotaLedger, resetWarpStateForTests, serializeQuotaLedger } = relay;

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	if (previousUserProfile === undefined) delete process.env.USERPROFILE;
	else process.env.USERPROFILE = previousUserProfile;
	if (savedQuotaPath === undefined) delete process.env.RELAY_QUOTA_PATH;
	else process.env.RELAY_QUOTA_PATH = savedQuotaPath;
});

const EGRESS_A = "2a09:bac5:3057:aa::11:1eb";
const EGRESS_B = "2a09:bac1:2040:10::4";
const EGRESS_C = "2a09:bac3:40aa:7::9";
const EGRESS_D = "2a09:bac3:40aa:8::10";

let ledgerCounter = 0;
function ledgerFile() {
	ledgerCounter += 1;
	return join(scratch, `quota-${ledgerCounter}.json`);
}

function writeLedger(file, parks) {
	let ledger = parseQuotaLedger("");
	for (const item of parks) ledger = parkQuotaEgress(ledger, item);
	writeFileSync(file, serializeQuotaLedger(ledger));
	return ledger;
}

/** Answer only `<proxy>/exits` with the pool body; any other request is a bug. */
function mockExits(proxy, body) {
	const original = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (input) => {
		const url = String(typeof input === "string" ? input : (input?.url ?? input));
		calls.push(url);
		if (url === `${proxy}/exits`) {
			return new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		throw new Error(`unexpected fetch in panel-state test: ${url}`);
	};
	return {
		calls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

function poolBody(now = Date.now()) {
	const nowSec = Math.floor(now / 1000);
	return [
		{ id: "warp-a", state: "healthy", ip: EGRESS_A, observed_at: nowSec - 2 },
		{ id: "warp-b", state: "in_use", ip: EGRESS_B, observed_at: nowSec - 8 },
		{ id: "warp-c", state: "healthy", ip: EGRESS_C, observed_at: nowSec - 300 },
		{ id: "warp-d", state: "draining", ip: EGRESS_D, observed_at: nowSec - 2 },
	];
}

test("T1 S4: exits carry the real usable verdict and exitsUsable counts them", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	const file = ledgerFile();
	// Park warp-a: a live park is the relay's own eligibility rule too.
	writeLedger(file, [{ ip: EGRESS_A, exitId: "warp-a", parkedUntil: now + 600_000, reason: "gate_429", now }]);
	const mock = mockExits(TEST_WARP_PROXY, poolBody(now));
	try {
		const deps = panelDeps({
			warpProxy: TEST_WARP_PROXY,
			warpMode: "on",
			warpExitMode: "default",
			quotaLedgerPath: file,
			port: 9999,
		});
		const state = await deps.loadState();

		assert.ok(Array.isArray(state.exits), "the pool is published as an array");
		assert.equal(state.exits.length, 4, "every listed exit is present, unusable ones included");
		const byId = Object.fromEntries(state.exits.map((entry) => [entry.id, entry]));
		assert.equal(byId["warp-a"].usable, false, "a healthy fresh exit under a live park is not usable");
		assert.equal(byId["warp-b"].usable, true, "in_use and fresh is usable");
		assert.equal(byId["warp-b"].ip, EGRESS_B);
		assert.equal(byId["warp-b"].state, "in_use");
		assert.equal(byId["warp-b"].parkedForMs, 0);
		assert.deepEqual(byId["warp-b"].parkedByModel, []);
		assert.equal(byId["warp-c"].usable, false, "a stale observed_at is not usable");
		assert.equal(byId["warp-d"].usable, false, "draining is not usable");
		assert.ok(byId["warp-a"].parkedForMs > 0, "the parked exit carries its remaining window");
		assert.equal(state.warp.exitsUsable, 1, "the count is the number of exits the relay could actually use");
	} finally {
		mock.restore();
	}
});

test("T1 S3: parked lists the ledger egresses, models and windows, and never mutates the file", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	const file = ledgerFile();
	writeLedger(file, [
		{ ip: "local", parkedUntil: now + 30_000, reason: "gate_429", now },
		{
			ip: EGRESS_A,
			exitId: "warp-a",
			parkedUntil: now + 600_000,
			reason: "gate_429",
			now,
		},
		{ model: "flint-v1.1-free", ip: EGRESS_A, exitId: "warp-a", parkedUntil: now + 900_000, reason: "gate_429", now },
		{ model: "model-only", ip: EGRESS_B, exitId: "warp-b", parkedUntil: now + 120_000, reason: "gate_429", now },
	]);
	const before = readFileSync(file, "utf8");
	const mock = mockExits(TEST_WARP_PROXY, []);
	try {
		const deps = panelDeps({
			warpProxy: TEST_WARP_PROXY,
			warpMode: "off",
			quotaLedgerPath: file,
			port: 9999,
		});
		const state = await deps.loadState();

		assert.ok(Array.isArray(state.parked), "parked is an array");
		assert.deepEqual(
			state.parked.map((entry) => entry.egress),
			[EGRESS_A, EGRESS_B, "local"],
			"sorted by remaining window, largest first",
		);
		for (let index = 1; index < state.parked.length; index += 1) {
			assert.ok(
				state.parked[index - 1].remainingMs >= state.parked[index].remainingMs,
				"remainingMs is descending",
			);
		}
		const a = state.parked[0];
		assert.equal(a.exitId, "warp-a");
		assert.equal(a.reason, "gate_429");
		assert.equal(a.hits, 2, "hits counts the repeated parks on that egress");
		assert.equal(typeof a.parkedUntil, "number");
		assert.ok(a.remainingMs > 800_000, "the longest deadline is the one the panel reports");
		const flint = a.models.find((model) => model.model === "flint-v1.1-free");
		assert.ok(flint, "the per-model park is listed");
		assert.ok(flint.untilMs > now);
		assert.ok(flint.remainingMs > 0);

		const b = state.parked[1];
		assert.equal(b.models.length, 1);
		assert.equal(b.models[0].model, "model-only");
		assert.ok(b.remainingMs > 0, "a model-only park still carries its window");

		const local = state.parked[2];
		assert.equal(local.egress, "local");
		assert.ok(local.remainingMs > 0 && local.remainingMs <= 30_000);

		assert.equal(readFileSync(file, "utf8"), before, "reading state never writes or prunes the ledger");
	} finally {
		mock.restore();
	}
});

test("T1 S4: egress.now is local when WARP is off or the pool is empty, with the local parked state", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	const file = ledgerFile();
	writeLedger(file, [{ ip: "local", parkedUntil: now + 45_000, reason: "gate_429", now }]);
	try {
		const offMock = mockExits(TEST_WARP_PROXY, poolBody(now));
		try {
			const off = await panelDeps({
				warpProxy: TEST_WARP_PROXY,
				warpMode: "off",
				quotaLedgerPath: file,
				port: 9999,
			}).loadState();
			assert.equal(off.egress.now.kind, "local", "WARP off means the machine egress is current");
			assert.equal(off.egress.now.parked, true, "and it says the local IP is parked");
			assert.ok(off.egress.now.parkedForMs > 0 && off.egress.now.parkedForMs <= 45_000);
			assert.equal(off.egress.local.key, "local");
			assert.ok(off.egress.local.parkedForMs > 0);
			assert.deepEqual(off.egress.local.parkedByModel, []);
			assert.equal(off.relay.localParkedForMs, off.egress.local.parkedForMs);
			assert.equal(off.relay.gate429?.cause, "egress_parked");
		} finally {
			offMock.restore();
		}

		resetWarpStateForTests();
		const emptyMock = mockExits(TEST_WARP_PROXY, []);
		try {
			const empty = await panelDeps({
				warpProxy: TEST_WARP_PROXY,
				warpMode: "on",
				quotaLedgerPath: ledgerFile(),
				port: 9999,
			}).loadState();
			assert.equal(empty.egress.now.kind, "local", "no exits means no WARP egress to report");
			assert.equal(empty.egress.now.parked, false, "an unparked local egress is clearly not parked");
			assert.equal(empty.egress.now.parkedForMs, 0);
			assert.equal(empty.relay.localParkedForMs, 0);
			assert.notEqual(empty.relay.gate429?.cause, "egress_parked");
		} finally {
			emptyMock.restore();
		}
	} finally {
		/* restored per mock */
	}
});

test("T1 S4: egress.now names the WARP exit the next attempt would use and whether it is parked", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	const file = ledgerFile();
	writeLedger(file, []);
	const mock = mockExits(TEST_WARP_PROXY, poolBody(now));
	try {
		const config = {
			warpProxy: TEST_WARP_PROXY,
			warpMode: "on",
			warpExitMode: "default",
			quotaLedgerPath: file,
			port: 9999,
		};
		const free = await panelDeps(config).loadState();
		assert.equal(free.egress.now.kind, "warp");
		assert.equal(free.egress.now.exitId, "warp-a", "the default mode names the freshest healthy exit");
		assert.equal(free.egress.now.ip, EGRESS_A);
		assert.equal(free.egress.now.parked, false);
		assert.equal(free.egress.now.parkedForMs, 0);

		// Park the preferred exit: the next attempt falls to the clean one.
		writeLedger(file, [{ ip: EGRESS_A, exitId: "warp-a", parkedUntil: now + 300_000, reason: "gate_429", now }]);
		const moved = await panelDeps(config).loadState();
		assert.equal(moved.egress.now.kind, "warp");
		assert.equal(moved.egress.now.exitId, "warp-b", "a parked exit is skipped while a clean one exists");
		assert.equal(moved.egress.now.ip, EGRESS_B);
		assert.equal(moved.egress.now.parked, false);

		// Every eligible exit parked: the relay still names its last candidate, and
		// that address is the parked one the panel must flag.
		writeLedger(file, [
			{ ip: EGRESS_A, exitId: "warp-a", parkedUntil: now + 300_000, reason: "gate_429", now },
			{ ip: EGRESS_B, exitId: "warp-b", parkedUntil: now + 420_000, reason: "gate_429", now },
		]);
		const allParked = await panelDeps(config).loadState();
		assert.equal(allParked.egress.now.kind, "warp");
		assert.equal(allParked.egress.now.exitId, "warp-b", "the terminal candidate of the ladder's own order");
		assert.equal(allParked.egress.now.parked, true);
		assert.ok(allParked.egress.now.parkedForMs > 0 && allParked.egress.now.parkedForMs <= 420_000);
	} finally {
		mock.restore();
	}
});

test("panelDeps: warpMode off never probes the warp proxy, while an active mode keeps both probes", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	const proxyCalls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (input) => {
		const url = String(typeof input === "string" ? input : (input?.url ?? input));
		if (url === `${TEST_WARP_PROXY}/health`) {
			proxyCalls.push(url);
			return new Response(JSON.stringify({ pool_size: 3 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		if (url === `${TEST_WARP_PROXY}/exits`) {
			proxyCalls.push(url);
			return new Response(JSON.stringify(poolBody(now)), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		throw new Error(`unexpected fetch in panel-state test: ${url}`);
	};
	try {
		const off = await panelDeps({
			warpProxy: TEST_WARP_PROXY,
			warpMode: "off",
			quotaLedgerPath: ledgerFile(),
			port: 9999,
		}).loadState();
		assert.deepEqual(proxyCalls, [], "warpMode off must not call the warp proxy at all");
		assert.deepEqual(off.exits, [], "no proxy exits are reported when WARP is off");
		assert.equal(off.warp.exitsUsable, 0);
		assert.equal(off.settings.warpPoolSize, null, "no proxy pool size is reported when WARP is off");

		const on = await panelDeps({
			warpProxy: TEST_WARP_PROXY,
			warpMode: "on",
			quotaLedgerPath: ledgerFile(),
			port: 9999,
		}).loadState();
		assert.deepEqual(proxyCalls, [`${TEST_WARP_PROXY}/health`, `${TEST_WARP_PROXY}/exits`]);
		assert.equal(on.settings.warpPoolSize, 3, "an active mode still reads the proxy pool size");
		assert.equal(on.exits.length, 4, "and its exits");
	} finally {
		globalThis.fetch = original;
	}
});

test("T1 S2: settings publishes the effective warp, exit and wire modes without dropping legacy fields", async () => {
	resetWarpStateForTests();
	const now = Date.now();
	const mock = mockExits(TEST_WARP_PROXY, poolBody(now));
	try {
		const state = await panelDeps({
			warpProxy: TEST_WARP_PROXY,
			warpMode: "auto",
			warpExitMode: "fifo",
			wireMode: "v2",
			quotaLedgerPath: ledgerFile(),
			port: 9999,
		}).loadState();
		assert.deepEqual(state.settings, { warpMode: "auto", warpExitMode: "fifo", warpPool: { minParkSecondsToReplace: 600, minUsableExits: 1, maxReplacesPerTick: 2 }, warpMaxExits: null, warpPoolSize: null, warpPoolSizeSource: null, wireMode: "v2" });
		const capped = await panelDeps({
			warpProxy: TEST_WARP_PROXY,
			warpMode: "auto",
			warpExitMode: "fifo",
			warpMaxExits: 2,
			wireMode: "v2",
			quotaLedgerPath: ledgerFile(),
			port: 9999,
		}).loadState();
		assert.equal(capped.settings.warpMaxExits, 2, "the cap the relay is applying is published");
		assert.equal(state.warp.mode, "auto", "the existing field stays for existing readers");
		assert.equal(state.warp.warpExitMode, "fifo", "the existing field stays for existing readers");
	} finally {
		mock.restore();
	}
});

test("panelDeps.setWireMode writes wireMode, refuses env pinning and invalid values", async () => {
	resetWarpStateForTests();
	const cfgPath = join(scratch, "wire-config.json");
	writeFileSync(cfgPath, JSON.stringify({ wireMode: "v1", warpMaxExits: 3 }));
	const config = {
		warpProxy: TEST_WARP_PROXY,
		warpMode: "auto",
		wireMode: "v1",
		wireModeSource: "config",
		wireConfigPath: cfgPath,
		quotaLedgerPath: ledgerFile(),
		port: 9999,
	};
	const deps = panelDeps(config);
	const invalid = await deps.setWireMode("v3");
	assert.equal(invalid.ok, false);
	assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).wireMode, "v1", "invalid value never writes");
	const ok = await deps.setWireMode("v2");
	assert.equal(ok.ok, true, ok.lines?.join(" "));
	const saved = JSON.parse(readFileSync(cfgPath, "utf8"));
	assert.equal(saved.wireMode, "v2");
	assert.equal(saved.warpMaxExits, 3, "the merge preserves every other key");
	assert.equal(config.wireMode, "v2", "the hot value follows the file");
	const pinned = await panelDeps({ ...config, wireModeSource: "env" }).setWireMode("v1");
	assert.equal(pinned.ok, false);
	assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).wireMode, "v2", "an env pinned wire mode is never overwritten");
});
