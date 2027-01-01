// Host-neutral WARP (the clean-IP proxy) of the free-bridge package.
//
// Plain JavaScript on purpose: only Node builtins, nothing from Pi, so any host
// adapter (Pi today, opencode next) can import it (multi-host-bridge S1, S4).
// This module owns everything about the proxy except the starting of it: the
// stop policy, the update, the install, the recycle request and the traffic
// report. The start path is in `core/relay.mjs`, next to the relay lifecycle
// that calls it, and the download progress plumbing both release paths share is
// in `core/download.mjs`.
//
// Nothing in this file spawns a process or opens a socket on import. A host
// adapter decides when any of it runs, and no host keeps a second copy of it.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { contentLengthFrom, readDownloadBody } from "./download.mjs";
import {
	RELAY_HOST,
	exeBehindPid,
	isInstalledWarpBinary,
	observePortHeld,
	readWarpProcess,
	resolveWarpInstallDir,
	resolveWarpPortHolder,
	warpConfigPath,
	warpInstallPath,
	warpPidsOnPort,
	writeBridgeConfig,
} from "./relay.mjs";

export { warpConfigPath };

// ---------------------------------------------------------------------------
// Manual rotation (relay S3)
// ---------------------------------------------------------------------------

/** The relay's manual rotation route. The relay binds 127.0.0.1 only, so this is
 *  the same loopback surface `/health` already lives on. */
function relayRecycleUrl(port) {
	return `http://${RELAY_HOST}:${port}/warp/recycle`;
}

/** One step of the relay's manual sweep (relay S11): the action, the exit it
 *  targeted, the outcome the proxy gave and the usable exit count observed right
 *  after it. `usable` is null when that read failed.
 *  @typedef {object} WarpRecycleStep
 *  @property {string} [action]
 *  @property {string} [exit]
 *  @property {string} [outcome]
 *  @property {number | null} [usable]
 */

/** @typedef {object} WarpRecycleReply
 *  @property {boolean} [ok]
 *  @property {boolean} [rotated]
 *  @property {string} [reason]
 *  @property {WarpRecycleStep[]} [steps]
 *  @property {number | null} [usable]
 *  @property {number} [warpRecycles]
 *  @property {number} [warp429Streak]
 *  @property {number} [delivering]
 */

/** @typedef {{ kind: "reply", status: number, body: WarpRecycleReply }
 *    | { kind: "timeout" } | { kind: "absent" }} WarpRecycleOutcome */

/** POST the manual rotation (relay S3). A rotation may legitimately spend up to
 *  two minutes waiting for responses still being delivered over the tunnel, and
 *  a command must not hang for two minutes, so the caller is told "still
 *  working, read the result again" instead of watching a frozen prompt.
 *  @returns {Promise<WarpRecycleOutcome>} */
export async function requestWarpRecycle(port, timeoutMs = 25_000) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(relayRecycleUrl(port), {
			method: "POST",
			signal: controller.signal,
		});
		const body = await res.json().catch(() => ({}));
		return { kind: "reply", status: res.status, body };
	} catch (err) {
		return err?.name === "AbortError" ? { kind: "timeout" } : { kind: "absent" };
	} finally {
		clearTimeout(timer);
	}
}

// ---------------------------------------------------------------------------
// Build identity and drift (T9b / T9c)
// ---------------------------------------------------------------------------

/** One line naming the effective endpoint and where it came from.
 *  @param {{ url: string, source: "default" | "config", isLoopback: boolean }} target
 *  @returns {string} */
export function describeWarpTarget(target) {
	const origin = target.source === "config" ? `from ${warpConfigPath()}` : "defaults";
	return `${target.url} (${origin}) — ${target.isLoopback ? "loopback" : "remote"}`;
}

/** T9b / S29: the identity a binary prints for itself. Its `-version` line ends
 *  in the commit in parentheses, and the Go default is the literal `unknown` —
 *  which is absence of identity, never a commit to compare against.
 *  @returns {string | null} */
export function parseWarpBuildVersion(text) {
	if (typeof text !== "string") return null;
	const match = /\(([^()]*)\)\s*$/.exec(text.trim());
	if (!match) return null;
	const commit = match[1].trim();
	return commit && commit !== "unknown" ? commit : null;
}

/** T9b / S30c, S30d: one line of policy for "installed versus running". Silence
 *  when there is nothing to do, otherwise a sentence that names the action — a
 *  diagnostic that names no command is noise. The case this deliberately cannot
 *  speak about is an installed file older than the running process: advising an
 *  update would advise a downgrade, so it says nothing instead of misleading.
 *  @returns {string | null} */
export function warpBuildNotice({ running, installed }) {
	if (!running) {
		return "warp does not publish its identity (a build older than warp-build-identity), so what runs cannot be verified — update with /free-bridge-warp-update";
	}
	if (!installed || installed === running) return null;
	return `the proxy runs ${running}, the installed build is ${installed} — /free-bridge-warp-update`;
}

/** T9c: what an update really costs, in the exact words shown before consent.
 *  The download is the cheap part: stopping the proxy costs two enrollments, a
 *  few seconds without service, new egress addresses, and the matching of every
 *  parked entry — the entries survive, they just stop lining up with a live exit.
 *  And the proxy is shared, so another Pi behind it pays the same seconds.
 *  @returns {string[]} */
export function warpUpdateCostLines() {
	return [
		"Updating the proxy costs more than the download:",
		"",
		"  · two enrollments — the new process registers with the exit service twice before it serves.",
		"  · 3-5 s with no service at all, between the stop and the moment the new process answers.",
		"  · new egress addresses — the tunnel comes up from a different pair than the one before.",
		"  · every parked entry stops matching a live exit. Nothing is deleted: the entries stay",
		"    exactly where they are, they just stop lining up with an exit that can serve them.",
		"",
		"  The proxy is shared: if another Pi talks through it, it loses service during the swap too.",
	];
}

/** Which evidence counts as "the new binary serves". The port is the weak
 *  answer, and it is a fact the operating system owns: if the proxy's port is
 *  held, something bound it, and the swap only starts the binary it installed. A
 *  gate that accepts either can no longer fail an install that worked; it only
 *  reports which evidence it got.
 *  @returns {Promise<unknown>} */
export async function warpServed(deps) {
	try {
		const body = await deps.health();
		if (body) return body;
	} catch {
		// A health read that threw is the same as one that did not answer.
	}
	try {
		if (await deps.held()) return { bound: true, health: "did not answer" };
	} catch {
		return undefined;
	}
	return undefined;
}

/** Is the downloaded file byte-identical to the file already installed?
 *
 *  Two comparisons are refused, because a vacuous "same" is worse than no answer:
 *  a missing installed file is a first install, not a match, and a downloaded path
 *  that is the installed path is the file compared with itself — which would let
 *  the update claim it verified something it never looked at.
 *  @returns {Promise<boolean>} */
