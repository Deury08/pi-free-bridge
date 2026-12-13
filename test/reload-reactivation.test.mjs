// Issue #38 — after `/reload` the extension is installed but silent.
//
// Pi re-imports the extension on `/reload` (any resource refresh) and hands it a
// fresh, empty registry. The once-per-process guard exists so the expensive work
// — relay spawn, state-pointer resolution and migration, the enabledModels
// repair, the catalog read — happens once per process. The provider and the
// three commands are not expensive: they belong to the registry Pi just built,
// so returning before re-publishing them leaves the menu and the doctor
// unreachable, which are the only two ways to diagnose exactly that.
//
// Run: node --test test/reload-reactivation.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const PROVIDER = "oc-sdk-zen";
const COMMANDS = ["free-bridge", "free-bridge-warp-recycle", "free-bridge-doctor"];

const FREE_MODEL = {
	id: "deepseek-v4.1-flash-free",
	name: "DeepSeek V4.1 Flash",
	family: "deepseek",
	reasoning: false,
	limit: { context: 200000, output: 32000 },
};

/** One Pi resource registry: what `/reload` builds from scratch. The stub is the
 *  reporter's — a callable Proxy that records the two registrations and answers
 *  every other property with another stub. */
function makeStub(record) {
	const callable = () => undefined;
	return new Proxy(callable, {
		get(_t, prop) {
			if (prop === "registerCommand") {
				return (name) => {
					record.commands.push(name);
				};
			}
			if (prop === "registerProvider") {
				return (name) => {
					record.providers.push(name);
				};
			}
			if (prop === "then") return undefined;
			return makeStub(record);
		},
		apply() {
			return undefined;
		},
	});
}

function makeRegistry() {
	const record = { commands: [], providers: [] };
	return { registry: makeStub(record), record };
}

// The activation reads `homedir()`, the bridge config and the relay port while
// the module is being evaluated, so the session environment has to be in place
// before the first import, and the import has to be dynamic.
const home = mkdtempSync(join(tmpdir(), "pfb-reload-"));
// Kept so the test can put the session environment back: a temp HOME left behind
// makes later files in the same process resolve into a directory that no longer
// exists, which turns their failures into an accident of ordering.
const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;
process.env.HOME = home;
process.env.USERPROFILE = home;
// The agreeing dry run: no relay spawn and no state-pointer work, so the only
// side effects a test can observe are the registrations and the reports.
process.env.PI_FREE_BRIDGE_DRY_RUN = "1";
// Never write settings.json from a test.
process.env.PI_FREE_BRIDGE_SELF_REPAIR = "0";
delete process.env.PI_FREE_BRIDGE_SKIP_CATALOG;

const realFetch = globalThis.fetch;
const realLog = console.log;
/** Every `/models` read the activation made, across all activations. */
const catalogReads = [];
/** Every "pi-free-bridge dry run" report, which the guarded setup prints once. */
const dryRunReports = [];

globalThis.fetch = async (input) => {
	const url = String(typeof input === "string" ? input : (input?.url ?? input));
	if (url.endsWith("/models")) {
		catalogReads.push(url);
		return Response.json({ ok: true, skipped: 0, models: [FREE_MODEL] });
	}
	if (url.startsWith("https://api.github.com/")) return Response.json({ tag_name: "v0.7.5" });
	throw new Error(`the reload test stubs fetch: no route for ${url}`);
};

console.log = (...args) => {
	const line = args.map((arg) => String(arg)).join(" ");
	if (line.startsWith("pi-free-bridge dry run")) dryRunReports.push(line);
	else realLog(...args);
};

const indexPath = new URL("../index.ts", import.meta.url).href;

test("a second activation re-publishes the provider and the three commands", async (t) => {
	t.after(() => {
		console.log = realLog;
		globalThis.fetch = realFetch;
		if (realHome === undefined) delete process.env.HOME;
		else process.env.HOME = realHome;
		if (realUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = realUserProfile;
		rmSync(home, { recursive: true, force: true });
	});
	assert.equal(typeof realFetch, "function");

	// --- First activation. Pinned: this is the behaviour that must not move.
	const { default: factory } = await import(indexPath);
	const first = makeRegistry();
	await factory(first.registry);

	assert.deepEqual(
		first.record.commands,
		COMMANDS,
		"the first activation registers the menu, the rotation and the doctor",
	);
	assert.deepEqual(
		first.record.providers,
		[PROVIDER],
		"the first activation registers the provider once, from the catalog it read",
	);
	assert.equal(catalogReads.length, 1, "the first activation reads the catalog once");
	assert.equal(dryRunReports.length, 1, "the first activation runs the guarded setup once");

	// --- `/reload`: same process, a new registry Pi built from scratch.
	const reloaded = makeRegistry();
	await factory(reloaded.registry);

	assert.deepEqual(
		reloaded.record.commands,
		COMMANDS,
		"the three commands are back after /reload, or the menu and the doctor stay unreachable",
	);
	assert.deepEqual(
		reloaded.record.providers,
		[PROVIDER],
		"the provider is registered again, into the registry Pi is using now",
	);

	// --- a third activation, the shape a later `/reload` takes in the same process.
	//
	// This is deliberately NOT a re-import: Bun keeps one instance of an ESM module
	// per process and ignores a cache-busting query on the same path, so
	// `import("index.ts?reload=1")` hands back `factory` itself and asserts nothing.
	// It would also be the wrong thing to assert. What has to survive `/reload`
	// lives on `globalThis` (`REG_KEY`, `activationState`), never in the module --
	// that is precisely why it outlives the activation that created it. Calling the
	// same export again is what Pi's resource refresh does to a cached module.
	const later = makeRegistry();
	await factory(later.registry);

	assert.deepEqual(
		later.record.commands,
		COMMANDS,
		"the commands come back on every activation, not only the one right after the guard",
	);
	assert.deepEqual(
		later.record.providers,
		[PROVIDER],
		"a later activation finds the provider catalog the first activation paid for",
	);

	// --- the expensive setup still ran exactly once for the whole process.
	assert.equal(
		catalogReads.length,
		1,
		"three activations, one catalog read: nothing expensive is re-run",
	);
	assert.equal(
		dryRunReports.length,
		1,
		"the guarded setup — relay, state pointer, repair, catalog — ran once",
	);
});
