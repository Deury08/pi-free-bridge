// Host-neutral state pointer (multi-host-bridge S10, S11).
//
// Plain JavaScript on purpose: only Node builtins, nothing from Pi and nothing
// from a core sibling that would drag a lifecycle into it, so every host adapter
// (Pi today, opencode next) can import it. This module owns exactly one thing:
// the file that says *where* the bridge keeps its state. It moves no installed
// file and repoints no path — that is T2b.
//
// The risk S10 removes: two extensions disagreeing, in the same instant, about
// which layout the machine uses. Heuristics per process cannot avoid it, so the
// answer is written down once and read by everybody:
//
//   ~/.free-bridge/config.json   ← always here, never moves (S10.1)
//   { "version": 1, "stateDir": "…", …config }   (S11.8, S11.9)
//
// Reading needs no lock: the writer stages a sibling file and renames it, so a
// reader sees the old file or the new one, never a half-written one (S10.3).
// Writing always takes the explicit `O_EXCL` lock below (S10.3, S11.1, S11.2).
//
// The pointer is also the config (S11.9): `version`, `stateDir`, `relayBin`, the
// wire mode and the WARP mode are fields of this one file. Two config files are
// two truths, which is why the legacy `~/.pi/agent/pi-free-bridge.json` is read
// only inside the bootstrap deduction and is never written here.
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// The one location, and the one it supersedes
// ---------------------------------------------------------------------------

/** The pointer format version (S11.8). Without it the format cannot evolve. */
export const POINTER_VERSION = 1;

/** A container has no `$HOME` worth persisting: the image's home is thrown away
 *  with the container, while the volume is what survives. When the operator pins
 *  the directory, it *is* the installation root — pointer, canonical layout and
 *  legacy layout all resolve inside it, so there is exactly one state layout.
 *  Measured without this: the packaged container wrote its ledger and WARP
 *  directory into the volume while the relay read its configuration from
 *  `/root/.pi/agent`, and the WARP mode was resolved against that empty file —
 *  a healthy WARP with two exits reported as `warpMode: "off"`. Unset, nothing
 *  changes for Pi. */
const PINNED_STATE_DIR = process.env.FREE_BRIDGE_STATE_DIR?.trim() || undefined;

/** S10: whose home the layout is built on.
 *
 *  `os.homedir()` is not the same answer everywhere: Bun 1.4.4 ignores an
 *  explicitly set HOME and returns the real one. A program should not overrule a
 *  home that was named on purpose — that is how a test's isolation becomes
 *  illusory and a scratch run lands in the real `~/.free-bridge`. An explicit HOME
 *  wins; on Windows the profile variable is the home; only then the platform. */
export function resolveHome(env = process.env, fallback = homedir) {
	const home = String(env?.HOME ?? "").trim();
	if (home) return home;
	const profile = String(env?.USERPROFILE ?? "").trim();
	if (profile) return profile;
	return fallback();
}

/** The home every module-level path below is built on. */
const HOME = resolveHome();

/** S6: the shared state directory of a new installation. The pointer file lives
 *  here even when `stateDir` names the old layout — configuration is not state. */
export const POINTER_DIR = PINNED_STATE_DIR ?? join(HOME, ".free-bridge");

/** S10.1: the pointer, always here, never moved. */
export const POINTER_PATH = join(POINTER_DIR, "config.json");

/** S11.1: the explicit lock that every write takes. A sibling of the pointer, so
 *  it is on the same filesystem and cannot be split by a cross-device rename. */
export const POINTER_LOCK_PATH = join(POINTER_DIR, "config.json.lock");

/** The canonical layout a new installation resolves to. */
export const CANONICAL_STATE_DIR = POINTER_DIR;

/** The layout Pi wrote before S6: state (bin/, run/, the ledger) lives here. It is
 *  the *directory* that decides where the state is (S10.8 step 1, L12). A pinned
 *  root has no legacy layout to find, so it is canonical. */
export const LEGACY_STATE_DIR = PINNED_STATE_DIR ?? join(HOME, ".pi", "agent", "pi-free-bridge");

