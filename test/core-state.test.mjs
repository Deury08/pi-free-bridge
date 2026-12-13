// Tests for `core/state.mjs`, the single state pointer multi-host-bridge T2a
// introduces (S6, S7, S10, S11).
//
// Run: node --test test/core-state.test.mjs
//
// S10 is the specification here, one test per rule: the pointer always lives at
// `~/.free-bridge/config.json`, is read without a lock and written under an
// explicit `O_EXCL` lock with a PID, is double-checked after the lock, has its
// `stateDir` canonicalized, is deduced exactly once during bootstrap, is treated
// as absent when unparseable, wins over everything when it exists, and never
// lets the existence of a directory stand in for migration (rule 12). S11 adds
// the hardening those tests measure: stale-lock reclaim, rename retry, a version
// field, a bounded wait, and one config file.
//
// Safety (S8): the owner and this agent run on these models, and a relay is alive
// on 8788 next to this suite. Nothing here touches it. No test spawns, kills or
// probes a process, opens a socket, downloads anything, or names a real binary.
// `HOME` points into a throwaway directory, every case gets its own subdirectory
// inside it, and the real `~/.free-bridge` and `~/.pi/agent` are never read or
// written. `isPidAlive` is injected wherever a pid's liveness would otherwise be
// a guess, so no test depends on a pid that happens to be free on this machine.
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Resolve the scratch directory before HOME moves: tmpdir() honours HOME.
const scratch = mkdtempSync(join(tmpdir(), "pfb-core-state-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

const state = await import("../core/state.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let caseCount = 0;

/** One self-contained case: its own pointer, its own legacy layout, its own
 *  canonical directory. Nothing is shared between cases, so no case can see
 *  another's pointer or lock. */
function caseLayout() {
	caseCount += 1;
	const root = join(scratch, "cases", String(caseCount));
	const home = join(root, "home");
	const legacy = join(root, "legacy");
	mkdirSync(home, { recursive: true });
	const layout = {
		root,
		home,
		pointer: join(home, ".free-bridge", "config.json"),
		lock: join(home, ".free-bridge", "config.json.lock"),
		canonicalDir: join(home, ".free-bridge"),
		legacyDir: join(legacy, "pi-free-bridge"),
		legacyConfig: join(legacy, "pi-free-bridge.json"),
	};
	// Every entry point takes the same fixture, so a case can never fall back to
	// the module-level paths and reach the real home by accident.
	layout.options = {
		path: layout.pointer,
		canonicalStateDir: layout.canonicalDir,
		legacyStateDir: layout.legacyDir,
		legacyConfigPath: layout.legacyConfig,
	};
	return layout;
}

const writeFile = (path, body) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, body, "utf8");
	return path;
};

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Every file under a directory, relative, so "nothing was written" is a fact. */
const tree = (dir) => {
	if (!existsSync(dir)) return [];
	const found = [];
	const walk = (current, prefix) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(join(current, entry.name), relative);
			else found.push(relative);
		}
	};
	walk(dir, "");
	return found.sort();
};

// ---------------------------------------------------------------------------
// The module is host-neutral
// ---------------------------------------------------------------------------

