#!/usr/bin/env node
// The container's entrypoint (multi-host-bridge T5).
//
// It runs the same three things the native install runs — the shared relay, WARP,
// and CPAMC — and the only difference is where they live: a `/data` volume
// instead of a home directory (S14). The plan it follows comes from
// `src/container.mjs`, which is the tested part; this file is the thin part that
// spawns processes, so it is deliberately small.
//
// Order matters. The relay must be up before CPAMC starts, or the first request a
// client makes finds nothing behind the provider. WARP is started first of all,
// because the relay probes for it and degrades when it is missing.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { containerPlan, containerSteps, DATA_ROOT, waitForWarpHealth } from "./src/container.mjs";

const plan = containerPlan(process.env);

/** Print the plan, so a container log explains itself without reading the image. */
for (const entry of containerSteps(plan)) {
	console.log(`pi-free-bridge: ${entry.step}: ${entry.description}`);
}

mkdirSync(plan.warpDir, { recursive: true });

/** Spawn a process and forward its output, without ever letting a dead child take
 *  the container down with it: CPAMC is the foreground process, and a relay that
 *  crashed is restarted by the next host request. */
function spawnForwarded(command, args, env = process.env) {
	const child = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], env });
	child.on("error", (err) => console.error(`pi-free-bridge: ${command} failed to start — ${err.message}`));
	return child;
}

// WARP: the userspace client, on loopback. No capability, no device (the T5 spike
// measured this). It fills its pool in the background; the relay waits on its
// health probe, not on this process.
//
// Two locations, in order: the volume, so an owner can update the binary without
// rebuilding, then the one the image ships.
const warpBin = [join(plan.warpDir, "warp-minimal"), "/opt/free-bridge/warp-minimal"].find((path) => existsSync(path));
if (warpBin) {
	spawnForwarded(warpBin, [], {
		...process.env,
		// Keep any bundle the image ships; a Go binary reads this before the
		// system store, and the spike failed without one.
		SSL_CERT_FILE: process.env.SSL_CERT_FILE ?? plan.requiredCertificateBundle,
	});
	// The relay probes WARP once at startup and never revisits the decision: a
	// container that started both in the same second ended up with
	// `warpMode: "off"` forever, serving every free model through its own
	// address, because the masque tunnel needed three seconds more. Nobody can
	// flip the mode from inside a container afterwards, so the order is enforced
	// here. Giving up is safe — the relay then runs without WARP, as before.
	const warpUp = await waitForWarpHealth({
		probe: async () => {
			try {
				const res = await fetch(`http://127.0.0.1:${plan.warpPort}/health`, {
					signal: AbortSignal.timeout(2000),
				});
				if (!res.ok) return false;
				const body = await res.json().catch(() => ({}));
				return Number(body.active) > 0;
			} catch {
				return false;
			}
		},
		timeoutMs: plan.warpReadyTimeoutMs,
	});
	if (!warpUp) console.error("pi-free-bridge: WARP reported no ready exit in time; the relay will run without it");
} else {
	console.error(`pi-free-bridge: no warp-minimal at ${plan.warpDir} or /opt/free-bridge; the relay will run without WARP`);
}

// The relay, from the packaged script. `RELAY_QUOTA_PATH` keeps its ledger on the
// volume so a restart does not lose the quota accounting.
const relay = spawnForwarded(process.execPath, [plan.relayScript], {
	...process.env,
	// The port variable the relay actually reads, and the switch that turns off
	// the parent-lifetime pipe: in a container there is no parent to hold it, and
	// stdin is closed from the start, so without this the relay exits on boot.
	PI_FREE_BRIDGE_RELAY_PORT: String(plan.relayPort),
	RELAY_STDIN_LIFETIME: "off",
	// Which egress the relay uses. Measured: with WARP off, every free model was
	// rate-limited by the upstream on the container's own address, while the same
	// model worked through a relay exiting via WARP. The image ships a WARP on
	// loopback for exactly this, and there is no menu inside the container to
	// switch it on later, so the default has to be the useful one.
	// The relay script reads the mode from RELAY_WARP_MODE and hot-reloads the
	// rest from RELAY_CONFIG_PATH. That translation normally belongs to
	// core/relay.mjs's manager; this entrypoint spawns the server directly, so it
	// has to speak the server's own names. Measured without them: the server fell
	// back to a config path it never received, resolved "off", and served every
	// free model through the container's own address until its quota parked it.
	RELAY_WARP_MODE: plan.warpMode,
	RELAY_CONFIG_PATH: plan.bridgeConfigPath,
	PI_FREE_BRIDGE_WARP_MODE: plan.warpMode,
	// The relay resolves its WARP binary from this variable, the configuration,
	// then `<stateDir>/warp`, and it treats a missing one as "no WARP". The image
	// ships the binary outside the state dir, so it has to be named here —
	// otherwise a healthy WARP is invisible and every free model leaves through
	// the container's own address.
	PI_FREE_BRIDGE_WARP_BIN: plan.warpBin,
	RELAY_QUOTA_PATH: join(plan.stateDir, "quota-ledger.json"),
});

/** Wait, boundedly, for the relay to answer. A relay that never comes up is
 *  reported and stepped over: CPAMC without a provider is still a working CPAMC,
 *  and a container that refuses to boot is worse than one running degraded. */
async function waitForRelay(timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${plan.relayPort}/health`, { signal: AbortSignal.timeout(2000) });
			if (res.ok) return await res.json().catch(() => ({}));
		} catch {
			// Not up yet: the next attempt is the answer.
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	return undefined;
}

// Register the provider, so a client that asks CPAMC for a free model finds one.
// The catalog decides: no reachable relay or no free models writes nothing, which
// is the same rule the native adapter follows. The configuration file itself is
// created first and unconditionally: CPAMC refuses to start without one, and a
// degraded CPAMC beats a container that exits.
const { ensureConfigFile, applyProviderBlock } = await import("./src/config.mjs");
const ensured = ensureConfigFile(plan.cpamcConfig, { port: plan.cpamcPort });
console.log(`pi-free-bridge: configuration ${ensured.status} at ${ensured.path}`);

const health = await waitForRelay();
if (!health) {
	console.error(`pi-free-bridge: the relay did not answer on ${plan.relayPort}; CPAMC starts without a provider`);
} else {
	const { relay } = await import("./src/core.mjs");
	const { fetchRelayCatalog } = relay;
	const { providerBlock } = await import("./src/models.mjs");
	const catalog = await fetchRelayCatalog();
	const written = applyProviderBlock(plan.cpamcConfig, providerBlock(catalog));
	console.log(`pi-free-bridge: provider block ${written.status} at ${written.path}`);
}

// CPAMC in the foreground: the container lives exactly as long as it does.
const cpamcBin = process.env.CPAMC_BIN ?? "/CLIProxyAPI/CLIProxyAPI";
// CPAMC reads `config.yaml` from its working directory when it is not told
// otherwise, so the file is always passed explicitly: the volume is the config,
// not whatever happens to sit next to the binary.
const cpamc = spawnForwarded(cpamcBin, ["--config", plan.cpamcConfig], { ...process.env, PWD: DATA_ROOT });

for (const signal of ["SIGTERM", "SIGINT"]) {
	process.on(signal, () => {
		cpamc.kill(signal);
	});
}

cpamc.on("exit", (code, signal) => {
	relay.kill("SIGTERM");
	console.log(`pi-free-bridge: CPAMC exited (${signal ?? code}); stopping the container`);
	process.exit(code ?? 0);
});
