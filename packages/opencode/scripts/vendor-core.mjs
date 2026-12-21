// Vendor the shared core and relay script into this package before `npm pack`
// (T3 S10), and remove those generated copies afterwards. `files` includes
// `core` and `relay.mjs`, so the tarball is self-contained and no import
// escapes the installed package. Nothing is published and the root `files`
// list is never touched.

import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(packageDir, "..", "..");
const generatedCore = join(packageDir, "core");
const generatedRelay = join(packageDir, "relay.mjs");

function clean() {
	rmSync(generatedCore, { recursive: true, force: true });
	rmSync(generatedRelay, { force: true });
}

if (process.argv.includes("--clean")) {
	clean();
	process.exit(0);
}

clean();
mkdirSync(generatedCore, { recursive: true });
for (const entry of readdirSync(join(repoRoot, "core"))) {
	if (!entry.endsWith(".mjs")) continue;
	copyFileSync(join(repoRoot, "core", entry), join(generatedCore, entry));
}
copyFileSync(join(repoRoot, "relay.mjs"), generatedRelay);
