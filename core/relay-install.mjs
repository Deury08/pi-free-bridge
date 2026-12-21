// Host-neutral installation of the relay: the compiled binary release, and the
// packaged `relay.mjs` that is placed in the shared home.
//
// Plain JavaScript on purpose: only Node builtins and core siblings, nothing from
// Pi, so any host adapter (Pi today, opencode next) can import it (multi-host
// bridge S1, S4). This is T1c: the release download, the SHA256SUMS check, the
// versioned two-name swap and the guard that stops two installs from replacing
// each other's relay moved out of `index.ts`, together with the S9
// materialization of `relay.mjs` into the shared home — no `postinstall`.
//
// The relay stays one binary and one script for every host (S1): this module
// fetches that binary, never a fork of it. Nothing here runs on import — no
// download, no rename, no spawn. A host adapter decides when, which is why
// `swapRelayBinary` receives stop/start as injected callbacks.
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";

import { resolveHome } from "./state.mjs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { contentLengthFrom, readDownloadBody } from "./download.mjs";
import { RELAY_ASSETS, readBridgeConfig, resolveBunPath, resolveRelayInstallDir, writeBridgeConfig } from "./relay.mjs";

/** Where a relay binary lives under a directory. The name carries no version:
 *  `current` is what runs and `current.prev` is what ran before. */
export function relayBinaryPath(dir, assetName) {
	return join(dir, assetName);
}

/** What a swap needs from the outside world, injected so the sequence can be
 *  tested with fake binaries and no process is ever spawned.
 *  @typedef {object} SwapDeps
 *  @property {string} dir
 *  @property {string} name
 *  @property {string} downloaded
 *  @property {string} version
 *  @property {number} timeoutMs
 *  @property {string} [previous] The binary the config points at today. On a
 *    first update under the two-name layout it is the versioned file an older
 *    scheme installed, and it is the thing that actually answered `/health`, so
 *    it becomes `.prev`.
 *  @property {() => Promise<boolean>} stopRelay
 *  @property {() => Promise<boolean>} startRelay
 *  @property {() => Promise<"wait" | "rollback" | "none">} askContinue
 *  @property {"relay" | "proxy"} [label] S33: what this swap is replacing. The
 *    helper is shared by the relay and by the proxy, so the noun in its messages
 *    comes from the caller and is never baked in as "the relay".
 *  @property {() => string | undefined} [stopReason] S31/S33: the sentence the
 *    stop itself produced. It wins over the generic one, because only it can
 *    name the pid and the executable left alone.
 *  @property {string} [logPath]
 *  @property {() => Date} [now]
 */

/**
 *  @typedef {object} SwapResult
 *  @property {boolean} ok
 *  @property {boolean} rolledBack
 *  @property {string} [reason]
 *  @property {string} [installed]
 *  @property {string} [inPlace] S33: set only when nothing was replaced. It
 *    names the file still in place, which is the whole truth a caller may
 *    report — never "not restored".
 */

/** Remove leftovers from the version-in-filename scheme.
 *
 *  Deliberately narrow: only files named after this binary with a `.` suffix
 *  that is not the two names this layout owns. `failed.log` and anything else a
 *  user put there is never touched — a cleanup step that deletes by wildcard is
 *  how a tool eats something it did not create. */
function purgeVersionedLeftovers(dir, name) {
	for (const leftover of versionedLeftovers(dir, name)) rmSync(leftover, { force: true });
}

/** The version-in-filename scheme's leftovers, newest version first.
 *
 *  Matched narrowly — `<name>.` followed by an optional `v` and a digit — so this
 *  can never touch a file the tool did not create. `failed.log`, `.prev`, `.tmp`
 *  and the active binary are excluded by shape, not by allow-list. */
function versionedLeftovers(dir, name) {
	let entries;
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	const found = [];
	for (const entry of entries) {
		if (!entry.startsWith(`${name}.`)) continue;
		const suffix = entry.slice(name.length + 1);
		if (!/^v?\d[0-9A-Za-z._-]*$/.test(suffix)) continue;
		const parts = suffix
			.replace(/^v/, "")
			.split(".")
			.map((piece) => Number.parseInt(piece, 10));
		if (parts.some((piece) => Number.isNaN(piece))) continue;
		found.push({ path: join(dir, entry), parts });
	}
	found.sort((left, right) => {
		for (let i = 0; i < Math.max(left.parts.length, right.parts.length); i += 1) {
			const diff = (right.parts[i] ?? 0) - (left.parts[i] ?? 0);
			if (diff !== 0) return diff;
		}
		return right.path.localeCompare(left.path);
	});
	return found.map((entry) => entry.path);
}

/** One line per failure, capped: a log that grows forever is a log nobody reads.
 *  The newest failure is the one that explains the current state, so the oldest
 *  lines are the ones dropped. */
export const FAILED_LOG_MAX_LINES = 20;

