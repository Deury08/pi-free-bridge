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
 *  the shared home's copy lives. Each case gets its own, so no two cases can see
 *  each other's files. */
let caseCount = 0;
const caseDirs = () => {
	caseCount += 1;
	const root = join(scratch, "cases", String(caseCount));
	mkdirSync(join(root, "package"), { recursive: true });
	return { root, packaged: join(root, "package", "relay.mjs"), shared: join(root, "home", "relay.mjs") };
};

/** Write a file and give it an exact mtime, so "newer", "equal" and "older" are
 *  facts of the fixture instead of whatever the filesystem clock happened to be. */
const writeAt = (path, body, secondsSinceEpoch) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
	utimesSync(path, secondsSinceEpoch, secondsSinceEpoch);
	return path;
};

const mtimeMs = (path) => statSync(path).mtimeMs;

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

test("materialize: an absent copy is installed from the package", async () => {
	const { packaged, shared } = caseDirs();
	writeAt(packaged, "PACKAGED-8.0.0", 1_700_000_000);

	const result = await install.materializeRelayScript({ source: packaged, target: shared });

	assert.equal(result.status, "copied");
	assert.equal(result.path, shared);
	assert.equal(readFileSync(shared, "utf8"), "PACKAGED-8.0.0", "the bytes are the package's");
	// Nothing staged is left behind: a `.tmp` sibling would be a file nobody owns.
	assert.deepEqual(readdirSync(dirname(shared)), ["relay.mjs"]);
});

test("materialize: the shared directory is created when it does not exist yet", async () => {
	const { root, packaged } = caseDirs();
	writeAt(packaged, "PACKAGED", 1_700_000_000);
	const shared = join(root, "not-there", "deeper", "relay.mjs");

	const result = await install.materializeRelayScript({ source: packaged, target: shared });

	assert.equal(result.status, "copied");
	assert.equal(readFileSync(shared, "utf8"), "PACKAGED");
});

test("materialize: a strictly newer packaged copy replaces the installed one", async () => {
	const { packaged, shared } = caseDirs();
	writeAt(shared, "INSTALLED-7.0.0", 1_700_000_000);
	writeAt(packaged, "PACKAGED-8.0.0-LONGER", 1_700_000_100);

	const result = await install.materializeRelayScript({ source: packaged, target: shared });

	assert.equal(result.status, "replaced");
	assert.equal(readFileSync(shared, "utf8"), "PACKAGED-8.0.0-LONGER");
	assert.deepEqual(readdirSync(dirname(shared)), ["relay.mjs"]);
});

test("materialize: an identical copy is not touched, whatever the clock says", async () => {
	const { packaged, shared } = caseDirs();
	writeAt(shared, "SAME-BYTES", 1_700_000_000);
	writeAt(packaged, "SAME-BYTES", 1_700_000_500);
	const before = mtimeMs(shared);

	const result = await install.materializeRelayScript({ source: packaged, target: shared });

	assert.equal(result.status, "unchanged");
	assert.equal(mtimeMs(shared), before, "an untouched file keeps its timestamp");
	assert.equal(readFileSync(shared, "utf8"), "SAME-BYTES");
});

test("materialize: an older packaged copy is left alone (the installed one wins)", async () => {
	const { packaged, shared } = caseDirs();
	writeAt(shared, "INSTALLED-8.0.0", 1_700_000_500);
	writeAt(packaged, "PACKAGED-7.0.0", 1_700_000_000);
	const before = mtimeMs(shared);

	const result = await install.materializeRelayScript({ source: packaged, target: shared });

	assert.equal(result.status, "unchanged");
	assert.equal(readFileSync(shared, "utf8"), "INSTALLED-8.0.0");
	assert.equal(mtimeMs(shared), before);
});

