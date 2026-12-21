// T2/T3 (S1, S2, S8, S9, S10) for the opencode adapter: on start it brings the
// machine's relay slot up to its own copy, and `npm pack` carries a
// self-contained core instead of imports that escape the tarball.
//
// Run: node --test packages/opencode/test/opencode-start.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

import { prepareRelay } from "../src/start.mjs";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");

test("opencode start hands its own relay copy to the shared installer when Bun exists", async () => {
	let seen;
	const result = await prepareRelay({
		resolveBun: () => "/usr/bin/bun",
		materialize: async (options) => {
			seen = options;
			return { status: "unchanged", version: "8.0.0" };
		},
	});

	assert.equal(result.runtime, "bun");
	assert.equal(result.status, "unchanged", "an equal version changes nothing");
	assert.match(seen.source, /relay\.mjs$/, "it materializes a relay.mjs, its own copy");
	assert.ok(existsSync(join(packageDir, "src", "core.mjs")), "the adapter resolves core through one door");
});

test("opencode start reuses a present binary and never downloads or restarts", async () => {
	let downloaded = 0;
	const result = await prepareRelay({
		resolveBun: () => undefined,
		relayDir: "/tmp/nowhere",
		assetName: () => "relay-x",
		resolveBin: () => "/tmp/relay-x",
		exists: () => true,
		findRelease: async () => {
			throw new Error("no network when a binary is already installed");
		},
		installBinary: async () => {
			downloaded += 1;
			return "/tmp/dl";
		},
	});

	assert.equal(result.runtime, "binary");
	assert.equal(result.status, "unchanged");
	assert.equal(downloaded, 0);
});

test("opencode pack is self-contained: no source import escapes the package", () => {
	const src = join(packageDir, "src");
	for (const name of readdirSync(src)) {
		const text = readFileSync(join(src, name), "utf8");
		for (const m of text.matchAll(/from\s+["']([^"']+)["']/g)) {
			assert.doesNotMatch(m[1], /\.\.\/\.\.\//, `${name} imports ${m[1]} from outside the package`);
		}
	}
});

test("opencode vendoring puts core and relay.mjs beside the source, and cleans up after", () => {
	const script = join(packageDir, "scripts", "vendor-core.mjs");
	execFileSync(process.execPath, [script], { stdio: "pipe" });
	assert.ok(existsSync(join(packageDir, "core", "relay.mjs")), "core is vendored");
	assert.ok(existsSync(join(packageDir, "relay.mjs")), "the relay copy is vendored");
	execFileSync(process.execPath, [script, "--clean"], { stdio: "pipe" });
	assert.equal(existsSync(join(packageDir, "core")), false, "the generated core is removed again");
	assert.equal(existsSync(join(packageDir, "relay.mjs")), false, "and so is the generated relay copy");
});
