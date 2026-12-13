// Host-neutral state copy for the S15 migration (multi-host-bridge T2b1).
//
// Plain JavaScript on purpose: Node builtins and `./` siblings only, so it loads
// under any host and cannot restart anything. This module does exactly one thing
// — copy one state layout into another and report what happened. It does *not*
// write the pointer (`core/state.mjs` owns that), does not repoint any path, and
// nobody calls it yet: wiring it to startup is T2b2.
//
// S15, rule by rule (the spec's own numbering):
//
//  1. Copy, never move. Every byte is read from the source and written to the
//     destination; the source layout is untouched and stays the safety net.
//  2. Copying a binary a process is executing is safe, because the process keeps
//     its own inode. Nothing here ever renames, truncates or replaces a file in
//     the source, and nothing here signals a process: `child_process` is not
//     imported, so `startRelay`, `stopRelay`, `installWarpBinary`,
//     `updateWarpBinary` and `stopWarpProxy` are not reachable from here either.
//  3. The caller writes the pointer *after* this reports success. This module
//     never opens the pointer and never touches `~/.free-bridge/config.json`.
//  4. Never stop, restart or signal. See 2.
//  5. Which config is live while the relay still runs from the old path is not
//     this module's question: it copies, it does not repoint (T2b2).
//  6. The per-IP quota ledger is written by the relay while it runs, so a copy
//     of it may be torn. A copied ledger that does not parse as its expected
//     shape is discarded — the new side starts with an empty one — and the
//     migration still succeeds: it is a heuristic cache, not irreplaceable state.
//  7. A copy interrupted partway is resumable: a rerun finishes the job, and a
//     partial destination never looks complete because an incompleteness marker
//     is written first and removed last (`isCopyComplete`).
//  8. Nothing in the source directory is ever deleted, moved or rewritten.
//
// Beyond the spec, the result is machine-actionable: success or failure, what was
// copied, whether the ledger was discarded, and `code` + `reason` on failure.
//
// Every destination file is written beside the target and moved into place with
// one rename, the way `core/relay-install.mjs` already does for `relay.mjs`, so a
// reader never sees a half-written file under its final name.
//
// Every path the caller passes in is canonicalized with `canonicalStateDir` from
// `core/state.mjs` (S11.10) rather than repeating that rule here.
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import {
	CANONICAL_STATE_DIR,
	LEGACY_CONFIG_PATH,
	LEGACY_STATE_DIR,
	canonicalStateDir,
	readLegacyConfig,
	repointStateDir,
	samePath,
} from "./state.mjs";

// ---------------------------------------------------------------------------
// The shape of the layout
// ---------------------------------------------------------------------------

/** S15.6: the one file whose copy is allowed to be torn, recognised by name.
 *  `relay.mjs:quotaLedgerPath()` writes `pi-free-bridge-quota.json` today and
 *  `design/` moves it to `state/quota-ledger.json`; matching the base name at any
 *  depth covers both without assuming which subdirectory exists. */
export const MIGRATE_LEDGER_NAMES = ["quota-ledger.json", "pi-free-bridge-quota.json"];

/** The ledger format version `relay.mjs` reads and writes. Duplicated on purpose:
 *  importing `core/relay.mjs` would drag the whole relay lifecycle — and the
 *  process primitives this module must not reach — into a module that only parses
 *  five fields. */
const QUOTA_LEDGER_VERSION = 1;

/** S15.7, written first and removed last: while this file is in the destination,
 *  the copy is incomplete and must not be repointed at (S15.3, S15.7). */
export const MIGRATION_MARKER_NAME = ".migration-incomplete";

/** The staging tag a destination file carries while it is being written. It ends
 *  in `.tmp` and carries the pid, so it can never collide with the live relay's
 *  own `<ledger>.tmp`, and a killed run's leftovers are recognisable. */
const STAGING_TAG = ".pfb-migrate";
const STAGING_SUFFIX = `${STAGING_TAG}.tmp`;