test("core/state.mjs imports Node builtins and core siblings only", () => {
	const source = readFileSync(new URL("../core/state.mjs", import.meta.url), "utf8");
	const specifiers = [...source.matchAll(/^import[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
	assert.ok(specifiers.length > 0, "the module must declare its imports");
	for (const specifier of specifiers) {
		assert.match(specifier, /^(node:|\.\/)/, `${specifier} is neither a Node builtin nor a core sibling`);
		assert.doesNotMatch(specifier, /index\.ts/, "a .mjs module cannot import the TypeScript adapter");
		assert.doesNotMatch(specifier, /@earendil-works/, "the core must not depend on Pi");
	}
	assert.doesNotMatch(source, /from\s+["'][^"']*relay\.mjs["']/, "the pointer must not pull the relay lifecycle in");
});

test("S10 rule 1: the pointer is always ~/.free-bridge/config.json, and it carries a version", () => {
	// S10.1 and S11.8: the location never moves and the format can evolve.
	assert.equal(state.POINTER_VERSION, 1);
	assert.equal(state.POINTER_PATH, join(scratch, ".free-bridge", "config.json"));
	assert.equal(state.POINTER_DIR, join(scratch, ".free-bridge"));
	assert.equal(state.POINTER_LOCK_PATH, join(scratch, ".free-bridge", "config.json.lock"));
	assert.equal(state.CANONICAL_STATE_DIR, join(scratch, ".free-bridge"));
	assert.equal(state.LEGACY_STATE_DIR, join(scratch, ".pi", "agent", "pi-free-bridge"));
	assert.equal(state.LEGACY_CONFIG_PATH, join(scratch, ".pi", "agent", "pi-free-bridge.json"));
});

// ---------------------------------------------------------------------------
// S10 rule 3 — reading needs no lock, writing always takes it
// ---------------------------------------------------------------------------

test("S10 rule 3: the pointer is read without the lock, even while someone holds it", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");
	const created = await state.bootstrapPointer(layout.options);
	assert.equal(created.status, "created");
	assert.equal(existsSync(layout.lock), false, "the writer releases the lock");

	// A live holder: a lock file with this very pid. A reader has no business
	// waiting for it, because the rename guarantees it sees a whole file.
	writeFile(layout.lock, `${JSON.stringify({ pid: process.pid })}\n`);

	const read = state.readPointer({ path: layout.pointer });
	assert.equal(read.status, "ok");
	assert.equal(read.stateDir, state.canonicalStateDir(layout.legacyDir), "the recorded location is canonicalized on read");

	// Because the pointer exists, the lock is not even touched: the answer is one
	// atomic file read, so a bootstrap during somebody else's write still obeys.
	const second = await state.bootstrapPointer({ ...layout.options, timeoutMs: 40, retryDelayMs: 10 });
	assert.equal(second.status, "ok");
	assert.equal(second.created, false, "an existing pointer is read, not rewritten");
	assert.equal(existsSync(layout.lock), true, "a reader never waits for, or removes, the writer's lock");
});

test("S10 rule 3 / S11.1: a write takes the lock, and a held lock stops it without a partial file", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");
	writeFile(layout.lock, `${JSON.stringify({ pid: process.pid })}\n`);
	const before = tree(layout.home);

	const busy = await state.bootstrapPointer({ ...layout.options, timeoutMs: 40, retryDelayMs: 10 });

	assert.equal(busy.status, "busy");
	assert.equal(busy.created, false);
	assert.deepEqual(tree(layout.home), before, "a refused write leaves no pointer, lock or staged file behind");
	assert.equal(existsSync(layout.pointer), false);
});

test("S11.1: O_EXCL is the exclusion — two bootstraps racing produce exactly one pointer", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");

	// Both calls see "no pointer" first; only one may win the lock. The loser has
	// to double-check and obey, not write a second time (S11.2).
	const [first, second] = await Promise.all([
		state.bootstrapPointer({ ...layout.options, timeoutMs: 3000, retryDelayMs: 5 }),
		state.bootstrapPointer({ ...layout.options, timeoutMs: 3000, retryDelayMs: 5 }),
	]);

	const statuses = [first.status, second.status].sort();
	assert.deepEqual(statuses, ["created", "ok"], "one creates, the other obeys");
	assert.equal(existsSync(layout.lock), false, "both released the lock");
	assert.equal(`${first.stateDir}`, `${second.stateDir}`, "both agree on one answer");

	const onDisk = readJson(layout.pointer);
	assert.equal(onDisk.version, state.POINTER_VERSION);
	assert.equal(onDisk.stateDir, state.canonicalStateDir(layout.legacyDir));
});

test("S11.1: a stale lock is reclaimed, never obeyed forever", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");
	// A pid nobody injected as alive: deterministic, and no real process is named.
	writeFile(layout.lock, `${JSON.stringify({ pid: 424242 })}\n`);

	const created = await state.bootstrapPointer({
		...layout.options,
		timeoutMs: 500,
		retryDelayMs: 5,
		isPidAlive: () => false,
	});

	assert.equal(created.status, "created", "the dead owner's lock does not block the machine");
	assert.equal(existsSync(layout.lock), false, "the stale lock is gone, not piled up");
	assert.equal(readJson(layout.pointer).stateDir, state.canonicalStateDir(layout.legacyDir));
});