function appendFailedLog(path, line, max = FAILED_LOG_MAX_LINES) {
	let existing = "";
	try {
		existing = readFileSync(path, "utf8");
	} catch {
		existing = "";
	}
	const lines = existing.split("\n").filter((entry) => entry.trim().length > 0);
	lines.push(line);
	writeFileSync(path, `${lines.slice(-max).join("\n")}\n`);
}

/** Replace the running relay binary with a verified download.
 *
 *  INVARIANT (S4): whatever is named `current` has answered `/health` at least
 *  once, and so has `.prev`. A version that fails is deleted, never kept, so
 *  `.prev` is always a known-good build. With no `.prev` there is nothing to
 *  roll back to, and the honest outcome is a clean failure that leaves nothing
 *  installed — not a half-installed relay nobody can explain later.
 *
 *  Order matters (S3): the download is verified before anything is touched, so
 *  a bad download never leaves the relay down; and the swap is byte-identical
 *  on every platform, because the relay restarts anyway and therefore does not
 *  need Linux's rename-while-running.
 *
 *  @param {SwapDeps} deps
 *  @returns {Promise<SwapResult>}
 */
export async function swapRelayBinary(deps) {
	const current = relayBinaryPath(deps.dir, deps.name);
	const previous = `${current}.prev`;
	const logPath = deps.logPath ?? join(deps.dir, "failed.log");
	const now = deps.now ?? (() => new Date());
	// S33: this helper serves the relay and the proxy, so it names the one its
	// caller is replacing — never a noun baked into the helper.
	const label = deps.label ?? "relay";

	if (!existsSync(deps.downloaded)) {
		return { ok: false, rolledBack: false, reason: `no está el binario descargado en ${deps.downloaded}` };
	}

	// S3.2-3 / S31(a): a process that will not stop must not be replaced
	// underneath itself. Nothing was renamed, so the file it runs is still there.
	let stopped = false;
	try {
		stopped = await deps.stopRelay();
	} catch {
		stopped = false;
	}
	if (!stopped) {
		// S33: the stop's own sentence wins, because only it can name the pid and
		// the executable it left alone.
		let own;
		try {
			own = deps.stopReason?.()?.trim() || undefined;
		} catch {
			own = undefined;
		}
		return {
			ok: false,
			rolledBack: false,
			reason: own ?? `no se pudo detener el ${label} que corre`,
			inPlace: existsSync(current) ? current : undefined,
		};
	}

	// S3.4: keep one known-good binary as the rollback target, never a pile.
	//
	// Precedence, and why it is not simply "the newest file": the spare's whole
	// job is to be the build that already answered /health, so the file the config
	// names as running wins even when a higher number sits next to it — a newer
	// build that was rolled back from is precisely the one we must not keep as the
	// known-good spare. Only when nothing on disk tells us what ran do we fall back
	// to the newest version.
	const leftovers = versionedLeftovers(deps.dir, deps.name);
	const incumbent = existsSync(current)
		? current
		: deps.previous && existsSync(deps.previous)
			? deps.previous
			: undefined;
	const spare = incumbent ?? leftovers[0];
	rmSync(previous, { force: true });
	if (spare) renameSync(spare, previous);
	renameSync(deps.downloaded, current);
	if (process.platform !== "win32") chmodSync(current, 0o755);

	// S1: two names, not a cemetery. The scheme before this one left one file per
	// release (`relay-linux-x64.v0.3.0`, `.v0.4.0`, ...) and nothing ever removed
	// them — 109 MB of binaries nobody will ever run again. Exactly one is adopted
	// above; the rest go now.
	purgeVersionedLeftovers(deps.dir, deps.name);

	// S3.5
	let started = false;
	try {
		started = await deps.startRelay();
	} catch {
		started = false;
	}
	if (started) return { ok: true, rolledBack: false, installed: current };

	// S3.6: one more chance if the user asks for it. Nobody answering is not
	// permission to wait forever, so anything but an explicit "wait" rolls back.
	let answer = "none";
	try {
		answer = await deps.askContinue();
	} catch {
		answer = "none";
	}
	if (answer === "wait") {
		let retried = false;
		try {
			retried = await deps.startRelay();
		} catch {
			retried = false;
		}
		if (retried) return { ok: true, rolledBack: false, installed: current };
	}

	// S3.6-7: roll back, delete the binary that failed, keep the evidence.
	//
	// Order matters more than anything else in this function. The old sequence
	// deleted `current` first and only then asked whether `.prev` existed, so a
	// machine whose spare was missing ended up with NO relay binary at all: worse
	// than an update that failed, because there is nothing left to run. So:
	//   1. decide whether there is anything to restore;
	//   2. move the failed binary aside to its own name — it can never be confused
	//      with the restored file, because the restore lands on `current` after;
	//   3. restore, then delete the failed copy.
	// The only binary this function removes is one whose bytes already failed, and
	// only after a known-good one is back in place.
	const reason = `el ${label} ${deps.version} no respondió /health`;
	appendFailedLog(logPath, `${now().toISOString()}\t${deps.version}\t${reason}`);

	// The build we just started is **still running** — that is the whole reason we
	// are here: nothing answered, but nothing died either. It must be stopped
	// before a single file moves, for two different reasons:
	//   - on Windows a running executable cannot be renamed or deleted at all, so
	//     the order below would fail with EBUSY and leave the update half done;
	//   - on Unix the rename succeeds and the process keeps running a file that no
	//     longer has a name. That orphan then holds the port, and no later stop can
	//     identify it as ours, because `/proc/<pid>/exe` points at a deleted
	//     `…​.failed`: every future update is refused before it starts.
	// So: stop, then rename, then start. In that order and no other.
	let stoppedNew = false;
	try {
		stoppedNew = await deps.stopRelay();
	} catch {
		stoppedNew = false;
	}
	if (!stoppedNew) {
		return {
			ok: false,
			rolledBack: false,
			reason: `${reason}; no se pudo detener el build nuevo, así que no se renombró ningún archivo`,
		};
	}

	if (!existsSync(previous)) {
		// Nothing to restore, so nothing good can be lost: the only binary here is
		// the one that just failed, and a corpse at the canonical name would be
		// adopted as the next `.prev` — poisoning the spare with bytes already
		// known to fail. Remove it and leave `failed.log` as the evidence.
		rmSync(current, { force: true });
		return { ok: false, rolledBack: false, reason: `${reason}; no previous version to fall back to` };
	}

	const failedPath = `${current}.failed`;
	rmSync(failedPath, { force: true });
	if (existsSync(current)) renameSync(current, failedPath);
	renameSync(previous, current);
	if (process.platform !== "win32") chmodSync(current, 0o755);
	rmSync(failedPath, { force: true });
	let restored = false;
	try {
		restored = await deps.startRelay();
	} catch {
		restored = false;
	}
	return {
		ok: false,
		rolledBack: true,
		reason: restored ? reason : `${reason}; la versión anterior tampoco respondió`,
	};
}