/** Why arbitrary source bytes may not match the destination on the first attempt:
 *  an antivirus or the relay itself can rewrite a file between the copy and the
 *  verification. Each attempt re-reads the source from scratch. */
const COPY_ATTEMPTS = 3;

/** S11.5: on Windows a rename fails while the destination is open, so one attempt
 *  is not enough. Same numbers as `core/relay-install.mjs`. */
const RENAME_ATTEMPTS = 3;
const RENAME_BACKOFF_MS = 50;

const defaultSleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Reports carry `/`, not the platform separator: a caller that compares "what
 *  was copied" against a recorded manifest must get one spelling everywhere. */
function toPosix(rel) {
	return rel.split("\\").join("/");
}

// ---------------------------------------------------------------------------
// The two questions the caller asks about a destination
// ---------------------------------------------------------------------------

/** @param {string} stateDir @returns {string} */
export function migrationMarkerPath(stateDir) {
	return join(stateDir, MIGRATION_MARKER_NAME);
}

/** S15.7: is this destination the result of a copy that ran to the end? An absent
 *  directory is not complete, and neither is one carrying the marker. */
export function isCopyComplete(stateDir) {
	return existsSync(stateDir) && !existsSync(migrationMarkerPath(stateDir));
}

// ---------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------

/** SHA-256 of a file, read in bounded chunks: the relay binary is ~110 MB and must
 *  not be held in memory just to be verified. */
function hashFile(path) {
	const hash = createHash("sha256");
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(64 * 1024);
		for (;;) {
			const read = readSync(fd, buffer, 0, buffer.length, null);
			if (read <= 0) break;
			hash.update(buffer.subarray(0, read));
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest("hex");
}

/** Same size and same bytes. Used to skip work on a resumed copy, and to prove a
 *  destination file is whole before it is left alone. */
function sameBytes(left, right) {
	try {
		if (statSync(left).size !== statSync(right).size) return false;
	} catch {
		return false;
	}
	return hashFile(left) === hashFile(right);
}

/** The source tree as a flat, deterministic list. Symlinks are not followed: a
 *  link is copied as a link, which both preserves the layout and keeps a link loop
 *  from turning into an endless walk. */
function listTree(root) {
	const out = [];
	const walk = (dir) => {
		const entries = readdirSync(dir, { withFileTypes: true });
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const abs = join(dir, entry.name);
			let kind = "other";
			if (entry.isSymbolicLink()) kind = "link";
			else if (entry.isDirectory()) kind = "dir";
			else if (entry.isFile()) kind = "file";
			out.push({ abs, rel: relative(root, abs), kind });
			if (kind === "dir") walk(abs);
		}
	};
	walk(root);
	return out;
}

// ---------------------------------------------------------------------------
// Writing one file
// ---------------------------------------------------------------------------

/** Copy one file: stage it beside the target, verify the bytes, then move it into
 *  place with one rename. Nothing is ever written over the target in place, so a
 *  reader sees the old file or the whole new one (S15.2).
 *
 *  The bytes are read from the source and written to a staging name inside the
 *  *destination*: the source is only ever read (S15.1, S15.7).
 *
 *  @param {string} source @param {string} target
 *  @param {{ rename: (from: string, to: string) => unknown, sleep: (ms: number) => Promise<void> }} io
 *  @returns {Promise<{ ok: boolean, reason?: string }>} */