test("S11.1: a lock with no pid is waited for, never stolen while it may be alive", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");
	// `O_EXCL` creates the file before the pid is written: an empty lock can be a
	// live lock mid-creation, so time — not content — decides.
	writeFile(layout.lock, "");

	const fresh = await state.bootstrapPointer({ ...layout.options, timeoutMs: 40, retryDelayMs: 10 });
	assert.equal(fresh.status, "busy", "a lock written a moment ago is obeyed");
	assert.equal(fresh.created, false);

	const longDead = await state.bootstrapPointer({
		...layout.options,
		timeoutMs: 500,
		retryDelayMs: 5,
		now: () => Date.now() + 60 * 60 * 1000,
	});
	assert.equal(longDead.status, "created", "an hour-old empty lock is dead by definition");
	assert.equal(existsSync(layout.lock), false);
});

test("S11.2: after taking the lock the pointer is re-read and the winner is obeyed", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");
	// Hold the lock with this pid so the bootstrap's first read happens before
	// anybody writes — exactly the race double-checked locking exists for.
	writeFile(layout.lock, `${JSON.stringify({ pid: process.pid })}\n`);

	const pending = state.bootstrapPointer({ ...layout.options, timeoutMs: 5000, retryDelayMs: 10 });

	// The other process wins while we wait: it writes a pointer naming a directory
	// nobody would deduce from this fixture, then releases the lock.
	await new Promise((done) => setTimeout(done, 100));
	const winner = join(layout.root, "winner-state");
	const winnerBytes = `${JSON.stringify({ version: state.POINTER_VERSION, stateDir: winner, relayBin: "/winner" }, null, 2)}\n`;
	writeFile(layout.pointer, winnerBytes);
	rmSync(layout.lock, { force: true });

	const result = await pending;

	assert.equal(result.status, "ok");
	assert.equal(result.created, false, "the second writer must not write");
	assert.equal(result.doubleChecked, true, "the re-read under the lock is what produced that answer");
	assert.equal(result.stateDir, state.canonicalStateDir(winner));
	assert.equal(readFileSync(layout.pointer, "utf8"), winnerBytes, "the winner's bytes are untouched");
});

// ---------------------------------------------------------------------------
// S10 rule 8 — the bootstrap deduction, once
// ---------------------------------------------------------------------------

test("S10 rule 8: the five cases of the bootstrap table, directory first and JSON second", async () => {
	const sign = (config) => (config ? `${JSON.stringify(config, null, 2)}\n` : undefined);

	// case 1: directory + JSON with a path → the old layout, and the declared
	// `relayBin` is respected (S10.2: location and executable are two fields).
	const normal = caseLayout();
	writeFile(normal.legacyDir + "/keep.txt", "state");
	writeFile(normal.legacyConfig, sign({ relayBin: "/opt/relay", warpEnabled: "auto" }));
	const c1 = await state.bootstrapPointer(normal.options);
	assert.equal(c1.status, "created");
	assert.equal(c1.stateDir, state.canonicalStateDir(normal.legacyDir));
	assert.deepEqual(c1.deduced, { layout: "legacy", legacyLayout: true, legacyConfig: true });
	assert.deepEqual(readJson(normal.pointer), {
		relayBin: "/opt/relay",
		warpEnabled: "auto",
		version: state.POINTER_VERSION,
		stateDir: state.canonicalStateDir(normal.legacyDir),
	});

	// case 2: directory + a JSON that declares no path → the directory already
	// answered where; the JSON only contributes behaviour, and an older JSON is
	// not an error (L12).
	const oldJson = caseLayout();
	writeFile(oldJson.legacyDir + "/keep.txt", "state");
	writeFile(oldJson.legacyConfig, sign({ wireMode: "v1" }));
	const c2 = await state.bootstrapPointer(oldJson.options);
	assert.equal(c2.stateDir, state.canonicalStateDir(oldJson.legacyDir));
	assert.deepEqual(readJson(oldJson.pointer), {
		wireMode: "v1",
		version: state.POINTER_VERSION,
		stateDir: state.canonicalStateDir(oldJson.legacyDir),
	});

	// case 3: directory, no JSON → state present, config lost: defaults, and the
	// state is not thrown away because the config is missing.
	const lostConfig = caseLayout();
	writeFile(lostConfig.legacyDir + "/keep.txt", "state");
	const c3 = await state.bootstrapPointer(lostConfig.options);
	assert.equal(c3.stateDir, state.canonicalStateDir(lostConfig.legacyDir));
	assert.deepEqual(readJson(lostConfig.pointer), {
		version: state.POINTER_VERSION,
		stateDir: state.canonicalStateDir(lostConfig.legacyDir),
	});

	// case 4: JSON with a path, directory deleted → the new layout, keeping the
	// executable the JSON declared.
	const orphan = caseLayout();
	writeFile(orphan.legacyConfig, sign({ relayBin: "/opt/relay" }));
	const c4 = await state.bootstrapPointer(orphan.options);
	assert.equal(c4.stateDir, state.canonicalStateDir(orphan.canonicalDir));
	assert.equal(c4.deduced.layout, "canonical");
	assert.equal(readJson(orphan.pointer).relayBin, "/opt/relay", "relayBin is not part of the location");

	// case 5: neither → a new installation writes the canonical layout.
	const fresh = caseLayout();
	const c5 = await state.bootstrapPointer(fresh.options);
	assert.equal(c5.stateDir, state.canonicalStateDir(fresh.canonicalDir));
	assert.deepEqual(readJson(fresh.pointer), {
		version: state.POINTER_VERSION,
		stateDir: state.canonicalStateDir(fresh.canonicalDir),
	});
});

