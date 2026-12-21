// Tests for `core/relay-install.mjs`, the host-neutral relay install core that
// multi-host-bridge T1c moved out of `index.ts` (multi-host-bridge S1, S4, S9).
//
// Run: node --test test/core-relay-install.test.mjs
//
// Two things are asserted. First, that the slice is really in the core and has
// exactly one definition: the module loads under plain Node, imports nothing but
// builtins and core siblings, and every name `index.ts` used to own is the same
// binding, not a second copy. Second, that the S9 materialization of `relay.mjs`
// behaves as the spec states it: copy when absent, replace only when the packaged
// copy is strictly newer, leave it alone when equal or older, and never write
// over the file a running process may be executing.
//
// Safety (S8): the owner and this agent run on these models, and a relay is alive
// on 8788 next to this suite. Nothing here downloads, installs, swaps, spawns,
// stops or probes anything, and no test opens a socket: `installRelayBinary`,
// `findRelayRelease`, `swapRelayBinary` and the install guard are imported and
// asserted as values, never run. `HOME` points into a throwaway directory, so the
// module-level paths resolve there and the real `~/.free-bridge` — and the real
// installed copy of `relay.mjs` — are never read or written.
import assert from "node:assert/strict";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";

// Resolve the scratch directory before HOME moves: tmpdir() honours HOME.
const scratch = mkdtempSync(join(tmpdir(), "pfb-core-relay-install-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

// Nothing below may inherit a port, binary or mode from the shell that runs it.
for (const name of [
	"PI_FREE_BRIDGE_BUN",
	"PI_FREE_BRIDGE_RELAY_PORT",
	"PI_FREE_BRIDGE_WARP_BIN",
	"PI_FREE_BRIDGE_WARP_MODE",
	"RELAY_WIRE_MODE",
]) {
	delete process.env[name];
}

const install = await import("../core/relay-install.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

/** A pair of directories for one case: where the package's copy lives and where
 *  the shared state slot lives. Each case gets its own, so no two cases can see
 *  each other's files. */
let caseCount = 0;
const caseDirs = () => {
	caseCount += 1;
	const root = join(scratch, "cases", String(caseCount));
	const stateDir = join(root, "state");
	const pointerDir = join(root, "pointer");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(pointerDir, { recursive: true });
	return {
		root,
		packaged: join(root, "package", "relay.mjs"),
		stateDir,
		pointerPath: join(pointerDir, "config.json"),
		shared: join(stateDir, "relay.mjs"),
		slots: join(stateDir, "relays"),
	};
};

/** A fixture relay source that carries its version as data. It is never imported:
 *  the implementation has to read this string, not execute the script (S8). */
const relaySource = (version, extra = "") =>
	`export const RELAY_VERSION = ${JSON.stringify(version)};\n${extra}`;

/** Write a file and give it an exact mtime, so "newer", "equal" and "older" are
 *  facts of the fixture instead of whatever the filesystem clock happened to be. */
const writeAt = (path, body, secondsSinceEpoch) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
	utimesSync(path, secondsSinceEpoch, secondsSinceEpoch);
	return path;
};

const writeRelay = (path, version, extra = "") => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, relaySource(version, extra));
	return path;
};

const seedPointer = (c, fields = {}) => {
	const pointer = { version: 1, stateDir: c.stateDir, ...fields };
	mkdirSync(dirname(c.pointerPath), { recursive: true });
	writeFileSync(c.pointerPath, JSON.stringify(pointer));
	return pointer;
};

const readPointerFile = (c) => JSON.parse(readFileSync(c.pointerPath, "utf8"));
const slot = (c, version) => join(c.slots, `relay-${version}`, "relay.mjs");

// ---------------------------------------------------------------------------
// The module is host-neutral
// ---------------------------------------------------------------------------