async function copyFileAtomic(source, target, io) {
	// Same directory as the target on purpose: a rename across filesystems is a
	// copy, and a copy is exactly what may be interrupted.
	const stagingFile = `${target}.${process.pid}${STAGING_SUFFIX}`;
	let lastError;
	try {
		mkdirSync(dirname(target), { recursive: true });
	} catch (err) {
		return { ok: false, reason: err?.message ?? String(err) };
	}
	for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt += 1) {
		try {
			rmSync(stagingFile, { force: true });
			copyFileSync(source, stagingFile);
			if (!sameBytes(source, stagingFile)) {
				lastError = new Error("the bytes that landed do not match the source");
				continue;
			}
			for (let renameAttempt = 0; renameAttempt < RENAME_ATTEMPTS; renameAttempt += 1) {
				try {
					await io.rename(stagingFile, target);
					return { ok: true };
				} catch (err) {
					lastError = err;
					if (renameAttempt + 1 < RENAME_ATTEMPTS) {
						await io.sleep(RENAME_BACKOFF_MS * (renameAttempt + 1));
					}
				}
			}
			break;
		} catch (err) {
			lastError = err;
		}
	}
	// A staging file nobody will finish must not survive: it is not state, and the
	// next run stages the same name again. Only the destination is touched.
	rmSync(stagingFile, { force: true });
	return { ok: false, reason: lastError?.message ?? "the copy did not complete" };
}

// ---------------------------------------------------------------------------
// The ledger (S15.6)
// ---------------------------------------------------------------------------

/** Is a copied ledger file its expected shape? The same tolerance `relay.mjs`
 *  applies on startup: malformed JSON, a non-object, another version or an
 *  `egresses` that is not an object reads as the empty ledger. Entries are not
 *  validated here, because `relay.mjs` drops the ones it cannot judge instead of
 *  refusing the file. */
function readLedgerCopy(path) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		return { ok: false, reason: `the copied ledger is unreadable: ${err?.message ?? String(err)}` };
	}
	let parsed;
	try {
		parsed = JSON.parse(text.startsWith("\uFEFF") ? text.slice(1) : text);
	} catch {
		return { ok: false, reason: "the copied ledger is not valid JSON" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, reason: "the copied ledger is not an object" };
	}
	if (parsed.version !== QUOTA_LEDGER_VERSION) {
		return { ok: false, reason: `the copied ledger has version ${JSON.stringify(parsed.version)}` };
	}
	const egresses = parsed.egresses;
	if (!egresses || typeof egresses !== "object" || Array.isArray(egresses)) {
		return { ok: false, reason: "the copied ledger has no egresses object" };
	}
	return { ok: true };
}

// ---------------------------------------------------------------------------
// Path relationships
// ---------------------------------------------------------------------------

/** Is `child` strictly inside `parent`? An unrelated path (or the same path)
 *  returns false. Both inputs are already canonical. */