test("S10 rule 12: the canonical directory existing is not evidence of anything", async () => {
	// S9 materializes relay.mjs into `~/.free-bridge/` before any pointer exists.
	// A bootstrap that read that directory as "migrated" would lose the legacy
	// state, so only `config.json` may decide.
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/bin/relay-linux-x64", "legacy");
	writeFile(join(layout.canonicalDir, "relay.mjs"), "S9 already placed this");

	const report = state.describeState(layout.options);
	assert.equal(report.pointerStatus, "absent");
	assert.equal(report.mode, "unknown");
	assert.equal(report.migrationPending, true, "the migration has not happened; a directory proves nothing");

	const created = await state.bootstrapPointer(layout.options);
	assert.equal(created.deduced.layout, "legacy", "the legacy directory decides where, not the new one");
	assert.equal(created.stateDir, state.canonicalStateDir(layout.legacyDir));
	assert.equal(readJson(layout.pointer).stateDir, state.canonicalStateDir(layout.legacyDir));
});

test("S10 rule 8: the deduction happens once and is never asked again", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");
	const first = await state.bootstrapPointer(layout.options);
	assert.equal(first.status, "created");
	const bytesAfterFirst = readFileSync(layout.pointer, "utf8");

	// The world changes underneath: the legacy layout disappears and a canonical
	// one appears. The pointer already answered, so nothing may be re-deduced.
	rmSync(layout.legacyDir, { recursive: true, force: true });
	writeFile(join(layout.canonicalDir, "bin/relay-linux-x64"), "new");

	const again = await state.bootstrapPointer(layout.options);
	assert.equal(again.status, "ok");
	assert.equal(again.created, false);
	assert.equal(again.stateDir, state.canonicalStateDir(layout.legacyDir), "the pointer still names the old layout");
	assert.equal(readFileSync(layout.pointer, "utf8"), bytesAfterFirst, "an existing pointer is never rewritten");

	const resolved = await state.resolveStateDir(layout.options);
	assert.equal(resolved.mode, "legacy");
	assert.equal(resolved.migrationPending, true);
});

// ---------------------------------------------------------------------------
// S10 rule 11 — an existing pointer wins, and an unparseable one is absent
// ---------------------------------------------------------------------------

test("S10 rule 11: the pointer wins even when the directory it names is gone — recreated empty, never a fallback", async () => {
	const layout = caseLayout();
	const gone = join(layout.root, "moved-away", "state");
	writeFile(layout.legacyDir + "/keep.txt", "legacy");
	writeFile(layout.pointer, `${JSON.stringify({ version: state.POINTER_VERSION, stateDir: gone })}\n`);

	const resolved = await state.resolveStateDir(layout.options);

	assert.equal(resolved.status, "ok");
	assert.equal(resolved.created, false);
	assert.equal(resolved.stateDir, state.canonicalStateDir(gone), "the missing directory is obeyed, not replaced");
	assert.equal(resolved.mode, "legacy");
	const ensured = state.ensureStateDir(resolved.stateDir);
	assert.equal(ensured.status, "ok");
	assert.deepEqual(tree(gone), [], "recreated empty");
	assert.deepEqual(tree(layout.legacyDir), ["keep.txt"], "the other layout is never touched");
});

