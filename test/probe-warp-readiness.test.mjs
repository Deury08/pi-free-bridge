// The recurring 429, traced to its source.
//
// `probeWarp` treated ANY 200 from the WARP health endpoint as "the tunnel is
// ready". A proxy process answers long before its tunnel carries traffic, so
// the relay was spawned pointing at a route that was still coming up and every
// request egressed through it: `429 FreeUsageLimitError: Free usage limit
// reached`. It is not quota — the same request works once the tunnel settles.
//
// The container entrypoint already knew this and polls the tunnel's own
// admission field: `packages/cpamc/docker-entrypoint.mjs:66` waits for
// `Number(body.active) > 0`, bounded at 90 s. The startup path in this repo
// never asked.
//
// The check has to stay tolerant: a proxy that does not declare `active` is
// evidence of nothing, and a response is all there is to go on. Requiring the
// field unconditionally would turn a compatible proxy into "WARP is down" and
// silently move every user to local egress.
//
// Run: node --test test/probe-warp-readiness.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

import { probeWarp } from "../core/relay.mjs";

const realFetch = globalThis.fetch;

/** Answer the probe with a fixed sequence of health responses. */
function stubFetch(responses) {
	const calls = [];
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		const next = responses.length > 1 ? responses.shift() : responses[0];
		if (next === "throw") throw new Error("ECONNREFUSED");
		return new Response(next.body, { status: next.status ?? 200 });
	};
	return calls;
}

test.after(() => {
	globalThis.fetch = realFetch;
});

test("a tunnel that reports itself active is ready", async () => {
	stubFetch([{ body: JSON.stringify({ active: 1 }) }]);
	assert.equal(await probeWarp("http://warp.test/health", 1), true);
});

test("a proxy that answers but has no active tunnel is NOT ready", async () => {
	// The defect: this returned true, so the relay was spawned onto a dead route.
	stubFetch([{ body: JSON.stringify({ active: 0 }) }]);
	assert.equal(
		await probeWarp("http://warp.test/health", 1),
		false,
		"answering /health is not the same as passing traffic",
	);
});

test("inactive then active is ready, because the probe keeps waiting", async () => {
	const calls = stubFetch([
		{ body: JSON.stringify({ active: 0 }) },
		{ body: JSON.stringify({ active: 1 }) },
	]);
	assert.equal(await probeWarp("http://warp.test/health", 2), true);
	assert.equal(calls.length, 2, "the second attempt is what observes the tunnel");
});

test("a health body with no active field stays ready: absence is not a verdict", async () => {
	stubFetch([{ body: JSON.stringify({ ok: true }) }]);
	assert.equal(await probeWarp("http://warp.test/health", 1), true);
});

test("a non-JSON health body stays ready", async () => {
	stubFetch([{ body: "OK" }]);
	assert.equal(await probeWarp("http://warp.test/health", 1), true);
});

test("a health endpoint that refuses stays not ready", async () => {
	stubFetch(["throw"]);
	assert.equal(await probeWarp("http://warp.test/health", 1), false);
});

test("a non-200 stays not ready", async () => {
	stubFetch([{ body: JSON.stringify({ active: 1 }), status: 503 }]);
	assert.equal(await probeWarp("http://warp.test/health", 1), false);
});