export async function sameBinaryFile(downloadedFile, installedFile) {
	let a;
	let b;
	try {
		a = resolve(downloadedFile);
		b = resolve(installedFile);
	} catch {
		return false;
	}
	if (a === b) return false;
	if (!existsSync(a) || !existsSync(b)) return false;
	try {
		return createHash("sha256").update(readFileSync(a)).digest("hex") ===
			createHash("sha256").update(readFileSync(b)).digest("hex");
	} catch {
		return false;
	}
}

/** T9c: the update, in the only order that is safe. The decision first, because
 *  an update nobody needs must not even ask for consent; consent before the
 *  download, because the download is the only step that touches the network;
 *  the swap after it, because a bad download must never leave the proxy down;
 *  and the record last, because the only commit worth recording is the one the
 *  new binary reports for itself.
 *
 *  Every side effect is injected, so the order is testable without a release, a
 *  proxy or a spawn.
 *  @param {object} deps
 *  @param {() => Promise<string | null>} deps.latestTag The tag of the newest
 *    published release, or null when it cannot be read.
 *  @param {() => ({ tag: string, commit: string } | undefined)} deps.installedRecord
 *    What this extension installed last, from its record.
 *  @param {() => Promise<boolean>} deps.confirm
 *  @param {() => Promise<string | undefined>} deps.download The verified path of
 *    the new binary, or undefined when nothing landed.
 *  @param {(downloaded: string, tag: string) => Promise<{ ok: boolean, rolledBack: boolean, reason?: string, inPlace?: string }>} deps.swap
 *  @param {() => Promise<string | null>} deps.readRunningCommit The commit the
 *    running proxy reports for itself, or null when it has none.
 *  @param {(record: { tag: string, commit: string }) => void} deps.writeRecord
 *  @param {() => Promise<WarpTraffic>} [deps.probeTraffic] A request that crosses
 *    the tunnel, or "no-traffic" when it cannot. The declaration said the pool is
 *    ready; this is the only thing that proves the binary actually serves, and it
 *    never depends on the relay's egress mode.
 *  @param {(downloaded: string, installed: string) => Promise<boolean>} [deps.sameFile]
 *    Is the downloaded file byte-identical to the installed one? The update is
 *    asked to install the published build; when the published build is already
 *    what is installed, the safe and honest answer is not to touch anything. It
 *    used to evict, swap and probe in that case, which cost an exit and reported
 *    a failure for a machine that was already correct.
 *  @param {string} [deps.installedPath] Where the installed binary lives, so
 *    `sameFile` has something to compare to.
 *  @param {boolean} [deps.force] The menu installs on request even when the tag
 *    matches: what the owner asks for there is the file on disk replaced with the
 *    published one, not a comparison. Without it, an update that only reports "up
 *    to date" would leave a binary this record disagrees with in place.
 *  @returns {Promise<{ status: "up-to-date" | "unknown" | "declined" | "same-build"
 *    | "updated" | "rolled-back" | "failed", tag?: string, commit?: string,
 *    reason?: string, traffic?: WarpTraffic, identityUnreadable?: boolean }>}
 */
export async function updateWarpBinary(deps) {
	const latestTag = await deps.latestTag();
	const installed = deps.installedRecord();
	const decision = warpUpdateDecision({ latestTag, installedTag: installed?.tag ?? null });

	if (decision === "unknown") {
		return {
			status: "unknown",
			reason: lastReleaseReadFailure
				? `the release could not be read — ${lastReleaseReadFailure}`
				: "the release could not be read: with no published tag there is nothing to install and nothing to claim",
		};
	}
	if (decision === "up-to-date" && !deps.force) {
		return { status: "up-to-date", tag: latestTag ?? undefined, commit: installed?.commit || undefined };
	}

	const tag = String(latestTag).trim();
	if (!(await deps.confirm())) return { status: "declined", tag };

	const downloaded = await deps.download();
	if (!downloaded) {
		return {
			status: "failed",
			tag,
			reason: "the download failed and nothing was changed: the proxy keeps the binary it already had",
		};
	}

	// Nothing is stopped, renamed or probed for a file that is already in place.
	if (deps.sameFile && deps.installedPath) {
		let same = false;
		try {
			same = await deps.sameFile(downloaded, deps.installedPath);
		} catch {
			same = false;
		}
		if (same) return { status: "same-build", tag };
	}

	const swapped = await deps.swap(downloaded, tag);
	if (!swapped.ok) {
		const reason = swapped.reason ?? "no reason was reported";
		if (swapped.rolledBack) return { status: "rolled-back", tag, reason };
		// S33: a swap that renamed nothing cannot have failed to restore anything.
		// The only true statement is that nothing was replaced, and it names the
		// file that is still where it was.
		const nothingReplaced = swapped.inPlace
			? `nothing was replaced — ${swapped.inPlace} is still in place`
			: "nothing was replaced";
		return {
			status: "failed",
			tag,
			reason: `${reason}: the install did not prove itself and ${nothingReplaced}`,
		};
	}

	// S38: the build's identity is a fact to record, never a gate to pass. A build
	// that answers /health without declaring `build.commit` — every release before
	// that field existed — was installed and then thrown away for not describing
	// itself, which is the update refusing to keep a binary that works.
	const commit = await deps.readRunningCommit();
	const recorded = commit ?? "unknown";
	deps.writeRecord({ tag, commit: recorded });
	/** @type {WarpTraffic} */
	let traffic = "unknown";
	if (deps.probeTraffic) {
		try {
			traffic = await deps.probeTraffic();
		} catch {
			traffic = "no-traffic";
		}
	}
	return { status: "updated", tag, commit: recorded, traffic, identityUnreadable: !commit };
}

/** T9c: is there anything to install? A release publishes its tag and its
 *  assets, never the commit it was built from, and the binary's own `-version`
 *  prints the version constant from the source (v0.2.3 today), not the tag. So
 *  "already up to date" cannot be inferred from the download; it is read from
 *  the record this extension writes after a successful install. `unknown` is its
 *  own answer: no latest tag read means no claim either way.
 *  @returns {"up-to-date" | "update" | "unknown"} */
export function warpUpdateDecision({ latestTag, installedTag }) {
	const normalize = (tag) => (typeof tag === "string" ? tag.trim().replace(/^v/i, "").toLowerCase() : "");
	const latest = normalize(latestTag);
	if (!latest) return "unknown";
	const installed = normalize(installedTag);
	return installed === latest ? "up-to-date" : "update";
}

/** T9b: the two observations the notice needs, injected so the decision can be
 *  tested without a proxy or a spawn. A dependency that fails is "no answer",
 *  never an exception: this runs at an entry point and must not break it.
 *  @returns {Promise<string | null>} */
export async function warpBuildDrift(deps) {
	/** @type {string | null} */
	let running = null;
	try {
		running = await deps.fetchProxyBuild();
	} catch {
		running = null;
	}
	/** @type {string | null} */
	let installed = null;
	try {
		installed = deps.readInstalledBuild();
	} catch {
		installed = null;
	}
	return warpBuildNotice({ running, installed });
}

// ---------------------------------------------------------------------------
// Install record
// ---------------------------------------------------------------------------