test("S10 rule 11: a pointer that does not parse is treated as absent and bootstrapped under the lock", async () => {
	for (const body of ["{ this is not json", "[]", JSON.stringify({ version: 1 }), JSON.stringify({ stateDir: "" })]) {
		const layout = caseLayout();
		writeFile(layout.legacyDir + "/keep.txt", "state");
		writeFile(layout.pointer, body);

		const read = state.readPointer({ path: layout.pointer });
		assert.equal(read.status, "unparseable", `${body} is not a pointer`);
		assert.equal(existsSync(layout.lock), false, "reading never creates a lock");

		const created = await state.bootstrapPointer(layout.options);
		assert.equal(created.status, "created", `${body} must not block the bootstrap`);
		assert.equal(created.stateDir, state.canonicalStateDir(layout.legacyDir));
		assert.equal(readJson(layout.pointer).version, state.POINTER_VERSION);
	}
});

// ---------------------------------------------------------------------------
// S11.10 — canonicalization
// ---------------------------------------------------------------------------

test("S11.10: stateDir is expanded, made absolute and has its symlinks resolved", async (t) => {
	const layout = caseLayout();
	const real = join(layout.root, "real-state");
	mkdirSync(join(real, "bin"), { recursive: true });

	// `~` and a relative path both resolve against the home directory, never
	// against a process's working directory: two hosts must not disagree.
	assert.equal(state.canonicalStateDir("~/state/here"), join(realpathSync(scratch), "state", "here"));
	assert.equal(state.canonicalStateDir("state/here"), join(realpathSync(scratch), "state", "here"));
	assert.equal(state.canonicalStateDir(`~${join("/", "state")}`), join(realpathSync(scratch), "state"));

	const link = join(layout.root, "linked-state");
	try {
		symlinkSync(real, link, "dir");
	} catch (err) {
		if (err?.code === "EPERM" || err?.code === "EACCES") {
			t.skip("this platform does not allow creating a symlink without extra privileges");
			return;
		}
		throw err;
	}

	const throughLink = state.canonicalStateDir(join(link, "bin"));
	assert.equal(throughLink, join(realpathSync(real), "bin"), "a symlinked stateDir resolves to the real directory");
	assert.equal(state.canonicalStateDir(join(link, "bin")), state.canonicalStateDir(join(real, "bin")));

	// The recorded value stays as the human wrote it; the resolved one is what the
	// API answers, so an editor that follows the link cannot fork the layout.
	writeFile(layout.pointer, `${JSON.stringify({ version: state.POINTER_VERSION, stateDir: join(link, "bin") })}\n`);
	const read = state.readPointer({ path: layout.pointer });
	assert.equal(read.pointer.stateDir, join(link, "bin"));
	assert.equal(read.stateDir, join(realpathSync(real), "bin"));
});

test("S11.10: the mode is decided by the directory, never by the executable path", () => {
	const layout = caseLayout();
	assert.equal(state.stateMode(layout.canonicalDir, layout.canonicalDir), "canonical");
	assert.equal(state.stateMode(state.canonicalStateDir(layout.canonicalDir), layout.canonicalDir), "canonical");
	assert.equal(state.stateMode(layout.legacyDir, layout.canonicalDir), "legacy");
	// The module default is the S6 layout every host resolves without options.
	assert.equal(state.stateMode(state.CANONICAL_STATE_DIR), "canonical");
});

// ---------------------------------------------------------------------------
// S10 rules 5, 9 — an abort leaves nothing behind
// ---------------------------------------------------------------------------

test("S10 rule 5 / S11.5: a rename that never succeeds aborts and leaves no file behind", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");
	let attempts = 0;

	const failed = await state.bootstrapPointer({
		...layout.options,
		rename: () => {
			attempts += 1;
			const err = new Error("EPERM: the destination is open");
			err.code = "EPERM";
			throw err;
		},
		sleep: async () => {},
	});

	assert.equal(failed.status, "failed");
	assert.match(failed.reason, /could not move the pointer into place/);
	assert.ok(attempts > 1, "the rename is retried, not attempted once (S11.5)");
	assert.equal(existsSync(layout.pointer), false, "the pointer never exists half-written");
	assert.deepEqual(tree(layout.home), [], "the staged sibling is removed on the failing path");
	assert.equal(existsSync(layout.lock), false, "the lock is released even when the write fails");
});

