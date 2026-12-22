import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const relay = await import("../relay.mjs");
const panel = await import("../core/panel.mjs");

function scratch() {
	return mkdtempSync(join(tmpdir(), "pfb-pool-"));
}

test("S2: readWarpPoolSize reads pool_size and never throws", () => {
	const dir = scratch();
	try {
		const file = join(dir, "config.json");
		writeFileSync(file, JSON.stringify({ listen: "127.0.0.1:8789", pool_size: 4 }));
		assert.equal(relay.readWarpPoolSize(file), 4);

		writeFileSync(file, JSON.stringify({ listen: "127.0.0.1:8789" }));
		assert.equal(relay.readWarpPoolSize(file), undefined, "absent key is read as no setting, not as zero");

		writeFileSync(file, "{not json");
		assert.equal(relay.readWarpPoolSize(file), undefined);

		assert.equal(relay.readWarpPoolSize(join(dir, "absent.json")), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("S2: writeWarpPoolSize writes pool_size and keeps every other key of the proxy config", () => {
	const dir = scratch();
	try {
		const file = join(dir, "config.json");
		writeFileSync(
			file,
			JSON.stringify({ listen: "127.0.0.1:8789", health_path: "/health", stack: "smoltcp", log_path: "/tmp/w.log" }, null, 2),
		);
		const result = relay.writeWarpPoolSize(4, file);
		assert.equal(result.ok, true, result.lines?.join(" "));
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(parsed.pool_size, 4);
		assert.equal(parsed.listen, "127.0.0.1:8789", "listen survives");
		assert.equal(parsed.health_path, "/health", "health_path survives");
		assert.equal(parsed.stack, "smoltcp", "stack survives");
		assert.equal(parsed.log_path, "/tmp/w.log", "log_path survives");
		assert.equal(relay.readWarpPoolSize(file), 4);

		// Creates the file when the proxy never wrote one.
		const fresh = join(dir, "nested", "config.json");
		const created = relay.writeWarpPoolSize(2, fresh);
		assert.equal(created.ok, true, created.lines?.join(" "));
		assert.equal(relay.readWarpPoolSize(fresh), 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("S2: writeWarpPoolSize refuses anything that is not a whole positive count and leaves the file untouched", () => {
	const dir = scratch();
	try {
		const file = join(dir, "config.json");
		const before = JSON.stringify({ listen: "127.0.0.1:8789", pool_size: 2 });
		writeFileSync(file, before);
		for (const bad of [0, -1, 1.5, "x", null, undefined]) {
			const result = relay.writeWarpPoolSize(bad, file);
			assert.equal(result.ok, false, `${JSON.stringify(bad)} is refused`);
		}
		assert.equal(readFileSync(file, "utf8"), before, "a refused value never touches the file");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("S2: POST /panel/pool-size validates before writing and reports the restart it needs", async () => {
	let called = null;
	const deps = { setPoolSize: async (value) => { called = value; return { ok: true, title: "ok", lines: [] }; } };
	for (const bad of ["0", "-2", "abc", "", "2.5"]) {
		const res = await panel.handlePanel({ method: "POST", pathname: "/panel/pool-size", body: { size: bad } }, deps);
		assert.equal(res.status, 400, `«${bad}» is refused`);
	}
	assert.equal(called, null);

	const ok = await panel.handlePanel({ method: "POST", pathname: "/panel/pool-size", body: { size: "4" } }, deps);
	assert.equal(ok.status, 200);
	assert.equal(called, 4);

	const unwired = await panel.handlePanel({ method: "POST", pathname: "/panel/pool-size", body: { size: "4" } }, {});
	assert.equal(unwired.status, 503);
});

test("S2: concurrent pool writes never lose the file or collide on the temp name", async () => {
	const dir = scratch();
	try {
		const file = join(dir, "config.json");
		writeFileSync(file, JSON.stringify({ listen: "127.0.0.1:8789", pool_size: 2 }));
		const results = await Promise.all(
			Array.from({ length: 20 }, (_, i) => relay.writeWarpPoolSize((i % 4) + 1, file)),
		);
		assert.equal(
			results.filter((r) => r.ok).length,
			20,
			`every concurrent write succeeds: ${JSON.stringify(results.filter((r) => !r.ok))}`,
		);
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(parsed.listen, "127.0.0.1:8789", "other keys survive concurrent writes");
		assert.ok(parsed.pool_size >= 1 && parsed.pool_size <= 4, "pool_size is one of the written values");
		const { readdirSync } = await import("node:fs");
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.includes(".panel-")),
			[],
			"no temp file is left behind",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("S2: pool size and exit cap refuse an absurd count instead of accepting anything positive", async () => {
	const dir = scratch();
	try {
		const file = join(dir, "config.json");
		writeFileSync(file, JSON.stringify({ listen: "127.0.0.1:8789", pool_size: 2 }));
		const result = await relay.writeWarpPoolSize(10_000, file);
		assert.equal(result.ok, false, "an unbounded pool is refused");
		const res = await panel.handlePanel(
			{ method: "POST", pathname: "/panel/pool-size", body: { size: "10000" } },
			{ setPoolSize: async () => ({ ok: true, title: "ok", lines: [] }) },
		);
		assert.equal(res.status, 400, "the route refuses it before any writer");
		const resMax = await panel.handlePanel(
			{ method: "POST", pathname: "/panel/max-exits", body: { max: "10000" } },
			{ setMaxExits: async () => ({ ok: true, title: "ok", lines: [] }) },
		);
		assert.equal(resMax.status, 400, "same bound for the exit cap");
		assert.equal(relay.writeWarpPoolSize(64, file).ok, true, "a sane pool size is accepted");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("S2: the proxy's own /health publishes the pool size the panel shows", async () => {
	const { createServer } = await import("node:http");
	let body = { ok: true, pool_size: 3 };
	const server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	try {
		const config = { warpProxy: `http://127.0.0.1:${port}`, warpHealthPath: "/health" };
		assert.equal(await relay.readWarpProxyPoolSize(config), 3, "pool_size is read from the proxy health");
		body = { ok: true };
		assert.equal(await relay.readWarpProxyPoolSize(config), undefined, "a health without pool_size says nothing");
		body = { ok: true, pool_size: "nope" };
		assert.equal(await relay.readWarpProxyPoolSize(config), undefined, "a malformed value is not a count");
		assert.equal(await relay.readWarpProxyPoolSize({ warpProxy: "" }), undefined);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});
