// Panel hot pool resize (odd/tasks/panel-hot-pool.md S1).
//
// The panel must change the proxy's pool size while the proxy is running: grow
// with POST /exits, shrink with DELETE /exit/<id>?drain=true, persist the config
// for the next start, and report what actually happened. The live proxy pool is
// what the panel shows, not a stale config file.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "pfb-panel-hot-pool-"));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
process.env.HOME = scratch;
process.env.USERPROFILE = scratch;
for (const name of ["PI_FREE_BRIDGE_WARP_MODE", "RELAY_WARP_MODE", "FREE_BRIDGE_STATE_DIR", "RELAY_QUOTA_PATH"]) {
	delete process.env[name];
}

const relay = await import("../relay.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	if (previousUserProfile === undefined) delete process.env.USERPROFILE;
	else process.env.USERPROFILE = previousUserProfile;
});

function proxyConfig(extra = {}) {
	const file = join(scratch, `warp-${Math.random().toString(36).slice(2, 8)}.json`);
	writeFileSync(
		file,
		JSON.stringify({ listen: "127.0.0.1:0", pool_size: 3, stack: "ipv6", health_path: "/health", ...extra }, null, 2),
	);
	return file;
}

function makeWarp({ desired = 3, poolSize = 3, capable = true, addStatus = 202, removeStatus = 202 } = {}) {
	const calls = [];
	const exits = Array.from({ length: desired }, (_, index) => `warp-${String.fromCharCode(97 + index)}`);
	let currentDesired = desired;
	const nowSec = Math.floor(Date.now() / 1000);
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const body = raw ? JSON.parse(raw) : undefined;
			calls.push({ method: req.method, path: url.pathname, search: url.search, body });
			res.setHeader("content-type", "application/json");
			if (req.method === "GET" && url.pathname === "/health") {
				res.writeHead(200);
				res.end(
					JSON.stringify({
						ok: true,
						recycling: false,
						pool_size: poolSize,
						desired: currentDesired,
						active: exits.length,
						healthy: exits.length,
						exits: exits.map((id) => `${id} (healthy, served=0, streams=0)`),
						capabilities: capable
							? { exits: true, exit_control: { add: true, remove: true } }
							: { exits: true },
					}),
				);
				return;
			}
			if (req.method === "GET" && url.pathname === "/exits") {
				res.writeHead(200);
				res.end(
					JSON.stringify(
						exits.map((id) => ({
							id,
							state: "healthy",
							ip: `2a09:bac5:3057:aa::${id}`,
							observed_at: nowSec - 1,
						})),
					),
				);
				return;
			}
			if (req.method === "POST" && url.pathname === "/exits") {
				if (addStatus !== 202) {
					res.writeHead(addStatus);
					res.end(JSON.stringify({ ok: false, error: "state_write_failed" }));
					return;
				}
				const count = Number(body?.count ?? 1);
				currentDesired += count;
				for (let index = 0; index < count; index += 1) exits.push(`warp-new-${exits.length}`);
				res.writeHead(202);
				res.end(JSON.stringify({ ok: true, requested: count, desired: currentDesired }));
				return;
			}
			if (req.method === "DELETE" && url.pathname.startsWith("/exit/")) {
				const id = decodeURIComponent(url.pathname.slice("/exit/".length));
				if (removeStatus !== 202) {
					res.writeHead(removeStatus);
					res.end(JSON.stringify({ ok: false, error: "op_in_progress" }));
					return;
				}
				const at = exits.indexOf(id);
				if (at === -1) {
					res.writeHead(404);
					res.end(JSON.stringify({ ok: false, error: "unknown_exit" }));
					return;
				}
				exits.splice(at, 1);
				currentDesired -= 1;
				res.writeHead(202);
				res.end(JSON.stringify({ ok: true, removed: id, desired: currentDesired }));
				return;
			}
			res.writeHead(404);
			res.end(JSON.stringify({ ok: false }));
		});
	});
	return {
		calls,
		server,
		async start() {
			await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
			this.url = `http://127.0.0.1:${server.address().port}`;
			return this.url;
		},
		async close() {
			await new Promise((resolve) => server.close(resolve));
		},
		get desired() {
			return currentDesired;
		},
		get exits() {
			return [...exits];
		},
	};
}

