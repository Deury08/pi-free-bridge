// What the CPAMC image has to do differently (multi-host-bridge T5, S13, S14).
//
// The spike that opened T5 changed the answer. S13 was written expecting the
// image to need `--cap-add NET_ADMIN` and `--device /dev/net/tun`, because that
// is what WARP normally costs. It does not: `warp-minimal` is a userspace
// masque client that listens on loopback and serves `/health`, so inside a
// container it needs no capability and no device. It does need a CA bundle,
// which `node:24-slim` does not ship — without one, Go refuses Cloudflare's
// certificate and the pool never fills.
//
// So this module exists to keep the deployment decision honest and testable: the
// ports, the paths and the state directory of the in-container install come from
// here, and `docker-entrypoint.mjs` only runs what this plan says. Nothing here
// touches a live process — it describes, and the entrypoint executes.
//
// The code is the same as the native adapter's (S14). What differs is only where
// things live: a container has a `/data` volume instead of a home directory.

import { join } from "node:path";

import { ADAPTER_RELAY_SCRIPT, control } from "./core.mjs";

const { RELAY_PORT } = control;

/** Default WARP proxy port. It is the core's default; spelled here only because
 *  the core keeps it inside `core/relay.mjs` for the host case. */
export const DEFAULT_WARP_PORT = 8789;

/** CPAMC's own default port. Used only to write a starting configuration; CPAMC
 *  reads the real one from the file afterwards. */
export const DEFAULT_CPAMC_PORT = 8317;

/** Where the container keeps everything the owner would keep at home. */
export const DATA_ROOT = "/data";

/** Where the image puts the WARP binary it builds. The relay cannot guess this:
 *  it looks in `PI_FREE_BRIDGE_WARP_BIN`, then the configuration, then
 *  `<stateDir>/warp`, and the state dir starts empty. Measured: with this unset,
 *  a container ran a perfectly healthy WARP with two exits while the relay
 *  reported `warpMode: "off"` and every free model was rate-limited on the
 *  container's own address. Healthy WARP the relay cannot see is no WARP. */
/** Wait until the WARP proxy reports a ready exit, bounded.
 *
 *  Measured on a fresh container: `warp-minimal listening` and the relay's own
 *  `listening` line landed in the same second, while the masque tunnel came up
 *  three seconds later. The relay probes once, so it saw no exit and degraded to
 *  `warpMode: "off"` permanently — with a WARP that was healthy the whole time.
 *  Nobody can enable it from inside a container afterwards, so the order matters:
 *  WARP first, the relay second.
 *  @returns {Promise<boolean>} whether an exit became ready before the deadline. */
export async function waitForWarpHealth(deps) {
	const probe = deps.probe;
	const timeoutMs = deps.timeoutMs ?? WARP_READY_TIMEOUT_MS;
	const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	const now = deps.now ?? Date.now;
	const started = now();
	for (;;) {
		if (await probe()) return true;
		if (now() - started >= timeoutMs) return false;
		await sleep(WARP_READY_INTERVAL_MS);
	}
}

/** How long the entrypoint waits for a WARP exit before starting the relay, and
 *  how often it asks.
 *
 *  This is a belt, not the fix. The relay's own probe now waits for a tunnel that
 *  admits traffic instead of trusting the first 200 the proxy returns, so it does
 *  not spawn onto a dead route; measured on this machine, three cold containers
 *  started without any wait at all and still came up in `auto` with two usable
 *  exits. What the belt still covers is a tunnel slower than the relay's own
 *  patience, and the ceiling is short on purpose: the clock runs before CPAMC
 *  starts, so a generous ceiling is paid by a container that looks hung on a
 *  network that cannot reach Cloudflare at all. */
export const WARP_READY_TIMEOUT_MS = 20000;
export const WARP_READY_INTERVAL_MS = 500;

/** The three modes the relay understands. A container has no menu, so an
 *  unrecognized value must not silently become "off": the fallback is "auto". */
export const WARP_MODES = ["off", "auto", "on"];

/** @returns {string | undefined} the normalized mode, or undefined. */
export function normalizeWarpMode(value) {
	const mode = String(value ?? "").trim().toLowerCase();
	return WARP_MODES.includes(mode) ? mode : undefined;
}

export const PACKAGED_WARP_BIN = "/opt/free-bridge/warp-minimal";

/** The mount point CPAMC reads its own configuration from. */
export const DEFAULT_CPAMC_CONFIG = join(DATA_ROOT, "config.yaml");

/** The state directory the relay and WARP binaries live in, inside the volume so
 *  an image upgrade does not redownload them. */
export function stateDirFor(env = {}) {
	return env.FREE_BRIDGE_STATE_DIR?.trim() || join(DATA_ROOT, "free-bridge");
}

/** A port from the environment, or the core's default when absent or unusable. */
function portFrom(env, name, fallback) {
	const raw = env[name]?.trim();
	if (!raw) return fallback;
	const port = Number.parseInt(raw, 10);
	return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback;
}

/**
 * Everything the entrypoint needs to know, derived from the environment only.
 *
 * `relayPort` and `warpPort` are separate because the container may want to
 * expose a different relay port than the host does; the WARP port stays loopback
 * and is never published.
 */
export function containerPlan(env = {}) {
	const stateDir = stateDirFor(env);
	return {
		stateDir,
		warpDir: join(stateDir, "warp"),
		warpBin: env.WARP_BIN?.trim() || PACKAGED_WARP_BIN,
		warpMode: normalizeWarpMode(env.PI_FREE_BRIDGE_WARP_MODE) ?? "auto",
		bridgeConfigPath: join(stateDir, "config.json"),
		warpReadyTimeoutMs: WARP_READY_TIMEOUT_MS,
		// S12: the container keeps its own in-container relay. In the repository
		// and the image that is the root package copy; in a packed tarball it is
		// this package's vendored copy, so the path never escapes the package.
		relayScript: ADAPTER_RELAY_SCRIPT,
		cpamcConfig: env.CPAMC_CONFIG?.trim() || DEFAULT_CPAMC_CONFIG,
		relayPort: portFrom(env, "FREE_BRIDGE_RELAY_PORT", RELAY_PORT),
		warpPort: portFrom(env, "FREE_BRIDGE_WARP_PORT", DEFAULT_WARP_PORT),
		cpamcPort: portFrom(env, "FREE_BRIDGE_CPAMC_PORT", DEFAULT_CPAMC_PORT),
		// S13, corrected by the spike: no capability and no device are required.
		// The list is carried so a test can assert it stays empty.
		requiredCapabilities: [],
		requiredDevices: [],
		// Not optional: without a trust store the WARP pool cannot register.
		requiredCertificateBundle: "/etc/ssl/certs/ca-certificates.crt",
	};
}

/** The ordered steps the entrypoint performs, as data. Useful to log, and to
 *  assert order without running anything. */
export function containerSteps(plan) {
	return [
		{ step: "state", description: `use ${plan.stateDir} for the relay and WARP install` },
		{ step: "relay", description: `serve the shared relay on 127.0.0.1:${plan.relayPort}` },
		{ step: "warp", description: `serve WARP on 127.0.0.1:${plan.warpPort}, never published` },
		{ step: "config", description: `write the managed provider block into ${plan.cpamcConfig}` },
		{ step: "cpamc", description: `start CPAMC on ${plan.cpamcPort} in the foreground so the container lives as long as it does` },
	];
}