/** T9c: what this extension last installed, kept beside the binary like the
 *  process record. A release publishes its tag and its assets, never the commit
 *  inside it, and the binary prints the source's version constant — so "is the
 *  release newer than what I installed?" is a fact only this file can answer.
 *  Nothing reads it yet: the update path that will is a separate change. */
export function warpInstallRecordPath() {
	return join(resolveWarpInstallDir(), "warp-install.json");
}

/** A tag that is not a non-empty string means no record, so the `tag` check is
 *  the whole shape rule; the other two fields degrade to empty values.
 *  @typedef {{ tag: string, commit: string, installed_at: number }} WarpInstallRecord */

/** @param {{ tag: string, commit: string }} record
 *  @param {string} [path] */
export function writeWarpInstallRecord({ tag, commit }, path = warpInstallRecordPath()) {
	const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(temp, `${JSON.stringify({ tag, commit, installed_at: Date.now() })}\n`, "utf-8");
		renameSync(temp, path);
	} catch {
		// A lost record costs one unnecessary install; a thrown error would cost
		// the update that just succeeded. Leave no half-written temp behind either.
		try {
			rmSync(temp, { force: true });
		} catch {
			// Nothing more to do: the record is lost and that is survivable.
		}
	}
}

/** @returns {WarpInstallRecord | undefined} */
export function readWarpInstallRecord(path = warpInstallRecordPath()) {
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
		if (typeof raw.tag !== "string" || !raw.tag.trim()) return undefined;
		return {
			tag: raw.tag,
			commit: typeof raw.commit === "string" ? raw.commit : "",
			installed_at: typeof raw.installed_at === "number" ? raw.installed_at : 0,
		};
	} catch {
		return undefined;
	}
}

/** T6: run a child process without blocking the event loop. The result and
 *  failure shapes match `execFileSync`: a clean exit resolves `{ code, stdout,
 *  stderr }` and anything else rejects with an Error that names the command.
 *  A timeout or AbortSignal kills with SIGTERM, waits a bounded grace period and
 *  escalates to SIGKILL, as the stop policy already does. No timer is left
 *  behind and the promise settles only after the child is done or the bounded
 *  waits are exhausted.
 *  @param {object} deps
 *  @param {(command: string, args: string[], options: object) => import("node:child_process").ChildProcess} deps.spawn
 *  @param {string} deps.command
 *  @param {string[]} [deps.args]
 *  @param {number} [deps.timeoutMs]
 *  @param {AbortSignal} [deps.signal]
 *  @param {boolean} [deps.ignoreStdio]
 *  @param {(pid: number, signal: string) => void} [deps.kill]
 *  @param {number} [deps.terminateGraceMs]
 *  @param {number} [deps.terminateKillWaitMs]
 *  @returns {Promise<{ code: number, signal: string | null, stdout: string, stderr: string }>} */