test("S1: resizing the pool up uses POST /exits in hot and persists pool_size", async () => {
	const warp = makeWarp({ desired: 2, poolSize: 2 });
	const url = await warp.start();
	const configFile = proxyConfig({ pool_size: 2 });
	try {
		const result = await relay.resizeWarpPool(
			{ warpProxy: url, warpHealthPath: "/health", warpMode: "on", warpPoolConfigPath: configFile },
			4,
		);
		assert.equal(result.ok, true, result.lines?.join(" "));
		assert.equal(warp.desired, 4, "the running proxy was asked to grow to four exits");
		const add = warp.calls.filter((call) => call.method === "POST" && call.path === "/exits");
		assert.equal(add.length, 1);
		assert.equal(add[0].body.count, 2, "only the delta is requested");
		assert.match(result.lines.join(" "), /caliente/i);
		assert.equal(JSON.parse(readFileSync(configFile, "utf8")).pool_size, 4);
		assert.equal(JSON.parse(readFileSync(configFile, "utf8")).listen, "127.0.0.1:0", "other keys survive");
	} finally {
		await warp.close();
	}
});

test("S1: resizing the pool down removes exits one by one with drain=true in hot", async () => {
	const warp = makeWarp({ desired: 4, poolSize: 4 });
	const url = await warp.start();
	const configFile = proxyConfig({ pool_size: 4 });
	try {
		const result = await relay.resizeWarpPool(
			{ warpProxy: url, warpHealthPath: "/health", warpMode: "on", warpPoolConfigPath: configFile },
			2,
		);
		assert.equal(result.ok, true, result.lines?.join(" "));
		assert.equal(warp.desired, 2);
		assert.equal(warp.exits.length, 2);
		const removes = warp.calls.filter((call) => call.method === "DELETE");
		assert.equal(removes.length, 2);
		for (const call of removes) {
			assert.equal(call.path.startsWith("/exit/"), true);
			assert.equal(call.search, "?drain=true", "removals drain live streams");
		}
		assert.match(result.lines.join(" "), /caliente/i);
		assert.equal(JSON.parse(readFileSync(configFile, "utf8")).pool_size, 2);
	} finally {
		await warp.close();
	}
});

test("S1: an equal size is a no-op on the proxy and still persists the config", async () => {
	const warp = makeWarp({ desired: 3, poolSize: 3 });
	const url = await warp.start();
	const configFile = proxyConfig({ pool_size: 3 });
	try {
		const result = await relay.resizeWarpPool(
			{ warpProxy: url, warpHealthPath: "/health", warpMode: "on", warpPoolConfigPath: configFile },
			3,
		);
		assert.equal(result.ok, true);
		assert.equal(
			warp.calls.filter((call) => call.method === "POST" || call.method === "DELETE").length,
			0,
			"no mutation is sent when the proxy is already at the target",
		);
		assert.match(result.lines.join(" "), /ya/i);
	} finally {
		await warp.close();
	}
});

test("S1: a legacy proxy without exit_control gets the config for the next restart", async () => {
	const warp = makeWarp({ desired: 3, capable: false });
	const url = await warp.start();
	const configFile = proxyConfig({ pool_size: 3 });
	try {
		const result = await relay.resizeWarpPool(
			{ warpProxy: url, warpHealthPath: "/health", warpMode: "on", warpPoolConfigPath: configFile },
			5,
		);
		assert.equal(result.ok, true, result.lines?.join(" "));
		assert.equal(warp.desired, 3, "a legacy proxy is not mutated");
		assert.equal(warp.calls.filter((call) => call.method === "POST" || call.method === "DELETE").length, 0);
		assert.match(result.lines.join(" "), /reinici/i);
		assert.equal(JSON.parse(readFileSync(configFile, "utf8")).pool_size, 5);
	} finally {
		await warp.close();
	}
});

