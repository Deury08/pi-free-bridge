// Tests for `core/migrate.mjs`, the state copy multi-host-bridge T2b1 introduces
// (multi-host-bridge S15).
//
// Run: node --test test/core-migrate.test.mjs
//
// T2b1 is a module and its tests; nothing calls it yet. So S15 is measured here
// directly, one test per rule: the copy leaves the source byte-for-byte intact,
// a binary a process is executing is copied rather than replaced, the pointer is
// not written, no process primitive is reachable from the module, a torn ledger
// is discarded instead of failing the migration, an interrupted copy is resumed
// by the next run and never looks complete, nothing in the source is deleted, and
// the report says what happened. The destination is also observed during the copy
// to prove no half-written file is ever visible under its final name.
//
// Safety (S8): the owner and this agent run on these models, and a relay is alive
// on 8788 next to this suite. Nothing here spawns, stops, signals or probes a
// process, opens a socket, or reads/writes a real layout: `HOME` points into a
// throwaway directory and every case builds both layouts inside it, so the real
// `~/.free-bridge/` and `~/.pi/agent/` are never touched. No test names a port.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";

// Resolve the scratch directory before HOME moves: tmpdir() honours HOME.
const scratch = mkdtempSync(join(tmpdir(), "pfb-core-migrate-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

const migrate = await import("../core/migrate.mjs");
const state = await import("../core/state.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

// ---------------------------------------------------------------------------
// Fixtures: a scratch home, one self-contained case per test
// ---------------------------------------------------------------------------

let caseCount = 0;

/** One self-contained case: its own source layout and its own destination. */
function caseLayout() {
	caseCount += 1;
	const root = join(scratch, "cases", String(caseCount));
	const layout = {
		root,
		home: join(root, "home"),
		from: join(root, "legacy"),
		to: join(root, "canonical"),
	};
	mkdirSync(layout.home, { recursive: true });
	return layout;
}

/** Deterministic bytes, so two runs produce the same layout. */
function bytes(length, seed) {
	const buffer = Buffer.allocUnsafe(length);
	for (let index = 0; index < length; index += 1) buffer[index] = (index * 31 + seed) % 251;
	return buffer;
}

const LEDGER = `${JSON.stringify({
	version: 1,
	egresses: { "203.0.113.7": { parked_until: 4_000_000_000_000, hits: 2, reason: "rate_limit" } },
})}\n`;

/** The real shape of the layout (S15): `bin/`, `warp/`, `run/`, `relay.mjs`, the
 *  config files and the per-IP ledger. Which of them exist is a per-case choice. */
function writeLayout(root, files) {
	for (const [rel, content] of Object.entries(files)) {
		const path = join(root, rel);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
}

/** The full layout, the one the migration has to handle on a real machine. */
const FULL_LAYOUT = {
	"bin/relay": bytes(64 * 1024, 7),
	"warp/warp-proxy": bytes(8 * 1024, 11),
	"warp/config.json": '{"mode":"auto"}\n',
	"run/relay.json": '{"pid":4242,"port":0}\n',
	"relay.mjs": "process.exit(0);\n",
	"quota-ledger.json": LEDGER,
};

const toPosix = (rel) => rel.split("\\").join("/");

const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** rel → kind, or `sha:size` for a file: byte-for-byte, name-for-name. */
function treeMap(root) {
	const out = {};
	const walk = (dir) => {
		const entries = readdirSync(dir, { withFileTypes: true });
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const abs = join(dir, entry.name);
			const rel = toPosix(relative(root, abs));
			if (entry.isSymbolicLink()) out[rel] = `link:${readlinkSync(abs)}`;
			else if (entry.isDirectory()) {
				out[rel] = "dir";
				walk(abs);
			} else out[rel] = `${sha(abs)}:${statSync(abs).size}`;
		}
	};
	walk(root);
	return out;
}

/** rel → mtime, for the rule that says the source is not rewritten. */
function mtimeMap(root) {
	const out = {};
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, entry.name);
			const rel = toPosix(relative(root, abs));
			out[rel] = statSync(abs).mtimeMs;
			if (entry.isDirectory()) walk(abs);
		}
	};
	walk(root);
	return out;
}

// ---------------------------------------------------------------------------
// S15.1 — copy, never move; the source layout stays the safety net
// ---------------------------------------------------------------------------

