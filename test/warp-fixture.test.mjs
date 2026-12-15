// No test may enable warp while pointing at the live services.
//
// The guard exists because a suite that names :8789 passes for the wrong reason:
// a fake fetch intercepts, so the value is never exercised, and the first test
// that bypasses the fake reaches production instead of failing.
import assert from "node:assert/strict";
import test from "node:test";

import {
	assertNoLiveServiceTouched,
	installLiveFetchRecorder,
	isLiveEndpoint,
	TEST_WARP_PROXY,
	warpConfig,
} from "./warp-fixture.mjs";

test("a config that enables warp never leaves the proxy unset or live", () => {
	const unset = warpConfig({ warpMode: "auto" });
	assert.equal(unset.warpProxy, TEST_WARP_PROXY, "omitting the proxy must not fall back to the live default");
	assert.equal(isLiveEndpoint(unset.warpProxy), false);

	for (const blank of ["", "   ", null]) {
		assert.throws(
			() => warpConfig({ warpMode: "auto", warpProxy: blank }),
			/not a proxy/,
			`a blank proxy (${JSON.stringify(blank)}) must be refused, not defaulted`,
		);
	}
});

test("the live relay and the live proxy are refused in every spelling", () => {
	for (const live of [
		"http://127.0.0.1:8789",
		"http://localhost:8789",
		"http://[::1]:8789",
		"http://127.0.0.1:8788",
		"http://localhost:8788",
		"https://127.0.0.1:8789/health",
	]) {
		assert.throws(() => warpConfig({ warpMode: "auto", warpProxy: live }), /live/i, live);
		assert.equal(isLiveEndpoint(live), true, `${live} must be recognised as live`);
	}
	assert.equal(isLiveEndpoint(TEST_WARP_PROXY), false, "the address the fixture hands out is not live");
	assert.equal(isLiveEndpoint("http://127.0.0.1:19281"), false);
	assert.equal(isLiveEndpoint("http://127.0.0.1:8788x"), false, "a longer port is not the live one");
});

test("the fixture hands out an address this machine does not serve", () => {
	const config = warpConfig({ warpMode: "auto", userAgent: "fixture-test" });
	assert.equal(config.warpProxy, TEST_WARP_PROXY);
	assert.equal(config.warpMode, "auto", "the caller still decides whether warp is on");
	assert.equal(config.userAgent, "fixture-test", "the caller's other keys survive");
});

test("nothing touches a live service, and the empty log is a positive assertion", async () => {
	const recorder = installLiveFetchRecorder();
	try {
		assertNoLiveServiceTouched(assert, recorder.log);

		const stubbed = await recorder.fetch("http://127.0.0.1:8789/health");
		assert.equal(stubbed.status, 599, "the request is answered by the recorder, never by the machine");
		assert.deepEqual(recorder.log, ["http://127.0.0.1:8789/health"], "the recorder sees what it stubbed");
		assert.throws(
			() => assertNoLiveServiceTouched(assert, recorder.log),
			/live service/,
			"the guard can fire; a guard that cannot fail protects nothing",
		);

		recorder.log.length = 0;
		assertNoLiveServiceTouched(assert, recorder.log);
	} finally {
		recorder.restore();
	}
});