function isInside(parent, child) {
	const rel = relative(parent, child);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Source and destination may not contain each other: copying into the source
 *  would write state it must not touch (S15.1), and copying from a directory the
 *  destination holds would copy its own output. */
function pathRelation(from, to) {
	if (from === to) return "same-path";
	if (isInside(from, to) || isInside(to, from)) return "overlapping-paths";
	return undefined;
}

// ---------------------------------------------------------------------------
// The copy (S15)
// ---------------------------------------------------------------------------

/**
 * Copy one state layout into another (S15). Never moves, never deletes in the
 * source, never signals a process, and never writes the pointer.
 *
 * The destination may already exist — `core/relay-install.mjs` materializes
 * `relay.mjs` there on every start, and `ensureStateDir` creates it empty — so
 * files are copied one by one and a file already identical at the destination is
 * left alone. That is also what makes an interrupted copy resumable: the rerun
 * copies what is missing or different and finishes the job (S15.7).
 *
 * Nothing here throws: a startup path calls this and gets a report.
 *
 * Failure codes, so the caller can tell the cases apart without parsing prose:
 *   missing-path         — a caller passed no source or no destination
 *   same-path            — source and destination are the same directory
 *   overlapping-paths    — one contains the other
 *   source-missing       — the source layout is not a readable directory
 *   source-unreadable    — the source tree could not be listed
 *   destination-unwritable — the destination cannot be created or written
 *   copy-failed          — a file could not be copied and verified
 *   verify-failed        — the destination does not have the shape that was copied
 *   marker-unremovable   — the copy is on disk but cannot be declared complete
 *
 * @param {{ from?: string, to?: string, ledgerNames?: string[],
 *   rename?: (from: string, to: string) => unknown,
 *   sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<{
 *   status: "ok" | "failed",
 *   from: string,
 *   to: string,
 *   copied: string[],
 *   unchanged: string[],
 *   skipped: { path: string, reason: string }[],
 *   ledger: { status: "absent" | "copied" | "restarted", discarded: boolean, paths: string[], reason?: string },
 *   code?: string,
 *   reason?: string,
 * }>}
 */
export async function copyStateLayout(options = {}) {
	const io = {
		rename: options.rename ?? renameSync,
		sleep: options.sleep ?? defaultSleep,
	};
	const ledgerNames = new Set(
		(options.ledgerNames ?? MIGRATE_LEDGER_NAMES).map((name) => String(name).toLowerCase()),
	);
	const from = canonicalStateDir(options.from);
	const to = canonicalStateDir(options.to);

	/** Every early return goes through this, so no report is ever partial. */
	const report = {
		status: /** @type {"ok" | "failed"} */ ("failed"),
		from,
		to,
		copied: /** @type {string[]} */ ([]),
		unchanged: /** @type {string[]} */ ([]),
		skipped: /** @type {{ path: string, reason: string }[]} */ ([]),
		ledger: {
			status: /** @type {"absent" | "copied" | "restarted"} */ ("absent"),
			discarded: false,
			paths: /** @type {string[]} */ ([]),
		},
	};
	const failed = (code, reason) => ({ ...report, status: /** @type {const} */ ("failed"), code, reason });

	if (!from || !to) {
		return failed("missing-path", "the copy needs both a source and a destination state directory");
	}
	const relation = pathRelation(from, to);
	if (relation === "same-path") {
		return failed("same-path", `the source and the destination are the same directory: ${from}`);
	}
	if (relation === "overlapping-paths") {
		return failed("overlapping-paths", `the source ${from} and the destination ${to} contain each other`);
	}

	let sourceStat;
	try {
		sourceStat = statSync(from);
	} catch {
		return failed("source-missing", `the source layout does not exist at ${from}`);
	}
	if (!sourceStat.isDirectory()) {
		return failed("source-missing", `the source layout at ${from} is not a directory`);
	}

	try {
		mkdirSync(to, { recursive: true });
	} catch (err) {
		return failed("destination-unwritable", `could not create ${to}: ${err?.message ?? String(err)}`);
	}
	// Written before the first byte and removed only after the last one verifies:
	// a destination carrying this marker is never a finished copy (S15.7).
	const marker = migrationMarkerPath(to);
	try {
		writeFileSync(marker, `${JSON.stringify({ from, started_at: Date.now() })}\n`);
	} catch (err) {
		return failed("destination-unwritable", `could not mark ${to} as incomplete: ${err?.message ?? String(err)}`);
	}

	let entries;
	try {
		entries = listTree(from);
	} catch (err) {
		return failed("source-unreadable", `could not list ${from}: ${err?.message ?? String(err)}`);
	}

	for (const entry of entries) {
		const rel = toPosix(entry.rel);
		const target = join(to, entry.rel);

		if (entry.kind === "dir") {
			try {
				mkdirSync(target, { recursive: true });
			} catch (err) {
				return failed("copy-failed", `${rel}: ${err?.message ?? String(err)}`);
			}
			continue;
		}
		// A socket or fifo in `run/` is a runtime artifact, not state: it cannot be
		// copied and it must not block the migration forever.
		if (entry.kind === "other") {
			report.skipped.push({ path: rel, reason: "not a regular file or symlink" });
			continue;
		}

		const isLedger = ledgerNames.has(basename(entry.rel).toLowerCase());

		if (entry.kind === "link") {
			let link;
			try {
				link = readlinkSync(entry.abs);
			} catch (err) {
				return failed("copy-failed", `${rel}: ${err?.message ?? String(err)}`);
			}
			const alreadyThere = (() => {
				try {
					return readlinkSync(target) === link;
				} catch {
					return false;
				}
			})();
			if (alreadyThere) {
				report.unchanged.push(rel);
				continue;
			}
			try {
				rmSync(target, { force: true });
				symlinkSync(link, target);
			} catch (err) {
				return failed("copy-failed", `${rel}: ${err?.message ?? String(err)}`);
			}
			report.copied.push(rel);
			continue;
		}

		// S15.7: a rerun does not redo work that is already on disk, and a ledger is
		// always recopied because the source side of it may have changed.
		if (!isLedger && sameBytes(entry.abs, target)) {
			report.unchanged.push(rel);
			continue;
		}

		const written = await copyFileAtomic(entry.abs, target, io);
		if (!written.ok) {
			if (!isLedger) return failed("copy-failed", `${rel}: ${written.reason}`);
			// S15.6: a heuristic cache that cannot be copied faithfully is dropped, not
			// escalated into a failed migration.
			rmSync(target, { force: true });
			report.ledger = { status: "restarted", discarded: true, paths: [], reason: `${rel}: ${written.reason}` };
			continue;
		}

		if (isLedger) {
			const ledger = readLedgerCopy(target);
			if (!ledger.ok) {
				// S15.6: discard the torn copy; the new side starts empty.
				rmSync(target, { force: true });
				report.ledger = { status: "restarted", discarded: true, paths: [], reason: `${rel}: ${ledger.reason}` };
				continue;
			}
			report.ledger.status = "copied";
			report.ledger.paths.push(rel);
		}
		report.copied.push(rel);
	}

	// Verify the result by shape (S10.5 in the pointer's terms): every entry that
	// was copied or already identical is on disk with the kind it had. The bytes
	// were verified where they were written; this catches a rename that silently
	// went nowhere.
	const wrong = [];
	for (const entry of entries) {
		const rel = toPosix(entry.rel);
		if (entry.kind === "other") continue;
		const expected = join(to, entry.rel);
		let actual;
		try {
			actual = lstatSync(expected);
		} catch {
			// The discarded ledger is absent on purpose (S15.6).
			if (report.ledger.discarded && report.ledger.reason?.startsWith(`${rel}:`)) continue;
			wrong.push(rel);
			continue;
		}
		const kindOk =
			entry.kind === "dir" ? actual.isDirectory() : entry.kind === "link" ? actual.isSymbolicLink() : actual.isFile();
		if (!kindOk) wrong.push(rel);
	}
	if (wrong.length > 0) {
		return failed(
			"verify-failed",
			`the copy does not have what the source has: ${wrong.slice(0, 5).join(", ")}${wrong.length > 5 ? ` (+${wrong.length - 5} more)` : ""}`,
		);
	}

	try {
		rmSync(marker, { force: true });
	} catch (err) {
		return failed("marker-unremovable", `could not mark ${to} as complete: ${err?.message ?? String(err)}`);
	}
	return { ...report, status: "ok" };
}

// ---------------------------------------------------------------------------
// Turning the migration on (T2b3, S15, L19, L22, L23)
// ---------------------------------------------------------------------------

/**
 * Rewrite `relayBin` and `warpBin` from the legacy directory into the new
 * directory, ONLY after `copyStateLayout` has been verified (T2b3 obligation 3).
 * External paths (a custom binary outside `fromDir`) are left alone.
 */
function rewriteMigratedBins(config, fromDir, toDir) {
	const next = { ...config };
	const bases = [canonicalStateDir(fromDir), resolve(fromDir)];
	for (const key of ["relayBin", "warpBin"]) {
		const raw = next[key];
		if (typeof raw !== "string" || raw.trim() === "") continue;
		const candidates = [canonicalStateDir(raw), resolve(raw)];
		let rewritten;
		for (const base of bases) {
			for (const candidate of candidates) {
				const rel = relative(base, candidate);
				if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
					rewritten = join(toDir, rel);
					break;
				}
			}
			if (rewritten) break;
		}
		if (rewritten) next[key] = rewritten;
	}
	return next;
}

