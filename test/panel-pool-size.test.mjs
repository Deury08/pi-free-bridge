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