test("S10: a pointer location that cannot exist is reported, never thrown", async () => {
	const layout = caseLayout();
	const blocker = writeFile(join(layout.root, "home-is-a-file"), "not a directory");

	const result = await state.bootstrapPointer({ ...layout.options, path: join(blocker, "config.json") });

	assert.equal(result.status, "failed");
	assert.match(result.reason, /lock directory .* is unusable/);
	assert.equal(readFileSync(blocker, "utf8"), "not a directory", "nothing was written through it");
});

// ---------------------------------------------------------------------------
// S11.9 — one file: the pointer is the config
// ---------------------------------------------------------------------------

test("S11.9: writing the config writes the pointer, never the legacy JSON", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");
	const legacyBytes = `${JSON.stringify({ relayBin: "/opt/relay", warpEnabled: "on" }, null, 2)}\n`;
	writeFile(layout.legacyConfig, legacyBytes);

	const patched = await state.patchPointerConfig(
		{ wireMode: "legacy", relayBin: "/opt/relay-v2", stateDir: "/hijacked", version: 99 },
		layout.options,
	);

	assert.equal(patched.status, "ok");
	assert.equal(patched.created, true, "the first write is the bootstrap write");
	assert.deepEqual(patched.pointer, {
		relayBin: "/opt/relay-v2",
		warpEnabled: "on",
		wireMode: "legacy",
		version: state.POINTER_VERSION,
		stateDir: state.canonicalStateDir(layout.legacyDir),
	});
	assert.deepEqual(readJson(layout.pointer), patched.pointer, "one file, on disk");
	assert.equal(readFileSync(layout.legacyConfig, "utf8"), legacyBytes, "the legacy JSON is read, never written");

	// A second patch merges; the pointer's own fields survive every write.
	const second = await state.patchPointerConfig({ warpEnabled: "auto" }, layout.options);
	assert.deepEqual(second.pointer, {
		relayBin: "/opt/relay-v2",
		warpEnabled: "auto",
		wireMode: "legacy",
		version: state.POINTER_VERSION,
		stateDir: state.canonicalStateDir(layout.legacyDir),
	});
	assert.equal(second.created, false);
	assert.equal(readFileSync(layout.legacyConfig, "utf8"), legacyBytes, "still never written");
});

test("S11.9 / S11.1: a config write obeys the lock and refuses a non-object patch", async () => {
	const layout = caseLayout();
	await state.bootstrapPointer(layout.options);
	const before = readFileSync(layout.pointer, "utf8");

	assert.equal((await state.patchPointerConfig(null, layout.options)).status, "invalid");
	assert.equal((await state.patchPointerConfig(["wireMode"], layout.options)).status, "invalid");
	assert.equal(readFileSync(layout.pointer, "utf8"), before, "an invalid patch writes nothing");

	writeFile(layout.lock, `${JSON.stringify({ pid: process.pid })}\n`);
	const busy = await state.patchPointerConfig({ wireMode: "legacy" }, { ...layout.options, timeoutMs: 40, retryDelayMs: 10 });
	assert.equal(busy.status, "busy");
	assert.match(busy.reason, new RegExp(`live pid ${process.pid}`));
	assert.equal(readFileSync(layout.pointer, "utf8"), before, "a refused write changes nothing");
});

// ---------------------------------------------------------------------------
// S11.11 — what doctor reports
// ---------------------------------------------------------------------------

test("S11.11: the report names the pointer, the state directory and the pending migration", async () => {
	const layout = caseLayout();
	writeFile(layout.legacyDir + "/keep.txt", "state");

	const absent = state.describeState(layout.options);
	assert.deepEqual(
		{ pointerPath: absent.pointerPath, status: absent.pointerStatus, mode: absent.mode, pending: absent.migrationPending },
		{ pointerPath: layout.pointer, status: "absent", mode: "unknown", pending: true },
	);
	assert.deepEqual(tree(layout.home), [], "the report is read-only: no pointer, no lock, no directory");

	await state.bootstrapPointer(layout.options);

	const legacy = state.describeState(layout.options);
	assert.equal(legacy.pointerStatus, "ok");
	assert.equal(legacy.pointerVersion, state.POINTER_VERSION);
	assert.equal(legacy.stateDir, state.canonicalStateDir(layout.legacyDir));
	assert.equal(legacy.stateDirRecorded, state.canonicalStateDir(layout.legacyDir));
	assert.equal(legacy.mode, "legacy");
	assert.equal(legacy.migrationPending, true);

	// The canonical layout: nothing is pending, and the answer comes from the
	// pointer rather than from whatever happens to be on disk.
	const canonical = caseLayout();
	await state.bootstrapPointer(canonical.options);
	const done = state.describeState(canonical.options);
	assert.equal(done.mode, "canonical");
	assert.equal(done.migrationPending, false);
	assert.equal(readJson(canonical.pointer).stateDir, state.canonicalStateDir(canonical.canonicalDir));

	// A pointer that does not parse is reported as such, not as a location.
	const broken = caseLayout();
	writeFile(broken.pointer, "not json at all");
	const unreadable = state.describeState(broken.options);
	assert.equal(unreadable.pointerStatus, "unparseable");
	assert.match(unreadable.reason, /not JSON/);
	assert.equal(unreadable.stateDir, undefined);
});