/**
 * S15.6 + L22: the live per-IP ledger is a sibling of the legacy state
 * directory (`~/.pi/agent/pi-free-bridge-quota.json`), so walking `fromDir` never
 * sees it. Carry it into `<toDir>/quota-ledger.json` and discard a torn copy
 * instead of failing the migration.
 */
async function copySiblingLedger(legacyLedgerPath, toDir, io) {
	if (!legacyLedgerPath || !existsSync(legacyLedgerPath)) {
		return { status: "absent", discarded: false };
	}
	const target = join(toDir, "quota-ledger.json");
	const written = await copyFileAtomic(legacyLedgerPath, target, io);
	if (!written.ok) {
		rmSync(target, { force: true });
		return { status: "restarted", discarded: true, path: target, reason: written.reason };
	}
	const parsed = readLedgerCopy(target);
	if (!parsed.ok) {
		rmSync(target, { force: true });
		return { status: "restarted", discarded: true, path: target, reason: parsed.reason };
	}
	return { status: "copied", discarded: false, path: target };
}

/**
 * Migrate a legacy state layout into the canonical directory (T2b3, S15).
 *
 * 1. Fast no-op when the pointer already names the canonical directory.
 * 2. Under the pointer lock: copy `from` → `to` via `copyStateLayout`.
 * 3. Carry the sibling per-IP quota ledger into `<to>/quota-ledger.json`,
 *    discarding a torn copy without failing.
 * 4. Re-read the legacy JSON at migration time (`L19` obligation 2), rewrite
 *    `relayBin` / `warpBin` to the new paths only after verified copy, and
 *    write the pointer last (`repointStateDir`).
 *
 * Never deletes anything in the legacy layout and never signals the relay.
 */
