// warp-adoption T7: the rotation path against a real HTTP warp proxy standing in
// for the binary (no fetch stub), plus a gated real-proxy smoke.
//
// The rest of the suite drives rotation through a fake `fetch`. This file keeps
// one case on the real wire: a loopback server that speaks the proxy contract
// (`/health`, `/exits`, `/recycle`) on an ephemeral port, so the relay's own HTTP
// reads, the egress confirmation (T2) and the rotation history (T3) run exactly
// as they do against warp-minimal. The real smoke only runs when the operator
// asks for it (PI_FREE_BRIDGE_WARP_SMOKE=1 and RELAY_WARP_PROXY pointing at a
// live proxy), because it spends a real enrollment.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import {
	manualWarpRecycle,
	readRotationHistory,
	resetWarpStateForTests,
	rotateWarpExit,
	setWarpRotationTimingForTests,
} from "../relay.mjs";

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A minimal warp proxy over real HTTP. `/recycle` publishes a fresh exit id and
 *  egress; `/health` reports the pool; `/exits` reports addresses. */
function startFakeWarpProxy(ips) {
	const state = { recycles: 0, recyclingFrames: 0 };
	const server = createServer((req, res) => {
		const json = (value) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(value));
		};
		if (req.method === "GET" && req.url === "/health") {
			const id = state.recycles === 0 ? "old" : `fresh-${state.recycles}`;
			// One recycling=true frame after each accepted recycle, so the relay
			// observes the window its confirmation needs.
			const recycling = state.recycles > 0 && state.recyclingFrames-- > 0;
			return json({
				healthy: 1,
				recycling,
				exits: [`${id} (in_use, served=${state.recycles}, streams=0)`],
				capabilities: { exits: true },
			});
		}
		if (req.method === "GET" && req.url === "/exits") {
			const id = state.recycles === 0 ? "old" : `fresh-${state.recycles}`;
			return json([
				{
					id,
					state: "in_use",
					ip: ips[Math.min(state.recycles, ips.length - 1)],
					observed_at: nowSeconds(),
				},
			]);
		}
		if (req.method === "POST" && req.url === "/recycle") {
			state.recycles += 1;
			state.recyclingFrames = 1;
			return json({ recycling: true });
		}
		res.writeHead(404);
		res.end("not found");
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			resolve({
				proxy: `http://127.0.0.1:${port}`,
				state,
				close: () => new Promise((done) => server.close(done)),
			});
		});
	});
}

function rotationConfig(proxy) {
	return {
		upstream: "https://gate.example.test",
		userAgent: "pi-free-bridge-test",
		apiKey: "public",
		session: "ses_test",
		warpMode: "auto",
		warpProxy: proxy,
		warpHealthPath: "/health",
	};
}

test("T7: rotation over real HTTP publishes a fresh egress and records it", async () => {
	resetWarpStateForTests();
	setWarpRotationTimingForTests(2000, 10);
	const fake = await startFakeWarpProxy(["203.0.113.7", "198.51.100.9", "203.0.113.99"]);
	try {
		const rotated = await rotateWarpExit(rotationConfig(fake.proxy), undefined);
		assert.equal(rotated, true, "a new exit id on a new address is a confirmed rotation");
		assert.equal(fake.state.recycles, 1);
		const manual = await manualWarpRecycle(rotationConfig(fake.proxy));
		assert.equal(manual.ok, true);
		assert.equal(manual.rotated, true, "the manual sweep still rotates through the same path");
		// Every rotation is recorded next to the isolated test history.
		const history = readRotationHistory();
		assert.equal(history.rotations.at(-1).status, "ok");
		assert.equal(history.rotations.at(-1).ip_after, "203.0.113.99");
	} finally {
		await fake.close();
		setWarpRotationTimingForTests();
		resetWarpStateForTests();
	}
});

test(
	"T7: real warp rotation smoke (gated: PI_FREE_BRIDGE_WARP_SMOKE=1 and RELAY_WARP_PROXY)",
	{ skip: process.env.PI_FREE_BRIDGE_WARP_SMOKE !== "1" || !process.env.RELAY_WARP_PROXY },
	async () => {
		resetWarpStateForTests();
		const result = await manualWarpRecycle({
			upstream: "https://gate.example.test",
			userAgent: "pi-free-bridge-test",
			apiKey: "public",
			session: "ses_test",
			warpMode: "auto",
			warpProxy: process.env.RELAY_WARP_PROXY,
			warpHealthPath: process.env.RELAY_WARP_HEALTH_PATH || "/health",
		});
		assert.equal(result.ok, true, `manual sweep must succeed against the live proxy: ${JSON.stringify(result)}`);
	} ,
);