/** The old config file. The bootstrap reads it and never writes it (S11.9). */
export const LEGACY_CONFIG_PATH =
	PINNED_STATE_DIR !== undefined
		? join(PINNED_STATE_DIR, "config.json")
		: join(HOME, ".pi", "agent", "pi-free-bridge.json");

/** S11.5: on Windows a rename fails while the destination is open — an antivirus
 *  opens files without asking — so one attempt is not enough. */
const RENAME_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 40;

/** How long the lock is retried before the caller is told it is busy. Waiting
 *  forever would be the "orphan lock blocks everything" failure (S11.1). */
const LOCK_TIMEOUT_MS = 5000;
const LOCK_RETRY_DELAY_MS = 25;

/** `O_EXCL` creates the file and the PID is written immediately after. A reader
 *  that arrives inside that window sees an empty lock: it must wait, not steal a
 *  lock whose owner is alive. Any older unwritten lock is dead by definition. */
const LOCK_UNWRITTEN_GRACE_MS = 5000;

const defaultSleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Whether a pid still exists. Local on purpose: `core/relay.mjs` has the same
 *  probe, but importing it here would pull the whole relay lifecycle — and its
 *  import-time config read — into the module every adapter loads first, and the
 *  config accessor is going to sit on top of this pointer. */
function pidIsAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Windows editors write a UTF-8 BOM; `JSON.parse` rejects it. */
function stripBom(text) {
	return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

// ---------------------------------------------------------------------------
// Canonicalization (S11.10)
// ---------------------------------------------------------------------------

/** Resolve symlinks in the deepest existing ancestor and keep the rest as
 *  written, so a directory that does not exist yet still canonicalizes. */
function realpathDeep(absolutePath) {
	let cursor = absolutePath;
	const remainder = [];
	for (;;) {
		try {
			const real = realpathSync(cursor);
			return remainder.length > 0 ? join(real, ...remainder) : real;
		} catch {
			const parent = dirname(cursor);
			// No existing ancestor at all: the input is the best answer there is.
			if (parent === cursor) return absolutePath;
			remainder.unshift(basename(cursor));
			cursor = parent;
		}
	}
}

/** S11.10: `~` expanded, absolute, symlinks resolved.
 *
 *  A relative `stateDir` is resolved against the home directory, never against
 *  the process working directory: two hosts with different working directories
 *  must not disagree about the same pointer, which is the whole point of S10. */
export function canonicalStateDir(value) {
	const text = String(value ?? "").trim();
	if (!text) return "";
	const home = HOME;
	let expanded = text;
	if (expanded === "~") expanded = home;
	else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) expanded = join(home, expanded.slice(2));
	const absolute = isAbsolute(expanded) ? expanded : resolve(home, expanded);
	return realpathDeep(absolute);
}

/** S10.2: `stateDir` and `relayBin` are different fields and never overwrite each
 *  other, so "is this the canonical layout?" is a question about the directory. */
