// Container-side check for the installed extension: activate it against a fresh
// HOME (or a pre-seeded broken 0.8.0 slot when PFB_SEED_BROKEN=1), then assert
// the product claims: the provider is registered, the relay answers /health with
// the packaged version, and the versioned slot carries its runtime closure.
//
// Run: node test/container/pi-e2e.mjs   (PFB_PKG defaults to /opt/pfb)
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pkg = process.env.PFB_PKG ?? "/opt/pfb";
const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
const port = Number(process.env.PFB_PORT ?? 8897);
const home = mkdtempSync(join(tmpdir(), "pfb-e2e-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_FREE_BRIDGE_RELAY_PORT = String(port);
process.env.RELAY_WARP_MODE = "off";

const stateDir = join(home, ".free-bridge");
if (process.env.PFB_SEED_BROKEN === "1") {
	mkdirSync(join(stateDir, "relays"), { recursive: true });
	copyFileSync(join(pkg, "relay.mjs"), join(stateDir, "relays", "relay-0.8.0.mjs"));
	writeFileSync(join(stateDir, "config.json"), JSON.stringify({ relayScript: "relays/relay-0.8.0.mjs" }));
}

const fail = (message) => {
	console.error("FAIL:", message);
	process.exit(1);
};

const record = { providers: [], commands: [] };
const callable = () => undefined;
const stub = new Proxy(callable, {
	get(_t, prop) {
		if (prop === "registerProvider") return (name) => record.providers.push(name);
		if (prop === "registerCommand") return (name) => record.commands.push(name);
		if (prop === "then") return undefined;
		return stub;
	},
	apply: () => undefined,
});
const mod = await import(join(pkg, "index.ts"));
await mod.default(stub);

if (!record.providers.includes("oc-sdk-zen")) fail(`provider not registered: ${JSON.stringify(record.providers)}`);

let health;
for (let attempt = 0; attempt < 20; attempt += 1) {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/health`);
		if (response.ok) {
			health = await response.json();
			break;
		}
	} catch {
		/* the relay may still be starting */
	}
	await new Promise((done) => setTimeout(done, 250));
}
if (!health) fail("relay /health never answered");
if (health.version !== version) fail(`relay version ${health.version} != package ${version}`);

const slotDir = join(stateDir, "relays", `relay-${version}`);
if (!existsSync(join(slotDir, "relay.mjs"))) fail(`slot missing: ${join(slotDir, "relay.mjs")}`);
if (!existsSync(join(slotDir, "core", "relay.mjs"))) fail("slot closure missing: core/relay.mjs");
const pointer = JSON.parse(readFileSync(join(stateDir, "config.json"), "utf8"));
const expectedPointer = join("relays", `relay-${version}`, "relay.mjs");
if (pointer.relayScript !== expectedPointer) fail(`pointer: ${pointer.relayScript} != ${expectedPointer}`);

console.log(
	`PASS activation${process.env.PFB_SEED_BROKEN === "1" ? " (broken 0.8.0 slot)" : ""} v${version} providers=${record.providers.join(",")}`,
);
process.exit(0);