test("S15.1: the copy leaves the source byte-identical and complete", async () => {
	const layout = caseLayout();
	writeLayout(layout.from, FULL_LAYOUT);
	const sourceBefore = treeMap(layout.from);

	const report = await migrate.copyStateLayout({ from: layout.from, to: layout.to });

	assert.equal(report.status, "ok", report.reason);
	assert.equal(report.from, state.canonicalStateDir(layout.from));
	assert.equal(report.to, state.canonicalStateDir(layout.to));
	assert.deepEqual(treeMap(layout.from), sourceBefore, "not one byte or name of the source changes");

	// Everything the source had is in the destination, with the same bytes.
	const destination = treeMap(layout.to);
	const copied = Object.keys(destination).filter((rel) => rel !== migrate.MIGRATION_MARKER_NAME);
	assert.deepEqual(copied, Object.keys(sourceBefore), "the destination has exactly the source's entries");
	const sourceFiles = Object.keys(sourceBefore).filter((rel) => sourceBefore[rel] !== "dir");
	for (const rel of Object.keys(sourceBefore)) {
		assert.equal(destination[rel], sourceBefore[rel], `${rel} is byte-identical at the destination`);
	}
	assert.deepEqual(report.copied.slice().sort(), sourceFiles.slice().sort());
	assert.deepEqual(report.unchanged, []);
	assert.equal(migrate.isCopyComplete(layout.to), true, "a finished copy is marked complete");
	assert.equal(existsSync(migrate.migrationMarkerPath(layout.to)), false, "the marker is gone once the copy is complete");
});

// ---------------------------------------------------------------------------
// S15.2 — a binary a process is executing is copied, never replaced
// ---------------------------------------------------------------------------

test("S15.2: a binary a process is executing is copied, and the source inode keeps its bytes", async () => {
	const layout = caseLayout();
	writeLayout(layout.from, FULL_LAYOUT);
	const binary = join(layout.from, "bin", "relay");

	// Stand in for a running process: it holds this inode open and reads through
	// the descriptor. A move, a truncate or a replace-in-place would show up here.
	const fd = openSync(binary, "r");
	const before = Buffer.allocUnsafe(statSync(binary).size);
	try {
		readSync(fd, before, 0, before.length, 0);
		const report = await migrate.copyStateLayout({ from: layout.from, to: layout.to });
		assert.equal(report.status, "ok", report.reason);

		const after = Buffer.allocUnsafe(before.length);
		readSync(fd, after, 0, after.length, 0);
		assert.deepEqual(after, before, "the open inode still holds the same bytes");
		assert.deepEqual(readFileSync(join(layout.to, "bin", "relay")), before, "the copy is the same binary");
	} finally {
		closeSync(fd);
	}
});

// ---------------------------------------------------------------------------
// S15.3 — the caller writes the pointer, after this reports success
// ---------------------------------------------------------------------------

test("S15.3: the module never reads or writes the pointer", async () => {
	const layout = caseLayout();
	writeLayout(layout.from, FULL_LAYOUT);
	const pointer = `${JSON.stringify({ version: 1, stateDir: "…" })}\n`;
	mkdirSync(dirname(state.POINTER_PATH), { recursive: true });
	writeFileSync(state.POINTER_PATH, pointer);

	try {
		const report = await migrate.copyStateLayout({ from: layout.from, to: layout.to });
		assert.equal(report.status, "ok", report.reason);
		assert.equal(readFileSync(state.POINTER_PATH, "utf8"), pointer, "the pointer is the caller's to write");
		assert.equal(JSON.parse(readFileSync(state.POINTER_PATH, "utf8")).version, 1);
	} finally {
		rmSync(dirname(state.POINTER_PATH), { recursive: true, force: true });
	}

	// The same when there was no pointer to begin with: a copy does not create one.
	const fresh = caseLayout();
	writeLayout(fresh.from, FULL_LAYOUT);
	assert.equal((await migrate.copyStateLayout({ from: fresh.from, to: fresh.to })).status, "ok");
	assert.equal(existsSync(state.POINTER_PATH), false, "copying state never writes the pointer");
});

// ---------------------------------------------------------------------------
// S15.4 — never stop, restart or signal: no process primitive is reachable
// ---------------------------------------------------------------------------