test("core/relay-install.mjs imports Node builtins and core siblings only", () => {
	const path = "../core/relay-install.mjs";
	const source = readFileSync(new URL(path, import.meta.url), "utf8");
	const specifiers = [...source.matchAll(/^import[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
	assert.ok(specifiers.length > 0, "the module must declare its imports");
	for (const specifier of specifiers) {
		assert.match(specifier, /^(node:|\.\/)/, `${path}: ${specifier} is neither a Node builtin nor a core sibling`);
		assert.doesNotMatch(specifier, /index\.ts/, `${path} cannot import the TypeScript adapter`);
		assert.doesNotMatch(specifier, /@earendil-works/, `${path} must not depend on Pi`);
	}
	// A comment naming index.ts or Pi is fine; only a real import would couple the core.
	for (const m of source.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) {
		assert.match(m[1], /^node:/, `${path}: dynamic import of ${m[1]} is not a Node builtin`);
	}
});

// ---------------------------------------------------------------------------
// The moved surface
// ---------------------------------------------------------------------------

test("the surface T1c moved is exported with the shape it had inside index.ts", () => {
	const functions = [
		"beginRelayInstall",
		"endRelayInstall",
		"findRelayRelease",
		"installRelayBinary",
		"isRelayInstallInFlight",
		"materializeRelayScript",
		"migrateRelayBinConfig",
		"parseChecksums",
		"relayAssetName",
		"relayBinaryPath",
		"resolveRelayBin",
		"swapRelayBinary",
		"verifyRelayChecksum",
	];
	for (const name of functions) {
		assert.equal(typeof install[name], "function", `${name} must be exported as a function`);
	}

	assert.equal(typeof install.RELAY_RELEASE_API, "string");
	assert.equal(typeof install.RELAY_SWAP_TIMEOUT_MS, "number");
	assert.equal(typeof install.FAILED_LOG_MAX_LINES, "number");
	assert.equal(typeof install.SHARED_STATE_DIR, "string");
	assert.equal(typeof install.SHARED_RELAY_SCRIPT, "string");
	assert.equal(typeof install.PACKAGED_RELAY_SCRIPT, "string");

	// The install guard is process state, so it stays private to the module that
	// owns it, exactly like the relay lifecycle state in core/relay.mjs.
	assert.ok(!("relayInstallInFlight" in install), "the guard flag must not be exported: it is state");
});

test("the shared home and the packaged copy are the S6/S9 paths, resolved from HOME", () => {
	assert.equal(install.SHARED_STATE_DIR, join(scratch, ".free-bridge"));
	assert.equal(install.SHARED_RELAY_SCRIPT, join(scratch, ".free-bridge", "relay.mjs"));
	// The package ships relay.mjs at its root (package.json -> files); this module
	// sits in core/, so the packaged copy is one level up.
	assert.equal(basename(install.PACKAGED_RELAY_SCRIPT), "relay.mjs");
	assert.ok(existsSync(install.PACKAGED_RELAY_SCRIPT), "the package really does ship that file");
});

test("index.ts holds no second definition of the moved slice (S1: one copy)", async () => {
	const adapter = await import("../index.ts");
	for (const name of [
		"FAILED_LOG_MAX_LINES",
		"RELAY_RELEASE_API",
		"beginRelayInstall",
		"endRelayInstall",
		"isRelayInstallInFlight",
		"migrateRelayBinConfig",
		"parseChecksums",
		"relayAssetName",
		"relayBinaryPath",
		"resolveRelayBin",
		"swapRelayBinary",
		"verifyRelayChecksum",
	]) {
		assert.equal(adapter[name], install[name], `${name} must be the core's binding, re-exported`);
	}
});

// ---------------------------------------------------------------------------
// S9: materializing relay.mjs into the shared home
// ---------------------------------------------------------------------------

test("T1 S3/S8: an absent slot is installed at relays/relay-<version>.mjs and pointed to", async () => {
	const c = caseDirs();
	seedPointer(c);
	writeRelay(c.packaged, "8.0.0");

	const result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });
	const versioned = slot(c, "8.0.0");

	assert.equal(result.status, "copied");
	assert.equal(result.path, versioned);
	assert.equal(readFileSync(versioned, "utf8"), relaySource("8.0.0"));
	assert.equal(readPointerFile(c).relayScript, join("relays", "relay-8.0.0", "relay.mjs"));
	assert.equal(existsSync(c.shared), false, "the old fixed relay.mjs is never a write destination");
	assert.deepEqual(readdirSync(c.slots), ["relay-8.0.0"], "nothing staged survives");
});

test("T1 S3: materialize creates the state slot and its relays directory on first use", async () => {
	const c = caseDirs();
	const absentState = join(c.root, "not-there", "deeper");
	seedPointer(c, { stateDir: absentState });
	writeRelay(c.packaged, "8.0.0");

	const result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });

	assert.equal(result.status, "copied");
	assert.equal(readFileSync(join(absentState, "relays", "relay-8.0.0", "relay.mjs"), "utf8"), relaySource("8.0.0"));
	assert.equal(readPointerFile(c).stateDir, absentState, "the pointer keeps its own stateDir");
});