export const RELAY_RELEASE_API = "https://api.github.com/repos/Deury08/pi-free-bridge/releases/latest";

/** How long a swap waits for the relay to stop and then to answer /health.
 *  Shared by both waits on purpose: the same patience, applied twice. */
export const RELAY_SWAP_TIMEOUT_MS = 15000;

/** The published asset name for a platform/arch pair, or a thrown error naming
 *  both so an unsupported machine reads as unsupported, not as a bug. */
export function relayAssetName(platform = process.platform, arch = process.arch) {
	const name = RELAY_ASSETS[`${platform}/${arch}`];
	if (!name) {
		throw new Error(
			`pi-free-bridge: no relay binary is published for ${platform}/${arch}. ` +
				`Published: ${Object.keys(RELAY_ASSETS).join(", ")}.`,
		);
	}
	return name;
}

/** Parse a published SHA256SUMS file into name -> lowercase hex digest.
 *  Ordinary parse problems are collected instead of thrown, so the caller can
 *  refuse rather than crash. Tolerates CRLF, blank lines and the binary-marker
 *  form (`hash *name`) that `sha256sum --binary` emits.
 *  @param {unknown} text
 *  @returns {{ entries: Map<string, string>, errors: string[] }} */
export function parseChecksums(text) {
	const entries = new Map();
	const errors = [];
	const lines = String(text ?? "").split(/\r?\n/);
	for (const [index, raw] of lines.entries()) {
		const line = raw.trim();
		if (!line) continue;
		const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
		if (!match) {
			errors.push(`line ${index + 1} is not a sha256 entry: ${line}`);
			continue;
		}
		const digest = match[1].toLowerCase();
		const name = match[2].trim();
		const previous = entries.get(name);
		if (previous && previous !== digest) {
			errors.push(`line ${index + 1} lists ${name} twice with different digests`);
			continue;
		}
		entries.set(name, digest);
	}
	return { entries, errors };
}

/** Whether the downloaded bytes may be executed.
 *  Refuses on a digest mismatch — the security-critical path — and on an asset
 *  the manifest does not list, because an unlisted binary cannot be verified.
 *  No refusal ever returns a success shape.
 *  @param {{ assetName?: string, bytes?: Uint8Array | Buffer | string, checksums?: unknown }} input
 *  @returns {{ ok: boolean, reason?: "mismatch" | "not-listed", assetName?: string, expected?: string, actual: string, message?: string }} */
export function verifyRelayChecksum(input) {
	const assetName = input?.assetName ?? "";
	const raw = input?.bytes;
	const body = raw === undefined ? Buffer.alloc(0) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
	const actual = createHash("sha256").update(body).digest("hex");

	const parsed = input?.checksums instanceof Map
		? { entries: input.checksums, errors: [] }
		: input?.checksums && typeof input.checksums === "object" && "entries" in input.checksums
			? input.checksums
			: parseChecksums(input?.checksums);

	const expected = parsed.entries.get(assetName);
	if (!expected) {
		return {
			ok: false,
			reason: "not-listed",
			assetName,
			actual,
			message:
				`pi-free-bridge: ${assetName || "the download"} is not listed in the published SHA256SUMS — ` +
				"refusing to run an unverifiable download.",
		};
	}
	if (expected !== actual) {
		return {
			ok: false,
			reason: "mismatch",
			assetName,
			expected,
			actual,
			message:
				`pi-free-bridge: checksum mismatch for ${assetName} — expected ${expected}, got ${actual}. ` +
				"The download was discarded and nothing was replaced.",
		};
	}
	return { ok: true, assetName, expected, actual };
}