export async function migrateLegacyState(options = {}) {
	const targetStateDir = canonicalStateDir(options.canonicalStateDir ?? CANONICAL_STATE_DIR);
	const legacyConfigPath = options.legacyConfigPath ?? LEGACY_CONFIG_PATH;
	const legacyStateDirDefault = canonicalStateDir(options.legacyStateDir ?? LEGACY_STATE_DIR);
	const legacyLedgerPath = options.legacyLedgerPath ?? join(dirname(legacyStateDirDefault), "pi-free-bridge-quota.json");
	const io = {
		rename: options.rename ?? renameSync,
		sleep: options.sleep ?? defaultSleep,
	};
	const copyFn = options.copy ?? copyStateLayout;

	return repointStateDir(
		targetStateDir,
		async ({ stateDir: fromDir }) => {
			const from = canonicalStateDir(fromDir);
			const to = canonicalStateDir(targetStateDir);
			if (samePath(from, to)) {
				return { ok: true, config: readLegacyConfig(legacyConfigPath).config };
			}
			if (!existsSync(from)) {
				return { ok: false, phase: "source-missing", code: "source-missing", reason: `${from} does not exist` };
			}

			const copyResult = await copyFn({ from, to, rename: io.rename, sleep: io.sleep });
			if (copyResult?.status !== "ok") {
				return {
					ok: false,
					phase: "copy",
					code: copyResult?.code ?? "copy-failed",
					reason: copyResult?.reason ?? "state copy failed",
					copy: copyResult,
				};
			}

			const siblingLedger = await copySiblingLedger(legacyLedgerPath, to, io);
			// L19 obligation 2: re-read the legacy JSON at migration time instead of
			// trusting the snapshot the bootstrap took.
			const freshConfig = readLegacyConfig(legacyConfigPath).config;
			const nextConfig = rewriteMigratedBins(freshConfig, from, to);

			return {
				ok: true,
				config: nextConfig,
				copy: copyResult,
				ledger: siblingLedger,
			};
		},
		options,
	);
}