export function samePath(left, right) {
	const a = canonicalStateDir(left);
	const b = canonicalStateDir(right);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** @param {string} stateDir
 *  @param {string} [canonicalDir] the layout a new installation uses: the module
 *    constant unless a caller injected its own (a container image, a test).
 *  @returns {"legacy" | "canonical"} */
export function stateMode(stateDir, canonicalDir = CANONICAL_STATE_DIR) {
	return samePath(stateDir, canonicalDir) ? "canonical" : "legacy";
}

// ---------------------------------------------------------------------------
// Reading (S10.3: no lock)
// ---------------------------------------------------------------------------

/**
 * Read the pointer. Never throws and never writes: a missing pointer is
 * `absent`, and anything the bootstrap cannot obey is `unparseable`, which S10.11
 * defines as absent.
 * @param {{ path?: string }} [options]
 * @returns {{ status: "ok", path: string, pointer: Record<string, unknown>, stateDir: string }
 *   | { status: "absent", path: string }
 *   | { status: "unparseable", path: string, reason: string }}
 */
export function readPointer(options = {}) {
	const path = options.path ?? POINTER_PATH;
	let raw;
	try {
		raw = readFileSync(path, "utf-8");
	} catch (err) {
		const code = err?.code;
		if (code === "ENOENT") return { status: "absent", path };
		return { status: "unparseable", path, reason: `unreadable (${code ?? "error"})` };
	}
	let parsed;
	try {
		parsed = JSON.parse(stripBom(raw));
	} catch {
		return { status: "unparseable", path, reason: "not JSON" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { status: "unparseable", path, reason: "not an object" };
	}
	// A pointer without `stateDir` has nothing to obey, so it is not a pointer.
	if (typeof parsed.stateDir !== "string" || parsed.stateDir.trim() === "") {
		return { status: "unparseable", path, reason: "no stateDir" };
	}
	const stateDir = canonicalStateDir(parsed.stateDir);
	if (!stateDir) return { status: "unparseable", path, reason: "stateDir is empty after canonicalization" };
	return { status: "ok", path, pointer: parsed, stateDir };
}

/** The old config file, read once by the bootstrap deduction and re-read at
 *  migration time (L19 obligation 2). A file that is present but unreadable is
 *  not an error: S10.8 step 2 says a config that declares no path changes nothing. */
export function readLegacyConfig(path) {
	let raw;
	try {
		raw = readFileSync(path, "utf-8");
	} catch {
		return { present: false, config: {} };
	}
	try {
		const parsed = JSON.parse(stripBom(raw));
		const usable = parsed && typeof parsed === "object" && !Array.isArray(parsed);
		return { present: true, config: usable ? parsed : {} };
	} catch {
		return { present: true, config: {} };
	}
}

// ---------------------------------------------------------------------------
// Where the live config is (S7 compatibility read, S15 rule 5)
// ---------------------------------------------------------------------------

/**
 * The layout the bridge is using *right now*, read-only, as a function of the
 * pointer and of nothing else.
 *
 * One question, one answer: which `stateDir` is live, and therefore which config
 * file the extension writes and the running relay reads. Both come from here so
 * they can never disagree — that equivalence is what keeps S15 rule 5 true with a
 * single file instead of a dual write.
 *
 * An absent, unreadable or unparseable pointer is not an error: it falls back to
 * the legacy layout, which is the one the extension used before the pointer
 * existed. A broken pointer must never make the extension unusable, and it must
 * never point it at a directory nobody prepared (S10 rule 9).
 *
 * @param {{ path?: string, legacyStateDir?: string, legacyConfigPath?: string,
 *   read?: typeof readPointer }} [options]
 * @returns {{ source: "legacy" | "canonical" | "fallback",
 *   pointerStatus: "ok" | "absent" | "unparseable", stateDir: string,
 *   configPath: string, reason?: string }}
 */
export function resolveStateLayout(options = {}) {
	const legacyStateDir = canonicalStateDir(options.legacyStateDir ?? LEGACY_STATE_DIR);
	const legacyConfigPath = options.legacyConfigPath ?? LEGACY_CONFIG_PATH;
	const fallback = (pointerStatus, reason) => ({
		source: "fallback",
		pointerStatus,
		stateDir: legacyStateDir,
		configPath: legacyConfigPath,
		...(reason ? { reason } : {}),
	});

	let pointer;
	try {
		pointer = (options.read ?? readPointer)({ path: options.path ?? POINTER_PATH });
	} catch (err) {
		// An injected reader may fail, and a real one may be defeated by a path that
		// cannot be read. Both land on the same answer, never on an exception.
		return fallback("unparseable", err?.message ?? String(err));
	}
	if (pointer?.status !== "ok") return fallback(pointer?.status ?? "unparseable", pointer?.reason);

	// S7: while the pointer names the old layout, the old JSON is the live config.
	// Any other directory keeps its config inside its own state; the legacy JSON
	// belongs to the legacy layout alone (S15 rule 5 — no dual write).
	if (samePath(pointer.stateDir, legacyStateDir)) {
		return {
			source: "legacy",
			pointerStatus: "ok",
			stateDir: pointer.stateDir,
			configPath: legacyConfigPath,
			...(typeof pointer.pointer?.relayScript === "string" && pointer.pointer.relayScript ? { relayScript: pointer.pointer.relayScript } : {}),
		};
	}
	return {
		source: "canonical",
		pointerStatus: "ok",
		stateDir: pointer.stateDir,
		configPath: join(pointer.stateDir, "config.json"),
		...(typeof pointer.pointer?.relayScript === "string" && pointer.pointer.relayScript ? { relayScript: pointer.pointer.relayScript } : {}),
	};
}

/**
 * S7/S15 rule 5: the live config file. A function, not a constant, because the
 * pointer decides where it is and may be written between two calls.
 * @param {Parameters<typeof resolveStateLayout>[0]} [options]
 * @returns {string}
 */
export function resolveBridgeConfigPath(options = {}) {
	return resolveStateLayout(options).configPath;
}

// ---------------------------------------------------------------------------
// Writing (S10.3: always under the lock; S10.5: atomic rename)
// ---------------------------------------------------------------------------

/** Stage a sibling and rename it into place, retrying a locked destination
 *  (S11.5). A failure removes the staged file, so an abort leaves nothing that
 *  the next run could mistake for state (S10 rule: aborting is always safe). */
async function writeAtomic(target, text, io) {
	const stagedPath = `${target}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(stagedPath, text, "utf-8");
	} catch (err) {
		rmSync(stagedPath, { force: true });
		return { ok: false, reason: `could not stage the pointer — ${err?.message ?? err}` };
	}
	let lastError;
	for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
		try {
			await io.rename(stagedPath, target);
			return { ok: true };
		} catch (err) {
			lastError = err;
			if (attempt + 1 < RENAME_ATTEMPTS) await io.sleep(RENAME_BACKOFF_MS * (attempt + 1));
		}
	}
	rmSync(stagedPath, { force: true });
	return { ok: false, reason: `could not move the pointer into place — ${lastError?.message ?? lastError}` };
}

/** The bytes of one pointer: one file, one truth, stable formatting. */
function pointerBytes(pointer) {
	return `${JSON.stringify(pointer, null, 2)}\n`;
}

/** S10.2 / S11.9: the pointer carries its own fields last, so a stray `stateDir`
 *  or `version` inside the config half can never shadow the real ones. */
function makePointer(stateDir, config) {
	const base = config && typeof config === "object" ? config : {};
	return { ...base, version: POINTER_VERSION, stateDir };
}

// ---------------------------------------------------------------------------
// The lock (S11.1, S11.2)
// ---------------------------------------------------------------------------

function readLockPid(lockPath) {
	let raw;
	try {
		raw = readFileSync(lockPath, "utf-8");
	} catch {
		return { vanished: true };
	}
	try {
		const parsed = JSON.parse(stripBom(raw));
		const pid = typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : undefined;
		return { pid, vanished: false };
	} catch {
		return { pid: undefined, vanished: false };
	}
}

/** S11.1: a stale lock is detected and reclaimed, never obeyed forever. The dead
 *  file is moved aside with one rename, so two processes reclaiming at the same
 *  instant cannot both win and delete each other's fresh lock. */
function reclaimStaleLock(lockPath, ctx) {
	const lock = readLockPid(lockPath);
	if (lock.vanished) return { reclaimed: true, reason: "the lock vanished" };
	if (lock.pid !== undefined) {
		if (ctx.isPidAlive(lock.pid)) return { reclaimed: false, reason: `held by a live pid ${lock.pid}` };
	} else {
		let age;
		try {
			age = ctx.now() - statSync(lockPath).mtimeMs;
		} catch {
			return { reclaimed: true, reason: "the lock vanished" };
		}
		// A pidless lock is either mid-creation or dead. Only time can tell.
		if (age < LOCK_UNWRITTEN_GRACE_MS) return { reclaimed: false, reason: "a lock that has not written its pid yet" };
	}
	const movedAside = `${lockPath}.stale.${process.pid}.${ctx.now()}`;
	try {
		renameSync(lockPath, movedAside);
	} catch {
		return { reclaimed: false, reason: "the lock was taken by another process" };
	}
	try {
		unlinkSync(movedAside);
	} catch {
		// Leaving the moved-aside file behind is harmless: the name is unique and
		// nothing reads it. Deleting it is cleanup, not correctness.
	}
	return {
		reclaimed: true,
		reason: lock.pid === undefined ? "an unwritten stale lock was reclaimed" : `the dead pid ${lock.pid} was reclaimed`,
	};
}

/**
 * Run `fn` holding the explicit lock, or report it busy. The lock is an `O_EXCL`
 * file carrying this pid: exclusive creation is the only atomic primitive that
 * exists on every platform Node supports.
 *
 * @template T
 * @param {() => T | Promise<T>} fn
 * @param {{ path?: string, timeoutMs?: number, retryDelayMs?: number,
 *   isPidAlive?: (pid: number) => boolean, now?: () => number,
 *   sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<{ status: "ok", value: T } | { status: "busy" | "failed", reason: string }>}
 */
export async function withStateLock(fn, options = {}) {
	const lockPath = options.path ?? POINTER_LOCK_PATH;
	const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
	const retryDelayMs = options.retryDelayMs ?? LOCK_RETRY_DELAY_MS;
	const ctx = {
		isPidAlive: options.isPidAlive ?? pidIsAlive,
		now: options.now ?? Date.now,
	};
	const sleep = options.sleep ?? defaultSleep;
	const maxAttempts = Math.max(1, Math.ceil(timeoutMs / Math.max(1, retryDelayMs)));
	let lastReason = "the lock is held by another process";

	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		let fd;
		try {
			mkdirSync(dirname(lockPath), { recursive: true });
		} catch (err) {
			// The lock's own directory cannot exist — a path occupied by a file, a
			// denied parent. That is a failure, not somebody else's lock.
			return { status: "failed", reason: `the lock directory ${dirname(lockPath)} is unusable (${err?.code ?? "error"})` };
		}
		try {
			fd = openSync(lockPath, "wx");
		} catch (err) {
			// Only `EEXIST` from the exclusive create means "someone else holds it".
			if (err?.code !== "EEXIST") return { status: "failed", reason: `the lock is unavailable (${err?.code ?? "error"})` };
			const stale = reclaimStaleLock(lockPath, ctx);
			lastReason = stale.reason;
			if (stale.reclaimed) continue;
			if (attempt + 1 >= maxAttempts) break;
			await sleep(retryDelayMs);
			continue;
		}
		try {
			writeFileSync(fd, `${JSON.stringify({ pid: process.pid, createdAt: new Date(ctx.now()).toISOString() })}\n`, "utf-8");
		} catch (err) {
			closeSync(fd);
			try {
				unlinkSync(lockPath);
			} catch {
				// Already gone; nothing to release.
			}
			return { status: "busy", reason: `the lock could not be written (${err?.code ?? "error"})` };
		}
		closeSync(fd);
		try {
			return { status: "ok", value: await fn() };
		} finally {
			try {
				unlinkSync(lockPath);
			} catch {
				// A lock we no longer own is already released.
			}
		}
	}
	return { status: "busy", reason: lastReason };
}

// ---------------------------------------------------------------------------
// Bootstrap deduction (S10.8, S10.11, S11.2, rule 12)
// ---------------------------------------------------------------------------

/** S10.8, the only deduction in the system: the *directory* decides where the
 *  state is, the *JSON* decides how it behaves.
 *  - step 1: the legacy directory exists → `stateDir` is the legacy layout;
 *    it does not → the canonical one. Nothing else is consulted.
 *  - step 2: the legacy JSON, when present, supplies the config verbatim — a
 *    `relayBin` it declares is kept, and a JSON that declares no path is not an
 *    error: the location already came from step 1.
 *  - step 3: the pointer is written with both.
 *  Rule 12: the *canonical* directory is never evidence of anything. S9 creates
 *  it early (relay.mjs), which is why only the pointer counts. */
function deduceInitialState(options) {
	const legacyStateDir = options.legacyStateDir ?? LEGACY_STATE_DIR;
	const legacyConfigPath = options.legacyConfigPath ?? LEGACY_CONFIG_PATH;
	const canonicalDir = options.canonicalStateDir ?? CANONICAL_STATE_DIR;
	const legacyLayout = existsSync(legacyStateDir);
	const legacy = readLegacyConfig(legacyConfigPath);
	return {
		stateDir: canonicalStateDir(legacyLayout ? legacyStateDir : canonicalDir),
		config: legacy.config,
		deduced: { layout: legacyLayout ? "legacy" : "canonical", legacyLayout, legacyConfig: legacy.present },
	};
}

function lockPathFor(pointerPath) {
	return `${pointerPath}.lock`;
}

/**
 * Create the pointer if it does not exist. Idempotent, non-destructive, and the
 * only operation every host may perform (S12). An existing pointer always wins,
 * even when the directory it names is missing (S10.11): recreating that
 * directory empty is T2b's write, falling back to the other layout never is.
 *
 * `dryRun` reads without deducing, so a diagnostic run cannot create one.
 *
 * @param {{ path?: string, dryRun?: boolean, timeoutMs?: number, retryDelayMs?: number,
 *   rename?: (from: string, to: string) => unknown, sleep?: (ms: number) => Promise<void>,
 *   isPidAlive?: (pid: number) => boolean, now?: () => number,
 *   legacyStateDir?: string, legacyConfigPath?: string, canonicalStateDir?: string }} [options]
 * @returns {Promise<{ status: "ok" | "created" | "absent" | "busy" | "failed", path: string,
 *   created: boolean, stateDir?: string, pointer?: Record<string, unknown>,
 *   reason?: string, doubleChecked?: boolean, deduced?: { layout: string, legacyLayout: boolean, legacyConfig: boolean } }>}
 */
export async function bootstrapPointer(options = {}) {
	const pointerPath = options.path ?? POINTER_PATH;
	const io = { rename: options.rename ?? renameSync, sleep: options.sleep ?? defaultSleep };

	// S10.3: the common case needs no lock at all.
	const before = readPointer({ path: pointerPath });
	if (before.status === "ok") {
		return { status: "ok", path: pointerPath, created: false, pointer: before.pointer, stateDir: before.stateDir };
	}
	if (options.dryRun) return { status: "absent", path: pointerPath, created: false, reason: before.reason };

	const locked = await withStateLock(
		async () => {
			// S11.2: double-checked. Two processes that both saw "no pointer" must
			// not both write; the second one obeys what the first wrote.
			const after = readPointer({ path: pointerPath });
			if (after.status === "ok") {
				return {
					status: "ok",
					path: pointerPath,
					created: false,
					doubleChecked: true,
					pointer: after.pointer,
					stateDir: after.stateDir,
				};
			}
			const deduction = deduceInitialState(options);
			const pointer = makePointer(deduction.stateDir, deduction.config);
			const written = await writeAtomic(pointerPath, pointerBytes(pointer), io);
			if (!written.ok) {
				// S10: aborting here is always safe — nothing exists until the rename.
				return { status: "failed", path: pointerPath, created: false, reason: written.reason, deduced: deduction.deduced };
			}
			return {
				status: "created",
				path: pointerPath,
				created: true,
				pointer,
				stateDir: deduction.stateDir,
				deduced: deduction.deduced,
			};
		},
		{ path: options.lockPath ?? lockPathFor(pointerPath), timeoutMs: options.timeoutMs, retryDelayMs: options.retryDelayMs, isPidAlive: options.isPidAlive, now: options.now, sleep: options.sleep },
	);

	if (locked.status !== "ok") return { status: locked.status, path: pointerPath, created: false, reason: locked.reason };
	return locked.value;
}

/**
 * Read the pointer, and write it once only when it does not exist yet. This is
 * what a host calls at startup: one read, one possible deduction, and then the
 * question "does the other layout exist?" is gone from the code (rule 12).
 * @param {Parameters<typeof bootstrapPointer>[0]} [options]
 * @returns {Promise<{ status: string, path: string, created: boolean, stateDir?: string,
 *   pointer?: Record<string, unknown>, reason?: string, doubleChecked?: boolean,
 *   deduced?: { layout: string, legacyLayout: boolean, legacyConfig: boolean },
 *   mode?: "legacy" | "canonical", migrationPending?: boolean }>} */
export async function resolveStateDir(options = {}) {
	const resolved = await bootstrapPointer(options);
	if (!resolved.stateDir) return resolved;
	const mode = stateMode(resolved.stateDir, options.canonicalStateDir ?? CANONICAL_STATE_DIR);
	// S11.11: "pending" is a fact the pointer already answers — an existing pointer
	// that names the legacy layout still has to be moved by T2b.
	return { ...resolved, mode, migrationPending: mode === "legacy" };
}

/**
 * The one writer for every pointer field (S11.9). Always under the lock, always
 * an atomic rename, and the config half can never move `stateDir` or `version`:
 * relocating the state is the migration's job (S12), not a config write's.
 * @param {Record<string, unknown>} patch
 * @param {Parameters<typeof bootstrapPointer>[0]} [options]
 * @returns {Promise<{ status: "ok", path: string, created: boolean, pointer: Record<string, unknown>, stateDir: string }
 *   | { status: "invalid" | "busy" | "failed", path: string, created: false, reason: string }>}
 */
export async function patchPointerConfig(patch, options = {}) {
	const pointerPath = options.path ?? POINTER_PATH;
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
		return { status: "invalid", path: pointerPath, created: false, reason: "the patch is not an object" };
	}
	// `version` and `stateDir` belong to the pointer, not to the config half.
	const { version: _version, stateDir: _stateDir, ...fields } = patch;
	const io = { rename: options.rename ?? renameSync, sleep: options.sleep ?? defaultSleep };

	const locked = await withStateLock(
		async () => {
			// S11.2: re-read under the lock; a write is not an excuse to deduce twice.
			const current = readPointer({ path: pointerPath });
			let base;
			let stateDir;
			let created = false;
			if (current.status === "ok") {
				base = current.pointer;
				stateDir = current.stateDir;
			} else {
				const deduction = deduceInitialState(options);
				base = deduction.config;
				stateDir = deduction.stateDir;
				created = true;
			}
			const pointer = makePointer(stateDir, { ...base, ...fields });
			const written = await writeAtomic(pointerPath, pointerBytes(pointer), io);
			if (!written.ok) return { status: "failed", path: pointerPath, created: false, reason: written.reason };
			return { status: "ok", path: pointerPath, created, pointer, stateDir };
		},
		{ path: options.lockPath ?? lockPathFor(pointerPath), timeoutMs: options.timeoutMs, retryDelayMs: options.retryDelayMs, isPidAlive: options.isPidAlive, now: options.now, sleep: options.sleep },
	);

	if (locked.status !== "ok") return { status: locked.status, path: pointerPath, created: false, reason: locked.reason };
	return locked.value;
}

/**
 * Repoint the pointer to `targetStateDir` under the explicit lock, ONLY after
 * `prepare` returns `{ ok: true, config }`.
 *
 * Double-checked (S11.2): a caller whose pointer already points to
 * `targetStateDir` returns `noop` without taking the lock or running `prepare`.
 * If `prepare` fails, the pointer is left untouched and the next run retries
 * (S15.3, S15.7).
 *
 * @param {string} targetStateDir
 * @param {(ctx: { stateDir: string, pointer: Record<string, unknown>, targetStateDir: string }) => Promise<{ ok: boolean, config?: Record<string, unknown>, phase?: string, code?: string, reason?: string, copy?: unknown, ledger?: unknown }>} prepare
 * @param {Parameters<typeof bootstrapPointer>[0]} [options]
 */
export async function repointStateDir(targetStateDir, prepare, options = {}) {
	const pointerPath = options.path ?? POINTER_PATH;
	const canonicalTarget = canonicalStateDir(targetStateDir ?? CANONICAL_STATE_DIR);
	if (!canonicalTarget) {
		return { status: "failed", migrated: false, path: pointerPath, phase: "target", reason: "target stateDir is empty" };
	}
	const io = { rename: options.rename ?? renameSync, sleep: options.sleep ?? defaultSleep };

	// S10.3: already migrated needs no lock and must never re-run the copy.
	const before = readPointer({ path: pointerPath });
	if (before.status === "ok" && samePath(before.stateDir, canonicalTarget)) {
		return { status: "noop", migrated: false, path: pointerPath, stateDir: before.stateDir, pointer: before.pointer };
	}

	const locked = await withStateLock(
		async () => {
			// S11.2: re-read after the lock; another process may have migrated first.
			const after = readPointer({ path: pointerPath });
			if (after.status !== "ok") {
				return { status: "skipped", migrated: false, path: pointerPath, reason: after.reason ?? "pointer-not-ready" };
			}
			if (samePath(after.stateDir, canonicalTarget)) {
				return { status: "noop", migrated: false, path: pointerPath, stateDir: after.stateDir, pointer: after.pointer };
			}
			const prepared = await prepare({ stateDir: after.stateDir, pointer: after.pointer, targetStateDir: canonicalTarget });
			if (!prepared?.ok) {
				return {
					status: "failed",
					migrated: false,
					path: pointerPath,
					stateDir: after.stateDir,
					phase: prepared?.phase ?? "prepare",
					reason: prepared?.reason ?? "migration preparation failed",
					...(prepared?.code ? { code: prepared.code } : {}),
					...(prepared?.copy ? { copy: prepared.copy } : {}),
				};
			}
			const nextPointer = makePointer(canonicalTarget, prepared.config ?? {});
			const written = await writeAtomic(pointerPath, pointerBytes(nextPointer), io);
			if (!written.ok) {
				return { status: "failed", migrated: false, path: pointerPath, stateDir: after.stateDir, phase: "pointer", reason: written.reason };
			}
			return {
				status: "migrated",
				migrated: true,
				path: pointerPath,
				stateDir: canonicalTarget,
				previousStateDir: after.stateDir,
				pointer: nextPointer,
				...(prepared.copy ? { copy: prepared.copy } : {}),
				...(prepared.ledger ? { ledger: prepared.ledger } : {}),
			};
		},
		{ path: options.lockPath ?? lockPathFor(pointerPath), timeoutMs: options.timeoutMs, retryDelayMs: options.retryDelayMs, isPidAlive: options.isPidAlive, now: options.now, sleep: options.sleep },
	);

	if (locked.status !== "ok") {
		return { status: locked.status, migrated: false, path: pointerPath, reason: locked.reason };
	}
	return locked.value;
}

/**
 * S10.11: an existing pointer is obeyed even when the directory it names is
 * missing — the state directory is recreated empty there, and the other layout is
 * never touched. Creation only; no file inside it is written.
 * @param {string} stateDir
 * @returns {{ status: "ok" | "failed", path: string, reason?: string }}
 */
export function ensureStateDir(stateDir) {
	const target = canonicalStateDir(stateDir);
	if (!target) return { status: "failed", path: "", reason: "no state directory to create" };
	try {
		mkdirSync(target, { recursive: true });
		return { status: "ok", path: target };
	} catch (err) {
		return { status: "failed", path: target, reason: err?.message ?? String(err) };
	}
}

// ---------------------------------------------------------------------------
// The report (S11.11)
// ---------------------------------------------------------------------------

/**
 * Everything `doctor` needs, read-only: where the pointer is, what it says, which
 * layout that is, and whether a migration is still pending.
 *
 * Rule 12 is why this never looks at the canonical directory: `~/.free-bridge/`
 * exists as soon as S9 materializes `relay.mjs`, and that is not evidence that
 * anything was migrated. Only `config.json` is.
 * @param {{ path?: string, legacyStateDir?: string }} [options]
 * @returns {{ pointerPath: string, pointerStatus: "ok" | "absent" | "unparseable",
 *   pointerVersion?: unknown, stateDir?: string, stateDirRecorded?: string,
 *   mode: "legacy" | "canonical" | "unknown", migrationPending: boolean, reason?: string }}
 */
export function describeState(options = {}) {
	const pointerPath = options.path ?? POINTER_PATH;
	const legacyStateDir = options.legacyStateDir ?? LEGACY_STATE_DIR;
	const read = readPointer({ path: pointerPath });
	if (read.status === "ok") {
		const mode = stateMode(read.stateDir, options.canonicalStateDir ?? CANONICAL_STATE_DIR);
		return {
			pointerPath,
			pointerStatus: "ok",
			pointerVersion: read.pointer.version,
			stateDir: read.stateDir,
			stateDirRecorded: read.pointer.stateDir,
			mode,
			migrationPending: mode === "legacy",
		};
	}
	// No usable pointer: the next start deduces one. If the legacy layout is still
	// there, that is a migration that has not happened yet — never a done one.
	return {
		pointerPath,
		pointerStatus: read.status,
		mode: "unknown",
		migrationPending: existsSync(legacyStateDir),
		reason: read.reason,
	};
}
