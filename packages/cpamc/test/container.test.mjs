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
	assert.equal(container.containerPlan({}).warpMode, "auto",
		"and defaults to auto, so an unconfigured container still uses its WARP");
});

// Measured on a real container: WARP ran healthy with two exits, while the relay
// reported warpMode "off" and every free model was rate-limited on the
// container's own address. Cause: the relay resolves the binary from
// PI_FREE_BRIDGE_WARP_BIN, the config, or <stateDir>/warp/ — and the image puts
// it at /opt/free-bridge/warp-minimal, with an empty state dir. Healthy WARP that
// the relay cannot see is the same as no WARP.
test("S14: the relay is told where the image's WARP binary is", () => {
	const plan = container.containerPlan({});
	assert.equal(plan.warpBin, "/opt/free-bridge/warp-minimal", "the plan names the packaged binary");

	const entrypoint = readFileSync(join(root, "docker-entrypoint.mjs"), "utf8");
	assert.match(entrypoint, /PI_FREE_BRIDGE_WARP_BIN:\s*plan\.warpBin/,
		"and the relay is told, so a healthy WARP is not treated as absent");
});

// Measured on a fresh container: `warp-minimal listening` and `relay listening`
// landed in the same second, and the masque tunnel only came up three seconds
// later. The relay probed once, found no ready exit, and degraded to
// `warpMode: "off"` for the rest of its life — while WARP sat there healthy with
// two exits. Three seconds of patience is the whole fix.
test("S14: the relay waits for a ready WARP exit instead of racing it", async () => {
	let tries = 0;
	const ready = await container.waitForWarpHealth({
		probe: async () => ++tries >= 3,
		timeoutMs: 1000,
		sleep: async () => {},
		now: (() => { let t = 0; return () => (t += 100); })(),
	});
	assert.equal(ready, true, "it keeps probing until an exit is ready");
	assert.equal(tries, 3, "and stops as soon as one is");

	let clock = 0;
	const gaveUp = await container.waitForWarpHealth({
		probe: async () => false,
		timeoutMs: 300,
		sleep: async () => {},
		now: () => (clock += 100),
	});
	assert.equal(gaveUp, false, "a WARP that never comes up must not hang the container");
});

// The root cause, measured on a real container: the relay script reads its mode
// from RELAY_WARP_MODE and hot-reloads the rest from RELAY_CONFIG_PATH. The
// translation PI_FREE_BRIDGE_WARP_MODE -> RELAY_WARP_MODE belongs to
// core/relay.mjs's manager, and this entrypoint spawns the server directly, so
// the translation never happened: the server fell back to a config path it never
// received, resolved "off", and every free model left through the container's own
// address until the quota parked it.
test("S14: the entrypoint speaks the relay's own variable names", () => {
	const plan = container.containerPlan({});
	assert.equal(plan.bridgeConfigPath, "/data/free-bridge/config.json",
		"the config lives on the volume, and the relay is told where it is");

	const entrypoint = readFileSync(join(root, "docker-entrypoint.mjs"), "utf8");
	assert.match(entrypoint, /RELAY_WARP_MODE:\s*plan\.warpMode/,
		"the mode crosses under the name the relay reads");
	assert.match(entrypoint, /RELAY_CONFIG_PATH:\s*plan\.bridgeConfigPath/,
		"and so does the config path, so a hot reload reads the volume");
});

// Measured after the relay learned to wait for a tunnel that admits traffic: three
// cold containers started with no wait at all and still came up in `auto` with two
// usable exits. So the entrypoint's wait is a belt, and its ceiling is a cost paid
// before CPAMC starts — a network that cannot reach Cloudflare should look slow,
// not hung.
test("S14: the WARP belt has a short ceiling, because CPAMC starts behind it", () => {
	assert.ok(container.WARP_READY_TIMEOUT_MS <= 20_000, "a generous ceiling is a container that looks hung");
	assert.ok(container.WARP_READY_TIMEOUT_MS >= 10_000, "and a ceiling that short is no belt at all");
});