export async function runWarpChildProcess(deps) {
	const command = String(deps.command ?? "");
	const args = Array.isArray(deps.args) ? deps.args : [];
	const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : 0;
	const graceMs = Number.isFinite(deps.terminateGraceMs) && deps.terminateGraceMs >= 0 ? deps.terminateGraceMs : 500;
	const killWaitMs =
		Number.isFinite(deps.terminateKillWaitMs) && deps.terminateKillWaitMs >= 0 ? deps.terminateKillWaitMs : 500;
	if (deps.signal?.aborted) {
		const error = new Error(`${command} was aborted`);
		error.name = "AbortError";
		throw error;
	}
	const child = deps.spawn(command, args, {
		stdio: deps.ignoreStdio ? "ignore" : ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let stdout = "";
	let stderr = "";
	let closed = false;
	let exitCode = null;
	let exitSignal = null;
	let spawnError;
	let resolveClosed;
	const closedPromise = new Promise((resolve) => {
		resolveClosed = resolve;
	});
	const settle = () => {
		if (closed) return;
		closed = true;
		resolveClosed();
	};
	try {
		child.stdout?.setEncoding?.("utf8");
		child.stderr?.setEncoding?.("utf8");
		child.stdout?.on?.("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr?.on?.("data", (chunk) => {
			stderr += chunk;
		});
		child.once("close", (code, signal) => {
			exitCode = code;
			exitSignal = signal;
			settle();
		});
		child.once("error", (err) => {
			spawnError = err;
			settle();
		});
	} catch (err) {
		spawnError = err;
		settle();
	}

	/** @type {NodeJS.Timeout | undefined} */
	let timeoutTimer;
	const timeoutPromise = timeoutMs > 0
		? new Promise((resolve) => {
				timeoutTimer = setTimeout(resolve, timeoutMs);
			})
		: new Promise(() => {});
	let abortListener;
	const abortPromise = deps.signal
		? new Promise((resolve) => {
				if (deps.signal.aborted) {
					resolve();
					return;
				}
				abortListener = resolve;
				deps.signal.addEventListener("abort", abortListener, { once: true });
			})
		: new Promise(() => {});
	const cleanup = () => {
		if (timeoutTimer) clearTimeout(timeoutTimer);
		if (abortListener) deps.signal?.removeEventListener("abort", abortListener);
	};
	const killChild = (signal) => {
		try {
			if (deps.kill) deps.kill(child?.pid, signal);
			else child?.kill(signal);
		} catch {
			// already gone
		}
	};
	const waitClosed = (ms) => {
		if (closed) return Promise.resolve(true);
		return new Promise((resolve) => {
			let done = false;
			let timer;
			const finish = () => {
				if (done) return;
				done = true;
				if (timer) clearTimeout(timer);
				resolve(closed);
			};
			timer = setTimeout(finish, ms >= 0 ? ms : 0);
			closedPromise.then(finish);
		});
	};
	const terminate = async () => {
		if (closed) return;
		killChild("SIGTERM");
		if (await waitClosed(graceMs)) return;
		killChild("SIGKILL");
		await waitClosed(killWaitMs);
	};

	const outcome = await Promise.race([
		closedPromise.then(() => "closed"),
		timeoutPromise.then(() => "timeout"),
		abortPromise.then(() => "abort"),
	]);
	cleanup();

	if (outcome === "closed") {
		if (spawnError) throw spawnError;
		if (exitCode === 0) return { code: 0, signal: exitSignal, stdout, stderr };
		const detail = stderr.trim();
		const error = new Error(
			`Command failed: ${[command, ...args].join(" ")}${
				exitCode === null ? ` (signal ${exitSignal})` : exitCode !== undefined ? ` (exit ${exitCode})` : ""
			}${detail ? `: ${detail}` : ""}`,
		);
		error.code = exitCode ?? undefined;
		error.signal = exitSignal ?? undefined;
		error.stdout = stdout;
		error.stderr = stderr;
		throw error;
	}
	await terminate();
	if (outcome === "abort") {
		const error = new Error(`${command} was aborted`);
		error.name = "AbortError";
		throw error;
	}
	throw new Error(`${command} timed out after ${timeoutMs} ms`);
}

/** Actual spawn wiring for the async runner; tests inject `runWarpChildProcess`
 *  directly so no real process is started. */
function runWarpChild(command, args, options = {}) {
	return runWarpChildProcess({
		spawn: (cmd, argv, opts) => spawn(cmd, argv, opts),
		command,
		args,
		timeoutMs: options.timeoutMs,
		signal: options.signal,
		ignoreStdio: options.ignoreStdio,
		terminateGraceMs: options.terminateGraceMs,
		terminateKillWaitMs: options.terminateKillWaitMs,
	});
}

// ---------------------------------------------------------------------------
// Stop policy (D11 + S31)
// ---------------------------------------------------------------------------

/** @typedef {object} StopWarpDeps
 *  @property {() => Promise<unknown>} probe The proxy's `/health` body, or
 *    undefined when nothing answers.
 *  @property {() => ({ pid: number, bin: string } | undefined)} recorded
 *  @property {(pid: number) => (string | undefined)} exeOf The executable behind
 *    a pid when the platform exposes it; undefined when it cannot be read, which
 *    is not the same as a mismatch.
 *  @property {(pid: number) => (string[] | string | undefined | Promise<string[] | string | undefined>)} [cmdlineOf] T5:
 *    the recorded pid's command line; undefined when it cannot be read, which is
 *    unknown, never a mismatch.
 *  @property {string} [configPath] T5: the only config path the proxy we own may
 *    name on its command line.
 *  @property {(pid: number, signal: "SIGTERM" | "SIGKILL") => void} kill
 *  @property {(ms: number) => Promise<void>} sleep
 *  @property {number} [attempts]
 *  @property {() => (WarpPortHolder | undefined)} [holder] S31: who holds the
 *    port, resolved from the port itself. Without it the D11 record policy is the
 *    whole policy, exactly as it was.
 *  @property {() => (number[] | undefined)} [ours] S31: every pid that executes
 *    the installed binary, wherever the record says it was spawned from.
 *  @property {() => (boolean | Promise<boolean>)} [portHeld] S31(b): is the port
 *    still held? The last word on whether anything may be started in its place.
 *  @property {(reason: string) => void} [refuse] S31: where a refusal says what
 *    it left alone and which pid would not die. A stop that cannot report is
 *    quieter than the rule allows, so every caller that swaps a binary passes one.
 */

/** S31: the listener on the proxy's port, and whether it is ours. `exe` is kept
 *  even when it is not ours, because the refusal has to name what it left
 *  alone.
 *  @typedef {{ pid: number, exe?: string, ours: boolean }} WarpPortHolder */

/** Split a command line into argv tokens, honouring single and double quotes. */
function splitCommandLine(text) {
	const argv = [];
	let current = "";
	let quote = null;
	let has = false;
	for (const ch of String(text ?? "")) {
		if (quote) {
			if (ch === quote) quote = null;
			else current += ch;
			has = true;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			has = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (has) {
				argv.push(current);
				current = "";
				has = false;
			}
			continue;
		}
		current += ch;
		has = true;
	}
	if (has) argv.push(current);
	return argv;
}

/** T5: does this command line name the proxy binary and config path we own? An
 *  unreadable command line is unknown (`undefined`), never a mismatch.
 *  @param {string[] | string | undefined | null} commandLine
 *  @param {{ bin?: string, configPath?: string }} [expected]
 *  @returns {boolean | undefined} */
export function warpCommandLineMatches(commandLine, expected = {}) {
	if (commandLine === undefined || commandLine === null) return undefined;
	const argv = Array.isArray(commandLine)
		? commandLine.map((part) => String(part))
		: splitCommandLine(commandLine);
	if (argv.length === 0) return false;
	if (expected.bin && !isInstalledWarpBinary(argv[0], expected.bin)) return false;
	if (expected.configPath) {
		let seenConfig = false;
		for (let i = 1; i < argv.length; i++) {
			const arg = argv[i];
			if (arg === "-config" || arg === "--config" || arg.startsWith("-config=") || arg.startsWith("--config=")) {
				seenConfig = true;
				const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[i + 1];
				if (!value || !isInstalledWarpBinary(value, expected.configPath)) return false;
			}
		}
		if (!seenConfig) return false;
	}
	return true;
}

/** T5: read a pid's command line without blocking the event loop. Only Linux's
 *  `/proc` and Windows via the async runner are read; elsewhere it is unknown. */
async function warpCommandLineOf(pid) {
	if (process.platform === "linux") {
		try {
			return readFileSync(`/proc/${pid}/cmdline`, "utf-8")
				.split("\0")
				.filter((part) => part.length > 0);
		} catch {
			return undefined;
		}
	}
	if (process.platform === "win32") {
		try {
			const result = await runWarpChild(
				"powershell",
				[
					"-NoProfile",
					"-Command",
					`(Get-CimInstance Win32_Process -Filter \"ProcessId = ${Number(pid)}\" -ErrorAction SilentlyContinue).CommandLine`,
				],
				{ timeoutMs: 4000 },
			);
			const text = result.stdout.trim();
			return text ? splitCommandLine(text) : undefined;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** D11 + S31: stop the proxy, and refuse to guess.
 *
 *  The record is a hint, never the identity. Two facts outrank it: the process
 *  holding the port, and every process executing the installed binary. Both are
 *  path-scoped, so a same-named binary elsewhere is never touched.
 *
 *  S31 states the three conditions this enforces. (a) A process of ours that
 *  survives the eviction stops the swap before a single rename, and the refusal
 *  names the pid that would not die. (b) The port has to be observed free, so
 *  `portHeld` is asked before the answer is "stopped": the caller must never
 *  start onto a held port, which is exactly how a dead pid became the record.
 *  (c) Both waits are a fixed number of attempts, and exhausting one is a
 *  refusal that names what is still there — never a quiet proceed.
 *
 *  When the port cannot be identified the D11 record policy is unchanged, and
 *  that is deliberate: "cannot know" is not a licence to kill by name. That
 *  policy keeps its five answers, including a process that survives SIGKILL
 *  being reported as `unverified` instead of assumed dead.
 *  @returns {Promise<"stopped" | "nothing-to-stop" | "unknown-pid" | "refused" | "unverified">} */
export async function stopWarpProxy(deps) {
	const attempts = deps.attempts ?? 20;
	const report = (reason) => {
		try {
			deps.refuse?.(reason);
		} catch {
			// Reporting is the last step of a failure; it cannot become the failure.
		}
	};
	const alive = async () => {
		try {
			return Boolean(await deps.probe());
		} catch {
			return false;
		}
	};
	/** The port when the platform lets us ask, `/health` otherwise: a stop may
	 *  only claim "gone" about something it actually observed. A check that throws
	 *  observed nothing, so it counts as still held. */
	const held = async () => {
		if (!deps.portHeld) return alive();
		try {
			return Boolean(await deps.portHeld());
		} catch {
			return true;
		}
	};
	/** SIGTERM, bounded wait, SIGKILL, bounded wait. Bounded on purpose: a wait
	 *  that can be extended is a hang with a nicer name. */
	const evict = async (pids) => {
		for (const signal of ["SIGTERM", "SIGKILL"]) {
			for (const pid of pids) {
				try {
					deps.kill(pid, signal);
				} catch {
					// already gone, or not ours to signal: the port decides below
				}
			}
			for (let i = 0; i < attempts; i++) {
				if (!(await held())) return true;
				await deps.sleep(150);
			}
		}
		return false;
	};

	/** @type {WarpPortHolder | undefined} */
	let holder;
	try {
		holder = deps.holder?.();
	} catch {
		holder = undefined;
	}

	// S31(a): a listener that is not our binary is the one thing this must not
	// kill, and nothing may be renamed while it holds the port.
	if (holder && !holder.ours) {
		report(
			`no se pudo detener el proxy: el puerto lo ocupa el pid ${holder.pid}${
				holder.exe ? ` (${holder.exe})` : ""
			}, que no es el binario instalado`,
		);
		return "refused";
	}

	if (holder) {
		const targets = [holder.pid];
		let others;
		try {
			others = await deps.ours?.();
		} catch {
			others = undefined;
		}
		for (const pid of others ?? []) {
			if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) continue;
			if (targets.includes(pid)) continue;
			let otherExe;
			try {
				otherExe = deps.exeOf(pid);
			} catch {
				otherExe = undefined;
			}
			// Path-scoped: only a process executing the same binary is ours.
			if (!isInstalledWarpBinary(otherExe, holder.exe)) continue;
			targets.push(pid);
		}
		if (await evict(targets)) return "stopped";
		report(
			`no se pudo detener el proxy: el pid ${targets.join(", ")}${
				holder.exe ? ` (${holder.exe})` : ""
			} sigue ocupando el puerto después de SIGKILL`,
		);
		return "refused";
	}

	if (!(await alive())) return "nothing-to-stop";
	const record = deps.recorded();
	if (!record) return "unknown-pid";
	let exe;
	try {
		exe = deps.exeOf(record.pid);
	} catch {
		exe = undefined;
	}
	if (exe && record.bin && !isInstalledWarpBinary(exe, record.bin)) return "refused";
	let commandLine;
	try {
		commandLine = await deps.cmdlineOf?.(record.pid);
	} catch {
		commandLine = undefined;
	}
	const expectedBin = record.bin || warpInstallPath();
	const expectedConfig = deps.configPath ?? warpConfigPath();
	if (warpCommandLineMatches(commandLine, { bin: expectedBin, configPath: expectedConfig }) === false) {
		return "refused";
	}

	for (const signal of ["SIGTERM", "SIGKILL"]) {
		try {
			deps.kill(record.pid, signal);
		} catch {
			// already gone, or not ours to signal: the probe decides below
		}
		for (let i = 0; i < attempts; i++) {
			if (!(await alive())) {
				// S31(b): a silent /health is not a free port. Only an observed free
				// port lets the caller start a new binary here.
				if (!deps.portHeld) return "stopped";
				if (!(await held())) return "stopped";
				report(
					`no se pudo detener el proxy: el pid ${record.pid} dejó de responder pero el puerto sigue ocupado`,
				);
				return "refused";
			}
			await deps.sleep(150);
		}
	}
	return "unverified";
}

/** S31: every process executing the installed binary. Linux scans the kernel's
 *  own `/proc/<pid>/exe` links; Windows asks PowerShell for each process's image
 *  path. A lookup that cannot run answers undefined, and then the caller falls
 *  back to the record instead of killing by name.
 *  @returns {Promise<number[] | undefined>} */
async function warpProcessesUnderInstall(installed) {
	if (process.platform === "linux") {
		let entries;
		try {
			entries = readdirSync("/proc");
		} catch {
			return undefined;
		}
		const pids = [];
		for (const entry of entries) {
			if (!/^\d+$/.test(entry)) continue;
			const pid = Number.parseInt(entry, 10);
			if (isInstalledWarpBinary(exeBehindPid(pid), installed)) pids.push(pid);
		}
		return pids;
	}
	if (process.platform === "win32") {
		try {
			const result = await runWarpChild(
				"powershell",
				[
					"-NoProfile",
					"-Command",
					'Get-Process -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)\t$($_.Path)" }',
				],
				{ timeoutMs: 5000 },
			);
			const out = result.stdout;
			const pids = [];
			for (const line of out.split(/\r?\n/)) {
				const [rawPid, rawPath] = line.split("\t");
				if (!rawPid || !rawPath) continue;
				const pid = Number.parseInt(rawPid.trim(), 10);
				if (Number.isInteger(pid) && isInstalledWarpBinary(rawPath.trim(), installed)) pids.push(pid);
			}
			return pids;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** The host and port a health URL names, when it names one.
 *  @returns {{ host: string, port: number } | undefined} */
export function warpAddressOf(healthUrl) {
	try {
		const url = new URL(healthUrl);
		const port = Number.parseInt(url.port, 10);
		if (Number.isInteger(port) && port > 0) return { host: url.hostname, port };
		return { host: url.hostname, port: url.protocol === "https:" ? 443 : 80 };
	} catch {
		return undefined;
	}
}

/** @typedef {"stopped" | "nothing-to-stop" | "unknown-pid" | "refused" | "unverified"} WarpStopResult */

/** D11 + S31: the only place the proxy is stopped is the menu switching WARP off
 *  (and an update, which stops it to replace the binary). Closing the relay
 *  leaves it running on purpose: stopping it costs two enrollments, new
 *  addresses and the matching of every parked entry.
 *
 *  `refuse` receives the sentence a refusal produced, so the swap that asked for
 *  the stop can show the pid and the executable it left alone (S31, S33).
 *  @param {string} healthUrl
 *  @param {(reason: string) => void} [refuse]
 *  @returns {Promise<WarpStopResult>} */
export async function stopWarpFromMenu(healthUrl, refuse) {
	const installed = warpInstallPath();
	const where = warpAddressOf(healthUrl);
	return stopWarpProxy({
		probe: async () => {
			try {
				const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
				return res.ok ? await res.json() : undefined;
			} catch {
				return undefined;
			}
		},
		recorded: () => readWarpProcess(),
		exeOf: exeBehindPid,
		cmdlineOf: warpCommandLineOf,
		configPath: warpConfigPath(),
		kill: (pid, signal) => process.kill(pid, signal),
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		// S31: the port decides who is evicted and the executable decides whether
		// it is ours. The record cannot pre-empt either: it once named a corpse.
		holder: () =>
			where ? resolveWarpPortHolder({ port: where.port, installed, pids: warpPidsOnPort, exeOf: exeBehindPid }) : undefined,
		ours: () => warpProcessesUnderInstall(installed),
		portHeld: where ? () => observePortHeld(where.host, where.port) : undefined,
		refuse,
	});
}

/** D11: a swap replaces the binary underneath the proxy, so it may go ahead only
 *  when the old process is provably gone. "nothing-to-stop" is fine — there is
 *  nothing to replace underneath. The refusals are not: an unstopped proxy still
 *  serving an old binary is exactly the wrong kill this policy forbids.
 *
 *  S31: the answer is only as good as what the stop observed, so the stop itself
 *  asks the port whether it came free and refuses when it did not. The sentence a
 *  refusal produced is handed to the caller that passed a `refuse` sink, which is
 *  how the pid that would not die reaches the message (S33).
 *  @returns {Promise<boolean>} */
export async function warpStopForSwap(healthUrl, stop = stopWarpFromMenu) {
	try {
		const result = await stop(healthUrl);
		return result === "stopped" || result === "nothing-to-stop";
	} catch {
		// A stop that proved nothing, so it is not permission to replace.
		return false;
	}
}

// ---------------------------------------------------------------------------
// Start and verify (D11 / S30c)
// ---------------------------------------------------------------------------

/** How long the poll waits between probes. Together with the attempt count this
 *  is the whole deadline: no probe can extend it. */
export const WARP_RESTART_POLL_MS = 250;

/** The whole startup deadline: 80 × 250 ms = 20 s.
 *
 *  It used to be 20 probes, five seconds, and five seconds is shorter than the
 *  truth: a measured MASQUE start reached `WARP masque tunnel up` eleven seconds
 *  after launch, with the exit pool still cooling. Every update therefore
 *  "failed" against a build that was merely slow, and the rollback that followed
 *  could not even restore a binary it had never replaced. A deadline that is too
 *  short does not make startup faster; it only makes a working binary look
 *  broken. */
export const WARP_START_ATTEMPTS = 80;

/** @typedef {object} StartAndVerifyDeps
 *  @property {() => Promise<unknown>} start
 *  @property {() => Promise<unknown>} probe The proxy's `/health` body, or
 *    undefined when nothing answers.
 *  @property {(ms: number) => Promise<void>} sleep
 *  @property {number} [attempts] */

/** D11 / S30c: relaunch the proxy, then wait for the new binary to prove itself
 *  with `warpReadyFact`. The wait is a fixed number of probes, never an open
 *  loop, so an old build that keeps serving fails the swap instead of hanging
 *  the update. Never throws: the caller has to be able to report the failure.
 *  @returns {Promise<boolean>} */
export async function warpStartAndVerify(deps) {
	try {
		await deps.start();
	} catch {
		// Nothing was launched, so there is nothing that could turn ready.
		return false;
	}
	const attempts = deps.attempts ?? WARP_START_ATTEMPTS;
	for (let i = 0; i < attempts; i++) {
		try {
			if (warpReadyFact(await deps.probe())) return true;
		} catch {
			// A probe that fails is a proxy that is not ready yet, nothing more.
		}
		if (i < attempts - 1) {
			try {
				await deps.sleep(WARP_RESTART_POLL_MS);
			} catch {
				// A failed wait still leaves the remaining attempts to spend.
			}
		}
	}
	return false;
}

/** D11 / S30c: the new binary is in place only if the answering proxy proves it:
 *  an identity, the exit capability, and at least one exit with an address. A
 *  restart that leaves the old build serving fails here, which is the whole
 *  point of checking.
 *  @returns {boolean} */
export function warpReadyFact(body) {
	const b = body;
	if (!b || typeof b !== "object") return false;
	const commit = b.build && typeof b.build.commit === "string" ? b.build.commit.trim() : "";
	if (!commit || commit === "unknown") return false;
	if (!b.capabilities || b.capabilities.exits !== true) return false;
	const exits = Array.isArray(b.exits) ? b.exits : [];
	// S42: the proxy declares its pool as text — "warp-<id> (in_use, served=2,
	// streams=2)" — not as objects with an `ip`. Requiring an object made this
	// function return false against every real `/health`, so no update could ever
	// pass its own readiness check, whatever the binary did. Both shapes are read:
	// what matters is that the pool reports at least one exit.
	return exits.some((exit) => {
		if (typeof exit === "string") return exit.trim().length > 0;
		if (!exit || typeof exit !== "object") return false;
		// An id alone is not an address, so an object still has to name one.
		return Boolean(exit.ip ?? exit.address);
	});
}

// ---------------------------------------------------------------------------
// Traffic proof (S30f, S34, S41)
// ---------------------------------------------------------------------------

/** Where the traffic probe asks.
 *
 *  Plain HTTP on purpose: an HTTPS target needs a CONNECT tunnel, and `node:http`
 *  answers the absolute-form request a proxy accepts without any dependency. The
 *  body is public — Cloudflare publishes `warp=on` in it — so nothing secret is
 *  exposed by asking over an unencrypted hop that ends inside the tunnel anyway.
 */
export const WARP_TRAFFIC_URL = "http://www.cloudflare.com/cdn-cgi/trace";

/** What a real request through the proxy proved. `unknown` means nobody asked.
 *  @typedef {"traffics" | "not-tunnelling" | "no-traffic" | "unknown"} WarpTraffic */

/** Cloudflare's trace is one `key=value` per line. Only the tunnel bit matters
 *  here: which address it used belongs to the quota workflow, not to this.
 *  @returns {{ traffic: boolean, tunnel: boolean }} */
export function parseTraceFact(body) {
	const text = typeof body === "string" ? body : "";
	const lines = text.split("\n").map((line) => line.trim());
	return {
		traffic: text.length > 0,
		tunnel: lines.includes("warp=on"),
	};
}

/** T1: Cloudflare's trace keeping the egress address. The route guard compares
 *  the address the tunnel leaves through with the one the host leaves through
 *  directly: a nested system WARP/VPN makes both the same, so our `warp=on`
 *  trace is healthy while the direct traffic still burns the shared quota.
 *  @returns {{ traffic: boolean, tunnel: boolean, ip: string | undefined }} */
export function parseTraceEgress(body) {
	const text = typeof body === "string" ? body : "";
	const lines = text.split("\n").map((line) => line.trim());
	const ipLine = lines.find((line) => line.startsWith("ip="));
	const ip = ipLine ? ipLine.slice("ip=".length).trim() : "";
	return {
		traffic: text.length > 0,
		tunnel: lines.includes("warp=on"),
		ip: ip || undefined,
	};
}

/** T1: true only when both traces answered with the same egress IP. Unknown on
 *  either side (no trace, no `ip=` line) is never a mismatch. */
export function warpRouteMismatch({ tunnel, direct }) {
	const left = parseTraceEgress(tunnel);
	const right = parseTraceEgress(direct);
	if (!left.ip || !right.ip) return false;
	return left.ip === right.ip;
}

/** T1: ask both sides and compare. A throw or a non-200 is unknown, never a
 *  mismatch, and this never throws: the guard reports, it does not decide.
 *  @param {object} deps
 *  @param {() => Promise<{ status: number, body: string }>} deps.throughTunnel
 *  @param {() => Promise<{ status: number, body: string }>} deps.direct
 *  @returns {Promise<boolean>} */
export async function probeWarpRouteMismatch(deps) {
	const ask = async (call) => {
		try {
			const answer = await call();
			if (!answer || answer.status !== 200) return undefined;
			return answer.body;
		} catch {
			return undefined;
		}
	};
	const tunnel = await ask(deps.throughTunnel);
	const direct = await ask(deps.direct);
	return warpRouteMismatch({ tunnel, direct });
}

/** S30f: the downloaded binary must carry traffic, not merely declare exits.
 *
 *  The startup check reads a declaration; this reads a result. They answer
 *  different questions and must never be collapsed: a proxy with every exit in
 *  cooldown declares nothing and says so honestly, while a proxy that declares a
 *  ready pool and forwards nothing is lying about the only thing it does. Neither
 *  answer depends on the relay's egress mode, because this talks to the proxy.
 *
 *  Never throws: an unreachable proxy is "no-traffic", which the caller reports
 *  and never rolls back over.
 *  @param {object} deps
 *  @param {() => Promise<{ status: number, body: string }>} deps.request
 *  @param {number} [deps.intervalMs] S41: a proxy that just started answers 503
 *    until its pool is enrolled, which the laboratory measured at ~3 s and six
 *    answers in a row. A single request cannot tell "not serving" from "not ready
 *    yet", so the caller may allow a bounded wait. Default is one attempt: no
 *    waiting unless it was asked for.
 *  @param {number} [deps.budgetMs]
 *  @returns {Promise<WarpTraffic>} */
export async function probeWarpTraffic(deps) {
	const interval = deps.intervalMs ?? 0;
	const budget = deps.budgetMs ?? 0;
	const from = Date.now();
	for (;;) {
		let answer;
		try {
			answer = await deps.request();
		} catch {
			answer = undefined;
		}
		if (answer && answer.status === 200) {
			const fact = parseTraceFact(answer.body);
			if (fact.traffic) return fact.tunnel ? "traffics" : "not-tunnelling";
		}
		if (interval <= 0 || Date.now() - from + interval > budget) return "no-traffic";
		await new Promise((done) => setTimeout(done, interval));
	}
}

/** S34: the traffic answer read together with `/health`, because either one on
 *  its own blames the wrong thing. Exits declared plus a request that did not
 *  come back means the binary is not carrying traffic; no exits declared plus no
 *  answer means the pool is empty, so there was no tunnel to cross and the
 *  download is not to blame.
 *
 *  A report, never a verdict: this returns lines to show and nothing else. No
 *  caller may block, retry or roll back on it, and the install stands either way.
 *  `unknown` is "nobody asked", which is not a finding.
 *  @returns {string[]} */
export function warpTrafficReport({ health, traffic, routeMismatch }) {
	if (routeMismatch === true) {
		return [
			"  La ruta directa de este host comparte la IP de egreso con el túnel:",
			"  hay un WARP/VPN del sistema anidado delante, y el tráfico que sale",
			"  directo quema cuota compartida igual. Este informe no decide nada.",
		];
	}
	const body = health;
	const exits = Array.isArray(body?.exits) ? body.exits.length : 0;
	if (traffic === "not-tunnelling") {
		return [
			"  El proxy nuevo responde y lleva tráfico, pero ese tráfico no va por el túnel:",
			"  Cloudflare informa warp=off. El binario quedó instalado; conviene revisarlo.",
		];
	}
	if (traffic !== "no-traffic") return [];
	return exits > 0
		? [
				`  El proxy nuevo declara ${exits} salida${exits === 1 ? "" : "s"} y una petición a través suyo`,
				"  no volvió: el binario instalado es la parte que no está llevando tráfico.",
				"  La instalación queda, y este informe no decide nada.",
			]
		: [
				"  El proxy nuevo no declara ninguna salida, así que no hay túnel por donde cruzar:",
				"  el pool está vacío y el binario no tiene la culpa.",
				"  La instalación queda, y este informe no decide nada.",
			];
}

/** A loopback read that cannot leave through the tunnel (S40).
 *  The extension's global fetch can carry the egress dispatcher: a request to
 *  127.0.0.1:8789 is then dialled inside the tunnel, and an IPv6-only MASQUE
 *  tunnel has no loopback, so the read fails while the proxy serves fine.
 *  node:http with no agent always dials the address it was given.
 *  @returns {Promise<{ status: number, body: string }>} */
export function directLoopbackGet(url, timeoutMs = 1500) {
	return new Promise((done, fail) => {
		let target;
		try {
			target = new URL(url);
		} catch (error) {
			fail(error);
			return;
		}
		const req = httpRequest(
			{
				host: target.hostname.replace(/^\[|\]$/g, ""),
				port: target.port || 80,
				path: `${target.pathname}${target.search}`,
				method: "GET",
				headers: { accept: "application/json" },
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => (body += chunk));
				res.on("end", () => done({ status: res.statusCode ?? 0, body }));
			},
		);
		req.setTimeout(timeoutMs, () => req.destroy(new Error("timeout")));
		req.on("error", fail);
		req.end();
	});
}

/** One absolute-form GET sent to the proxy. No CONNECT, no TLS, no dependency:
 *  the proxy takes `GET http://host/path` and answers it through the tunnel.
 *  @returns {Promise<{ status: number, body: string }>} */
export function proxyHttpRequest(proxyUrl, target = WARP_TRAFFIC_URL, timeoutMs = 5000) {
	return new Promise((done, fail) => {
		let proxy;
		let destination;
		try {
			proxy = new URL(proxyUrl);
			destination = new URL(target);
		} catch (error) {
			fail(error);
			return;
		}
		const req = httpRequest({
			host: proxy.hostname,
			port: proxy.port || 80,
			path: destination.toString(),
			method: "GET",
			headers: { host: destination.host, accept: "text/plain" },
			timeout: timeoutMs,
		}, (res) => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				body += chunk;
			});
			res.on("end", () => done({ status: res.statusCode ?? 0, body }));
			res.on("error", fail);
		});
		req.on("timeout", () => {
			req.destroy(new Error(`the proxy did not answer in ${timeoutMs} ms`));
		});
		req.on("error", fail);
		req.end();
	});
}

// ---------------------------------------------------------------------------
// warp-minimal install (bun-upgrades S4, in-Pi with explicit consent)
// ---------------------------------------------------------------------------
//
// When a non-off mode needs WARP and no binary is known, the extension can
// download the latest warp-minimal release from github.com/Deury08/warp-minimal
// — but ONLY after ctx.ui.confirm answers yes, and with a checksum check from
// the release's own checksums.txt.

export const WARP_RELEASE_API = "https://api.github.com/repos/Deury08/warp-minimal/releases/latest";

/** @returns {string | undefined} */
function warpAssetKey() {
	const os =
		process.platform === "win32"
			? "windows"
			: process.platform === "darwin"
				? "darwin"
				: process.platform === "linux"
					? "linux"
					: undefined;
	if (!os) return undefined;
	const arch = process.arch === "arm64" ? "arm64" : "amd64";
	return `${os}_${arch}`;
}

/** Turn a failed release read into a sentence that names the cause and the wait.
 *
 *  Pure, because the interesting part is the text and the text is what was wrong:
 *  it said "GitHub did not answer" for a 403 that said exactly what was spent and
 *  when it comes back.
 *  @returns {string} */
export function releaseReadFailure(status, body, header) {
	const message = /"message"\s*:\s*"([^"]{0,200})"/.exec(String(body ?? ""))?.[1] ?? "";
	const parts = [`GitHub answered ${status}${message ? `: ${message}` : ""}`];
	const reset = header("x-ratelimit-reset");
	if (reset && /^\d+$/.test(reset)) {
		parts.push(`the limit comes back at ${new Date(Number(reset) * 1000).toISOString().slice(11, 16)} UTC`);
	}
	if (header("x-ratelimit-remaining") === "0") parts.push("requests remaining: 0");
	return parts.join("; ");
}

