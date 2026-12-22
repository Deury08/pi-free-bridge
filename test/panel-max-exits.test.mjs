import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const relay = await import("../relay.mjs");
const panel = await import("../core/panel.mjs");

test("S2: normalizeWarpMaxExits accepts only whole positive counts", () => {
	assert.equal(relay.normalizeWarpMaxExits(3), 3);
	assert.equal(relay.normalizeWarpMaxExits("2"), 2);
	assert.equal(relay.normalizeWarpMaxExits(1), 1);
	for (const bad of [0, -1, 1.5, "", "  ", "x", null, undefined, {}, [], true]) {
		assert.equal(relay.normalizeWarpMaxExits(bad), undefined, `${JSON.stringify(bad)} is not a count`);
	}
});

test("S2: capWarpExits keeps the first N exits and leaves the pool alone without a cap", () => {
	const entries = [{ id: "a" }, { id: "b" }, { id: "c" }];
	assert.deepEqual(relay.capWarpExits(entries, 2).map((e) => e.id), ["a", "b"]);
	assert.deepEqual(relay.capWarpExits(entries, 10).map((e) => e.id), ["a", "b", "c"]);
	assert.equal(relay.capWarpExits(entries, undefined), entries);
	assert.equal(relay.capWarpExits(entries, 0), entries);
	assert.equal(relay.capWarpExits(undefined, 2), undefined);
});

test("S2: readFileWarpMaxExits reads the key and never throws on a missing or broken file", () => {
	const dir = mkdtempSync(join(tmpdir(), "pfb-max-"));
	try {
		const good = join(dir, "good.json");
		writeFileSync(good, JSON.stringify({ warpMaxExits: 4 }));
		assert.equal(relay.readFileWarpMaxExits(good), 4);

		const bad = join(dir, "bad.json");
		writeFileSync(bad, "{not json");
		assert.equal(relay.readFileWarpMaxExits(bad), undefined);

		const other = join(dir, "other.json");
		writeFileSync(other, JSON.stringify({ warpExitMode: "fifo" }));
		assert.equal(relay.readFileWarpMaxExits(other), undefined);

		assert.equal(relay.readFileWarpMaxExits(join(dir, "absent.json")), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("S2: the relay reads at most warpMaxExits exits from the proxy", async () => {
	const exits = [
		{ id: "warp-a", state: "healthy", ip: "2a09:bac5:3057:aa::11:1eb", observed_at: Math.floor(Date.now() / 1000) },
		{ id: "warp-b", state: "healthy", ip: "2a09:bac1:2040:10::4", observed_at: Math.floor(Date.now() / 1000) },
		{ id: "warp-c", state: "healthy", ip: "2a09:bac1:2040:10::5", observed_at: Math.floor(Date.now() / 1000) },
	];
	const server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(exits));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	try {
		const config = { warpProxy: `http://127.0.0.1:${port}`, warpMaxExits: 2 };
		const capped = await relay.readWarpExitsDetail(config, Date.now(), { fresh: true });
		assert.deepEqual(capped.map((e) => e.id), ["warp-a", "warp-b"], "only the first two exits reach the relay");

		const uncapped = await relay.readWarpExitsDetail({ warpProxy: `http://127.0.0.1:${port}` }, Date.now(), {
			fresh: true,
		});
		assert.equal(uncapped.length, 3, "no setting means the whole pool, as before");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("S2: POST /panel/max-exits refuses an invalid count before anything is written", async () => {
	let called = null;
	const deps = { setMaxExits: async (value) => { called = value; return { ok: true, title: "ok", lines: [] }; } };
	for (const bad of ["0", "-3", "abc", "", "1.5"]) {
		const res = await panel.handlePanel({ method: "POST", pathname: "/panel/max-exits", body: { max: bad } }, deps);
		assert.equal(res.status, 400, `«${bad}» is refused`);
	}
	assert.equal(called, null, "a refused value never reaches the writer");

	const ok = await panel.handlePanel({ method: "POST", pathname: "/panel/max-exits", body: { max: "2" } }, deps);
	assert.equal(ok.status, 200);
	assert.equal(called, 2);

	const unwired = await panel.handlePanel({ method: "POST", pathname: "/panel/max-exits", body: { max: "2" } }, {});
	assert.equal(unwired.status, 503);
});
