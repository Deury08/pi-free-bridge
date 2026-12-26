// Host-neutral core of the free-bridge relay.
//
// Plain JavaScript on purpose: only Node builtins, nothing from Pi, so any host
// adapter (Pi today, opencode next) can import it. This module owns the relay
// lifecycle — including the state that lifecycle is built on — plus the health
// probe, the model catalog, the WARP start path and the relay command
// resolution. `index.ts` is the Pi adapter: it registers the models and calls
// into here; it keeps no second copy of any of this state.
//
// Nothing in this file starts a process on import. The relay is spawned only
// when a host calls `ensureRelay`/`startRelay`, and it is the same `relay.mjs`
// the Pi extension has always used (S1, S2, S3).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";

import { resolveHome } from "./state.mjs";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The pointer that says where the state (and therefore the live config) is
// (T2a, S10). Importing it is one-way: `core/state.mjs` imports no sibling, so
// this cannot pull the relay lifecycle into the module every adapter loads first.
import { LEGACY_CONFIG_PATH, POINTER_PATH, readPointer, resolveBridgeConfigPath, resolveStateLayout, samePath } from "./state.mjs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The free tier moved here from the retired Zen surface, which is now hard-403
 *  for every client outside the official CLI (HANDOFF §4.1).
 *
 *  This is the upstream the relay calls, not the URL Pi talks to: the gate now
 *  rejects every Node TLS client, so Pi points at the local Bun relay instead
 *  (GATE-DIAGNOSIS.md §3.1, §5). */
export const UPSTREAM_URL = "https://opencode.ai/inference/v1";

/** The free tier needs no API key: any bearer value passes, and the literal
 *  "public" keeps credentials out of the repo and out of auth.json. */
export const API_KEY = "public";

/** Only the fallback path sends this, and only when the relay has no `/models`
 *  route: the gate answers 403 to a user-agent without "opencode/". The relay
 *  carries its own copy because it is normally the only process that talks to
 *  the gate at all. */
const FALLBACK_USER_AGENT = "opencode/1.19.3 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14";

/** The live config file (T2b2, S7, S15 rule 5): `~/.pi/agent/pi-free-bridge.json`
 *  while the pointer names the legacy layout — the compatibility read S7 keeps —
 *  or while an adopted running relay is still reading the legacy layout, and
 *  `<stateDir>/config.json` otherwise. A missing or broken pointer falls back
 *  to the legacy path inside the resolver, so this never throws and never names a
 *  directory nobody prepared.
 *
 *  It is a function, not a constant, because the pointer decides and no path may
 *  be deduced here (S10). The name is the one every caller and every message
 *  already uses. */
export const BRIDGE_CONFIG_PATH = (options = undefined) => {
	if (options !== undefined) return resolveBridgeConfigPath(options);
	const layout = resolveStateLayout();
	// S15.5: if this process adopted a running relay whose ledger is still in
	// the legacy location while the pointer already points to canonical, write
	// where the running relay reads until it restarts.
	if (relayState?.mode === "reused" && relayState.adoptedLegacyConfig && layout.source === "canonical") {
		return LEGACY_CONFIG_PATH;
	}
	return layout.configPath;
};

/** Models the surface advertises but cannot serve over chat/completions:
 *  400 ModelProtocolUnsupported on /inference/v1, 403 on /messages (HANDOFF D5). */
export const EXCLUDED_MODELS = new Set([
	"muse-spark-1.2-contributor-free",
	"muse-spark-1.3-contributor-free",
	"jev-1.13-free",
]);

// ---------------------------------------------------------------------------
// User config
// ---------------------------------------------------------------------------

/** The persisted bridge config. `sessionId` is an explicit override; `relayPort`
 *  and `warpEnabled` are user settings; `warpBin`/`relayBin` name the binaries.
 *  `warpEnabled` is "off" | "auto" | "on" (bun-upgrades S5); anything else
 *  reads as off. `relayBin` is a versioned installed binary; unset means Bun
 *  from relay.mjs. `warpDns` is an optional resolver forwarded to warp-minimal as
 *  `-dns` (warp-dns-key S1); unset/empty/whitespace adds no flag.
 *  @typedef {{ sessionId?: string, relayPort?: number, warpEnabled?: string,
 *    warpBin?: string, relayBin?: string, warpDns?: string }} BridgeConfig */

/** @returns {BridgeConfig} the persisted config, or `{}` when absent/malformed. */
export function readBridgeConfig() {
	const path = BRIDGE_CONFIG_PATH();
	if (!existsSync(path)) return {};
	try {
		const raw = readFileSync(path, "utf-8");
		// Windows editors leave a UTF-8 BOM; JSON.parse rejects it.
		const cfg = JSON.parse(raw.startsWith("﻿") ? raw.slice(1) : raw);
		return cfg && typeof cfg === "object" ? cfg : {};
	} catch {
		// malformed config falls back to the built-in defaults
		return {};
	}
}

/** Merge a patch into the persisted config. One writer for every key, so the
 *  relay, the wire mode and `warpBin` can never clobber each other's fields.
 *  When the target file IS the canonical pointer (S11.9, L23), `version` and
 *  `stateDir` are preserved and the write is an atomic rename so readers
 *  without a lock never observe a torn pointer.
 *  @param {BridgeConfig} patch
 *  @returns {boolean} whether the file was written. */
export function writeBridgeConfig(patch) {
	const path = BRIDGE_CONFIG_PATH();
	const current = readBridgeConfig();
	const layout = resolveStateLayout();
	const isPointerFile =
		samePath(path, POINTER_PATH) ||
		(layout.source === "canonical" && samePath(path, layout.configPath));

	let merged;
	if (isPointerFile) {
		const ptr = readPointer({ path });
		const { version: _v, stateDir: _s, ...fields } = patch ?? {};
		const version = ptr.pointer?.version ?? current.version ?? 1;
		const stateDir = ptr.stateDir ?? current.stateDir ?? layout.stateDir;
		merged = { ...current, ...fields, version, stateDir };
	} else {
		merged = { ...current, ...patch };
	}

	const stagingFile = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(stagingFile, `${JSON.stringify(merged, null, 2)}\n`, "utf-8");
		renameSync(stagingFile, path);
		return true;
	} catch (err) {
		console.error(`pi-free-bridge: could not write ${path}: ${err.message}`);
		return false;
	} finally {
		rmSync(stagingFile, { force: true });
	}
}

// ---------------------------------------------------------------------------
// WARP egress mode
// ---------------------------------------------------------------------------

/** WARP egress modes (bun-upgrades S5). */
export const WARP_MODES = ["off", "auto", "on"];

/** @returns {string | undefined} the normalized mode, or undefined. */
export function normalizeWarpMode(value) {
	const mode = String(value ?? "").trim().toLowerCase();
	return WARP_MODES.includes(mode) ? mode : undefined;
}

/** S5 precedence: env override, persisted config, default off. */
export function resolveWarpMode() {
	return (
		normalizeWarpMode(process.env.PI_FREE_BRIDGE_WARP_MODE) ??
		normalizeWarpMode(readBridgeConfig().warpEnabled) ??
		"off"
	);
}

// ---------------------------------------------------------------------------
// Relay supervisor
// ---------------------------------------------------------------------------
//
// Pi runs on Node, and the `/inference/v1` gate now only accepts a Bun TLS
// client (GATE-DIAGNOSIS.md §3.1). The extension therefore points the provider
// at a loopback relay executed by Bun; the relay owns the gate headers, the
// `<env>` block, the tools gate and the raw response pipe.
//
// The lifecycle state below lives here, next to the functions that read and
// mutate it: one copy, never split across modules (a second `relayState` would
// make `stopRelay` see no child and `ensureRelay`'s restart-on-proxy-change a
// silent no-op).

const RELAY_DEFAULT_PORT = 8788;
export const RELAY_HOST = "127.0.0.1";
const RELAY_SERVICE = "pi-free-bridge-relay";

/** The copy this package ships: the relay sits one level above this file, at the
 *  package root (see `package.json → files`). Never executed from here when a
 *  shared copy exists. */
const RELAY_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "relay.mjs");

/**
 * Where the relay script is executed from (S9, T2b2): `<stateDir>/relay.mjs` — the
 * one copy S9 materializes for every host — when that file exists, the packaged
 * copy otherwise. The packaged script is the floor: a state directory that cannot
 * be inspected costs a resolver call, never the relay.
 *
 * Today the pointer names the legacy layout, that directory holds no `relay.mjs`,
 * so the packaged script runs — exactly what happened before this change.
 * @param {{ stateDir?: string, shared?: string, packaged?: string,
 *   exists?: (path: string) => boolean, path?: string, legacyStateDir?: string,
 *   read?: Function }} [options]
 * @returns {string}
 */