test("T1 S3: a machine with no pointer file is a fresh install, not a failure", async () => {
	const c = caseDirs();
	writeRelay(c.packaged, "8.0.0");
	assert.equal(existsSync(c.pointerPath), false, "nothing was ever installed here");

	const result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });

	assert.equal(result.status, "copied", "an absent pointer means a fresh machine");
	// With no pointer there is no stateDir to honour, so the shared one applies.
	const fresh = join(install.SHARED_STATE_DIR, "relays", "relay-8.0.0", "relay.mjs");
	assert.equal(readFileSync(fresh, "utf8"), relaySource("8.0.0"));
	rmSync(join(install.SHARED_STATE_DIR, "relays"), { recursive: true, force: true });
	assert.equal(readPointerFile(c).relayScript, join("relays", "relay-8.0.0", "relay.mjs"), "and the pointer is created");
});

test("T1 S3: the installed version is read from the versioned name when the file has no literal", async () => {
	const c = caseDirs();
	// The real relay computes its version from package.json; the copy in relays/
	// has no sibling metadata, so the name is the only version left to compare.
	const installed = slot(c, "8.0.0");
	mkdirSync(dirname(installed), { recursive: true });
	writeFileSync(installed, "// real relay: RELAY_VERSION comes from package.json\n");
	seedPointer(c, { relayScript: join("relays", "relay-8.0.0", "relay.mjs") });
	writeRelay(c.packaged, "8.0.0");
	const before = readFileSync(c.pointerPath, "utf8");

	const result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });

	assert.equal(result.status, "unchanged", "an equal version is never rewritten");
	assert.equal(result.version, "8.0.0");
	assert.equal(readFileSync(installed, "utf8"), "// real relay: RELAY_VERSION comes from package.json\n");
	assert.equal(readFileSync(c.pointerPath, "utf8"), before, "and the pointer is untouched");
});

test("T1 S4: the versioned file is placed before the pointer is updated", async () => {
	const c = caseDirs();
	seedPointer(c, { relayScript: join("relays", "relay-7.5.0", "relay.mjs") });
	writeRelay(slot(c, "7.5.0"), "7.5.0");
	writeRelay(c.packaged, "8.0.0");
	const order = [];

	const result = await install.materializeRelayScript({
		source: c.packaged,
		pointerPath: c.pointerPath,
		rename: (from, to) => {
			order.push(to.endsWith(".mjs") ? "script" : "pointer");
			renameSync(from, to);
		},
	});

	assert.equal(result.status, "replaced");
	assert.deepEqual(order, ["script", "pointer"], "file first, pointer second");
	assert.equal(readPointerFile(c).relayScript, join("relays", "relay-8.0.0", "relay.mjs"));
});

test("T1 S4: a failing pointer write leaves the previous pointer and running file valid", async () => {
	const c = caseDirs();
	const oldRelay = slot(c, "7.5.0");
	writeRelay(oldRelay, "7.5.0");
	const oldPointer = seedPointer(c, { relayScript: join("relays", "relay-7.5.0", "relay.mjs") });
	const oldPointerBytes = readFileSync(c.pointerPath, "utf8");
	writeRelay(c.packaged, "8.0.0");

	const result = await install.materializeRelayScript({
		source: c.packaged,
		pointerPath: c.pointerPath,
		rename: (from, to) => {
			if (to === c.pointerPath) throw Object.assign(new Error("EPERM: pointer locked"), { code: "EPERM" });
			renameSync(from, to);
		},
		sleep: async () => {},
	});

	assert.equal(result.status, "failed");
	assert.match(result.reason, /pointer|EPERM/i);
	assert.equal(readFileSync(c.pointerPath, "utf8"), oldPointerBytes, "the old pointer is never partially written");
	assert.deepEqual(readPointerFile(c), oldPointer);
	assert.equal(readFileSync(oldRelay, "utf8"), relaySource("7.5.0"), "the running version stays complete");
	assert.equal(readFileSync(slot(c, "8.0.0"), "utf8"), relaySource("8.0.0"), "the staged file may be left but nothing points at it");
});

