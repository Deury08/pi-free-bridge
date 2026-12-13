// Tests for the container plan (multi-host-bridge T5, S13, S14).
//
// Run: node --test packages/cpamc/test/container.test.mjs
//
// T5 opened as "build the image". The spike that came first changed what the
// image has to be: `warp-minimal` needs no `NET_ADMIN` and no `/dev/net/tun` in a
// container, but it does need a trust store that `node:24-slim` does not ship.
// Both facts are cheap to lose later, so they are pinned here — a plan that grows
// a capability, or a Dockerfile that forgets the CA bundle, fails.
//
// Nothing here builds, runs or inspects an image (S8): it reads the two files as
// text and checks the plan's data.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const container = await import("../src/container.mjs");
const core = await import("../../../core/control.mjs");

test("S13: the in-container install needs no capability and no device", () => {
	const plan = container.containerPlan({});
	assert.deepEqual(plan.requiredCapabilities, [], "the spike measured that NET_ADMIN is not needed");
	assert.deepEqual(plan.requiredDevices, [], "and neither is /dev/net/tun");
});

test("S13: the image keeps its state on a volume, never in a home directory", () => {
	const plan = container.containerPlan({});
	assert.equal(plan.stateDir, "/data/free-bridge");
	assert.equal(plan.warpDir, "/data/free-bridge/warp");
	assert.equal(plan.cpamcConfig, "/data/config.yaml");
});

test("S13: the entrypoint resolves paths from the environment, with the core's defaults", () => {
	const defaults = container.containerPlan({});
	assert.equal(defaults.relayPort, core.RELAY_PORT);
	assert.equal(defaults.warpPort, container.DEFAULT_WARP_PORT);
	assert.notEqual(defaults.relayPort, defaults.warpPort, "one process cannot share the other's port");

	const overridden = container.containerPlan({
		FREE_BRIDGE_STATE_DIR: "/tmp/custom",
		FREE_BRIDGE_RELAY_PORT: "18788",
		CPAMC_CONFIG: "/etc/cpamc.yaml",
	});
	assert.equal(overridden.stateDir, "/tmp/custom");
	assert.equal(overridden.relayPort, 18788);
	assert.equal(overridden.cpamcConfig, "/etc/cpamc.yaml");
});

test("S13: a nonsense port falls back instead of binding something arbitrary", () => {
	for (const value of ["", "0", "-1", "70000", "abc"]) {
		const plan = container.containerPlan({ FREE_BRIDGE_RELAY_PORT: value });
		assert.equal(plan.relayPort, core.RELAY_PORT, `${JSON.stringify(value)} must not be used`);
	}
});

test("S13: the relay starts before CPAMC, and WARP before both", () => {
	const steps = container.containerSteps(container.containerPlan({})).map((entry) => entry.step);
	assert.deepEqual(steps, ["state", "relay", "warp", "config", "cpamc"]);
});

test("S13: the Dockerfile ships a CA bundle, because the pool cannot fill without one", () => {
	const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
	assert.match(dockerfile, /ca-certificates\.crt/, "the bundle is copied into the image");
	assert.match(dockerfile, /SSL_CERT_FILE/, "and the Go binary is told where it is");
});

test("S13: the Dockerfile grants nothing beyond a default container", () => {
	// Only the instructions count: the comments explain why the capability is
	// absent, and naming it there is the whole point of the note.
	const instructions = readFileSync(join(root, "Dockerfile"), "utf8")
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("#"))
		.join("\n");
	assert.doesNotMatch(instructions, /--cap-add|CAP_NET_ADMIN|NET_ADMIN/);
	assert.doesNotMatch(instructions, /\/dev\/net\/tun/);
	assert.doesNotMatch(instructions, /--privileged/);
});

test("S14: the image runs the packaged core, not a second copy of it", () => {
	const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
	assert.match(dockerfile, /COPY relay\.mjs/, "the relay script travels as a file");
	assert.match(dockerfile, /COPY core/, "and so does the core");
	assert.doesNotMatch(dockerfile, /git clone|npx |curl .*install/i, "nothing is fetched from a script at build except through the core");
});

test("S14: the entrypoint spawns the three pieces and follows CPAMC's lifetime", () => {
	const entrypoint = readFileSync(join(root, "docker-entrypoint.mjs"), "utf8");
	assert.match(entrypoint, /plan\.relayScript/, "the relay is started from the packaged script");
	assert.match(entrypoint, /warp-minimal/, "and WARP from the binary the image ships");
	assert.match(entrypoint, /cpamc\.on\("exit"/, "the container lives and dies with CPAMC");
	assert.match(entrypoint, /RELAY_QUOTA_PATH/, "the quota ledger stays on the volume");
});

// Measured: a container whose relay ran with WARP off was rate-limited by the
// upstream on every free model, while the same model worked through a relay
// that exited through WARP. The in-container relay has its own WARP on loopback,
// so the mode has to be pinned at spawn or the whole point of shipping WARP is
// lost — there is no Pi menu inside the container to turn it on later.
test("S14: the in-container relay exits through the WARP the image ships", () => {
	const entrypoint = readFileSync(join(root, "docker-entrypoint.mjs"), "utf8");
	assert.match(entrypoint, /PI_FREE_BRIDGE_WARP_MODE/, "the relay's warp mode is set at spawn");
	assert.match(entrypoint, /PI_FREE_BRIDGE_WARP_MODE:\s*process\.env\.PI_FREE_BRIDGE_WARP_MODE\s*\?\?\s*"auto"/,
		"and defaults to auto, so an unconfigured container still uses its WARP");
});