/** Why the last release read failed, in words an owner can act on.
 *
 *  "GitHub did not answer" is not a diagnosis: the measured failure was a 403
 *  saying the unauthenticated limit for this IP was spent, and the only useful
 *  part of that answer — which limit, and when it comes back — was being thrown
 *  away. It is kept here so the message can name the cause and the wait.
 *  @type {string | undefined} */
let lastReleaseReadFailure;

/** Latest platform asset from the release API.
 *  @returns {Promise<{ tag: string, url: string, name: string, size: number } | undefined>} */
export async function findWarpAsset() {
	lastReleaseReadFailure = undefined;
	try {
		const res = await fetch(WARP_RELEASE_API, {
			headers: { "user-agent": "pi-free-bridge" },
			signal: AbortSignal.timeout(10000),
		});
		if (!res.ok) {
			// The body carries the reason; the reset header carries the wait.
			let body = "";
			try {
				body = (await res.text()).slice(0, 300);
			} catch {
				body = "";
			}
			lastReleaseReadFailure = releaseReadFailure(res.status, body, (name) => res.headers.get(name));
			return undefined;
		}
		const release = await res.json();
		const key = warpAssetKey();
		if (!key) return undefined;
		const asset = (release.assets ?? []).find(
			(a) =>
				typeof a.name === "string" &&
				typeof a.browser_download_url === "string" &&
				a.name.includes(key) &&
				(a.name.endsWith(".zip") || a.name.endsWith(".tar.gz")),
		);
		if (!asset) return undefined;
		return {
			tag: typeof release.tag_name === "string" ? release.tag_name : "latest",
			url: asset.browser_download_url,
			name: asset.name,
			size: typeof asset.size === "number" ? asset.size : 0,
		};
	} catch {
		return undefined;
	}
}