export function relayScriptPath(options = {}) {
	const packaged = options.packaged ?? RELAY_SCRIPT;
	const layout = options.stateDir ? undefined : resolveStateLayout(options);
	const stateDir = options.stateDir ?? layout?.stateDir;
	if (!stateDir) return packaged;
	const exists = options.exists ?? existsSync;
	const readScript = options.readScript ?? ((path) => readFileSync(path, "utf8"));
	// A slot copy is only usable when its runtime closure sits beside it: the
	// real relay.mjs imports `./core/relay.mjs`, and Bun resolves that relative
	// to the script file. A copy whose sibling is missing exits with code 1
	// before listening (0.8.0 did exactly that), so the packaged copy — which
	// carries its own `core/` — is the floor, as the docblock above promises.
	const loadable = (candidate) => {
		try {
			if (!exists(candidate)) return false;
			const text = String(readScript(candidate) ?? "");
			const dir = dirname(candidate);
			for (const match of text.matchAll(/from\s+["'](\.\/[^"']+)["']/g)) {
				if (!exists(join(dir, match[1]))) return false;
			}
			return true;
		} catch {
			return false;
		}
	};
	const candidates = [];
	if (options.shared) candidates.push(options.shared);
	else {
		// S3: the pointer names the versioned script; a legacy fixed name is still
		// read so an installation that predates the pointer keeps working.
		if (typeof layout?.relayScript === "string" && layout.relayScript) candidates.push(join(stateDir, layout.relayScript));
		candidates.push(join(stateDir, "relay.mjs"));
	}
	for (const candidate of candidates) {
		if (loadable(candidate)) return candidate;
	}
	return packaged;
}

/** How long the relay may take to print its listening line. */
const RELAY_START_TIMEOUT_MS = 5000;

/** @typedef {"spawned" | "reused"} RelayMode */

/**
 * @typedef {object} RelayOptions
 * @property {number} port
 * @property {string} [sessionId] Only an explicit user override; when absent
 *   the relay harvests one.
 * @property {string} [sessionSource]
 * @property {string} upstream
 * @property {string} [warpMode] off | auto | on (bun-upgrades S5); resolved by
 *   ensureRelay when absent.
 * @property {"v1" | "v2"} [wireMode] upstream wire; absent means v1
 *   (relay-wire-hot-reload).
 * @property {string} [warpProxy] Absolute http://host:port of the WARP proxy the
 *   relay must use.
 * @property {string} cwd
 */

/**
 * @typedef {object} RelayResult
 * @property {string} url
 * @property {RelayMode} mode
 */

/**
 * @typedef {RelayResult & { key: string, child?: import("node:child_process").ChildProcess }} RelayState
 */

/** @type {RelayState | undefined} */
let relayState;
/** @type {{ key: string, promise: Promise<RelayResult> } | undefined} */
let relayPending;
/** Proxy URL the relay we spawned was born with (undefined when none).
 *  @type {string | undefined} */
let relayWarpProxy;

/** @returns {number | undefined} a usable TCP port, or undefined. */
export function parsePort(value) {
	const port = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
	return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/** S26: env override, then the persisted config key, then the default.
 *  @returns {number} */
function resolveRelayPort() {
	return (
		parsePort(process.env.PI_FREE_BRIDGE_RELAY_PORT) ??
		parsePort(readBridgeConfig().relayPort) ??
		RELAY_DEFAULT_PORT
	);
}

export function relayUrl(port) {
	return `http://${RELAY_HOST}:${port}/v1`;
}

export function relayHealthUrl(port) {
	return `http://${RELAY_HOST}:${port}/health`;
}

/** S27: `PI_FREE_BRIDGE_BUN`, then `bun` on PATH, then `~/.bun/bin/bun.exe`.
 *  PATH is split by hand instead of shelled out, so this stays synchronous and
 *  side-effect free.
 *  @returns {string | undefined} */
export function resolveBunPath() {
	const override = process.env.PI_FREE_BRIDGE_BUN?.trim();
	if (override && existsSync(override)) return override;

	const binary = process.platform === "win32" ? "bun.exe" : "bun";
	for (const entry of (process.env.PATH ?? "").split(delimiter)) {
		const directory = entry.replace(/^"|"$/g, "");
		if (!directory) continue;
		const candidate = join(directory, binary);
		if (existsSync(candidate)) return candidate;
	}

	const fallback = join(resolveHome(), ".bun", "bin", binary);
	return existsSync(fallback) ? fallback : undefined;
}

/** Probe a port for our own relay. `absent` means nothing answered within the
 *  probe window (nothing listening, or a listener too busy to answer).
 *  @returns {Promise<"healthy" | "foreign" | "absent">} */
export async function probeRelay(port, timeoutMs = 750) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(relayHealthUrl(port), { signal: controller.signal });
		if (!res.ok) return "foreign";
		const payload = await res.json();
		return payload?.service === RELAY_SERVICE ? "healthy" : "foreign";
	} catch {
		return "absent";
	} finally {
		clearTimeout(timer);
	}
}

function waitForListening(child, port) {
	return new Promise((resolve, reject) => {
		const expected = `pi-free-bridge relay listening on http://${RELAY_HOST}:${port}/v1`;
		let stdout = "";
		let stderr = "";

		const cleanup = () => {
			clearTimeout(timer);
			child.stdout?.off("data", onStdout);
			child.stderr?.off("data", onStderr);
			child.off("exit", onExit);
			child.off("error", onError);
		};
		const fail = (message) => {
			cleanup();
			reject(new Error(message));
		};

		const timer = setTimeout(() => {
			child.kill();
			fail(
				`pi-free-bridge: the relay did not start within ${RELAY_START_TIMEOUT_MS / 1000}s` +
					(stderr.trim() ? ` — ${stderr.trim()}` : ""),
			);
		}, RELAY_START_TIMEOUT_MS);

		const onStdout = (chunk) => {
			stdout += String(chunk);
			if (!stdout.includes(expected)) return;
			cleanup();
			resolve();
		};
		const onStderr = (chunk) => {
			stderr += String(chunk);
		};
		const onExit = (code) => {
			fail(
				`pi-free-bridge: the relay exited before listening (code ${code})` +
					(stderr.trim() ? ` — ${stderr.trim()}` : ""),
			);
		};
		const onError = (err) => {
			fail(`pi-free-bridge: could not start bun — ${err.message}`);
		};

		child.stdout?.on("data", onStdout);
		child.stderr?.on("data", onStderr);
		child.on("exit", onExit);
		child.on("error", onError);
	});
}

/** Kill the child when Pi exits. Signals are handled only when no one else owns
 *  them, so Pi's own Ctrl+C handling keeps working. */
function installRelayExitHooks(child) {
	const kill = () => {
		if (!child.killed) child.kill();
	};

	process.once("exit", kill);
	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.once(signal, () => {
			kill();
			// `once` removes this listener before invoking it, so a non-zero count
			// here means the host (Pi) has its own handler and owns the decision.
			if (process.listenerCount(signal) === 0) {
				process.exit(signal === "SIGINT" ? 130 : 143);
			}
		});
	}
}

/** A piped child keeps the parent's event loop alive. The relay is a helper, not
 *  a reason for Pi to stay running, so its handles are detached once it is up;
 *  the exit hooks above still take it down. */
function detachRelayHandles(child) {
	for (const stream of [child.stdin, child.stdout, child.stderr]) {
		stream?.unref?.();
	}
	child.unref();
}

/** Child environment. RELAY_SESSION is only set for an explicit override;
 *  RELAY_SESSION_PI carries the id the extension harvested from Pi's machine
 *  (bun-upgrades S2, remote OpenCode); when neither exists the relay harvests
 *  from its own local store (S31).
 *  @param {RelayOptions} options
 *  @returns {Record<string, string | undefined>} */
export function relayEnv(options) {
	const layout = resolveStateLayout();
	/** @type {Record<string, string | undefined>} */
	const env = {
		...process.env,
		PORT: String(options.port),
		RELAY_UPSTREAM: options.upstream,
		RELAY_CWD: options.cwd,
		// relay-warp-hot-reload: the relay resolves the warp mode per request from
		// this file; RELAY_WARP_MODE is only injected when PI_FREE_BRIDGE_WARP_MODE
		// is a real env override (absolute precedence preserved, by design).
		RELAY_CONFIG_PATH: BRIDGE_CONFIG_PATH(),
	};

	if (layout.source === "canonical" && !process.env.RELAY_QUOTA_PATH) {
		env.RELAY_QUOTA_PATH = join(layout.stateDir, "quota-ledger.json");
	}

	// The relay must never inherit a stale proxy URL from process.env: clear it
	// first, then set only the target this process actually resolved.
	delete env.RELAY_WARP_PROXY;
	if (typeof options.warpProxy === "string" && options.warpProxy.length > 0) {
		env.RELAY_WARP_PROXY = options.warpProxy;
	}

	// S14: the health path belongs to warp-minimal's shared config, so the relay
	// gets it from here instead of hardcoding /health. Same rule as the proxy:
	// clear an inherited value, then pass what this process actually resolved.
	delete env.RELAY_WARP_HEALTH_PATH;
	if (typeof options.warpProxy === "string" && options.warpProxy.length > 0) {
		env.RELAY_WARP_HEALTH_PATH = resolveWarpTarget().healthPath;
	}

	const envWarpOverride = normalizeWarpMode(process.env.PI_FREE_BRIDGE_WARP_MODE);
	delete env.RELAY_WARP_MODE;
	if (envWarpOverride) env.RELAY_WARP_MODE = envWarpOverride;

	if (options.sessionId) {
		const source = options.sessionSource ?? "env";
		if (source === "env" || source === "config") {
			env.RELAY_SESSION = options.sessionId;
			env.RELAY_SESSION_SOURCE = source;
		} else {
			// The extension's own harvest: a different channel, lower
			// precedence than any explicit override.
			env.RELAY_SESSION_PI = options.sessionId;
		}
	}
	// Never leak an id from a previous scope into a relay that must resolve
	// its own.
	delete env.PI_FREE_BRIDGE_SESSION_ID;
	if (env.RELAY_SESSION !== options.sessionId) {
		delete env.RELAY_SESSION;
		delete env.RELAY_SESSION_SOURCE;
	}
	if (env.RELAY_SESSION_PI !== options.sessionId) delete env.RELAY_SESSION_PI;
	return env;
}