// ---------------------------------------------------------------------------
// S7 / S15 rule 5 — the live config is a function of the pointer (T2b2)
// ---------------------------------------------------------------------------

/** What the pointer says here is only a location: the resolver reads nothing else. */
const pointerBytes = (stateDir) => `${JSON.stringify({ version: state.POINTER_VERSION, stateDir }, null, 2)}\n`;

test("S7: a pointer that names the legacy layout keeps the legacy JSON as the config", () => {
	const layout = caseLayout();
	writeFile(layout.pointer, pointerBytes(layout.legacyDir));
	// S9 materializes `relay.mjs` in the canonical directory before any migration, so
	// files may already be there. The pointer still decides; the directory is not
	// evidence of anything (rule 12).
	writeFile(join(layout.canonicalDir, "relay.mjs"), "// the copy S9 places\n");

	const resolved = state.resolveStateLayout(layout.options);
	assert.equal(resolved.source, "legacy");
	assert.equal(resolved.pointerStatus, "ok");
	assert.equal(resolved.stateDir, state.canonicalStateDir(layout.legacyDir));
	assert.equal(resolved.configPath, layout.legacyConfig, "the old JSON is the live config while the pointer names the old layout");
	assert.equal(state.resolveBridgeConfigPath(layout.options), layout.legacyConfig);
});

test("S7: a pointer that names any other layout puts the config inside that state directory", () => {
	const layout = caseLayout();
	writeFile(layout.pointer, pointerBytes(layout.canonicalDir));
	const canonical = state.resolveStateLayout(layout.options);
	assert.equal(canonical.source, "canonical");
	assert.equal(canonical.configPath, join(layout.canonicalDir, "config.json"));
	assert.equal(state.resolveBridgeConfigPath(layout.options), join(layout.canonicalDir, "config.json"));

	// A directory a future install chose behaves the same way: the config lives
	// inside the state the pointer names, and the legacy JSON is for the legacy
	// layout only (S15 rule 5 — no dual write, no second truth). The reader is
	// injected so the case cannot depend on a file this suite did not write.
	const elsewhere = state.canonicalStateDir(join(layout.root, "elsewhere-state"));
	const injected = {
		...layout.options,
		read: () => ({ status: "ok", path: layout.pointer, pointer: { stateDir: elsewhere }, stateDir: elsewhere }),
	};
	assert.equal(state.resolveBridgeConfigPath(injected), join(elsewhere, "config.json"));
});

test("S7: an absent pointer falls back to the legacy JSON and never creates one", () => {
	const layout = caseLayout();
	const before = tree(layout.home);

	const resolved = state.resolveStateLayout(layout.options);
	assert.equal(resolved.source, "fallback");
	assert.equal(resolved.pointerStatus, "absent");
	assert.equal(resolved.configPath, layout.legacyConfig);
	assert.equal(state.resolveBridgeConfigPath(layout.options), layout.legacyConfig);

	assert.equal(existsSync(layout.pointer), false, "resolving is a read: no pointer is deduced here");
	assert.deepEqual(tree(layout.home), before, "no pointer, no lock and no directory are left behind");
});

