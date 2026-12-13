// T2b3 (S15, L22, L23) — the migration switched on: copy, carry the sibling
// ledger, repoint bins only after a verified copy, write the pointer last, and
// write where an adopted legacy relay still reads. HOME is a throwaway
// directory; no real relay socket is touched and no process is signalled.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "pfb-t2b3-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;
const state = await import("../core/state.mjs");
const migrate = await import("../core/migrate.mjs");
const relay = await import("../core/relay.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

const write = (path, text) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const ledgerPath = join(dirname(state.LEGACY_STATE_DIR), "pi-free-bridge-quota.json");

function layout() {
	rmSync(state.LEGACY_STATE_DIR, { recursive: true, force: true });
	rmSync(state.CANONICAL_STATE_DIR, { recursive: true, force: true });
	write(join(state.LEGACY_STATE_DIR, "bin", "current"), "RELAY-v1");
	write(join(state.LEGACY_STATE_DIR, "warp", "warp-minimal"), "WARP");
	write(state.LEGACY_CONFIG_PATH, `${JSON.stringify({
		relayBin: join(state.LEGACY_STATE_DIR, "bin", "current"),
		warpBin: join(state.LEGACY_STATE_DIR, "warp", "warp-minimal"),
		warpEnabled: "auto", relayPort: 8788,
	}, null, 2)}\n`);
	write(ledgerPath, `${JSON.stringify({ version: 1, egresses: { "203.0.113.9": { parked_until: 5 } } })}\n`);
	write(state.POINTER_PATH, `${JSON.stringify({ version: 1, stateDir: state.LEGACY_STATE_DIR }, null, 2)}\n`);
}

test("S15.1/S15.8 + T2b3(b,c): copy, carry the ledger, repoint bins, keep the old layout", async () => {
	layout();
	const before = sha(join(state.LEGACY_STATE_DIR, "bin", "current"));
	const config = sha(state.LEGACY_CONFIG_PATH);
	assert.equal((await migrate.migrateLegacyState()).status, "migrated");
	assert.equal(sha(join(state.LEGACY_STATE_DIR, "bin", "current")), before);
	assert.equal(sha(state.LEGACY_CONFIG_PATH), config);
	const canonical = state.canonicalStateDir(state.CANONICAL_STATE_DIR);
	const ptr = JSON.parse(readFileSync(state.POINTER_PATH, "utf-8"));
	assert.equal(readFileSync(join(canonical, "bin", "current"), "utf-8"), "RELAY-v1");
	assert.equal(JSON.parse(readFileSync(join(canonical, "quota-ledger.json"), "utf-8")).egresses["203.0.113.9"].parked_until, 5);
	assert.deepEqual([ptr.relayBin, ptr.warpBin, ptr.version],
		[join(canonical, "bin", "current"), join(canonical, "warp", "warp-minimal"), 1]);
	assert.equal(existsSync(join(canonical, ".migration-incomplete")), false);
});

test("S15.3/S15.7: a failed copy leaves the pointer byte-identical and is retried", async () => {
	layout();
	const before = readFileSync(state.POINTER_PATH, "utf-8");
	const failed = await migrate.migrateLegacyState({ copy: async () => ({ status: "failed", code: "copy-failed", reason: "x" }) });
	assert.deepEqual([failed.status, failed.phase], ["failed", "copy"]);
	assert.equal(readFileSync(state.POINTER_PATH, "utf-8"), before);
	assert.equal((await migrate.migrateLegacyState()).status, "migrated");
});

test("S15.6/L22: a torn sibling ledger is discarded, not fatal", async () => {
	layout();
	write(ledgerPath, '{"version":1,"egresses":{');
	const result = await migrate.migrateLegacyState();
	assert.deepEqual([result.status, result.ledger.discarded], ["migrated", true]);
	assert.equal(existsSync(join(state.CANONICAL_STATE_DIR, "quota-ledger.json")), false);
});

test("L24(b): the install dir the swap uses is the dir the spawned command comes from", async () => {
	layout();
	await migrate.migrateLegacyState();
	assert.equal(dirname(relay.resolveRelayCommand({ bunPath: () => undefined }).path), relay.resolveRelayInstallDir());
	assert.equal(dirname(relay.resolveWarpBin()), relay.resolveWarpInstallDir());
});

test("L23: a config write on the pointer keeps version and stateDir", async () => {
	layout();
	await migrate.migrateLegacyState();
	assert.equal(relay.writeBridgeConfig({ wireMode: "openai" }), true);
	const ptr = JSON.parse(readFileSync(state.POINTER_PATH, "utf-8"));
	assert.equal(ptr.version, 1);
	assert.equal(state.canonicalStateDir(ptr.stateDir), state.canonicalStateDir(state.CANONICAL_STATE_DIR));
	assert.equal(ptr.wireMode, "openai");
});

test("S15.5: an adopted legacy relay keeps its own config until it restarts", async () => {
	layout();
	await migrate.migrateLegacyState();
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ service: "pi-free-bridge-relay", ok: true, warpMode: "off", pid: process.pid, quotaLedger: { parked: 0, path: ledgerPath } }));
	});
	const port = await new Promise((ready) => server.listen(0, "127.0.0.1", () => ready(server.address().port)));
	try {
		assert.equal((await relay.fetchRelayHealth(port)).quotaLedger.path, ledgerPath);
		assert.equal((await relay.ensureRelay({ port, warpMode: "off" })).mode, "reused");
		assert.equal(relay.BRIDGE_CONFIG_PATH(), state.LEGACY_CONFIG_PATH);
		const pointerBytes = readFileSync(state.POINTER_PATH, "utf-8");
		assert.equal(relay.writeBridgeConfig({ warpEnabled: "on" }), true);
		assert.equal(JSON.parse(readFileSync(state.LEGACY_CONFIG_PATH, "utf-8")).warpEnabled, "on");
		assert.equal(readFileSync(state.POINTER_PATH, "utf-8"), pointerBytes);
	} finally {
		server.close();
	}
});