test("S15.4: the module imports no process primitive and exposes no lifecycle", () => {
	const source = readFileSync(new URL("../core/migrate.mjs", import.meta.url), "utf8");
	const specifiers = [...source.matchAll(/^import[^"']*["']([^"']+)["']/gm)].map((match) => match[1]);

	assert.deepEqual(
		specifiers.slice().sort(),
		["./state.mjs", "node:crypto", "node:fs", "node:path"],
		"builtins and one core sibling, nothing else",
	);
	for (const banned of [
		"node:child_process",
		"node:net",
		"node:dns",
		"node:http",
		"node:worker_threads",
		"./relay.mjs",
		"./warp.mjs",
		"./relay-install.mjs",
	]) {
		assert.ok(!specifiers.includes(banned), `${banned} must not be reachable from the copy`);
	}
	assert.doesNotMatch(source, /\bimport\s*\(/, "no dynamic import can hide a lifecycle either");
	// The names are mentioned in the header comment on purpose; nothing calls them.
	for (const primitive of [
		"startRelay",
		"stopRelay",
		"installWarpBinary",
		"updateWarpBinary",
		"stopWarpProxy",
		"child_process",
		"spawn",
		"exec",
		"process\\.kill",
	]) {
		assert.doesNotMatch(source, new RegExp(`\\b${primitive}\\b\\s*\\(`), `${primitive} is not called`);
	}
	assert.equal(typeof migrate.copyStateLayout, "function");
	assert.equal(migrate.MIGRATION_MARKER_NAME, ".migration-incomplete");
	assert.deepEqual(migrate.MIGRATE_LEDGER_NAMES, ["quota-ledger.json", "pi-free-bridge-quota.json"]);
	assert.equal(typeof migrate.migrationMarkerPath, "function");
	assert.equal(typeof migrate.isCopyComplete, "function");
});

// ---------------------------------------------------------------------------
// S15.6 — a torn ledger is discarded, not a failed migration
// ---------------------------------------------------------------------------

test("S15.6: a torn ledger is discarded and reported, a whole one is copied", async () => {
	const torn = caseLayout();
	const tornLedger = LEDGER.slice(0, LEDGER.length - 25); // cut mid-write, as the relay would leave it
	writeLayout(torn.from, { ...FULL_LAYOUT, "quota-ledger.json": tornLedger });
	const tornSourceBefore = treeMap(torn.from);

	const tornReport = await migrate.copyStateLayout({ from: torn.from, to: torn.to });

	assert.equal(tornReport.status, "ok", "a heuristic cache never fails the migration");
	assert.equal(tornReport.ledger.status, "restarted");
	assert.equal(tornReport.ledger.discarded, true);
	assert.match(tornReport.ledger.reason, /quota-ledger\.json/, "the report names the file it dropped");
	assert.equal(existsSync(join(torn.to, "quota-ledger.json")), false, "the new side starts with no ledger");
	assert.ok(tornReport.copied.includes("bin/relay"), "everything else was still copied");
	assert.equal(migrate.isCopyComplete(torn.to), true, "a discarded ledger is not an incomplete copy");
	assert.deepEqual(treeMap(torn.from), tornSourceBefore, "the torn source ledger is left exactly as it was");
	assert.equal(
		readFileSync(join(torn.from, "quota-ledger.json"), "utf8"),
		tornLedger,
		"the source ledger is not repaired, truncated or deleted",
	);

	const whole = caseLayout();
	writeLayout(whole.from, FULL_LAYOUT);
	const wholeReport = await migrate.copyStateLayout({ from: whole.from, to: whole.to });

	assert.equal(wholeReport.status, "ok", wholeReport.reason);
	assert.equal(wholeReport.ledger.status, "copied");
	assert.equal(wholeReport.ledger.discarded, false);
	assert.deepEqual(wholeReport.ledger.paths, ["quota-ledger.json"]);
	assert.equal(readFileSync(join(whole.to, "quota-ledger.json"), "utf8"), LEDGER, "a ledger that parses is copied byte for byte");
	assert.equal(JSON.parse(readFileSync(join(whole.to, "quota-ledger.json"), "utf8")).version, 1);

	// A source layout with no ledger at all is not a torn one.
	const absent = caseLayout();
	writeLayout(absent.from, { "bin/relay": bytes(1024, 3) });
	const absentReport = await migrate.copyStateLayout({ from: absent.from, to: absent.to });
	assert.equal(absentReport.status, "ok", absentReport.reason);
	assert.equal(absentReport.ledger.status, "absent");
	assert.equal(absentReport.ledger.discarded, false);
});

// ---------------------------------------------------------------------------
// S15.7 — an interrupted copy is resumed, and never looks complete
// ---------------------------------------------------------------------------

test("S15.7: an interrupted copy is never complete and the next run finishes it", async () => {
	const layout = caseLayout();
	writeLayout(layout.from, FULL_LAYOUT);
	const sourceBefore = treeMap(layout.from);

	// A file that cannot be renamed into place: the copy stops partway, exactly as
	// a full disk or a locked destination would.
	const blocked = join(layout.to, "relay.mjs");
	const interrupted = await migrate.copyStateLayout({
		from: layout.from,
		to: layout.to,
		rename: (from, to) => {
			if (to === blocked) throw new Error("the destination is locked");
			return renameSync(from, to);
		},
	});

	assert.equal(interrupted.status, "failed");
	assert.equal(interrupted.code, "copy-failed");
	assert.match(interrupted.reason, /relay\.mjs/);
	assert.equal(migrate.isCopyComplete(layout.to), false, "a partial destination must never look complete");
	assert.equal(existsSync(migrate.migrationMarkerPath(layout.to)), true, "the marker is what says so");
	assert.equal(existsSync(blocked), false, "the file that could not be placed is not there");
	assert.equal(existsSync(join(layout.to, "bin", "relay")), true, "what was copied is kept, not thrown away");
	assert.deepEqual(treeMap(layout.from), sourceBefore, "a failed copy still leaves the source untouched");
	const leftovers = readdirSync(layout.to).filter((name) => name.includes(".pfb-migrate"));
	assert.deepEqual(leftovers, [], "a failed copy leaves no staging file behind");

	// The rerun: it finishes the job and reuses what was already there.
	const resumed = await migrate.copyStateLayout({ from: layout.from, to: layout.to });

	assert.equal(resumed.status, "ok", resumed.reason);
	assert.ok(resumed.unchanged.includes("bin/relay"), "the work the first run did is not redone");
	assert.ok(resumed.copied.includes("relay.mjs"), "the file the first run could not place is copied now");
	assert.deepEqual(
		Object.keys(treeMap(layout.to)).filter((rel) => rel !== migrate.MIGRATION_MARKER_NAME).sort(),
		Object.keys(sourceBefore).sort(),
		"the resumed copy has the whole layout",
	);
	assert.equal(migrate.isCopyComplete(layout.to), true, "the finished copy is complete");

	// And a third run on a finished destination is a no-op that still succeeds.
	const again = await migrate.copyStateLayout({ from: layout.from, to: layout.to });
	assert.equal(again.status, "ok", again.reason);
	assert.deepEqual(again.copied.filter((rel) => rel !== "quota-ledger.json"), [], "nothing left to copy");
});

// ---------------------------------------------------------------------------
// S15.8 — nothing in the source directory is deleted
// ---------------------------------------------------------------------------

test("S15.8: no run deletes, moves or rewrites anything in the source", async () => {
	const layout = caseLayout();
	writeLayout(layout.from, FULL_LAYOUT);
	const sourceBefore = treeMap(layout.from);
	const mtimesBefore = mtimeMap(layout.from);

	await migrate.copyStateLayout({ from: layout.from, to: layout.to });
	await migrate.copyStateLayout({ from: layout.from, to: layout.to });
	await migrate.copyStateLayout({ from: layout.from, to: join(layout.root, "third") });

	const sourceAfter = treeMap(layout.from);
	assert.deepEqual(sourceAfter, sourceBefore, "the source layout is still complete and unchanged");
	assert.deepEqual(
		Object.keys(sourceAfter).sort(),
		Object.keys(sourceBefore).sort(),
		"not one entry was deleted from the source",
	);
	assert.deepEqual(mtimeMap(layout.from), mtimesBefore, "the source files were read, never rewritten");
});

// ---------------------------------------------------------------------------
// S15 (T2b1 rule 8) — the report is something the caller can act on
// ---------------------------------------------------------------------------

test("S15 (T2b1 rule 8): the report says what was copied, whether the ledger restarted, and why it failed", async () => {
	const layout = caseLayout();
	writeLayout(layout.from, { "bin/relay": bytes(256, 5), "run/relay.json": '{"pid":1}\n' });

	const ok = await migrate.copyStateLayout({ from: layout.from, to: layout.to });
	assert.deepEqual(Object.keys(ok).sort(), [
		"copied",
		"from",
		"ledger",
		"skipped",
		"status",
		"to",
		"unchanged",
	]);
	assert.deepEqual(ok.copied.sort(), ["bin/relay", "run/relay.json"]);
	assert.deepEqual(Object.keys(ok.ledger).sort(), ["discarded", "paths", "status"]);
	assert.deepEqual(ok.skipped, []);

	const missing = await migrate.copyStateLayout({ from: join(layout.root, "nothing"), to: layout.to });
	assert.equal(missing.status, "failed");
	assert.equal(missing.code, "source-missing");
	assert.match(missing.reason, /does not exist/);
	assert.deepEqual(missing.copied, [], "a failure reports the work it did, which is none");

	const same = await migrate.copyStateLayout({ from: layout.from, to: layout.from });
	assert.equal(same.status, "failed");
	assert.equal(same.code, "same-path");

	const nested = await migrate.copyStateLayout({ from: layout.from, to: join(layout.from, "bin") });
	assert.equal(nested.status, "failed");
	assert.equal(nested.code, "overlapping-paths");
	assert.match(nested.reason, /contain each other/);

	const nothing = await migrate.copyStateLayout({});
	assert.equal(nothing.status, "failed");
	assert.equal(nothing.code, "missing-path");

	// A destination that cannot be written is named as such, not as a copy failure.
	const unwritable = join(layout.root, "not-a-directory");
	writeFileSync(unwritable, "x");
	const blocked = await migrate.copyStateLayout({ from: layout.from, to: unwritable });
	assert.equal(blocked.status, "failed");
	assert.equal(blocked.code, "destination-unwritable");
	assert.match(blocked.reason, /not-a-directory/);
});

// ---------------------------------------------------------------------------
// An absent subdirectory is not an error
// ---------------------------------------------------------------------------

test("an absent subdirectory, an absent relay script and an empty layout are not errors", async () => {
	const partial = caseLayout();
	writeLayout(partial.from, { "bin/relay": bytes(512, 9) });

	const report = await migrate.copyStateLayout({ from: partial.from, to: partial.to });
	assert.equal(report.status, "ok", report.reason);
	assert.deepEqual(report.copied, ["bin/relay"]);
	assert.equal(existsSync(join(partial.to, "warp")), false, "a subdirectory the source lacks is not invented");
	assert.equal(existsSync(join(partial.to, "run")), false);

	const empty = caseLayout();
	mkdirSync(empty.from, { recursive: true });
	const emptyReport = await migrate.copyStateLayout({ from: empty.from, to: empty.to });
	assert.equal(emptyReport.status, "ok", emptyReport.reason);
	assert.deepEqual(emptyReport.copied, []);
	assert.equal(migrate.isCopyComplete(empty.to), true);
});

// ---------------------------------------------------------------------------
// The destination never shows a half-written file
// ---------------------------------------------------------------------------

test("the destination never shows a half-written file under its final name", async () => {
	const layout = caseLayout();
	writeLayout(layout.from, FULL_LAYOUT);
	const stagedSuffix = ".pfb-migrate.tmp";
	const violations = [];
	const observed = [];

	// Look at the destination every time a file is about to be moved into place:
	// whatever is already there under a final name must be whole. Our own staging
	// names are excluded — they are the file being written, not the visible one.
	const inspect = () => {
		if (!existsSync(layout.to)) return;
		for (const rel of Object.keys(treeMap(layout.to))) {
			if (rel.includes(stagedSuffix)) continue;
			if (rel === migrate.MIGRATION_MARKER_NAME) continue;
			observed.push(rel);
			const source = join(layout.from, rel);
			const destination = join(layout.to, rel);
			if (!existsSync(source)) {
				violations.push(`${rel} is at the destination but not in the source`);
				continue;
			}
			const sourceStat = statSync(source);
			const destinationStat = statSync(destination);
			if (sourceStat.isFile() && sourceStat.size !== destinationStat.size) {
				violations.push(`${rel} is visible with ${destinationStat.size} of ${sourceStat.size} bytes`);
			} else if (sourceStat.isFile() && sha(source) !== sha(destination)) {
				violations.push(`${rel} is visible with bytes that are not the source's`);
			}
		}
	};

	const report = await migrate.copyStateLayout({
		from: layout.from,
		to: layout.to,
		rename: (from, to) => {
			const moved = renameSync(from, to);
			inspect();
			return moved;
		},
	});

	assert.equal(report.status, "ok", report.reason);
	assert.deepEqual(violations, [], "no reader could have seen a partial file");
	assert.ok(observed.length > 0, "the check actually ran while files were landing");
	assert.ok(
		report.copied.every((rel) => rel === "quota-ledger.json" || observed.includes(rel)),
		"every copied file was observed whole",
	);
});

// ---------------------------------------------------------------------------
// T2b3 — turning the migration on (S15, L19, L22, L23)
// ---------------------------------------------------------------------------

/** Build a full self-contained T2b3 scratch home: legacy layout + legacy JSON
 *  + sibling ledger + canonical pointer pointing at the legacy layout. */
function migrationHome() {
	const layout = caseLayout();
	const pointerPath = join(layout.to, "config.json");
	const lockPath = join(layout.to, "config.json.lock");
	const legacyConfigPath = join(layout.home, ".pi", "agent", "pi-free-bridge.json");
	const legacyLedgerPath = join(layout.home, ".pi", "agent", "pi-free-bridge-quota.json");
	const legacyDir = join(layout.home, ".pi", "agent", "pi-free-bridge");
	const canonicalDir = layout.to;
	const legacyRelayBin = join(legacyDir, "bin", "relay");
	const legacyWarpBin = join(legacyDir, "warp", "warp-proxy");
	const canonicalRelayBin = join(canonicalDir, "bin", "relay");
	const canonicalWarpBin = join(canonicalDir, "warp", "warp-proxy");

	writeLayout(legacyDir, FULL_LAYOUT);
	mkdirSync(dirname(legacyConfigPath), { recursive: true });
	writeFileSync(
		legacyConfigPath,
		JSON.stringify({
			sessionId: "ses_live",
			warpEnabled: "on",
			wireMode: "v2",
			relayBin: legacyRelayBin,
			warpBin: legacyWarpBin,
		}),
	);
	writeFileSync(legacyLedgerPath, LEDGER);
	mkdirSync(dirname(pointerPath), { recursive: true });
	// Bootstrap took a stale snapshot earlier (L19 obligation 2).
	writeFileSync(
		pointerPath,
		JSON.stringify({
			version: 1,
			stateDir: legacyDir,
			sessionId: "ses_stale",
			warpEnabled: "off",
			wireMode: "v1",
			relayBin: legacyRelayBin,
			warpBin: legacyWarpBin,
		}),
	);
	return {
		layout,
		pointerPath,
		lockPath,
		legacyConfigPath,
		legacyLedgerPath,
		legacyDir,
		canonicalDir,
		legacyRelayBin,
		legacyWarpBin,
		canonicalRelayBin,
		canonicalWarpBin,
		options: {
			path: pointerPath,
			lockPath,
			legacyStateDir: legacyDir,
			legacyConfigPath,
			legacyLedgerPath,
			canonicalStateDir: canonicalDir,
		},
	};
}

test("T2b3: pending migration copies, carries sibling ledger, re-reads fresh config, rewrites bin paths, and repoints", async () => {
	const env = migrationHome();
	const legacyBefore = treeMap(env.legacyDir);
	const legacyJsonBefore = readFileSync(env.legacyConfigPath, "utf8");
	const legacyLedgerBefore = readFileSync(env.legacyLedgerPath, "utf8");

	const res = await migrate.migrateLegacyState(env.options);

	assert.equal(res.status, "migrated", res.reason);
	assert.equal(res.migrated, true);
	assert.equal(res.stateDir, state.canonicalStateDir(env.canonicalDir));
	// S15.1 / S15.8: legacy tree, JSON, and sibling ledger are untouched.
	assert.deepEqual(treeMap(env.legacyDir), legacyBefore, "legacy directory stays intact");
	assert.equal(readFileSync(env.legacyConfigPath, "utf8"), legacyJsonBefore, "legacy JSON stays intact");
	assert.equal(readFileSync(env.legacyLedgerPath, "utf8"), legacyLedgerBefore, "legacy ledger stays intact");
	// L22: sibling ledger carried into canonical dir.
	assert.equal(res.ledger?.status, "copied");
	assert.equal(readFileSync(join(env.canonicalDir, "quota-ledger.json"), "utf8"), LEDGER);
	// L19 + obligation 3: fresh config re-read, relayBin & warpBin rewritten after verified copy.
	const pointer = JSON.parse(readFileSync(env.pointerPath, "utf8"));
	assert.equal(pointer.version, 1);
	assert.equal(pointer.stateDir, state.canonicalStateDir(env.canonicalDir));
	assert.equal(pointer.sessionId, "ses_live", "re-read fresh legacy config, not bootstrap snapshot");
	assert.equal(pointer.warpEnabled, "on");
	assert.equal(pointer.wireMode, "v2");
	assert.equal(pointer.relayBin, state.canonicalStateDir(env.canonicalRelayBin));
	assert.equal(pointer.warpBin, state.canonicalStateDir(env.canonicalWarpBin));
	assert.equal(existsSync(pointer.relayBin), true);
	assert.equal(existsSync(pointer.warpBin), true);
});

test("T2b3 (S15.6 / L22): a torn sibling ledger is discarded without failing the migration", async () => {
	const env = migrationHome();
	const torn = LEDGER.slice(0, LEDGER.length - 20);
	writeFileSync(env.legacyLedgerPath, torn);

	const res = await migrate.migrateLegacyState(env.options);

	assert.equal(res.status, "migrated", res.reason);
	assert.equal(res.ledger?.status, "restarted");
	assert.equal(res.ledger?.discarded, true);
	assert.equal(existsSync(join(env.canonicalDir, "quota-ledger.json")), false, "torn ledger was discarded");
	assert.equal(readFileSync(env.legacyLedgerPath, "utf8"), torn, "source ledger untouched");
});

test("T2b3 (S15.3 / S15.7): a copy failure leaves the pointer on legacy and retries cleanly next run", async () => {
	const env = migrationHome();
	let calls = 0;
	const failFirst = await migrate.migrateLegacyState({
		...env.options,
		copy: async () => {
			calls += 1;
			return { status: "failed", code: "copy-failed", reason: "disk full" };
		},
	});

	assert.equal(failFirst.status, "failed");
	assert.equal(failFirst.migrated, false);
	assert.equal(calls, 1);
	const pointerAfterFail = JSON.parse(readFileSync(env.pointerPath, "utf8"));
	assert.equal(pointerAfterFail.stateDir, env.legacyDir, "pointer stayed on legacy");
	assert.equal(pointerAfterFail.relayBin, env.legacyRelayBin, "bins not rewritten on failed copy");

	const retry = await migrate.migrateLegacyState(env.options);
	assert.equal(retry.status, "migrated", retry.reason);
	const pointerAfterRetry = JSON.parse(readFileSync(env.pointerPath, "utf8"));
	assert.equal(pointerAfterRetry.stateDir, state.canonicalStateDir(env.canonicalDir));
	assert.equal(pointerAfterRetry.relayBin, state.canonicalStateDir(env.canonicalRelayBin));
});

test("T2b3 (no-op proof): once the pointer names canonical, startup migration is a no-op", async () => {
	const env = migrationHome();
	const first = await migrate.migrateLegacyState(env.options);
	assert.equal(first.status, "migrated");

	const pointerBefore = readFileSync(env.pointerPath, "utf8");
	let copyCalled = false;
	const second = await migrate.migrateLegacyState({
		...env.options,
		copy: async () => {
			copyCalled = true;
			return { status: "ok" };
		},
	});

	assert.equal(second.status, "noop");
	assert.equal(second.migrated, false);
	assert.equal(copyCalled, false, "must not copy once migrated");
	assert.equal(readFileSync(env.pointerPath, "utf8"), pointerBefore, "must not rewrite pointer");
});