/** The release asset for this machine plus the SHA256SUMS that must verify it.
 *  @returns {Promise<{ tag: string, asset: { name: string, url: string, size: number }, checksumsUrl: string } | undefined>} */
export async function findRelayRelease() {
	try {
		const name = relayAssetName();
		const res = await fetch(RELAY_RELEASE_API, {
			headers: { "user-agent": "pi-free-bridge" },
			signal: AbortSignal.timeout(10000),
		});
		if (!res.ok) return undefined;
		const release = await res.json();
		const assets = release.assets ?? [];
		const asset = assets.find((a) => a.name === name && typeof a.browser_download_url === "string");
		const sums = assets.find((a) => a.name === "SHA256SUMS" && typeof a.browser_download_url === "string");
		if (!asset || !sums) return undefined;
		return {
			tag: typeof release.tag_name === "string" ? release.tag_name : "unknown",
			asset: {
				name,
				url: asset.browser_download_url,
				size: typeof asset.size === "number" ? asset.size : 0,
			},
			checksumsUrl: sums.browser_download_url,
		};
	} catch {
		return undefined;
	}
}

/** Download, verify against the published SHA256SUMS, and install the relay
 *  binary for this machine. Returns the installed path, or undefined after
 *  reporting why — a refusal leaves the current runtime untouched.
 *  @param {{ tag: string, asset: { name: string, url: string, size: number }, checksumsUrl: string }} release
 *  @param {(message: string) => void} [status]
 *  @returns {Promise<string | undefined>} */