test("S7: a pointer that cannot be used falls back to the legacy JSON instead of throwing", () => {
	const layout = caseLayout();

	writeFile(layout.pointer, "not json at all");
	assert.equal(state.resolveBridgeConfigPath(layout.options), layout.legacyConfig, "malformed JSON");
	assert.equal(state.resolveStateLayout(layout.options).pointerStatus, "unparseable");

	writeFile(layout.pointer, JSON.stringify({ version: state.POINTER_VERSION }));
	assert.equal(state.resolveBridgeConfigPath(layout.options), layout.legacyConfig, "a pointer with no stateDir has nothing to obey");

	// A pointer path occupied by a directory: unreadable, and still not fatal.
	const blocked = caseLayout();
	mkdirSync(blocked.pointer, { recursive: true });
	assert.equal(state.resolveBridgeConfigPath(blocked.options), blocked.legacyConfig, "unreadable pointer");
	assert.equal(state.resolveStateLayout(blocked.options).pointerStatus, "unparseable");
	assert.equal(state.describeState(blocked.options).pointerStatus, "unparseable", "the report agrees with the resolver");

	// A reader that fails outright is the same case, never an exception: a broken
	// pointer must not be able to keep Pi from booting.
	const throws = { ...layout.options, read: () => { throw new Error("EACCES: permission denied"); } };
	assert.equal(state.resolveBridgeConfigPath(throws), layout.legacyConfig);
});

// ---------------------------------------------------------------------------
// Startup wiring (T2a)
// ---------------------------------------------------------------------------

test("the extension resolves the pointer once at startup and reports it in doctor", () => {
	const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	const imports = source.match(/import \{([^}]+)\} from "\.\/core\/state\.mjs"/);
	assert.ok(imports, "the adapter imports the pointer module");
	for (const name of ["describeState", "ensureStateDir", "resolveStateDir"]) {
		assert.match(imports[1], new RegExp(`\\b${name}\\b`), `${name} must come from core/state.mjs`);
	}
	assert.equal((source.match(/await resolveStateDir\(/g) ?? []).length, 1, "exactly one bootstrap, at startup");
	assert.equal((source.match(/describeState\(/g) ?? []).length, 1, "one report, in doctor");

	// Startup, not module load: importing the adapter must not touch a home dir.
	const factoryStart = source.indexOf("export default async function");
	assert.ok(factoryStart > 0, "the factory is the only entry point");
	assert.ok(source.indexOf("await resolveStateDir(") > factoryStart, "the resolution belongs to startup");
	assert.ok(
		source.indexOf("describeState()") > source.indexOf("pi.registerCommand(\"free-bridge-doctor\""),
		"doctor is the only reader of the report",
	);

	// T2a repoints no path: the pointer is written, nothing is moved (T2b).
	assert.doesNotMatch(source, /SHARED_RELAY_SCRIPT\s*=/, "the relay script target is T2b's change, not this one");
	assert.doesNotMatch(source, /RELAY_SCRIPT\s*=/, "where the relay is spawned from stays untouched here");
});

// Measured inside the packaged image: with HOME=/root and no pointer file, the
// relay resolved its state to the legacy path /root/.pi/agent and read its
// config from a file that did not exist. The entrypoint, meanwhile, wrote the
// quota ledger and the WARP directory into the /data volume. One container, two
// state layouts — and the WARP mode resolved against the empty one, so a healthy
// WARP with two exits was reported as `warpMode: "off"`.
//
// A container has no $HOME worth persisting. When the operator pins the dir,
// every path must come from it; when nobody pins it, nothing changes for Pi.
test("S13: FREE_BRIDGE_STATE_DIR pins every state path", () => {
	const pinned = join(mkdtempSync(join(tmpdir(), "fb-pinned-")), "state");
	const probe = [
		"const s = await import(process.argv[1]);",
		"console.log(JSON.stringify({",
		"  pointerDir: s.POINTER_DIR, pointerPath: s.POINTER_PATH,",
		"  canonical: s.CANONICAL_STATE_DIR, legacy: s.LEGACY_STATE_DIR,",
		"  legacyConfig: s.LEGACY_CONFIG_PATH,",
		"  mode: s.stateMode(s.LEGACY_STATE_DIR),",
		"}));",
	].join("\n");
	const out = execFileSync(
		process.execPath,
		["--input-type=module", "-e", probe, new URL("../core/state.mjs", import.meta.url).href],
		{ env: { ...process.env, FREE_BRIDGE_STATE_DIR: pinned, HOME: join(tmpdir(), "fb-ignored-home") }, encoding: "utf8" },
	);
	const got = JSON.parse(out);
	const files = new Set(["pointerPath", "legacyConfig"]);
	for (const [field, value] of Object.entries(got)) {
		if (field === "mode") continue;
		assert.equal(value, files.has(field) ? join(pinned, "config.json") : pinned,
			`${field} comes from the pinned directory`);
	}
	assert.equal(got.mode, "canonical", "and the pinned directory is the canonical layout, not legacy");
});