test("T1 S5/S8: strictly greater semver decides, from the file text and never from mtime", async () => {
	const cases = [
		{ installed: "7.5.0", packaged: "7.5.0", status: "unchanged" },
		{ installed: "7.5.0", packaged: "7.4.9", status: "unchanged" },
		{ installed: "7.9.0", packaged: "7.10.0", status: "replaced" },
		{ installed: "7.5.0", packaged: "7.5.1", status: "replaced" },
	];
	for (const item of cases) {
		const c = caseDirs();
		const oldRelay = slot(c, item.installed);
		writeRelay(oldRelay, item.installed);
		const pointer = seedPointer(c, { relayScript: join("relays", `relay-${item.installed}`, "relay.mjs") });
		// Give the packaged file an older clock so an mtime comparison would say no.
		writeRelay(c.packaged, item.packaged);
		utimesSync(c.packaged, 1_700_000_000, 1_700_000_000);
		const pointerBefore = readFileSync(c.pointerPath, "utf8");

		const result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });

		assert.equal(result.status, item.status, `${item.installed} <- ${item.packaged}`);
		if (item.status === "unchanged") {
			assert.equal(readFileSync(c.pointerPath, "utf8"), pointerBefore);
			assert.equal(readdirSync(c.slots).join(","), `relay-${item.installed}`);
		} else {
			assert.equal(readPointerFile(c).relayScript, join("relays", `relay-${item.packaged}`, "relay.mjs"));
			assert.equal(readFileSync(slot(c, item.packaged), "utf8"), relaySource(item.packaged));
		}
		assert.equal(readPointerFile(c).version, pointer.version);
	}
});

test("T1 S8: the version is read from the script text; the script is never executed", async () => {
	const c = caseDirs();
	seedPointer(c);
	writeRelay(c.packaged, "8.0.0", "throw new Error('must not execute');");

	const result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });

	assert.equal(result.status, "copied");
	assert.equal(readPointerFile(c).relayScript, join("relays", "relay-8.0.0", "relay.mjs"));
});

test("T1 S6: old versions are removed only when neither the pointer nor /health names them", async () => {
	const c = caseDirs();
	writeRelay(slot(c, "6.0.0"), "6.0.0");
	writeRelay(slot(c, "7.0.0"), "7.0.0");
	writeRelay(slot(c, "7.5.0"), "7.5.0");
	writeRelay(c.packaged, "8.0.0");
	const pointer = seedPointer(c, { relayScript: join("relays", "relay-7.5.0", "relay.mjs") });

	const result = await install.materializeRelayScript({
		source: c.packaged,
		pointerPath: c.pointerPath,
		runningVersion: "7.0.0",
	});

	assert.equal(result.status, "replaced");
	assert.equal(readPointerFile(c).relayScript, join("relays", "relay-8.0.0", "relay.mjs"));
	assert.deepEqual(readdirSync(c.slots).sort(), ["relay-7.0.0", "relay-8.0.0"], "6.0.0 and 7.5.0 go; the running 7.0.0 and new 8.0.0 stay");
	assert.equal(pointer.relayScript, join("relays", "relay-7.5.0", "relay.mjs"));
});

test("T1 S6: with no /health version answering, old version files are left alone", async () => {
	const c = caseDirs();
	writeRelay(slot(c, "7.0.0"), "7.0.0");
	writeRelay(slot(c, "7.5.0"), "7.5.0");
	writeRelay(c.packaged, "8.0.0");
	seedPointer(c, { relayScript: join("relays", "relay-7.5.0", "relay.mjs") });

	const result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });

	assert.equal(result.status, "replaced");
	assert.deepEqual(readdirSync(c.slots).sort(), ["relay-7.0.0", "relay-7.5.0", "relay-8.0.0"]);
});