/** @param {RelayOptions} options
 *  @param {string} key
 *  @returns {Promise<RelayState>} */
/** The state a healthy relay we did not spawn reports as, reading the ledger path
 *  its /health publishes so an adopted legacy relay keeps writing where it did. */
async function reusedRelayState(key, port) {
	const health = await fetchRelayHealth(port);
	const adoptedLegacyConfig =
		typeof health?.quotaLedger?.path === "string" &&
		basename(health.quotaLedger.path) === "pi-free-bridge-quota.json";
	return { key, url: relayUrl(port), mode: "reused", adoptedLegacyConfig };
}

/** A relay of ours that was already listening — a peer Pi that started while our
 *  probe timed out, or a twin that won the bind race — is adopted instead of
 *  reporting the port as unusable. Retried within a bounded window because the
 *  twin may bind before its /health answers, and a busy relay can take longer
 *  than one short probe. A `foreign` answer is terminal: another service owns
 *  the port and more probes cannot change that. */
async function adoptHealthyRelay(port, { deadlineMs = 4000, pauseMs = 150, probeTimeoutMs = 1500 } = {}) {
	const deadline = Date.now() + deadlineMs;
	for (;;) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) return false;
		const result = await probeRelay(port, Math.min(probeTimeoutMs, remaining));
		if (result === "healthy") return true;
		if (result === "foreign") return false;
		const rest = deadline - Date.now();
		if (rest <= 0) return false;
		await new Promise((resolve) => setTimeout(resolve, Math.min(pauseMs, rest)));
	}
}

/** Wait for a failed child to be gone before a replacement can be adopted: a
 *  child that is being killed could still answer /health for a moment, and
 *  adopting a process that is about to exit would be a lie. */
function waitForChildExit(child, timeoutMs) {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
	return new Promise((resolve) => {
		const finish = (exited) => {
			clearTimeout(timer);
			child.off("exit", onExit);
			resolve(exited);
		};
		const onExit = () => finish(true);
		const timer = setTimeout(() => finish(false), timeoutMs);
		child.once("exit", onExit);
	});
}

async function startRelay(options, key) {
	const url = relayUrl(options.port);
	const probe = await probeRelay(options.port);

	if (probe === "healthy") return reusedRelayState(key, options.port);
	if (probe === "foreign") {
		// S26: a foreign service on the port is a hard error with actionable text.
		throw new Error(
			`pi-free-bridge: port ${options.port} is already used by another service; ` +
				`set PI_FREE_BRIDGE_RELAY_PORT (or "relayPort" in ${BRIDGE_CONFIG_PATH()}) to a free port.`,
		);
	}

	// Bun wins over a binary on purpose. Both run the same relay — the compiled
	// binary is `relay.mjs` with the runtime inside — so the only difference that
	// matters is updating: `pi install` refreshes the script with the package, and
	// nothing refreshes a binary. A binary that stays on disk is the fallback for
	// the day Bun is gone, never the preferred runtime.
	const command = resolveRelayCommand();
	if (!command) {
		// S27: never degrade into a silent 429.
		throw new Error(
			"pi-free-bridge: the free-tier relay needs either a downloaded binary or bun, and neither was found. " +
				"Run /free-bridge and choose \"Instalar / actualizar relay\", install Bun (https://bun.sh), " +
				"or set PI_FREE_BRIDGE_BUN to the bun executable.",
		);
	}

	const child =
		command.kind === "bun"
			? spawn(command.path, [relayScriptPath()], { stdio: ["pipe", "pipe", "pipe"], env: relayEnv(options) })
			: spawn(command.path, [], { stdio: ["pipe", "pipe", "pipe"], env: relayEnv(options) });

	try {
		await waitForListening(child, options.port);
		// Keep draining both pipes; the relay never writes again, but a blocked
		// pipe would still stall it.
		child.stdout?.resume();
		child.stderr?.resume();

		if ((await probeRelay(options.port)) !== "healthy") {
			throw new Error(`pi-free-bridge: the relay started but did not answer /health on ${url}`);
		}
	} catch (err) {
		if (!child.killed) child.kill();
		// A failed spawn may simply have lost the port to another of our own
		// relays; recognizing it is the same as a healthy probe before spawn,
		// once the failed child is really gone.
		const exited = await waitForChildExit(child, 1000);
		if (exited && (await adoptHealthyRelay(options.port))) return reusedRelayState(key, options.port);
		throw err;
	}

	// Keep the child's stdin open: closing it is the relay's shutdown signal.
	// Detach its handles so the relay never keeps Pi's event loop alive.
	installRelayExitHooks(child);
	detachRelayHandles(child);

	// A relay that dies on its own must not leave a stale "ready" state behind.
	child.once("exit", () => {
		if (relayState?.child === child) relayState = undefined;
	});

	// Record the proxy URL this relay was born with, so ensureRelay can restart
	// it when the shared WARP config moves the target.
	relayWarpProxy = options.warpProxy;

	return { key, url, mode: "spawned", child };
}

/** Ensure a healthy relay for this port + session id, spawning one if needed. */
/** bun-upgrades L8: a relay left by an older Pi session may carry a different
 *  egress mode than the config now asks for; reusing it silently would ignore
 *  the user's switch. Reuse only when the running relay reports the wanted
 *  mode; otherwise kill the stale one (identity-guarded: only a process
 *  whose /health reports THIS service and a numeric pid) and spawn fresh.
 *  Old builds report no pid — those are never killed, the caller surfaces
 *  them with an actionable message.
 *  @returns {Promise<"match" | "released" | "unkillable" | "absent">} */