export async function installRelayBinary(release, status) {
	const tmpDir = mkdtempSync(join(tmpdir(), "pfb-relay-"));
	try {
		const label = `Downloading ${release.asset.name} ${release.tag}…`;
		status?.(label);
		const res = await fetch(release.asset.url, {
			headers: { "user-agent": "pi-free-bridge" },
			signal: AbortSignal.timeout(120000),
		});
		if (!res.ok) {
			console.error(`pi-free-bridge: relay download failed — HTTP ${res.status}`);
			return undefined;
		}
		// Complete-or-throw: a half-read body rejects here, lands in the catch below
		// and is reported as a failure, leaving the staged path unwritten.
		const bytes = await readDownloadBody({
			body: res.body,
			label,
			total: contentLengthFrom(res.headers),
			report: status,
		});

		status?.("Verifying the published SHA256SUMS…");
		const sumsRes = await fetch(release.checksumsUrl, {
			headers: { "user-agent": "pi-free-bridge" },
			signal: AbortSignal.timeout(15000),
		});
		if (!sumsRes.ok) {
			console.error(`pi-free-bridge: SHA256SUMS unreachable — HTTP ${sumsRes.status}`);
			return undefined;
		}
		const verdict = verifyRelayChecksum({
			assetName: release.asset.name,
			bytes,
			checksums: await sumsRes.text(),
		});
		if (!verdict.ok) {
			console.error(verdict.message);
			status?.(verdict.message ?? "checksum verification failed");
			return undefined;
		}

		const installDir = resolveRelayInstallDir();
		status?.(`Descargando en ${installDir}…`);
		mkdirSync(installDir, { recursive: true });
		// S3.1: the verified bytes land in a transient `.tmp` beside the two names
		// that matter, while the old relay keeps serving. Nothing is renamed until
		// the swap runs, so a bad download never leaves the relay down.
		const staged = `${relayBinaryPath(installDir, release.asset.name)}.tmp`;
		if (existsSync(staged)) rmSync(staged, { force: true });
		writeFileSync(staged, bytes);
		if (process.platform !== "win32") chmodSync(staged, 0o755);
		return staged;
	} catch (err) {
		const message = `relay install failed: ${err.message}`;
		console.error(`pi-free-bridge: ${message}`);
		status?.(message);
		return undefined;
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

/** Which binary the relay should be started from, migrating a config that names a
 *  file the current layout no longer produces.
 *
 *  Installs before the two-name layout wrote `relayBin` as
 *  `.../bin/relay-linux-x64.v0.4.0`. Nothing produces that name any more, so a
 *  config still naming one points every start at a path that will never exist:
 *  the relay never answers, the swap rolls back, and a machine that was healthy a
 *  minute ago is left with no relay. That stale path IS the bug, so ignoring it
 *  is not enough — it is rewritten once, so the next start cannot repeat it.
 *
 *  The versioned file is not thrown away: the swap adopts it as `.prev`
 *  (versionedLeftovers), which is the one thing those leftovers are good for.
 *  @typedef {object} RelayBinDeps
 *  @property {() => object} [read]
 *  @property {(patch: object) => unknown} [write]
 *  @property {(path: string) => boolean} [exists]
 */

/** @param {string} dir
 *  @param {string} assetName
 *  @param {RelayBinDeps} [deps]
 *  @returns {string} */
export function resolveRelayBin(dir, assetName, deps = {}) {
	const read = deps.read ?? readBridgeConfig;
	const exists = deps.exists ?? existsSync;
	const canonical = relayBinaryPath(dir, assetName);
	const configured = read().relayBin?.trim();
	if (!configured) return canonical;
	if (!isStaleRelayBin(configured, assetName, exists)) return configured;
	return canonical;
}

/** True when a configured `relayBin` names something the layout no longer
 *  produces, or nothing at all. */
function isStaleRelayBin(configured, assetName, exists) {
	const base = basename(configured);
	const suffix = base.startsWith(`${assetName}.`) ? base.slice(assetName.length + 1) : undefined;
	// Version-shaped is stale even when the file is still there: the swap adopts
	// it as `.prev`, and nothing may start from that name again.
	if (suffix !== undefined && /^v?\d/.test(suffix)) return true;
	return !exists(configured);
}

/** Rewrite the config once, and only after the human said yes.
 *
 *  Split from `resolveRelayBin` on purpose: resolving is free and happens before
 *  the confirm so the message can name the real previous binary, while writing is
 *  a mutation that must not happen when the answer is "no" — declining an
 *  install has to leave the machine exactly as it was.
 *  @param {string} dir
 *  @param {string} assetName
 *  @param {RelayBinDeps} [deps]
 *  @returns {string} */
export function migrateRelayBinConfig(dir, assetName, deps = {}) {
	const read = deps.read ?? readBridgeConfig;
	const write = deps.write ?? ((patch) => writeBridgeConfig(patch));
	const exists = deps.exists ?? existsSync;
	const canonical = relayBinaryPath(dir, assetName);
	const configured = read().relayBin?.trim();
	if (!configured || !isStaleRelayBin(configured, assetName, exists)) return canonical;
	write({ relayBin: canonical });
	return canonical;
}

/** True while an install is running. Two installs at once would each stop the
 *  relay the other just started and then swap the same two names; a second Enter
 *  during a download is enough to do it. */
let relayInstallInFlight = false;

export function beginRelayInstall() {
	if (relayInstallInFlight) return false;
	relayInstallInFlight = true;
	return true;
}

export function endRelayInstall() {
	relayInstallInFlight = false;
}

export function isRelayInstallInFlight() {
	return relayInstallInFlight;
}

// ---------------------------------------------------------------------------
// S9: the shared copy of relay.mjs
// ---------------------------------------------------------------------------
//
// The npm package ships `relay.mjs` as its payload, but the copy that *runs* is
// the one in the shared home: `~/.free-bridge/relay.mjs`, one for every host
// (S6/S9). A host adapter materializes it at startup — copy when absent, replace
// only when the packaged copy is strictly newer — so no `postinstall` is needed.
// A lifecycle script could not do this job: it depends on scripts being enabled,
// it does not coordinate two installs, and it cannot apply «newest wins».
//
// S10 owns the pointer that will name the shared directory. Until that lands the
// default here is the location S6 records; every caller can inject the target,
// which is also how the tests keep the real `~/.free-bridge` untouched.

/** S6: the shared state directory of a new installation. T2 replaces this
 *  default with the `stateDir` the pointer records; it is a default, not a
 *  deduction. */
export const SHARED_STATE_DIR = join(resolveHome(), ".free-bridge");

/** The single script every host on this machine runs (S9). */
export const SHARED_RELAY_SCRIPT = join(SHARED_STATE_DIR, "relay.mjs");

/** The copy this package ships, one level above `core/` (package.json → files). */
export const PACKAGED_RELAY_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "relay.mjs");

/** How many times the atomic rename is attempted before giving up, and how long
 *  each wait lasts. S11.5: on Windows a rename fails while the destination is
 *  open — an antivirus or a running Bun — so one attempt is not enough. */
const RELAY_SCRIPT_RENAME_ATTEMPTS = 3;
const RELAY_SCRIPT_RENAME_BACKOFF_MS = 50;

/** The semver literal a relay script carries as data: read from the text, never
 *  executed (S8). A script without it is refused rather than guessed at. */
function parseRelayVersion(text) {
	const m = /export\s+const\s+RELAY_VERSION\s*=\s*["']([^"']+)["']/.exec(text);
	return m ? m[1] : undefined;
}

/** Compare two `x.y.z` versions numerically; `null` when either is not semver. */
export function compareRelayVersion(left, right) {
	const parse = (value) => {
		if (typeof value !== "string") return undefined;
		const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
		return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
	};
	const a = parse(left);
	const b = parse(right);
	if (!a || !b) return null;
	for (let i = 0; i < 3; i += 1) {
		if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
	}
	return 0;
}

/** Write the bytes beside the target and move them into place with one rename.
 *
 *  Never truncated and never written over in place: a versioned name is a fresh
 *  file, and the pointer is staged as a sibling and swapped atomically (S3/S4).
 *  The sibling is removed on every path, including the failing one.
 *
 *  @param {string} target
 *  @param {Buffer} bytes
 *  @param {{ rename: (from: string, to: string) => unknown, sleep: (ms: number) => Promise<void> }} io
 *  @returns {Promise<{ ok: boolean, reason?: string }>} */
async function installRelayScript(target, bytes, io) {
	// Same directory as the target on purpose: a rename across filesystems is a
	// copy, and a copy is exactly what may be interrupted.
	const stagedScript = `${target}.${process.pid}.tmp`;
	let lastError;
	try {
		mkdirSync(dirname(target), { recursive: true });
		rmSync(stagedScript, { force: true });
		writeFileSync(stagedScript, bytes);
		for (let attempt = 0; attempt < RELAY_SCRIPT_RENAME_ATTEMPTS; attempt += 1) {
			try {
				await io.rename(stagedScript, target);
				return { ok: true };
			} catch (err) {
				lastError = err;
				if (attempt + 1 < RELAY_SCRIPT_RENAME_ATTEMPTS) {
					await io.sleep(RELAY_SCRIPT_RENAME_BACKOFF_MS * (attempt + 1));
				}
			}
		}
	} catch (err) {
		// A directory that cannot be created, or bytes that cannot be written. The
		// caller is a startup path: it gets a result, never an exception.
		lastError = err;
	} finally {
		try {
			rmSync(stagedScript, { force: true });
		} catch {
			/* the staged file may be unreachable when the directory could not be made */
		}
	}
	return { ok: false, reason: `could not place ${target}: ${lastError?.message ?? "rename failed"}` };
}

/** Read the pointer JSON that names the state dir and the relay script. */
function readPointerFile(pointerPath) {
	const parsed = JSON.parse(readFileSync(pointerPath, "utf8"));
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the pointer is not an object");
	return parsed;
}

/**
 * Bring the machine's slot up to the packaged `relay.mjs` (S3-S8).
 *
 *   pointer names a relay, packaged strictly greater → the versioned file is
 *     written first (`relays/relay-<version>.mjs`), then the pointer; replaced
 *   no pointer relay                                  → the same, without compare; copied
 *   packaged equal, older, or not semver              → unchanged, pointer untouched
 *   unreadable/empty packaged, no semver              → failed
 *   pointer write fails                               → failed (script may stay, unnamed)
 *
 *  Never kills, stops or restarts anything: a relay that answers keeps running
 *  (S7). Old version files go only after the pointer moved, and only when the
 *  running version is known and names neither of them (S6).
 *
 *  Nothing here throws: a host adapter calls this at startup.
 *
 *  @param {{ source?: string, pointerPath?: string, rename?: (from: string, to: string) => unknown, sleep?: (ms: number) => Promise<void>, runningVersion?: string }} [deps]
 *  @returns {Promise<{ status: "copied" | "replaced" | "unchanged" | "failed", path: string, version?: string, reason?: string }>}
 */
export async function materializeRelayScript(deps = {}) {
	const source = deps.source ?? PACKAGED_RELAY_SCRIPT;
	const pointerPath = deps.pointerPath ?? join(SHARED_STATE_DIR, "config.json");
	const io = {
		rename: deps.rename ?? renameSync,
		sleep: deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
	};

	let packaged;
	try {
		packaged = readFileSync(source);
	} catch (err) {
		return { status: "failed", path: pointerPath, reason: `the packaged relay.mjs is unreadable at ${source}: ${err.message}` };
	}
	if (packaged.length === 0) {
		return { status: "failed", path: pointerPath, reason: `the packaged relay.mjs at ${source} is empty` };
	}
	const packagedText = packaged.toString("utf8");
	const packagedVersion = parseRelayVersion(packagedText) ?? readSiblingVersion(source);
	if (compareRelayVersion(packagedVersion, packagedVersion) === null) {
		return {
			status: "failed",
			path: pointerPath,
			reason: `the packaged relay.mjs at ${source} is empty of a semver version`,
		};
	}

	// A machine nobody installed on yet has no pointer file: that is a fresh
	// machine, not a failure. Anything else unreadable is a failure.
	let pointer;
	try {
		pointer = readPointerFile(pointerPath);
	} catch (err) {
		if (err?.code === "ENOENT") pointer = {};
		else return { status: "failed", path: pointerPath, reason: `the pointer at ${pointerPath} is unreadable: ${err.message}` };
	}
	const stateDir = typeof pointer.stateDir === "string" && pointer.stateDir ? pointer.stateDir : SHARED_STATE_DIR;
	const relaysDir = join(stateDir, "relays");
	const target = join(relaysDir, `relay-${packagedVersion}`, "relay.mjs");

	// The installed version is the one the pointer names, read from its text; a
	// pointer that names no file is an absent slot, not an error.
	let installedVersion;
	if (typeof pointer.relayScript === "string" && pointer.relayScript) {
		const installedPath = join(stateDir, pointer.relayScript);
		// The versioned name carries the version (either the directory form
		// relays/relay-<version>/relay.mjs or a legacy relays/relay-<version>.mjs),
		// and the real relay computes RELAY_VERSION from package.json instead of
		// writing the literal: the name is the fallback that makes the semver
		// guard work on real copies.
		const named = /relay-([^/\\]+?)(?:\.mjs|\/relay\.mjs)$/.exec(pointer.relayScript);
		installedVersion = named ? named[1].replace(/\.mjs$/, "") : undefined;
		try {
			installedVersion = parseRelayVersion(readFileSync(installedPath, "utf8")) ?? installedVersion;
		} catch {
			/* keep the name-derived version */
		}
		if (installedVersion) {
			const cmp = compareRelayVersion(packagedVersion, installedVersion);
			if (cmp === null || cmp <= 0) return { status: "unchanged", path: installedPath, version: installedVersion };
		}
	}

	const written = await installRelayScript(target, packaged, io);
	if (!written.ok) return { status: "failed", path: target, reason: written.reason };
	// relay.mjs imports ./core/relay.mjs, and Bun resolves that relative to the
	// script file: the slot must carry the runtime closure or the copy exits 1
	// before listening. Written before the pointer, so a partial slot is unnamed.
	const closure = installRuntimeClosure(target, source, packagedVersion);
	if (!closure.ok) return { status: "failed", path: target, reason: closure.reason };

	const nextPointer = { ...pointer, relayScript: join("relays", `relay-${packagedVersion}`, "relay.mjs") };
	const pointerBytes = Buffer.from(`${JSON.stringify(nextPointer, null, 2)}\n`, "utf8");
	const stagedPointer = `${pointerPath}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(pointerPath), { recursive: true });
		writeFileSync(stagedPointer, pointerBytes);
		let lastError;
		for (let attempt = 0; attempt < RELAY_SCRIPT_RENAME_ATTEMPTS; attempt += 1) {
			try {
				await io.rename(stagedPointer, pointerPath);
				lastError = undefined;
				break;
			} catch (err) {
				lastError = err;
				if (attempt + 1 < RELAY_SCRIPT_RENAME_ATTEMPTS) await io.sleep(RELAY_SCRIPT_RENAME_BACKOFF_MS * (attempt + 1));
			}
		}
		if (lastError) {
			return {
				status: "failed",
				path: target,
				version: packagedVersion,
				reason: `could not write the pointer at ${pointerPath}: ${lastError.message ?? "rename failed"}`,
			};
		}
	} catch (err) {
		return { status: "failed", path: target, version: packagedVersion, reason: `could not write the pointer at ${pointerPath}: ${err.message ?? err}` };
	} finally {
		rmSync(stagedPointer, { force: true });
	}

	pruneOldRelayScripts(relaysDir, packagedVersion, deps.runningVersion);
	return { status: installedVersion ? "replaced" : "copied", path: target, version: packagedVersion };
}

/** Copy the packaged `core/` beside the materialized script (the closure it
 *  imports). A packaged relay with no `core/` beside it (tests, hand-built
 *  sources) has nothing to copy and succeeds. */
function installRuntimeClosure(target, source, version) {
	const from = join(dirname(source), "core");
	if (!existsSync(from)) return { ok: true };
	const slotDir = dirname(target);
	const to = join(slotDir, "core");
	try {
		mkdirSync(to, { recursive: true });
		for (const name of readdirSync(from)) {
			const file = join(from, name);
			if (!statSync(file).isFile()) continue;
			writeFileSync(join(to, name), readFileSync(file));
		}
		// relay.mjs reads its version from the package.json beside it; without it
		// /health reports "unknown" and the prune guard can never fire.
		writeFileSync(join(slotDir, "package.json"), `${JSON.stringify({ version }, null, 2)}\n`);
		return { ok: true };
	} catch (err) {
		return { ok: false, reason: `could not place the relay core beside ${target}: ${err.message ?? err}` };
	}
}

/** A script built without the literal (the real relay computes it) still names
 *  its version in the package.json beside it. Read, never executed. */
function readSiblingVersion(source) {
	try {
		const pkg = JSON.parse(readFileSync(join(dirname(source), "package.json"), "utf8"));
		return typeof pkg.version === "string" ? pkg.version : undefined;
	} catch {
		return undefined;
	}
}

/** Remove an old version file only when nothing names it: not the pointer we
 *  just moved, and not the version `/health` reports. Unknown running version
 *  means leave everything (S6). */
function pruneOldRelayScripts(relaysDir, currentVersion, runningVersion) {
	if (typeof runningVersion !== "string" || !runningVersion) return;
	let names;
	try {
		names = readdirSync(relaysDir);
	} catch {
		return;
	}
	for (const name of names) {
		// Slots are directories (relays/relay-<version>/) or legacy single files
		// (relays/relay-<version>.mjs). Staged temporaries are never slots.
		let version;
		if (/^relay-.+\.mjs$/.test(name)) version = name.slice("relay-".length, -".mjs".length);
		else if (/^relay-[^/\\]+$/.test(name) && !name.includes(".tmp")) version = name.slice("relay-".length);
		else continue;
		if (version === currentVersion) continue;
		if (version === runningVersion) continue;
		try {
			rmSync(join(relaysDir, name), { force: true, recursive: true });
		} catch {
			/* leaving an orphan is cheaper than removing the one that runs */
		}
	}
}

/**
 * Startup preparation shared by the host adapters (S1, S2, S8, S9, S12).
 *
 * With Bun available, the adapter's own packaged `relay.mjs` is materialized
 * into the machine's canonical slot through `materializeRelayScript`: strictly
 * greater semver advances it, equal or older changes nothing, and the script is
 * read as data, never executed. Without Bun, the checksum-verified compiled
 * relay binary is installed through the existing release helpers, and an
 * already installed binary is left untouched.
 *
 * This never spawns, stops or signals a relay, and it never runs anything from
 * `node_modules`: the adapter keeps talking HTTP to the machine's slot (S2).
 * Every collaborator is injectable so startup can be exercised without a
 * network, a process or a real home directory.
 *
 * @param {{
 *   source?: string,
 *   pointerPath?: string,
 *   resolveBun?: () => string | undefined,
 *   materialize?: typeof materializeRelayScript,
 *   rename?: (from: string, to: string) => unknown,
 *   sleep?: (ms: number) => Promise<void>,
 *   runningVersion?: string,
 *   relayDir?: string,
 *   assetName?: () => string,
 *   exists?: (path: string) => boolean,
 *   resolveBin?: (dir: string, assetName: string) => string,
 *   findRelease?: typeof findRelayRelease,
 *   installBinary?: typeof installRelayBinary,
 *   swapBinary?: typeof swapRelayBinary,
 *   writeRelayBin?: (path: string) => unknown,
 *   status?: (message: string) => void,
 *   stopRelay?: () => Promise<boolean>,
 *   startRelay?: () => Promise<boolean>,
 *   askContinue?: () => Promise<"wait" | "rollback" | "none">,
 *   timeoutMs?: number,
 *   label?: string,
 *   logPath?: string,
 *   now?: () => Date,
 * }} [deps]
 * @returns {Promise<{ runtime: "bun" | "binary", bun?: string, status: "copied" | "replaced" | "unchanged" | "installed" | "failed", path?: string, version?: string, reason?: string }>}
 */
export async function prepareRelayRuntime(deps = {}) {
	const bun = (deps.resolveBun ?? resolveBunPath)();
	if (bun) {
		const materialize = deps.materialize ?? materializeRelayScript;
		const result = await materialize({
			source: deps.source ?? PACKAGED_RELAY_SCRIPT,
			pointerPath: deps.pointerPath,
			rename: deps.rename,
			sleep: deps.sleep,
			runningVersion: deps.runningVersion,
		});
		return { runtime: "bun", bun, ...result };
	}

	try {
		const dir = deps.relayDir ?? resolveRelayInstallDir();
		const assetName = (deps.assetName ?? relayAssetName)();
		const exists = deps.exists ?? existsSync;
		const resolved = deps.resolveBin
			? deps.resolveBin(dir, assetName)
			: resolveRelayBin(dir, assetName);
		if (resolved && exists(resolved)) {
			return { runtime: "binary", status: "unchanged", path: resolved };
		}

		const release = await (deps.findRelease ?? findRelayRelease)();
		if (!release) {
			return {
				runtime: "binary",
				status: "failed",
				reason: "no relay release is reachable for this machine",
			};
		}
		const downloaded = await (deps.installBinary ?? installRelayBinary)(release, deps.status);
		if (!downloaded) {
			return {
				runtime: "binary",
				status: "failed",
				reason: "the relay binary download did not complete",
			};
		}
		const target = relayBinaryPath(dir, release.asset.name);
		const swap = deps.swapBinary ?? swapRelayBinary;
		const result = await swap({
			dir,
			name: release.asset.name,
			downloaded,
			version: String(release.tag ?? "").replace(/^v/, "") || "desconocida",
			timeoutMs: deps.timeoutMs ?? RELAY_SWAP_TIMEOUT_MS,
			previous: resolved,
			// S2/S7: an adapter never kills a relay that answers and never starts
			// a second one. The binary is installed only when none is present, and
			// callers that manage a live process can still inject their callbacks.
			stopRelay: deps.stopRelay ?? (async () => true),
			startRelay: deps.startRelay ?? (async () => true),
			askContinue: deps.askContinue ?? (async () => "none"),
			label: deps.label,
			logPath: deps.logPath,
			now: deps.now,
		});
		if (!result.ok) {
			return {
				runtime: "binary",
				status: "failed",
				path: target,
				reason: result.reason,
				result,
			};
		}
		(deps.writeRelayBin ?? ((path) => writeBridgeConfig({ relayBin: path })))(target);
		return {
			runtime: "binary",
			status: "installed",
			path: target,
			version: release.tag,
			result,
		};
	} catch (err) {
		return {
			runtime: "binary",
			status: "failed",
			reason: err?.message ?? String(err),
		};
	}
}