test("T1 S3/S9: the previous versioned file is never mutated in place", async () => {
	const c = caseDirs();
	const oldRelay = slot(c, "7.5.0");
	writeRelay(oldRelay, "7.5.0");
	seedPointer(c, { relayScript: join("relays", "relay-7.5.0", "relay.mjs") });
	writeRelay(c.packaged, "8.0.0");
	const held = openSync(oldRelay, "r");
	try {
		const result = await install.materializeRelayScript({
			source: c.packaged,
			pointerPath: c.pointerPath,
			runningVersion: "7.5.0",
		});
		assert.equal(result.status, "replaced");
		assert.equal(readFileSync(held, "utf8"), relaySource("7.5.0"), "a running relay's open file is unchanged");
		assert.equal(readFileSync(oldRelay, "utf8"), relaySource("7.5.0"), "and its path still holds the old version");
		assert.equal(readFileSync(slot(c, "8.0.0"), "utf8"), relaySource("8.0.0"));
	} finally {
		closeSync(held);
	}
});

test("T1 S9/S13: materialize never kills or restarts a relay process", async () => {
	const c = caseDirs();
	writeRelay(slot(c, "7.5.0"), "7.5.0");
	seedPointer(c, { relayScript: join("relays", "relay-7.5.0", "relay.mjs") });
	writeRelay(c.packaged, "8.0.0");
	const savedKill = process.kill;
	const killed = [];
	process.kill = (...args) => {
		killed.push(args);
		throw new Error("must not kill");
	};
	try {
		const result = await install.materializeRelayScript({
			source: c.packaged,
			pointerPath: c.pointerPath,
			runningVersion: "7.5.0",
			stopRelay: () => killed.push(["stopRelay"]),
			restartRelay: () => killed.push(["restartRelay"]),
		});
		assert.equal(result.status, "replaced");
		assert.deepEqual(killed, [], "no kill/stop/restart is ever issued by materialize");
	} finally {
		process.kill = savedKill;
	}
});

test("T1 S11.5: a versioned-file rename that fails once is retried", async () => {
	const c = caseDirs();
	seedPointer(c);
	writeRelay(c.packaged, "8.0.0");
	const waits = [];
	let attempts = 0;
	const rename = (from, to) => {
		if (to.endsWith(".mjs") && attempts < 2) {
			attempts += 1;
			throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
		}
		return renameSync(from, to);
	};

	const result = await install.materializeRelayScript({
		source: c.packaged,
		pointerPath: c.pointerPath,
		rename,
		sleep: async (ms) => {
			waits.push(ms);
		},
	});

	assert.equal(result.status, "copied");
	assert.equal(attempts, 2);
	assert.equal(waits.length, 2);
	assert.equal(readFileSync(slot(c, "8.0.0"), "utf8"), relaySource("8.0.0"));
});

test("T1 S8: a package with no versioned relay script is refused", async () => {
	const c = caseDirs();
	seedPointer(c);
	const missing = join(dirname(c.packaged), "absent.mjs");

	const result = await install.materializeRelayScript({ source: missing, pointerPath: c.pointerPath });

	assert.equal(result.status, "failed");
	assert.match(result.reason, /unreadable/i);
	assert.equal(existsSync(c.slots), false, "refusing creates no slot");
	assert.equal(readPointerFile(c).relayScript, undefined);
});

test("T1 S8: an empty packaged script or one without a semver version is refused", async () => {
	const c = caseDirs();
	seedPointer(c);
	writeRelay(c.packaged, "");
	let result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });
	assert.equal(result.status, "failed");
	assert.match(result.reason, /empty/i);

	mkdirSync(dirname(c.packaged), { recursive: true });
	writeFileSync(c.packaged, "export const RELAY_VERSION = 'not-semver';\n");
	result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });
	assert.equal(result.status, "failed");
	assert.match(result.reason, /version/i);
	assert.equal(existsSync(c.slots), false);
});

