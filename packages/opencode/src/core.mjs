// Where the adapter's core code lives (T3 S10).
//
// In the repository the shared implementation is `../../../core` and the relay
// script is `../../../relay.mjs`. The published tarball is self-contained: the
// `prepack` script vendors `core/` and `relay.mjs` into this package, so an
// installed copy resolves them beside itself instead of escaping the tarball.
// The repository layout wins when it is present, which keeps a local pack from
// changing what the suite in this checkout imports.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..");
const repoRoot = join(here, "..", "..", "..");

function isRepoLayout(root) {
	try {
		const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		return (
			pkg?.name === "pi-free-bridge" &&
			existsSync(join(root, "packages")) &&
			existsSync(join(root, "core", "relay.mjs")) &&
			existsSync(join(root, "relay.mjs"))
		);
	} catch {
		return false;
	}
}

const inRepo = isRepoLayout(repoRoot);
const coreDir = inRepo ? join(repoRoot, "core") : join(packageRoot, "core");
const load = (file) => import(pathToFileURL(join(coreDir, file)).href);

export const relay = await load("relay.mjs");
export const control = await load("control.mjs");
export const menu = await load("menu.mjs");
export const install = await load("relay-install.mjs");

/** This package's own copy of the relay script, never executed from here. */
export const ADAPTER_RELAY_SCRIPT = inRepo
	? join(repoRoot, "relay.mjs")
	: join(packageRoot, "relay.mjs");
