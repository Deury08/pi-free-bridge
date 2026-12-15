// The single supported way for a test to enable warp.
//
// A test that enables warp while naming the live relay (:8788) or the live WARP
// proxy (:8789) passes only because a fake `fetch` happens to intercept the
// request. The day that fake is bypassed the suite pokes production, which is
// exactly how a stray request reached the live proxy once. So the address this
// module hands out belongs to the test, not to the machine, and enabling warp
// without naming a proxy is refused rather than defaulted.

import assert from "node:assert/strict";

export const LIVE_PORTS = ["8788", "8789"];

/** An address the machine does not serve, so a bypass cannot reach anything real. */
export const TEST_WARP_PROXY = "http://127.0.0.1:19281";

const LOOPBACK = "(?:127\\.0\\.0\\.1|localhost|\\[::1\\]|0\\.0\\.0\\.0)";
const LIVE_RE = new RegExp(`^https?://${LOOPBACK}:(?:${LIVE_PORTS.join("|")})\\b`);

export function isLiveEndpoint(url) {
	return LIVE_RE.test(String(url ?? ""));
}

export function warpConfig(overrides = {}) {
	const resolved = overrides.warpProxy === undefined ? TEST_WARP_PROXY : overrides.warpProxy;
	if (resolved === null || String(resolved).trim() === "") {
		throw new Error("warpConfig: an empty proxy is not a proxy; it would fall back to the live default");
	}
	if (isLiveEndpoint(resolved)) {
		throw new Error(`warpConfig: refusing the live service at ${String(resolved)}; use TEST_WARP_PROXY`);
	}
	return { ...overrides, warpProxy: resolved };
}

export function installLiveFetchRecorder() {
	const log = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = String(typeof input === "string" ? input : (input?.url ?? input));
		if (isLiveEndpoint(url)) {
			log.push(url);
			return new Response(JSON.stringify({ error: "the suite must never reach the live service" }), {
				status: 599,
				headers: { "content-type": "application/json" },
			});
		}
		return original(input, init);
	};
	return {
		log,
		fetch: (input, init) => globalThis.fetch(input, init),
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

export function assertNoLiveServiceTouched(assertLib, log) {
	assertLib.deepEqual(log, [], `the suite reached the live service: ${log.join(", ")}`);
}
