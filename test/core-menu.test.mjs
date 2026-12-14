// The shared menu model. Nothing here opens a socket: every action takes its
// dependency from the caller, so a host can be tested and so this module can be
// checked without a relay listening.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

// `core/menu.mjs` imports `core/relay.mjs`, which builds its paths from the home
// resolved when it loads. The scratch directory is resolved *before* HOME moves,
// because `os.tmpdir()` honours it; nothing here reads or writes the real
// `~/.free-bridge`.
const scratch = mkdtempSync(join(tmpdir(), "pfb-core-menu-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

// A mode inherited from the shell that runs the suite would decide these tests.
for (const name of ["PI_FREE_BRIDGE_WARP_MODE", "RELAY_WARP_MODE", "FREE_BRIDGE_STATE_DIR"]) {
	delete process.env[name];
}

const { ACTION_IDS, menuActions, menuAction, menuChoice, menuSections, runMenuAction } = await import(
	"../core/menu.mjs"
);
const relay = await import("../core/relay.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

const healthy = {
	state: "healthy",
	version: "0.7.5",
	warpMode: "auto",
	wireMode: "v1",
	warpProxy: "http://127.0.0.1:8789",
	warpRecycles: 3,
	warpTerminal429s: 0,
};

const absent = { state: "absent" };

test("every action the menu offers can actually be run", async () => {
	assert.deepEqual(menuActions().map((action) => action.id), ACTION_IDS);
	for (const action of menuActions()) {
		assert.ok(action.label, `${action.id} has a label a human can read`);
		assert.ok(action.description, `${action.id} explains itself`);
		assert.ok(["info", "action", "choice"].includes(action.kind), `${action.id} declares an affordance`);
		assert.deepEqual(menuAction(action.id), action, `${action.id} is findable by id`);
	}
	// A host that offers a list must not offer an action that answers "unknown".
	for (const id of ACTION_IDS) {
		const result = await runMenuAction(id, {
			value: "auto",
			deps: {
				status: async () => healthy,
				recycle: async () => ({ state: "recycled" }),
				config: { write: async () => true, where: async () => ({}) },
			},
		});
		assert.notEqual(result.title, "Acción desconocida", `${id} is implemented`);
	}
});

test("only the choice actions need a value, and each says which ones", () => {
	const choice = menuAction("set-warp-mode");
	assert.equal(choice.kind, "choice");
	assert.deepEqual(choice.choices.map((option) => option.value), ["off", "auto", "on"]);
	for (const action of menuActions().filter((entry) => entry.kind !== "choice")) {
		assert.equal(action.choices, undefined, `${action.id} asks for nothing`);
	}
});

test("status reads the relay and never claims a healthy bridge without one", async () => {
	const up = await runMenuAction("status", { deps: { status: async () => healthy } });
	assert.equal(up.ok, true);
	assert.match(up.lines.join("\n"), /contesta/);
	assert.match(up.lines.join("\n"), /auto/);

	const down = await runMenuAction("status", { deps: { status: async () => absent } });
	assert.equal(down.ok, false, "an absent relay is not a success");
	assert.match(down.lines.join("\n"), /no contesta/);
});

test("a recycle repeats the relay's refusal instead of inventing success", async () => {
	const refused = await runMenuAction("recycle-warp", {
		deps: { recycle: async () => ({ state: "refused", reason: "warp is off" }) },
	});
	assert.equal(refused.ok, false);
	assert.deepEqual(refused.lines, ["warp is off"], "the relay's own words");

	const unreachable = await runMenuAction("recycle-warp", {
		deps: { recycle: async () => ({ state: "unreachable" }) },
	});
	assert.equal(unreachable.ok, false);
	assert.match(unreachable.lines.join("\n"), /nada cambió/);

	const recycled = await runMenuAction("recycle-warp", {
		deps: { recycle: async () => ({ state: "recycled" }) },
	});
	assert.equal(recycled.ok, true);
});

test("an invented warp mode is rejected and nothing is written", async () => {
	let writes = 0;
	const result = await runMenuAction("set-warp-mode", {
		value: "always",
		deps: { config: { write: async () => (writes++, true) } },
	});
	assert.equal(result.ok, false);
	assert.equal(writes, 0, "an invalid value must not reach the configuration");
	assert.match(result.lines.join("\n"), /off, auto, on/, "and the answer lists what is valid");
});

test("a valid warp mode is written and reports that it applies on restart", async () => {
	const patches = [];
	const result = await runMenuAction("set-warp-mode", {
		value: "on",
		deps: { config: { write: async (patch) => (patches.push(patch), true) } },
	});
	assert.equal(result.ok, true);
	assert.deepEqual(patches, [{ warpEnabled: "on" }]);
	assert.match(result.lines.join("\n"), /cuando el relay vuelva a arrancar/);
});

test("a failed configuration write is reported as a failure", async () => {
	const result = await runMenuAction("set-warp-mode", {
		value: "off",
		deps: { config: { write: async () => false } },
	});
	assert.equal(result.ok, false);
	assert.match(result.lines.join("\n"), /no se pudo escribir/i);
});

test("a diagnosis is pasteable, and carries no credential even if one appears", async () => {
	const result = await runMenuAction("diagnose", {
		deps: {
			status: async () => ({ ...healthy, apiKey: "secret-value", detail: "authorization: Bearer abc123" }),
			config: { where: async () => ({ configPath: "/tmp/x/config.json", configExists: true, stateDir: "/tmp/x" }) },
		},
	});
	assert.equal(result.ok, true);
	const text = result.lines.join("\n");
	assert.match(text, /\/tmp\/x\/config\.json/, "it names the file it read");
	assert.match(text, /Puerto del relay/);
	assert.ok(!text.includes("secret-value"), "no secret reaches the diagnosis");
	assert.ok(!text.includes("abc123"), "and no bearer token either");
});

test("a diagnosis still works when there is no relay at all", async () => {
	const result = await runMenuAction("diagnose", {
		deps: {
			status: async () => absent,
			config: { where: async () => ({ configPath: undefined, configExists: false, stateDir: undefined }) },
		},
	});
	assert.equal(result.ok, true, "a missing relay is a finding, not a failure to diagnose");
	assert.match(result.lines.join("\n"), /no contesta/);
	assert.match(result.lines.join("\n"), /sin resolver/);
});

test("sections expose the same actions, so a sector-based host sees none missing", () => {
	const sections = menuSections();
	const fromSections = sections.flatMap((section) => section.items.map((item) => item.id));
	assert.deepEqual(fromSections, ACTION_IDS);
});

test("an unknown id is refused instead of guessed", async () => {
	const result = await runMenuAction("install-relay");
	assert.equal(result.ok, false);
	assert.equal(result.title, "Acción desconocida");
});

// ---------------------------------------------------------------------------
// Which WARP exit serves a request (S1, S7, S9)
//
// The choice is stored, not re-invented per host: one key in the shared bridge
// configuration, read and written through the one accessor. `default` is a real
// value, not the absence of one, and it is what an absent, empty or unrecognised
// key renders as — the behaviour of today.
// ---------------------------------------------------------------------------

/** The `config` seam a host passes in, so nothing here depends on this machine. */
function fakeConfig(stored, writes = []) {
	return {
		read: async () => stored,
		write: async (patch) => (writes.push(patch), true),
		where: async () => ({}),
	};
}

test("the exit mode is a choice in the shared model, with its three values in order", () => {
	const action = menuAction("set-warp-exit-mode");
	assert.ok(action, "a host finds the exit mode where it finds every other action");
	assert.equal(action.kind, "choice");
	assert.equal(action.field, "warpExitMode", "the key the relay reads");
	assert.deepEqual(action.choices.map((choice) => choice.value), ["default", "fifo", "parallel"]);
	const labels = action.choices.map((choice) => choice.label);
	assert.equal(new Set(labels).size, labels.length, "no two values read the same");
	for (const choice of action.choices) {
		assert.ok(choice.label.length > choice.value.length, `${choice.value} is explained, not just named`);
	}
});

test("the exit mode renders the stored value, and marks exactly one choice as current", async () => {
	const shown = await menuChoice("set-warp-exit-mode", {
		deps: { config: fakeConfig({ warpExitMode: "parallel" }) },
	});
	assert.equal(shown.field, "warpExitMode");
	assert.equal(shown.value, "parallel");
	assert.equal(shown.chosen, true);
	assert.deepEqual(
		shown.choices.filter((choice) => choice.current).map((choice) => choice.value),
		["parallel"],
		"exactly one choice is the current one",
	);
	assert.match(shown.title, /parallel/, "and the dialog can say so before anything is picked");
});

test("an absent, empty or unrecognised stored value renders as default", async () => {
	const stores = [
		["absent", {}],
		["empty", { warpExitMode: "" }],
		["blank", { warpExitMode: "   " }],
		["null", { warpExitMode: null }],
		["unknown", { warpExitMode: "round-robin" }],
		["invented", { warpExitMode: "always" }],
	];
	for (const [name, stored] of stores) {
		const shown = await menuChoice("set-warp-exit-mode", { deps: { config: fakeConfig(stored) } });
		assert.equal(shown.value, "default", `${name} reads as today's behaviour`);
		assert.deepEqual(
			shown.choices.filter((choice) => choice.current).map((choice) => choice.value),
			["default"],
			`${name} is never rendered as an empty selection`,
		);
	}

	// Never chosen is not the same statement as chose "default", and the reader
	// must be able to tell them apart even though both render the same value.
	assert.equal((await menuChoice("set-warp-exit-mode", { deps: { config: fakeConfig({}) } })).chosen, false);
	assert.equal(
		(await menuChoice("set-warp-exit-mode", { deps: { config: fakeConfig({ warpExitMode: "default" }) } })).chosen,
		true,
	);
});

test("the current value comes through the injected accessor, never a second read", async () => {
	// The scratch file holds nothing; only the injected value can produce "fifo".
	const shown = await menuChoice("set-warp-exit-mode", {
		deps: { config: { read: async () => ({ warpExitMode: "fifo" }) } },
	});
	assert.equal(shown.value, "fifo");
});

test("every one of the three exit modes is selectable and written under the one key", async () => {
	for (const value of ["default", "fifo", "parallel"]) {
		const writes = [];
		const result = await runMenuAction("set-warp-exit-mode", {
			value,
			deps: { config: fakeConfig({}, writes) },
		});
		assert.equal(result.ok, true, `${value} is a value a human can choose`);
		assert.deepEqual(writes, [{ warpExitMode: value }], `${value} goes to the shared key and nowhere else`);
		assert.match(result.lines.join("\n"), /sin reiniciar/, "and it takes effect without a restart");
	}
});

test("an invented exit mode is refused and nothing is written", async () => {
	const writes = [];
	const result = await runMenuAction("set-warp-exit-mode", {
		value: "round-robin",
		deps: { config: fakeConfig({}, writes) },
	});
	assert.equal(result.ok, false);
	assert.equal(writes.length, 0, "an invalid value must not reach the configuration");
	assert.match(result.lines.join("\n"), /default, fifo, parallel/, "and the answer lists what is valid");
});

test("a failed exit-mode write is reported as a failure", async () => {
	const result = await runMenuAction("set-warp-exit-mode", {
		value: "fifo",
		deps: { config: { write: async () => false } },
	});
	assert.equal(result.ok, false);
	assert.match(result.lines.join("\n"), /no se pudo escribir/i);
});

test("the exit mode lives in the bridge configuration and round-trips through it", async () => {
	const path = relay.BRIDGE_CONFIG_PATH();
	mkdirSync(dirname(path), { recursive: true });

	// Nothing has been chosen yet: the menu says "default" — today's behaviour —
	// without writing a value nobody asked for.
	assert.equal(relay.readBridgeConfig().warpExitMode, undefined, "the scratch configuration is empty");
	const untouched = await menuChoice("set-warp-exit-mode");
	assert.equal(untouched.value, "default");
	assert.equal(untouched.chosen, false);

	// An empty or unrecognised stored value is the same as absent, from the real
	// file too, and never a mode of its own.
	assert.equal(relay.writeBridgeConfig({ warpExitMode: "" }), true);
	assert.equal((await menuChoice("set-warp-exit-mode")).value, "default");
	assert.equal(relay.writeBridgeConfig({ warpExitMode: "round-robin" }), true);
	assert.equal((await menuChoice("set-warp-exit-mode")).value, "default");

	// A neighbour key must survive every write: one writer, one file.
	assert.equal(relay.writeBridgeConfig({ warpEnabled: "auto" }), true);

	for (const value of ["default", "fifo", "parallel"]) {
		const result = await runMenuAction("set-warp-exit-mode", { value });
		assert.equal(result.ok, true, `${value} is stored`);
		const stored = relay.readBridgeConfig();
		assert.equal(stored.warpExitMode, value, `${value} round-trips through the configuration`);
		assert.equal(stored.warpEnabled, "auto", "and a neighbour key is not clobbered");
		const shown = await menuChoice("set-warp-exit-mode");
		assert.equal(shown.value, value, `the menu renders ${value} as the current one`);
		assert.equal(shown.chosen, true, `a stored ${value} was chosen`);
	}
});
