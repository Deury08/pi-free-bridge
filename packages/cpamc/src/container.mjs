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

import { RELAY_PORT } from "../../../core/control.mjs";

/** Default WARP proxy port. It is the core's default; spelled here only because
 *  the core keeps it inside `core/relay.mjs` for the host case. */
export const DEFAULT_WARP_PORT = 8789;

/** CPAMC's own default port. Used only to write a starting configuration; CPAMC
 *  reads the real one from the file afterwards. */
export const DEFAULT_CPAMC_PORT = 8317;

/** Where the container keeps everything the owner would keep at home. */
export const DATA_ROOT = "/data";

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
		relayScript: new URL("../../../relay.mjs", import.meta.url).pathname,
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