test("materialize: the executing copy is swapped, never overwritten in place (S9)", async () => {
	// The proof a running process cares about: a handle opened on the installed
	// script keeps seeing the OLD bytes after the materialization. An in-place
	// truncate-and-write would show the new bytes through that same handle, and a
	// relay mid-execution would be reading a file that changed under it.
	const { packaged, shared } = caseDirs();
	writeAt(shared, "OLD-SCRIPT-BYTES", 1_700_000_000);
	writeAt(packaged, "NEW-SCRIPT-BYTES-ARE-LONGER", 1_700_000_100);

	const held = openSync(shared, "r");
	try {
		const result = await install.materializeRelayScript({ source: packaged, target: shared });
		assert.equal(result.status, "replaced");
		assert.equal(readFileSync(held, "utf8"), "OLD-SCRIPT-BYTES", "the reader that was running saw no change");
		assert.equal(readFileSync(shared, "utf8"), "NEW-SCRIPT-BYTES-ARE-LONGER", "the new name serves the new bytes");
	} finally {
		closeSync(held);
	}
});

test("materialize: a copy that cannot be placed leaves the old one exactly as it was", async () => {
	const { packaged, shared } = caseDirs();
	writeAt(shared, "INSTALLED-AND-RUNNING", 1_700_000_000);
	writeAt(packaged, "BRAND-NEW", 1_700_000_100);
	const before = mtimeMs(shared);

	// EPERM is what a locked destination looks like on Windows, and what S11.5
	// says a single rename attempt cannot survive. Fail every attempt.
	const result = await install.materializeRelayScript({
		source: packaged,
		target: shared,
		rename: () => {
			const err = new Error("EPERM: operation not permitted, rename");
			err.code = "EPERM";
			throw err;
		},
	});

	assert.equal(result.status, "failed");
	assert.match(result.reason, /EPERM/);
	assert.equal(readFileSync(shared, "utf8"), "INSTALLED-AND-RUNNING", "a failed replace changes nothing");
	assert.equal(mtimeMs(shared), before);
	assert.deepEqual(readdirSync(dirname(shared)), ["relay.mjs"], "the staged copy is cleaned up");
});

test("materialize: a rename that fails once is retried instead of abandoned (S11.5)", async () => {
	const { packaged, shared } = caseDirs();
	writeAt(shared, "INSTALLED", 1_700_000_000);
	writeAt(packaged, "NEWER-PACKAGE", 1_700_000_100);

	const waits = [];
	let attempts = 0;
	const rename = (from, to) => {
		if (attempts < 2) {
			attempts += 1;
			const err = new Error("EBUSY: resource busy or locked, rename");
			err.code = "EBUSY";
			throw err;
		}
		return renameSync(from, to);
	};

	const result = await install.materializeRelayScript({
		source: packaged,
		target: shared,
		rename,
		sleep: async (ms) => {
			waits.push(ms);
		},
	});

	assert.equal(result.status, "replaced");
	assert.equal(attempts, 2, "two refusals, then the retry that worked");
	assert.equal(waits.length, 2, "each retry waits before it tries again");
	assert.equal(readFileSync(shared, "utf8"), "NEWER-PACKAGE");
});

test("materialize: a package with no relay.mjs is refused, not turned into an empty file", async () => {
	const { packaged, shared } = caseDirs();
	const missing = join(dirname(packaged), "absent.mjs");

	const result = await install.materializeRelayScript({ source: missing, target: shared });

	assert.equal(result.status, "failed");
	assert.match(result.reason, /unreadable/i);
	assert.equal(existsSync(shared), false, "refusing must not create a copy out of nothing");
});

test("materialize: an empty packaged file is refused too", async () => {
	const { packaged, shared } = caseDirs();
	writeAt(packaged, "", 1_700_000_000);

	const result = await install.materializeRelayScript({ source: packaged, target: shared });

	assert.equal(result.status, "failed");
	assert.match(result.reason, /empty/i);
	assert.equal(existsSync(shared), false);
});

test("materialize: a destination that cannot be read or created is reported, never thrown", async () => {
	// Startup calls this. A home the process cannot write into has to come back as
	// a result the caller can log, not as the exception that ends Pi's boot.
	const { root, packaged } = caseDirs();
	writeAt(packaged, "PACKAGED", 1_700_000_000);
	const blocker = join(root, "home-is-a-file");
	writeAt(blocker, "not a directory", 1_700_000_000);

	const result = await install.materializeRelayScript({
		source: packaged,
		target: join(blocker, "relay.mjs"),
	});

	assert.equal(result.status, "failed");
	assert.match(result.reason, /unreadable|could not place/);
	assert.equal(readFileSync(blocker, "utf8"), "not a directory", "nothing was written through it");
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