/** Download + extract the release, verify its sha256 against checksums.txt,
 *  install the binary under the resolved install dir (`resolveWarpInstallDir()`)
 *  and return its path, or
 *  undefined with the failure logged. `status` reports each stage to the host's
 *  notifications (Pi: ctx.ui.notify). Extraction uses the system `tar`
 *  (bsdtar), which ships with Windows 10+, macOS and Linux and handles the
 *  zip archives too.
 *
 *  `stage` is for the update path, and it is not a convenience: a proxy that is
 *  already running executes the file at the canonical name, so writing the new
 *  bytes over it either fails (Windows will not replace a running image) or
 *  destroys the only known-good rollback source (elsewhere). Staging leaves the
 *  verified bytes under a third name beside `current` and `current.prev`, and
 *  the swap renames them into place after the proxy stopped. Same volume by
 *  construction, so the rename never has to copy.
 *  @returns {Promise<string | undefined>} */
export async function installWarpBinary(asset, status, options = {}) {
	const tmpDir = mkdtempSync(join(tmpdir(), "pfb-warp-"));
	try {
		const archivePath = join(tmpDir, asset.name);
		const label = `Downloading warp-minimal ${asset.tag}…`;
		status?.(label);
		const res = await fetch(asset.url, {
			headers: { "user-agent": "pi-free-bridge" },
			signal: AbortSignal.timeout(60000),
		});
		if (!res.ok) {
			console.error(`pi-free-bridge: warp-minimal download failed — HTTP ${res.status}`);
			return undefined;
		}
		// The bytes only reach `archivePath` once the whole body arrived, so a drop
		// in the middle leaves nothing behind for the checksum or tar step to read.
		writeFileSync(
			archivePath,
			await readDownloadBody({ body: res.body, label, total: contentLengthFrom(res.headers), report: status }),
		);

		const csUrl = asset.url.slice(0, asset.url.length - asset.name.length) + "checksums.txt";
		const csRes = await fetch(csUrl, {
			headers: { "user-agent": "pi-free-bridge" },
			signal: AbortSignal.timeout(15000),
		});
		if (!csRes.ok) {
			console.error(`pi-free-bridge: warp-minimal checksums.txt unreachable — HTTP ${csRes.status}`);
			return undefined;
		}
		status?.("Verifying the release sha256 checksum…");
		const checksums = await csRes.text();
		const expected = checksums
			.split(/\r?\n/)
			.find((line) => line.trimEnd().endsWith(asset.name))
			?.split(/\s+/)[0];
		const got = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
		if (!expected) {
			console.error("pi-free-bridge: no checksum listed for", asset.name);
			return undefined;
		}
		if (expected.toLowerCase() !== got) {
			console.error(`pi-free-bridge: warp-minimal checksum mismatch (expected ${expected}, got ${got})`);
			return undefined;
		}

		const warpDir = resolveWarpInstallDir();
		status?.(
			options.stage
				? `Staging the verified binary in ${warpDir}…`
				: `Installing to ${warpDir}…`,
		);
		mkdirSync(warpDir, { recursive: true });
		const { execFileSync } = await import("node:child_process");
		// bsdtar handles the zip archives; GNU tar in a Git-Bash PATH does not.
		// Windows 10+ ships bsdtar at System32; macOS/Linux default to it.
		const tarBin =
			process.platform === "win32"
				? join(process.env.WINDIR ?? "C:\\Windows", "System32", "tar.exe")
				: "tar";
		execFileSync(tarBin, ["-xf", archivePath, "-C", tmpDir], {
			stdio: "ignore",
			timeout: 30000,
		});
		const exeName = process.platform === "win32" ? "warp-minimal.exe" : "warp-minimal";
		// The archive may keep the binary at its root or inside a single folder.
		let extracted = join(tmpDir, exeName);
		if (!existsSync(extracted)) {
			for (const entry of readdirSync(tmpDir)) {
				const candidate = join(tmpDir, entry, exeName);
				if (existsSync(candidate)) {
					extracted = candidate;
					break;
				}
			}
		}
		if (!extracted || !existsSync(extracted)) {
			console.error(`pi-free-bridge: did not find ${exeName} inside ${asset.name}`);
			return undefined;
		}
		const target = options.stage ? `${join(warpDir, exeName)}.tmp` : join(warpDir, exeName);
		if (options.stage) rmSync(target, { force: true });
		copyFileSync(extracted, target);
		if (process.platform !== "win32") chmodSync(target, 0o755);
		// The config names the binary that runs; a staged file is not it yet.
		if (!options.stage) writeBridgeConfig({ warpBin: target });
		return target;
	} catch (err) {
		const message = `warp-minimal install failed: ${err.message}`;
		console.error(`pi-free-bridge: ${message}`);
		status?.(message);
		return undefined;
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}