test("T1 S8: a destination that cannot be created is reported, never thrown", async () => {
	const c = caseDirs();
	writeRelay(c.packaged, "8.0.0");
	const blocker = join(c.root, "home-is-a-file");
	writeAt(blocker, "not a directory", 1_700_000_000);
	seedPointer(c, { stateDir: join(blocker, "state") });
	const pointerBefore = readFileSync(c.pointerPath, "utf8");

	const result = await install.materializeRelayScript({ source: c.packaged, pointerPath: c.pointerPath });

	assert.equal(result.status, "failed");
	assert.match(result.reason, /could not place|ENOTDIR|EEXIST/i);
	assert.equal(readFileSync(blocker, "utf8"), "not a directory");
	assert.equal(readFileSync(c.pointerPath, "utf8"), pointerBefore);
});

// ---------------------------------------------------------------------------
// Startup wiring
// ---------------------------------------------------------------------------

test("the extension materializes relay.mjs at startup, without a postinstall (S9)", () => {
	const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	const calls = source.match(/await materializeRelayScript\(/g) ?? [];
	assert.equal(calls.length, 1, "exactly one startup call places the shared copy");

	// S9: the placement is startup work, never a lifecycle script. A package
	// `postinstall` would depend on scripts being enabled and could not apply
	// «newest wins», so the package must not declare one.
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(pkg.scripts?.postinstall, undefined, "no postinstall may place the shared copy");
	assert.ok(
		(pkg.files ?? []).includes("relay.mjs"),
		"the package ships relay.mjs: it is the payload the shared copy comes from",
	);

	// It runs inside the factory (startup), not at import: importing the adapter
	// must never write into a user's home directory.
	const factoryStart = source.indexOf("export default async function");
	assert.ok(factoryStart > 0, "the factory is the only entry point");
	assert.ok(
		source.indexOf("await materializeRelayScript(") > factoryStart,
		"the call belongs to startup, not to module load",
	);
});

// ---------------------------------------------------------------------------
// S1/S2/S8/S9: an adapter that must provide the slot without a second relay
// ---------------------------------------------------------------------------

test("prepareRelayRuntime materializes the caller's own copy when Bun exists", async () => {
	const c = caseDirs();
	seedPointer(c);
	writeRelay(c.packaged, "8.0.0");
	const seen = [];
	const result = await install.prepareRelayRuntime({
		resolveBun: () => "/usr/bin/bun",
		source: c.packaged,
		pointerPath: c.pointerPath,
		materialize: async (options) => {
			seen.push(options);
			return install.materializeRelayScript(options);
		},
	});

	assert.equal(result.runtime, "bun");
	assert.equal(result.status, "copied", "the slot was written from this package's copy");
	assert.equal(seen.length, 1);
	assert.equal(seen[0].source, c.packaged, "it materializes the source it was handed, never another");
	assert.equal(readFileSync(slot(c, "8.0.0"), "utf8"), relaySource("8.0.0"));
});

test("prepareRelayRuntime reuses an installed binary instead of downloading or restarting", async () => {
	let downloaded = 0;
	const result = await install.prepareRelayRuntime({
		resolveBun: () => undefined,
		relayDir: "/tmp/does-not-matter",
		assetName: () => "relay-x",
		resolveBin: () => "/tmp/relay-x",
		exists: () => true,
		findRelease: async () => {
			throw new Error("a present binary must not reach the network");
		},
		installBinary: async () => {
			downloaded += 1;
			return "/tmp/downloaded";
		},
	});

	assert.equal(result.runtime, "binary");
	assert.equal(result.status, "unchanged");
	assert.equal(downloaded, 0, "nothing is downloaded when a binary is already there");
});

test("prepareRelayRuntime says it failed when no Bun and no reachable release", async () => {
	const result = await install.prepareRelayRuntime({
		resolveBun: () => undefined,
		relayDir: "/tmp/does-not-matter",
		assetName: () => "relay-x",
		resolveBin: () => undefined,
		exists: () => false,
		findRelease: async () => undefined,
	});

	assert.equal(result.runtime, "binary");
	assert.equal(result.status, "failed");
	assert.match(result.reason, /release/i, "the relay's own reason, not a silent success");
});