test("S1: WARP off or unreachable keeps the old config-only behavior and reports it", async () => {
	const configFile = proxyConfig({ pool_size: 2 });
	const off = await relay.resizeWarpPool(
		{ warpProxy: "http://127.0.0.1:1", warpHealthPath: "/health", warpMode: "off", warpPoolConfigPath: configFile },
		4,
	);
	assert.equal(off.ok, true, off.lines?.join(" "));
	assert.match(off.lines.join(" "), /reinici|arranque/i);
	assert.equal(JSON.parse(readFileSync(configFile, "utf8")).pool_size, 4);

	const downFile = proxyConfig({ pool_size: 2 });
	const down = await relay.resizeWarpPool(
		{ warpProxy: "http://127.0.0.1:1", warpHealthPath: "/health", warpMode: "on", warpPoolConfigPath: downFile },
		4,
	);
	assert.equal(down.ok, true, down.lines?.join(" "));
	assert.match(down.lines.join(" "), /no respond|reinici/i);
	assert.equal(JSON.parse(readFileSync(downFile, "utf8")).pool_size, 4);
});

test("S1: a refused live change says the proxy kept its count while the config was saved", async () => {
	const warp = makeWarp({ desired: 2, poolSize: 2, addStatus: 500 });
	const url = await warp.start();
	const configFile = proxyConfig({ pool_size: 2 });
	try {
		const result = await relay.resizeWarpPool(
			{ warpProxy: url, warpHealthPath: "/health", warpMode: "on", warpPoolConfigPath: configFile },
			5,
		);
		assert.equal(result.ok, false);
		assert.match(result.lines.join(" "), /2.*5|quedó.*2|config/i);
		assert.equal(warp.desired, 2, "a refused change leaves the running pool where it was");
		assert.equal(JSON.parse(readFileSync(configFile, "utf8")).pool_size, 5, "the target is ready for restart");
	} finally {
		await warp.close();
	}
});

test("S1: panelDeps.setPoolSize performs the live resize instead of writing only the file", async () => {
	const warp = makeWarp({ desired: 2, poolSize: 2 });
	const url = await warp.start();
	const configFile = proxyConfig({ pool_size: 2 });
	try {
		const deps = relay.panelDeps({
			warpProxy: url,
			warpHealthPath: "/health",
			warpMode: "on",
			warpExitMode: "default",
			warpPoolConfigPath: configFile,
			port: 9999,
		});
		const result = await deps.setPoolSize(3);
		assert.equal(result.ok, true, result.lines?.join(" "));
		assert.equal(warp.desired, 3);
		assert.equal(JSON.parse(readFileSync(configFile, "utf8")).pool_size, 3);
	} finally {
		await warp.close();
	}
});

test("S1: panel state shows the running proxy pool (desired) over a stale config file", async () => {
	const warp = makeWarp({ desired: 5, poolSize: 3 });
	const url = await warp.start();
	const configFile = proxyConfig({ pool_size: 3 });
	const originalFetch = globalThis.fetch;
	try {
		const deps = relay.panelDeps({
			warpProxy: url,
			warpHealthPath: "/health",
			warpMode: "on",
			warpExitMode: "default",
			warpPoolConfigPath: configFile,
			quotaLedgerPath: join(scratch, "quota-ledger-hot-pool.json"),
			port: 9999,
		});
		const state = await deps.loadState();
		assert.equal(state.settings.warpPoolSize, 5, "the live desired membership wins over config pool_size=3");
		assert.equal(state.settings.warpPoolSizeSource, "proxy");
	} finally {
		globalThis.fetch = originalFetch;
		await warp.close();
	}
});

test("S1: readWarpProxyPoolSize prefers desired over pool_size and still reads pool_size alone", async () => {
	// Fixture body mirrors both shapes: the old proxy had only pool_size; the
	// current one also publishes the live desired membership.
	let body = { ok: true, pool_size: 3, desired: 5 };
	const server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const config = {
		warpProxy: `http://127.0.0.1:${server.address().port}`,
		warpHealthPath: "/health",
	};
	try {
		assert.equal(await relay.readWarpProxyPoolSize(config), 5, "desired is the live membership");
		body = { ok: true, pool_size: 3 };
		assert.equal(await relay.readWarpProxyPoolSize(config), 3, "legacy proxy still reads pool_size");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});