export async function adoptOrReleaseStaleRelay(port, warpMode) {
	const health = await fetchRelayHealth(port);
	if (!health) return "absent";
	if (health.warpMode === warpMode) return "match";
	if (typeof health.pid !== "number") return "unkillable";
	try {
		process.kill(health.pid, "SIGKILL");
	} catch {
		// already gone or owned by another user — treat both as resolved
		return (await fetchRelayHealth(port)) ? "unkillable" : "released";
	}
	// Wait for the port to be released before respawning.
	for (let i = 0; i < 10; i++) {
		if (!(await fetchRelayHealth(port))) return "released";
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
	return (await fetchRelayHealth(port)) ? "unkillable" : "released";
}

const RELAY_LISTENING_LINE = `pi-free-bridge relay listening on http://${RELAY_HOST}:`;

/** Resolve the PID that owns the listening port by OS means, and only then
 *  kill it when its command line identifies it as OUR relay (never a blind
 *  kill). Windows: netstat -ano + PowerShell CommandLine. POSIX: lsof + ps.
 *  @returns {Promise<"killed" | "unidentified">} */
export async function identifyAndKillPortOwner(port) {
	const { execFileSync } = await import("node:child_process");
	/** @type {number | undefined} */
	let pid;
	let commandLine = "";
	try {
		if (process.platform === "win32") {
			const lines = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" });
			const match = lines
				.split(/\r?\n/)
				.find((l) => l.includes(`127.0.0.1:${port}`) && l.toUpperCase().includes("LISTENING"));
			pid = match && Number.parseInt(match.trim().split(/\s+/).pop() ?? "", 10);
			if (pid && Number.isInteger(pid)) {
				const owners = execFileSync(
					"powershell",
					[
						"-NoProfile", "-Command",
						`(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
					],
					{ encoding: "utf8", timeout: 15000 },
				);
				commandLine = owners.trim();
			}
		} else {
			const out = execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" });
			pid = Number.parseInt(out.trim().split(/\s+/)[0] ?? "", 10);
			if (pid && Number.isInteger(pid)) {
				commandLine = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
			}
		}
	} catch {
		return "unidentified";
	}
	if (!pid || Number.isInteger(pid) === false) return "unidentified";
	// Identity guard: our relay prints exactly this line at startup — an
	// older build still matches (bun + relay.mjs in its command line).
	const identified =
		commandLine.includes(RELAY_LISTENING_LINE) ||
		(commandLine.includes("relay.mjs") && commandLine.includes("bun"));
	if (!identified) return "unidentified";
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// already gone
	}
	// Confirm the port is free before respawning.
	for (let i = 0; i < 10; i++) {
		if (!(await fetchRelayHealth(port))) return "killed";
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
	return "unidentified";
}

/** relay-warp-hot-reload: the relay cache key drops warpMode — a mode change
 *  must NOT churn the relay; the relay hot-reloads the mode from the config
 *  file. Exported for tests. */
export function relayKey(port, sessionId) {
	return `${port}\u0000${sessionId ?? ""}`;
}

/** @param {RelayOptions} options
 *  @returns {Promise<RelayResult>} */
export async function ensureRelay(options) {
	const target = resolveWarpTarget();
	const warpMode = normalizeWarpMode(options.warpMode) ?? resolveWarpMode();
	const key = relayKey(options.port, options.sessionId);

	// A non-off mode needs the WARP proxy alive; never fatal — auto degrades
	// to local, `on` surfaces the 502 with its egress diagnostic. No console
	// warning here: the download prompt is presented only when the user enters
	// the WARP activation menu ("WARP: on / off") and no binary is present.
	if (warpMode !== "off" && !(await ensureWarp())) {
		// intentionally silent — prompt lives in the warp menu
	}

	// A relay we spawned keeps the proxy URL it was born with, so a config
	// change that moves the WARP target must restart it. A REUSED relay
	// (spawned by another Pi) keeps its own proxy URL: we cannot read it back
	// from /health. relayKey stays port + session id, so the URL never churns it.
	if (relayState?.mode === "spawned" && relayWarpProxy !== target.url) {
		await stopRelay();
	}

	if (relayState?.key === key) {
		// A relay we spawned is trusted; one we only reused must match the
		// requested egress mode too (L8) and is re-checked for liveness.
		if (relayState.mode === "spawned") {
			return { url: relayState.url, mode: relayState.mode };
		}
		const health = await fetchRelayHealth(options.port);
		if (health) {
			if (health.warpMode === warpMode) {
				relayState.adoptedLegacyConfig =
					typeof health?.quotaLedger?.path === "string" &&
					basename(health.quotaLedger.path) === "pi-free-bridge-quota.json";
				return { url: relayState.url, mode: relayState.mode };
			}
			relayState = undefined;
		} else {
			relayState = undefined;
		}
	}
	if (relayPending?.key === key) return relayPending.promise;

	// Stale-relay gate: before spawning, a healthy foreign relay with a
	// different warp mode is released, not reused (L8).
	const stale = await adoptOrReleaseStaleRelay(options.port, warpMode);
	if (stale === "match" && relayState?.key === key) {
		return { url: relayUrl(options.port), mode: "reused" };
	}
	if (stale === "unkillable") {
		// Second chance: resolve the port owner by OS means (netstat/lsof +
		// command line) and kill it only when it identifies as OUR relay.
		const released = await identifyAndKillPortOwner(options.port);
		if (released !== "killed" || (await fetchRelayHealth(options.port))) {
			throw new Error(
				`pi-free-bridge: a relay from an older Pi session is running on port ${options.port} ` +
					`with a different WARP mode and could not be released safely — kill it manually ` +
					`or set PI_FREE_BRIDGE_RELAY_PORT.`,
			);
		}
	}
	// mode !== "off" already warned about WARP above; the spawn must still go
	// through so the relay's own chain reports the truth on the wire.

	const promise = startRelay({ ...options, warpProxy: target.url }, key)
		.then((state) => {
			relayState = state;
			return { url: state.url, mode: state.mode };
		})
		.finally(() => {
			if (relayPending?.promise === promise) relayPending = undefined;
		});

	relayPending = { key, promise };
	return promise;
}

/** Stop the relay this process spawned, and wait for the port to be released.
 *  A relay that was only reused belongs to another Pi instance and is left alone. */
async function stopRelay() {
	const state = relayState;
	relayState = undefined;
	relayPending = undefined;
	relayWarpProxy = undefined;

	const child = state?.child;
	if (!child || child.exitCode !== null || child.killed) return;

	await new Promise((resolve) => {
		const timer = setTimeout(resolve, 2000);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
		child.kill();
	});
}

export const RELAY_PORT = resolveRelayPort();
export const RELAY_URL = relayUrl(RELAY_PORT);

/** Whether a pid still exists, used to wait for a relay we asked to stop. */
function isPidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Stop whatever relay is listening, using the `pid` `/health` already publishes.
 *
 *  Using that pid rather than only our own child handle is what makes the swap
 *  work for a relay the extension did not start (`bun relay.mjs`, an old binary
 *  on PATH): those are exactly the ones that need replacing, and a handle we do
 *  not have cannot be killed. Returns whether the process is really gone.
 *  @returns {Promise<boolean>} */
export async function stopRelayByHealthPid(timeoutMs) {
	const health = await fetchRelayHealth(RELAY_PORT);
	const pid = typeof health?.pid === "number" ? health.pid : undefined;
	if (!pid) {
		// Nothing answering: there is no relay to stop, and that is success.
		await stopRelay();
		return true;
	}
	if (relayState?.child?.pid === pid) {
		await stopRelay();
	} else {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// Already gone between the health probe and here.
		}
	}
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return !isPidAlive(pid);
}

/** S29: one line for `/free-bridge-doctor`.
 *  @returns {string} */
export function describeRelay() {
	if (!relayState) return "not started";
	return relayState.mode === "spawned"
		? `running on ${relayState.url} (spawned)`
		: `reused on ${relayState.url}`;
}

/**
 * @typedef {object} RelayHealth
 * @property {string} [sessionId]
 * @property {string} [sessionSource]
 * @property {string} [version] The relay's own version. Without it a relay
 *   nobody installed (an old `bun relay.mjs`, a file on PATH) cannot be told
 *   apart from a current one.
 * @property {string} [warpMode]
 * @property {"env" | "config"} [warpModeSource] relay-warp-hot-reload: who set
 *   the reported mode.
 * @property {string} [lastEgress]
 * @property {number} [pid]
 * @property {number} [warp429Streak] Counters `/health` already publishes: they
 *   are what makes a manual rotation's result readable instead of guessable.
 * @property {number} [warpRecycles]
 * @property {number} [warpResends]
 * @property {number} [localParkedForMs]
 * @property {{ path?: string }} [quotaLedger]
 */

/** The relay's `/health` payload, or undefined when it is not answering.
 *  @returns {Promise<RelayHealth | undefined>} */
export async function fetchRelayHealth(port) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 750);
	try {
		const res = await fetch(relayHealthUrl(port), { signal: controller.signal });
		if (!res.ok) return undefined;
		const payload = await res.json();
		if (payload?.service !== RELAY_SERVICE || payload.ok !== true) return undefined;
		return {
			sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
			sessionSource: typeof payload.sessionSource === "string" ? payload.sessionSource : undefined,
			version: typeof payload.version === "string" ? payload.version : undefined,
			warpMode: normalizeWarpMode(payload.warpMode),
			warpModeSource:
				typeof payload.warpModeSource === "string" &&
				["env", "config"].includes(payload.warpModeSource)
					? payload.warpModeSource
					: undefined,
			pid: typeof payload.pid === "number" ? payload.pid : undefined,
			lastEgress: typeof payload.lastEgress === "string" && ["local", "warp"].includes(payload.lastEgress)
				? payload.lastEgress
				: undefined,
			warp429Streak: typeof payload.warp429Streak === "number" ? payload.warp429Streak : undefined,
			warpRecycles: typeof payload.warpRecycles === "number" ? payload.warpRecycles : undefined,
			warpResends: typeof payload.warpResends === "number" ? payload.warpResends : undefined,
			localParkedForMs:
				typeof payload.localParkedForMs === "number" ? payload.localParkedForMs : undefined,
			quotaLedger:
				payload.quotaLedger && typeof payload.quotaLedger === "object" && !Array.isArray(payload.quotaLedger)
					? {
							path: typeof payload.quotaLedger.path === "string" ? payload.quotaLedger.path : undefined,
						}
					: undefined,
		};
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

// ---------------------------------------------------------------------------
// Model discovery
// ---------------------------------------------------------------------------

/**
 * @typedef {object} RegistryModel
 * @property {string} id
 * @property {string} name
 * @property {Record<string, unknown>} meta
 */

/** What a catalog answer means. `unavailable` carries a reason when the reply
 *  is a failure; an empty list with no `unavailable` means the vendor genuinely
 *  offers nothing free. Those are different facts and the UI renders them
 *  differently, so they must never collapse into one.
 *  `skippedCount` is how many models the relay refused as not free: the
 *  extension no longer classifies prices itself, so this is reported, never
 *  recomputed.
 *  @typedef {{ models: RegistryModel[], source: string, skippedCount?: number,
 *    unavailable?: string }} CatalogResult */

/** Pure: turn a relay `/models` answer into the catalog this bridge publishes.
 *  Exported so the failure-versus-empty distinction is testable without a
 *  relay or a network.
 *  @returns {CatalogResult} */
export function parseRelayCatalog(status, body) {
	const source = "relay /models";
	if (status < 200 || status >= 300 || !body || body.ok !== true) {
		const reason = body && body.reason ? body.reason : `relay /models -> HTTP ${status}`;
		return { models: [], source, unavailable: String(reason) };
	}
	/** @type {RegistryModel[]} */
	const models = [];
	for (const entry of body.models ?? []) {
		if (!entry || typeof entry.id !== "string" || EXCLUDED_MODELS.has(entry.id)) continue;
		models.push({
			id: entry.id,
			name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
			meta: {
				name: entry.name,
				family: entry.family,
				reasoning: Boolean(entry.reasoning),
				limit: entry.limit ?? {},
				cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
				modalities: { input: entry.input ?? ["text"] },
			},
		});
	}
	return {
		models,
		source,
		skippedCount: typeof body.skipped === "number" ? body.skipped : undefined,
	};
}

/** The catalog, through the relay. One door to the vendor: the relay is what
 *  carries the wire headers, the egress and the session. The extension never
 *  calls the vendor itself.
 *  @returns {Promise<CatalogResult>} */
export async function fetchRelayCatalog(signal) {
	const url = `http://127.0.0.1:${RELAY_PORT}/models`;
	/** @type {Response} */
	let res;
	try {
		res = await fetch(url, { signal });
	} catch (err) {
		// No relay listening. That is the agreed state for a machine that has not
		// installed one: no models, and a menu that only offers to install it.
		return {
			models: [],
			source: url,
			unavailable: `${url} unreachable: ${err.message}`,
		};
	}

	// CAPABILITY, not version: a relay either has the route or it does not. 404
	// means this relay predates /models, so the extension asks the service
	// directly — the call it made before the route existed, measured to work (3/3
	// HTTP 200, 86 models, no WARP, no 429). Never refuse to work because a
	// number looks old: the relay and the extension must be free to move
	// independently, and today's aligned numbers are bookkeeping, not a contract.
	if (res.status === 404) return fetchDirectCatalog(signal);

	const body = await res.json().catch(() => undefined);
	return parseRelayCatalog(res.status, body);
}

/** A vendor model, read the way `relay.mjs`'s `freeCatalog` reads it.
 *
 *  This is the fallback path only, and the duplication is deliberate: importing
 *  `relay.mjs` into the extension would drag its HTTP server into Pi's extension
 *  bundle. A differential test feeds the same fixture to both implementations
 *  and requires identical ids, so the two copies cannot drift apart in silence.
 *  @returns {RegistryModel[]} */
export function freeFromUpstreamPayload(payload) {
	const listed = payload?.data ?? payload?.models ?? [];
	/** @type {RegistryModel[]} */
	const models = [];
	for (const entry of listed) {
		if (!entry || typeof entry !== "object") continue;
		const raw = entry;
		const id = raw.id;
		if (typeof id !== "string" || id.length === 0 || EXCLUDED_MODELS.has(id)) continue;
		/** @returns {number | undefined} */
		const price = (kind) => {
			const cost = raw.cost ?? {};
			const node = (cost.text ?? {})[kind];
			if (node && typeof node.price === "number") return node.price;
			return typeof cost[kind] === "number" ? cost[kind] : undefined;
		};
		const input = price("input");
		const output = price("output");
		// Unreadable is not free: guessing would advertise a model that can spend quota.
		if (input === undefined || output === undefined || input !== 0 || output !== 0) continue;
		const limit = raw.limit ?? {};
		const modalities = raw.modalities ?? {};
		const capabilities = raw.capabilities ?? {};
		models.push({
			id,
			name: typeof raw.name === "string" && raw.name ? raw.name : id,
			meta: {
				name: typeof raw.name === "string" ? raw.name : id,
				family: raw.family,
				reasoning: Boolean(capabilities.reasoning && capabilities.reasoning.supported),
				limit,
				cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
				modalities,
			},
		});
	}
	models.sort((a, b) => a.id.localeCompare(b.id));
	return models;
}

/** The service itself, the way the extension used to call it: same headers, no
 *  WARP. Used only when the relay has no `/models` route to serve.
 *  @returns {Promise<CatalogResult>} */
async function fetchDirectCatalog(signal) {
	const url = `${UPSTREAM_URL}/models`;
	const source = `${url} (directo: el relay no tiene /models)`;
	try {
		const res = await fetch(url, {
			headers: { "user-agent": FALLBACK_USER_AGENT, authorization: `Bearer ${API_KEY}` },
			signal,
		});
		if (!res.ok) return { models: [], source, unavailable: `${url} -> HTTP ${res.status}` };
		return { models: freeFromUpstreamPayload(await res.json().catch(() => undefined)), source };
	} catch (err) {
		return { models: [], source, unavailable: `${url} unreachable: ${err.message}` };
	}
}

// ---------------------------------------------------------------------------
// WARP start path (warp-minimal supervisor, bun-upgrades S4)
// ---------------------------------------------------------------------------
//
// The proxy's own config file is the shared source of truth: it obeys it and
// this module reads the same values — `listen` and `health_path`. The file is
// read-only here. Only the start path lives in this file; the stop, update and
// install paths are in `core/warp.mjs` (T1b), and the host menu bodies that drive
// them stay with the host adapter.

/** S10/legacy: the pre-pointer install dir, kept so migration can recognise it.
 *  Never write a new binary here — the authoritative location is
 *  `resolveWarpInstallDir()`, which follows the state pointer. */
export const WARP_INSTALL_DIR = join(resolveHome(), ".pi", "agent", "pi-free-bridge", "warp");

/** Resolved WARP install directory from the active pointer (`<stateDir>/warp`). */
export function resolveWarpInstallDir(options = {}) {
	return join(resolveStateLayout(options).stateDir, "warp");
}

export const WARP_DEFAULT_PORT = 8789;
const WARP_DEFAULT_HEALTH_PATH = "/health";
const WARP_START_TIMEOUT_MS = 5000;
const WARP_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Resolved WARP endpoint plus where each value came from.
 *  @typedef {object} WarpTarget
 *  @property {string} host
 *  @property {number} port
 *  @property {string} healthPath
 *  @property {string} url http://host:port — the relay's proxy URL.
 *  @property {string} healthUrl http://host:port<healthPath> — what the probe
 *    hits.
 *  @property {boolean} isLoopback Only a loopback target may be spawned locally.
 *  @property {"default" | "config"} source
 */

/** Parse a warp-minimal `listen` value. Accepts "host:port", ":port", "port",
 *  "[::1]:port". Returns undefined for anything unparseable so the caller can
 *  fall back to the defaults. Never throws.
 *  @returns {{ host: string, port: number } | undefined} */
export function parseListen(value) {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	if (!text) return undefined;

	// Bare port: "8789"
	if (/^\d+$/.test(text)) {
		const port = Number.parseInt(text, 10);
		return Number.isInteger(port) && port > 0 && port < 65536 ? { host: "127.0.0.1", port } : undefined;
	}

	// Bracketed IPv6: "[::1]:8789"
	const bracketed = text.match(/^\[([^\]]+)\]:(\d+)$/);
	if (bracketed) {
		const port = Number.parseInt(bracketed[2], 10);
		return Number.isInteger(port) && port > 0 && port < 65536
			? { host: bracketed[1], port }
			: undefined;
	}

	// "host:port" and ":port"
	const lastColon = text.lastIndexOf(":");
	if (lastColon === -1) return undefined;
	const host = text.slice(0, lastColon).trim();
	const port = Number.parseInt(text.slice(lastColon + 1).trim(), 10);
	if (!Number.isInteger(port) || port <= 0 || port >= 65536) return undefined;
	return { host: host || "127.0.0.1", port };
}

/** Bracketed when the host is a bare IPv6 literal. */
export function warpHostUrl(host) {
	const bare = host.replace(/^\[|\]$/g, "");
	return bare.includes(":") ? `[${bare}]` : bare;
}

export function isLoopbackHost(host) {
	const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
	return WARP_LOOPBACK_HOSTS.has(bare) || bare.startsWith("127.");
}

/** Build the target from already-parsed parts; shared by both paths.
 *  @returns {WarpTarget} */
function buildWarpTarget(host, port, healthPath, source) {
	const authority = `${warpHostUrl(host)}:${port}`;
	return {
		host,
		port,
		healthPath,
		url: `http://${authority}`,
		healthUrl: `http://${authority}${healthPath}`,
		isLoopback: isLoopbackHost(host),
		source,
	};
}

/** warp-minimal's own config file, in its canonical install directory. */
export function warpConfigPath() {
	return join(resolveWarpInstallDir(), "config.json");
}

/** Largest count the panel and the menu accept for the exit cap or the proxy
 *  pool: a typo must not turn into thousands of tunnels. */
export const MAX_WARP_TUNING_VALUE = 64;

/** A whole positive count, or undefined meaning "no setting". The same rule
 *  reads the exit cap (`warpMaxExits`) and the proxy pool (`pool_size`). */
export function normalizeWarpMaxExits(value) {
	const n =
		typeof value === "number"
			? value
			: typeof value === "string" && value.trim() !== ""
				? Number(value.trim())
				: NaN;
	if (!Number.isInteger(n) || n < 1) return undefined;
	return n;
}

/** The proxy's own pool size, read from warp-minimal's config file. The bridge
 *  only reads it here; it never treats it as its own store. */
export function readWarpPoolSize(path = warpConfigPath()) {
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
		return normalizeWarpMaxExits(parsed && typeof parsed === "object" ? parsed.pool_size : undefined);
	} catch {
		return undefined;
	}
}

/** Write pool_size into the proxy config, preserving every other key (listen,
 *  health_path, stack, log_path). Only the panel's and the menu's explicit
 *  action do this: the file belongs to warp-minimal and the change applies when
 *  the proxy starts or restarts. Atomic temp + rename, collision-safe name. */
export function writeWarpPoolSize(size, path = warpConfigPath()) {
	const chosen = normalizeWarpMaxExits(size);
	if (!chosen || chosen > MAX_WARP_TUNING_VALUE) {
		return {
			ok: false,
			title: "Tamaño de pool inválido",
			lines: [`Tiene que ser un entero entre 1 y ${MAX_WARP_TUNING_VALUE}. Nada cambió.`],
		};
	}
	let current = {};
	try {
		if (existsSync(path)) {
			const raw = readFileSync(path, "utf8");
			const parsed = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed;
		}
	} catch (error) {
		return { ok: false, title: "No se pudo leer la configuración del proxy WARP", lines: [String(error?.message ?? error)] };
	}
	try {
		mkdirSync(dirname(path), { recursive: true });
		const temp = `${path}.panel-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
		writeFileSync(temp, `${JSON.stringify({ ...current, pool_size: chosen }, null, 2)}\n`);
		renameSync(temp, path);
		return { ok: true, title: `Pool del proxy WARP en ${chosen}`, lines: ["Se aplica cuando el proxy WARP reinicie (o arranque)."] };
	} catch (error) {
		return { ok: false, title: "No se pudo escribir la configuración del proxy WARP", lines: [String(error?.message ?? error)] };
	}
}

/** Resolve the target from warp-minimal's shared config file. The file is
 *  read-only for us: absent, unreadable or malformed all mean "defaults".
 *  Never throws, never writes.
 *  @returns {WarpTarget} */
export function resolveWarpTarget(configPath = warpConfigPath()) {
	const fallback = () => buildWarpTarget("127.0.0.1", WARP_DEFAULT_PORT, WARP_DEFAULT_HEALTH_PATH, "default");
	if (!existsSync(configPath)) return fallback();

	/** @type {Record<string, unknown>} */
	let raw;
	try {
		const text = readFileSync(configPath, "utf-8");
		const parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback();
		raw = parsed;
	} catch (err) {
		if (!warpConfigWarned) {
			console.error(`pi-free-bridge: ignoring ${configPath} — ${err.message}`);
			warpConfigWarned = true;
		}
		return fallback();
	}

	const listen = parseListen(raw.listen);
	const host = listen?.host ?? "127.0.0.1";
	const port = listen?.port ?? WARP_DEFAULT_PORT;
	const rawHealth = typeof raw.health_path === "string" ? raw.health_path.trim() : "";
	const healthPath = rawHealth.startsWith("/") ? rawHealth : WARP_DEFAULT_HEALTH_PATH;
	// Report "config" only when a value actually came from the file. A file that
	// exists but contributes nothing usable (typo, wrong types) must not claim
	// the defaults were read from it — that is exactly the confusing case.
	const usedFile = listen !== undefined || rawHealth.startsWith("/");
	return buildWarpTarget(host, port, healthPath, usedFile ? "config" : "default");
}

/** Does this health body admit that traffic can pass?
 *
 *  A proxy answers `/health` as soon as its process is up, while its tunnel is
 *  still warming up. Spawning the relay against it then sends every request
 *  through a route that is not ready, and the free tier answers
 *  `429 FreeUsageLimitError: Free usage limit reached` — not quota, because the
 *  same request works once the tunnel settles. The proxy's own admission field
 *  is `active`, which the container entrypoint already reads for this exact
 *  reason (`packages/cpamc/docker-entrypoint.mjs:66`).
 *
 *  A body that does not declare it is evidence of nothing: a response is then
 *  all there is to go on, and demanding the field would turn a compatible proxy
 *  into "WARP is down" and move every user to local egress.
 *
 *  Three states, and the third one is the point:
 *   - a recognisable numeric 0  -> NOT ready (false)
 *   - a numeric > 0             -> ready (true)
 *   - anything else             -> NO VERDICT (true): a missing field, a
 *     non-numeric value ("unknown", true, null) or a body that is truncated or
 *     unparseable. Failing toward silence is survivable — traffic tries the
 *     route; failing toward refusal is an outage — a compatible proxy becomes
 *     "WARP is down" and every user moves to local egress. */
async function warpAdmitsTraffic(res) {
	try {
		const body = await res.json();
		if (body && typeof body === "object" && "active" in body) {
			const raw = body.active;
			const numeric = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
			if (Number.isFinite(numeric)) return numeric > 0;
			// Non-numeric: no numeric verdict, same as an absent field.
		}
	} catch {
		// Not JSON, or no body to read (truncated/unparseable): no readiness field, no verdict.
	}
	return true;
}

/** Total wall-clock budget for the readiness probe. Attempts count retries;
 *  without a deadline a hung `/health` (a socket that accepts and never
 *  answers) holds startup for attempts × (timeout + pause) ≈ 11 s. */
export const WARP_READY_TOTAL_MS = 5000;

/** Probe a WARP health endpoint. Never throws.
 *  Ready means the endpoint answers AND its tunnel admits traffic.
 *  @returns {Promise<boolean>} */
export async function probeWarp(healthUrl, attempts, totalMs = WARP_READY_TOTAL_MS) {
	const deadline = Date.now() + totalMs;
	for (let i = 0; i < attempts; i++) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		try {
			const res = await fetch(healthUrl, { signal: AbortSignal.timeout(Math.max(1, Math.min(750, remaining))) });
			if (res.ok && (await warpAdmitsTraffic(res))) return true;
		} catch {
			// not up yet
		}
		if (i + 1 < attempts) {
			const wait = Math.min(300, deadline - Date.now());
			if (wait <= 0) break;
			await new Promise((r) => setTimeout(r, wait));
		}
	}
	return false;
}

let warpWarned = false;
let warpConfigWarned = false;

/** OS-adapted canonical install path used by the WARP menu. */
export function warpInstallPath() {
	return join(resolveWarpInstallDir(), process.platform === "win32" ? "warp-minimal.exe" : "warp-minimal");
}

/** Resolve the warp-minimal binary. Precedence: explicit env override, then the
 *  persisted config entry, then the canonical install folder. Every candidate is
 *  validated with existsSync so a stale configured path cannot hide the fact that
 *  no runnable binary exists. Never downloads anything.
 *  @returns {string | undefined} */
export function resolveWarpBin() {
	const candidates = [
		process.env.PI_FREE_BRIDGE_WARP_BIN?.trim(),
		readBridgeConfig().warpBin?.trim(),
		warpInstallPath(),
	];
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// WARP process identity
// ---------------------------------------------------------------------------
//
// Ownership is the path, never the image name: a `warp-minimal` copied into
// another directory is somebody else's process. The port decides who holds it
// and the executable decides whether it is ours; a lookup that cannot run
// answers "cannot know", which is never turned into a claim about ownership.

/** D11: the proxy's own process record, kept beside its binary. It is the only
 *  thing that knows which pid belongs to us after the session that spawned it is
 *  gone: the proxy is detached on purpose, and its `/health` has no pid. */
function warpProcessPath() {
	return join(resolveWarpInstallDir(), "warp-process.json");
}

export function recordWarpProcess(pid, bin, now = Date.now()) {
	if (typeof pid !== "number" || !Number.isFinite(pid)) return;
	try {
		mkdirSync(resolveWarpInstallDir(), { recursive: true });
		writeFileSync(warpProcessPath(), `${JSON.stringify({ pid, bin, spawned_at: now })}\n`, "utf-8");
	} catch {
		// A record that cannot be written must not break starting the proxy.
	}
}

/** @returns {{ pid: number, bin: string, spawned_at: number } | undefined} */
export function readWarpProcess() {
	try {
		const raw = JSON.parse(readFileSync(warpProcessPath(), "utf-8"));
		if (!raw || typeof raw !== "object") return undefined;
		if (typeof raw.pid !== "number" || !Number.isFinite(raw.pid) || raw.pid <= 0) return undefined;
		return {
			pid: raw.pid,
			bin: typeof raw.bin === "string" ? raw.bin : "",
			spawned_at: typeof raw.spawned_at === "number" ? raw.spawned_at : 0,
		};
	} catch {
		return undefined;
	}
}

/** S31: one path, spelled one way. Collapses `.`/`..` and repeated separators,
 *  lower-cases on Windows (paths are case-insensitive there), and drops Linux's
 *  ` (deleted)` marker — what the kernel appends to a live process's link after
 *  the file was renamed underneath it, which is still the binary we own.
 *  @returns {string} */
export function canonicalBinaryPath(path) {
	const text = String(path ?? "").trim().replace(/ \(deleted\)$/, "");
	const absolute = /^[\\/]/.test(text);
	/** @type {string[]} */
	const parts = [];
	for (const segment of text.replace(/\\/g, "/").split("/")) {
		if (!segment || segment === ".") continue;
		if (segment === "..") {
			parts.pop();
			continue;
		}
		parts.push(segment);
	}
	const joined = `${absolute ? "/" : ""}${parts.join("/")}`;
	return process.platform === "win32" ? joined.toLowerCase() : joined;
}

/** S31: ownership is the path, never the image name. A `warp-minimal` copied
 *  into another directory is somebody else's process. */
export function isInstalledWarpBinary(exe, installed) {
	if (!exe || !installed) return false;
	return canonicalBinaryPath(exe) === canonicalBinaryPath(installed);
}

/** S31: the listener on the proxy's port, and whether it is ours. `exe` is kept
 *  even when it is not ours, because the refusal has to name what it left
 *  alone.
 *  @typedef {{ pid: number, exe?: string, ours: boolean }} WarpPortHolder */

/** S31: the port decides who holds it. `pids` reads the listening pids for that
 *  port and `exeOf` the executable behind each; either may answer "I cannot
 *  know", which is never turned into a claim about ownership.
 *  @param {{ port: number, installed: string,
 *    pids: (port: number) => number[] | undefined,
 *    exeOf: (pid: number) => string | undefined }} deps
 *  @returns {WarpPortHolder | undefined} */
export function resolveWarpPortHolder(deps) {
	/** @type {number[] | undefined} */
	let pids;
	try {
		pids = deps.pids(deps.port);
	} catch {
		return undefined;
	}
	if (!Array.isArray(pids)) return undefined;
	for (const pid of pids) {
		if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) continue;
		/** @type {string | undefined} */
		let exe;
		try {
			exe = deps.exeOf(pid);
		} catch {
			exe = undefined;
		}
		if (!exe) continue; // an unreadable executable is not ours
		return { pid, exe, ours: isInstalledWarpBinary(exe, deps.installed) };
	}
	return undefined;
}

/** D11 / S31: the executable behind a pid, when the platform exposes it. Linux
 *  reads the kernel's own link and Windows asks the process itself; everywhere
 *  else this answers undefined, which the stop policy reads as "cannot check"
 *  and never as a mismatch.
 *  @returns {string | undefined} */
export function exeBehindPid(pid) {
	if (process.platform === "linux") {
		try {
			return readlinkSync(`/proc/${pid}/exe`);
		} catch {
			return undefined;
		}
	}
	if (process.platform === "win32") {
		try {
			const out = execFileSync(
				"powershell",
				["-NoProfile", "-Command", `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`],
				{ encoding: "utf-8", timeout: 4000, windowsHide: true },
			);
			const path = out.trim();
			return path || undefined;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** S31: the pids listening on a local port. Linux reads the kernel's own socket
 *  table and matches the inode against `/proc/<pid>/fd`; Windows asks
 *  PowerShell for the listener's owning process. Every other platform answers
 *  "cannot know", which the stop policy turns into the record policy rather
 *  than into a guess about who is serving. */
export function warpPidsOnPort(port) {
	if (!Number.isInteger(port) || port <= 0) return undefined;
	if (process.platform === "linux") return linuxPidsOnPort(port);
	if (process.platform === "win32") return windowsPidsOnPort(port);
	return undefined;
}

function linuxPidsOnPort(port) {
	const wanted = port.toString(16).toUpperCase().padStart(4, "0");
	const inodes = new Set();
	let tableRead = false;
	for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
		/** @type {string} */
		let text;
		try {
			text = readFileSync(table, "utf-8");
		} catch {
			continue; // that family is not in use on this kernel
		}
		tableRead = true;
		for (const line of text.split("\n").slice(1)) {
			const columns = line.trim().split(/\s+/);
			if (columns.length < 10) continue;
			const local = columns[1] ?? "";
			if (!local.toUpperCase().endsWith(`:${wanted}`)) continue;
			if ((columns[3] ?? "").toUpperCase() !== "0A") continue; // LISTEN
			const inode = columns[9];
			if (inode && inode !== "0") inodes.add(inode);
		}
	}
	if (!tableRead) return undefined;
	if (inodes.size === 0) return [];

	/** @type {string[]} */
	let entries;
	try {
		entries = readdirSync("/proc");
	} catch {
		return undefined;
	}
	/** @type {number[]} */
	const pids = [];
	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue;
		/** @type {string[]} */
		let fds;
		try {
			fds = readdirSync(`/proc/${entry}/fd`);
		} catch {
			continue; // another user's process: not ours to inspect
		}
		for (const fd of fds) {
			/** @type {string} */
			let target;
			try {
				target = readlinkSync(`/proc/${entry}/fd/${fd}`);
			} catch {
				continue;
			}
			const match = /^socket:\[(\d+)\]$/.exec(target);
			if (match && inodes.has(match[1])) {
				pids.push(Number.parseInt(entry, 10));
				break;
			}
		}
	}
	return pids;
}

function windowsPidsOnPort(port) {
	try {
		const out = execFileSync(
			"powershell",
			[
				"-NoProfile",
				"-Command",
				`(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue).OwningProcess | Sort-Object -Unique`,
			],
			{ encoding: "utf-8", timeout: 4000, windowsHide: true },
		);
		return out
			.split(/\r?\n/)
			.map((line) => Number.parseInt(line.trim(), 10))
			.filter((pid) => Number.isInteger(pid) && pid > 0);
	} catch {
		return undefined;
	}
}

/** S31(b) / S32: is anything holding this port right now? A completed connect
 *  means somebody is listening; a refused connect means nobody is. A timeout
 *  observed neither, so it counts as held — "could not tell" is never permission
 *  to bind. The socket is opened and closed, nothing is sent.
 *  @returns {Promise<boolean>} */
export function observePortHeld(host, port, timeoutMs = 700) {
	return new Promise((done) => {
		const socket = netConnect({ host: host.replace(/^\[|\]$/g, ""), port });
		let settled = false;
		const finish = (held) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			done(held);
		};
		socket.setTimeout(timeoutMs);
		socket.once("connect", () => finish(true));
		socket.once("timeout", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

// ---------------------------------------------------------------------------
// WARP startup
// ---------------------------------------------------------------------------

/**
 * @typedef {object} EnsureWarpDeps
 * @property {WarpTarget} target
 * @property {(healthUrl: string, attempts: number) => Promise<boolean>} probe
 * @property {() => string | undefined} bin
 * @property {() => string} configPath
 * @property {() => boolean} configExists
 * @property {(bin: string, args: string[]) => { pid?: number } | undefined} spawn
 *   Start the binary and hand back the process that was started; the caller
 *   owns the detaching and the unref.
 * @property {(pid: number | undefined, bin: string) => void} record
 * @property {(port: number) => Promise<boolean>} portTaken S32: whether
 *   something already listens on the proxy port.
 * @property {(port: number) => WarpPortHolder | undefined} [holder] S31: who
 *   that listener is, when the platform can say.
 * @property {() => unknown} [dns] S1: the configured resolver, forwarded as
 *   `-dns` only when it holds a real value.
 */

/** S2: how much of a child's stderr is kept. warp-minimal names an invalid
 *  resolver on its last line, so the tail is the whole reason; a longer window
 *  would only put a transcript inside a log line. */
const WARP_STDERR_TAIL_LIMIT = 2048;

/** S1: the launch arguments for the proxy.
 *
 *  The install config is handed over only when it exists, and `-dns` only when the
 *  config carries a real value: with `warpDns` unset this list is byte-identical to
 *  the one this build has always produced. A value that is missing, not a string,
 *  empty or whitespace adds no flag at all — an empty `-dns` would be a resolution
 *  failure the bridge invented itself.
 *  @param {{ configPath?: string, configExists?: boolean, dns?: unknown }} [options]
 *  @returns {string[]} */
export function warpLaunchArgs({ configPath, configExists, dns } = {}) {
	/** @type {string[]} */
	const args = [];
	if (configExists && configPath) args.push("-config", configPath);
	const value = typeof dns === "string" ? dns.trim() : "";
	if (value) args.push("-dns", value);
	return args;
}

/** S2: capture a child's stderr, bounded to its tail.
 *
 *  One capture per child, created where that child is spawned: a shared buffer
 *  would let one start's reason be reported as another's. A stream that errors is
 *  not itself a start failure, so its error is swallowed here and the probe decides.
 *  @param {import("node:stream").Readable | null | undefined} stream
 *  @param {number} [limit]
 *  @returns {() => string} what the child has said so far, newest last */
export function captureStderrTail(stream, limit = WARP_STDERR_TAIL_LIMIT) {
	let text = "";
	stream?.on("data", (chunk) => {
		text = `${text}${String(chunk)}`.slice(-limit);
	});
	stream?.on("error", () => undefined);
	return () => text;
}

/** S2: the last non-empty line the child wrote to stderr, verbatim, or "" when it
 *  said nothing. Only the reason travels into the log line. */
function lastStderrLine(text) {
	const lines = String(text ?? "").split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i].trim();
		if (line) return line;
	}
	return "";
}

/** S2: the one warn line for a failed warp start. The prefix and the
 *  once-per-process guard are unchanged; the detail is what the child said when it
 *  said anything, because that line names the reason (invalid resolver, bad port). */
function warnWarpStart(detail) {
	if (warpWarned) return;
	console.error(`pi-free-bridge: could not start warp-minimal — ${detail}`);
	warpWarned = true;
}

/** D11 + S32: bring the proxy up, or report honestly that it is not up.
 *
 *  The record this writes has to describe the process that actually serves. A
 *  spawn onto a port somebody else already holds dies on bind, and recording
 *  its pid is how a corpse became the identity that every later stop then
 *  refused to touch. So the port is asked before anything is spawned: when it
 *  is already held, the record is corrected to the listener when that listener
 *  is provably ours, and nothing new is started.
 *  @param {EnsureWarpDeps} deps
 *  @returns {Promise<boolean>} */
/** How long the startup path waits for WARP to admit traffic.
 *
 *  A tunnel needs a few seconds after its process is up; the measured warm-up
 *  here is about 3 s and 15 x 300 ms covers it. It is a boot cost paid only
 *  when WARP is slow, and it is strictly better than spawning the relay onto a
 *  route that answers 429 until it settles. The container entrypoint allows
 *  itself 90 s because it is not on Pi's activation path. */
const WARP_READY_ATTEMPTS = 15;

export async function ensureWarpWithDeps(deps) {
	const target = deps.target;

	// (a) Probe the resolved health endpoint — if WARP answers, we are done.
	if (await deps.probe(target.healthUrl, 2)) return true;

	// (b) The target lives on another machine: nothing can be started from here,
	//     so report the miss silently and let the relay degrade per its mode.
	if (!target.isLoopback) return false;

	// (c) No health response from a local target: try to find a binary. If none
	//     exists, stay completely silent (startup must not warn or download).
	const bin = deps.bin();
	if (!bin) return false;

	// (d) S32: is the port already somebody's? A spawn that cannot bind would die
	//     and its pid would overwrite the record of the process still serving.
	let taken = true;
	try {
		taken = Boolean(await deps.portTaken(target.port));
	} catch {
		taken = true; // a check that failed observed nothing, so nothing is spawned
	}
	if (taken) {
		/** @type {WarpPortHolder | undefined} */
		let holder;
		try {
			holder = deps.holder?.(target.port);
		} catch {
			holder = undefined;
		}
		// Only a listener that is provably our binary may become the record; a
		// foreign one is reported by the stop path, not adopted here.
		if (holder?.ours) deps.record(holder.pid, holder.exe ?? bin);
		// The holder may still be coming up: give it the same probe instead of a
		// spawn that could never have bound.
		return await deps.probe(target.healthUrl, WARP_READY_ATTEMPTS);
	}

	// (e) Spawn the binary, handing it the shared config file when it exists so
	//     both sides read the same listen address and health path, plus the
	//     configured resolver when there is one (S1).
	/** @type {(() => string) | undefined} */
	let stderrTail;
	try {
		const installConfig = deps.configPath();
		const args = warpLaunchArgs({
			configPath: installConfig,
			configExists: deps.configExists(),
			dns: deps.dns?.(),
		});
		const child = deps.spawn(bin, args);
		// S2: read what the child says while it comes up, bounded and per child, so a
		// failure can name its own reason instead of reading as a dead proxy.
		stderrTail = captureStderrTail(child?.stderr);
		// D11: remember what was started, so a later update can stop exactly this
		// process instead of hunting a pid by name or leaving it serving an old
		// binary while a new one sits on disk.
		deps.record(child?.pid, bin);

		// (f) Probe again until the tunnel admits traffic, and when a child of ours
		//     never answered, its own last stderr line is the reason.
		const up = await deps.probe(target.healthUrl, WARP_READY_ATTEMPTS);
		const said = lastStderrLine(stderrTail());
		if (!up && said) warnWarpStart(said);
		return up;
	} catch (err) {
		// (g) Log once via warpWarned, preferring the child's own last line: with
		//     nothing on stderr the message is exactly what this line always printed.
		warnWarpStart(lastStderrLine(stderrTail?.()) || err.message);
		return false;
	}
}

export async function ensureWarp() {
	const target = resolveWarpTarget();
	const installed = warpInstallPath();
	return ensureWarpWithDeps({
		target,
		probe: probeWarp,
		bin: resolveWarpBin,
		configPath: warpConfigPath,
		configExists: () => existsSync(warpConfigPath()),
		// S1: the resolver is a user setting, read from the same file the menu writes.
		dns: () => readBridgeConfig().warpDns,
		spawn: (bin, args) => {
			const child = spawn(bin, args, {
				// S2: stdout stays ignored; only the child's own reason is piped so a
				// failed start can report it instead of a generic dead proxy.
				stdio: ["ignore", "ignore", "pipe"],
				detached: true,
				windowsHide: true,
			});
			child.once("error", () => undefined); // surface via probe failure
			child.unref();
			// The piped stderr is a live handle of its own: unref it too, so a detached
			// proxy still cannot hold this process open (data keeps flowing).
			child.stderr?.unref?.();
			return child;
		},
		record: recordWarpProcess,
		// S31/S32: the port and the executable behind it are the facts; the record
		// this may write is only a claim about the process that serves.
		portTaken: (port) => observePortHeld(target.host, port),
		holder: (port) => resolveWarpPortHolder({ port, installed, pids: warpPidsOnPort, exeOf: exeBehindPid }),
	});
}

// ---------------------------------------------------------------------------
// Relay command resolution
// ---------------------------------------------------------------------------

/** S10/legacy: the pre-pointer install dir, kept so migration can recognise it.
 *  Never write a new binary here — the authoritative location is
 *  `resolveRelayInstallDir()`, which follows the state pointer. */
export const RELAY_INSTALL_DIR = join(resolveHome(), ".pi", "agent", "pi-free-bridge", "bin");

/** Resolved relay binary install directory from the active pointer (`<stateDir>/bin`). */
export function resolveRelayInstallDir(options = {}) {
	return join(resolveStateLayout(options).stateDir, "bin");
}

/** Published asset name per `<platform>/<arch>`. These are the exact strings
 *  release v0.4.0 published; a wrong name is a 404 the reader cannot tell
 *  apart from an unsupported machine, so this map never guesses. */
export const RELAY_ASSETS = {
	"win32/x64": "relay-windows-x64.exe",
	"linux/x64": "relay-linux-x64",
	"linux/arm64": "relay-linux-arm64",
	"darwin/x64": "relay-darwin-x64",
	"darwin/arm64": "relay-darwin-arm64",
};

/** True when a path is a leftover of the version-in-filename scheme.
 *
 *  Matched against the published asset names only, so an unrelated binary that
 *  happens to carry a number (`/usr/local/bin/relay-2`) is never mistaken for one
 *  of ours and silently ignored. */
export function isVersionedRelayBinName(path) {
	// Both separators on purpose: a Windows path must be read the same on every
	// machine that parses it, and basename only knows its own platform.
	const base = path.split(/[\\\\/]/).pop() ?? path;
	for (const name of Object.values(RELAY_ASSETS)) {
		if (!base.startsWith(`${name}.`)) continue;
		if (/^v?\d/.test(base.slice(name.length + 1))) return true;
	}
	return false;
}

/** What the relay is started from: Bun running the bundled script, or a binary.
 *  @typedef {{
 *    kind: "bun" | "binary",
 *    path: string,
 *  }} RelayCommand */

/**
 * @typedef {object} RelayCommandDeps
 * @property {string} [dir]
 * @property {() => { relayBin?: string }} [read]
 * @property {(path: string) => boolean} [exists]
 * @property {() => string | undefined} [bunPath]
 */

/** Bun wins when it is installed; a binary is the fallback.
 *
 *  Both run the same relay — the compiled binary is `relay.mjs` with the Bun
 *  runtime inside — so nothing behavioural separates them. Updating does: `pi
 *  install` refreshes the script that ships in this package, and nothing
 *  refreshes a binary. So a binary kept on disk answers only when Bun is gone; it
 *  is never preferred over it, even when `relayBin` names it on purpose.
 *
 *  A versioned leftover is not a candidate at all: starting it would run the
 *  build the human just replaced.
 *  @param {RelayCommandDeps} [deps]
 *  @returns {RelayCommand | undefined} */
export function resolveRelayCommand(deps = {}) {
	const dir = deps.dir ?? resolveRelayInstallDir();
	const read = deps.read ?? readBridgeConfig;
	const exists = deps.exists ?? existsSync;
	const bunPath = deps.bunPath ?? resolveBunPath;

	const bun = bunPath();
	if (bun) return { kind: "bun", path: bun };

	const configured = read().relayBin?.trim();
	if (configured && !isVersionedRelayBinName(configured) && exists(configured)) {
		return { kind: "binary", path: configured };
	}
	for (const name of Object.values(RELAY_ASSETS)) {
		const canonical = join(dir, name);
		if (exists(canonical)) return { kind: "binary", path: canonical };
	}
	return undefined;
}
